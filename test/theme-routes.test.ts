import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { buildApp } from "../src/app.js";
import { PUBLIC_CSP, STATIC_CSP } from "../src/security/headers.js";
import { createPublicEngine } from "../src/theme/engine.js";
import { loadTheme } from "../src/theme/identity.js";
import { buildPresentation } from "../src/theme/presentation.js";
import { buildConnectView, buildRedirectView, buildResultView } from "../src/views/connect.js";
import { buildHomeView } from "../src/views/home.js";
import { buildSearchPage, type SearchInput } from "../src/views/search.js";
import { copiedPhoto } from "./helpers/photos.js";

const config = {
  logLevel: "silent" as const,
  themeDir: null as string | null,
  searchTextEnabled: true,
  publicUrlIsHttps: false,
};

describe("rotas do tema", () => {
  let themeDir: string;

  beforeEach(() => {
    themeDir = mkdtempSync(path.join(tmpdir(), "vitrine-tema-"));
    mkdirSync(path.join(themeDir, "static"));
    mkdirSync(path.join(themeDir, "templates"));
    writeFileSync(
      path.join(themeDir, "static", "logo.svg"),
      "<svg xmlns='http://www.w3.org/2000/svg'/>",
    );
    writeFileSync(path.join(themeDir, "static", "app.js"), "alert(1)");
    writeFileSync(path.join(themeDir, "fora.css"), "segredo");
    writeFileSync(
      path.join(themeDir, "theme.json"),
      JSON.stringify({
        themeApi: "1.0",
        name: "Imóveis do Vale",
        colors: { primary: "#0f5132" },
        logo: "logo.svg",
        footer: { links: [{ label: "Sobre a vitrine", url: "/sobre" }] },
        operator: { email: "contato@vitrine.example.com" },
        legal: { privacyUrl: "/privacidade", termsUrl: "/termos" },
        madeWithBadge: false,
      }),
    );
  });

  afterEach(() => rmSync(themeDir, { recursive: true, force: true }));

  const appWithTheme = () =>
    buildApp({ config: { ...config, themeDir }, checkDatabase: async () => true });

  it("renderiza o início com a identidade do theme.json", async () => {
    const app = await appWithTheme();
    const response = await app.inject({ method: "GET", url: "/" });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-security-policy"]).toBe(PUBLIC_CSP);
    const html = response.body;
    expect(html).toContain("<title>Imóveis da região | Imóveis do Vale</title>");
    expect(html).toMatch(
      /<img class="site-logo" src="\/tema\/logo\.svg\?v=[0-9a-f]+" alt="Imóveis do Vale">/,
    );
    expect(html).toMatch(/<link rel="stylesheet" href="\/tema\.css\?v=[0-9a-f]+">/);
    expect(html).toContain('<a href="/sobre">Sobre a vitrine</a>');
    expect(html).toContain('<a href="/privacidade">Política de privacidade</a>');
    expect(html).toContain('<a href="/termos">Termos de uso</a>');
    expect(html).toContain('href="mailto:contato@vitrine.example.com"');
    expect(html).not.toContain("Feita com Imobiliária Aberta");
    expect(html).not.toMatch(/<script|style="|\son\w+="/);
    await app.close();
  });

  it("logo válido aparece em todas as páginas públicas", async () => {
    const app = await appWithTheme();
    for (const url of ["/", "/busca", "/pagina-que-nao-existe"]) {
      const html = (await app.inject({ method: "GET", url })).body;
      expect(html, url).toMatch(/<img class="site-logo" src="\/tema\/logo\.svg\?v=[0-9a-f]+"/);
    }
    await app.close();
  });

  it("logo apontando para arquivo inexistente mostra o nome do site e avisa", () => {
    writeFileSync(
      path.join(themeDir, "theme.json"),
      JSON.stringify({ themeApi: "1.0", name: "Imóveis do Vale", logo: "sumiu.svg" }),
    );
    const theme = loadTheme(themeDir);
    expect(theme.warnings.join("\n")).toContain("logo não encontrado");
    const presentation = buildPresentation(theme);
    expect(presentation.site.logoUrl).toBeNull();
    expect(presentation.themeAssetUrl("sumiu.svg")).toBeNull();
  });

  it("sem logo o cabeçalho mostra o nome do site", async () => {
    writeFileSync(
      path.join(themeDir, "theme.json"),
      JSON.stringify({ themeApi: "1.0", name: "Imóveis do Vale", logo: "sumiu.svg" }),
    );
    const app = await appWithTheme();
    const html = (await app.inject({ method: "GET", url: "/" })).body;
    expect(html).not.toContain("site-logo");
    expect(html).toMatch(/<a class="site-brand"[^>]*>\s*Imóveis do Vale\s*<\/a>/);
    await app.close();
  });

  it("o tema padrão traz o selo e não se diz site oficial", async () => {
    const app = await buildApp({ config, checkDatabase: async () => true });
    const html = (await app.inject({ method: "GET", url: "/" })).body;
    expect(html).toContain("Feita com Imobiliária Aberta");
    expect(html).toContain("não é um site oficial do projeto");
    expect(html).toContain('class="skip-link" href="#conteudo"');
    expect(html).toContain('<label for="busca-texto">');
    await app.close();
  });

  it("serve /tema.css com as cores do tema", async () => {
    const app = await appWithTheme();
    const response = await app.inject({ method: "GET", url: "/tema.css?v=abc" });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("text/css; charset=utf-8");
    expect(response.headers["cache-control"]).toContain("immutable");
    expect(response.body).toContain("--color-primary: #0f5132;");
    await app.close();
  });

  it("serve os estáticos do tema isolados", async () => {
    const app = await appWithTheme();
    const response = await app.inject({ method: "GET", url: "/tema/logo.svg" });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("image/svg+xml");
    expect(response.headers["content-security-policy"]).toBe(STATIC_CSP);
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["cache-control"]).toBe("public, max-age=300");
    for (const url of ["/tema/app.js", "/tema/../fora.css", "/tema/%2e%2e/fora.css", "/tema/"]) {
      const refused = await app.inject({ method: "GET", url });
      expect(refused.statusCode, url).toBe(404);
      expect(refused.body).not.toContain("segredo");
      expect(refused.body).not.toContain("alert(1)");
    }
    await app.close();
  });

  it("serve os estáticos embutidos em /assets/", async () => {
    const app = await buildApp({ config, checkDatabase: async () => true });
    const response = await app.inject({ method: "GET", url: "/assets/base.css?v=1" });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("text/css; charset=utf-8");
    expect(response.body).toContain(":focus-visible");
    await app.close();
  });

  it("serve a Figtree do tema padrão em /assets/fonts/", async () => {
    const app = await buildApp({ config, checkDatabase: async () => true });
    const response = await app.inject({ method: "GET", url: "/assets/fonts/figtree.woff2" });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("font/woff2");
    await app.close();
  });

  it("o destaque do início mostra a imagem do operador quando existe em static/", async () => {
    const without = await appWithTheme();
    expect((await without.inject({ method: "GET", url: "/" })).body).not.toContain(
      "home-hero-image",
    );
    await without.close();

    writeFileSync(path.join(themeDir, "static", "inicio.jpg"), "jpg");
    const app = await appWithTheme();
    const html = (await app.inject({ method: "GET", url: "/" })).body;
    expect(html).toContain('<section class="home-hero home-hero-with-image"');
    expect(html).toMatch(
      /<img class="home-hero-image" src="\/tema\/inicio\.jpg\?v=[0-9a-f]+" alt="" decoding="async">/,
    );
    await app.close();
  });

  it("usa o template do tema e o filtro asset_url", async () => {
    writeFileSync(
      path.join(themeDir, "templates", "home.liquid"),
      "{% layout 'layout' %}{% block content %}<img src=\"{{ 'logo.svg' | asset_url }}\" alt=\"\">[{{ 'app.js' | asset_url }}]{% endblock %}",
    );
    const app = await appWithTheme();
    const html = (await app.inject({ method: "GET", url: "/" })).body;
    expect(html).toMatch(/<img src="\/tema\/logo\.svg\?v=[0-9a-f]+" alt="">\[\]/);
    await app.close();
  });

  it("tema incompatível usa os templates embutidos e mantém a identidade", async () => {
    writeFileSync(
      path.join(themeDir, "theme.json"),
      JSON.stringify({ themeApi: "2.0", name: "Imóveis do Vale" }),
    );
    writeFileSync(path.join(themeDir, "templates", "home.liquid"), "TEMA QUEBRADO");
    const app = await appWithTheme();
    const html = (await app.inject({ method: "GET", url: "/" })).body;
    expect(html).not.toContain("TEMA QUEBRADO");
    expect(html).toContain("Imóveis do Vale");
    await app.close();
  });

  it("404 usa o template do tema", async () => {
    const app = await appWithTheme();
    const response = await app.inject({ method: "GET", url: "/nao-existe" });
    expect(response.statusCode).toBe(404);
    expect(response.body).toContain("<h1>Página não encontrada</h1>");
    expect(response.body).toContain("Imóveis do Vale");
    await app.close();
  });

  it("template quebrado na página de status cai no texto puro", async () => {
    writeFileSync(path.join(themeDir, "templates", "not-found.liquid"), "{% if %}");
    const app = await appWithTheme();
    const response = await app.inject({ method: "GET", url: "/nao-existe" });
    expect(response.statusCode).toBe(404);
    expect(response.body).toBe("Página não encontrada.");
    await app.close();
  });
});

// ── Catálogo da API do tema ───────────────────────────────────────────────────

type Fields = Map<string, Fields | null>;

/** Lê "a, b{c, d[]}, e[{f}] | null (nota)" do blueprint como árvore de campos. */
function parseFields(spec: string): Fields {
  const fields: Fields = new Map();
  const text = spec.replace(/\([^)]*\)/g, "");
  let depth = 0;
  let current = "";
  const parts: string[] = [];
  for (const char of text) {
    if (char === "{") depth++;
    if (char === "}") depth--;
    if (char === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else current += char;
  }
  parts.push(current);
  for (const part of parts) {
    const match = /^\s*(\w+)\s*(\[?\{(.*)\}\]?)?/s.exec(part);
    if (!match?.[1]) continue;
    fields.set(match[1], match[3] !== undefined ? parseFields(match[3]) : null);
  }
  return fields;
}

function shapeOf(value: unknown): Fields | null {
  const sample = Array.isArray(value) ? value[0] : value;
  if (!sample || typeof sample !== "object") return null;
  return new Map(Object.entries(sample).map(([key, v]) => [key, shapeOf(v)]));
}

/** Compara as chaves; listas vazias e objetos sem descrição no catálogo não descem. */
function expectMatches(actual: Fields | null, catalog: Fields | null, where: string): void {
  if (!actual || !catalog) return;
  expect([...actual.keys()].sort(), where).toEqual([...catalog.keys()].sort());
  for (const [key, sub] of actual) expectMatches(sub, catalog.get(key) ?? null, `${where}.${key}`);
}

describe("catálogo de modelos de visão (blueprint de tema)", () => {
  const blueprint = parseYaml(
    readFileSync(new URL("../architecture/blueprint/blueprint-tema.yaml", import.meta.url), "utf8"),
  ) as { view_models: Record<string, Record<string, string>> };
  const catalog = blueprint.view_models;

  it("page e home trazem só os campos do catálogo", () => {
    const theme = loadTheme(null);
    const presentation = buildPresentation(theme);
    const data = buildHomeView({
      currentPath: "/",
      searchTextEnabled: true,
      site: {
        ...presentation.site,
        footer: { text: "x", links: [{ label: "a", url: "/a" }] },
      },
      home: presentation.home,
    });
    const pageCatalog: Fields = new Map(
      Object.entries(catalog.page ?? {}).map(([key, spec]) => [key, parseFields(spec)]),
    );
    expectMatches(shapeOf(data.page), pageCatalog, "page");
    // `rules` são as regras do catálogo, não um campo do modelo.
    const homeCatalog: Fields = new Map(
      Object.entries(catalog.home ?? {})
        .filter(([key]) => key !== "rules")
        .map(([key, spec]) => [
          key,
          typeof spec === "string" && spec.startsWith("[{")
            ? parseFields(/^\[\{([^}]*)\}\]/.exec(spec)?.[1] ?? "")
            : null,
        ]),
    );
    expectMatches(shapeOf(data.home), homeCatalog, "home");
    expect(Object.keys(data.home).sort()).toEqual([...homeCatalog.keys()].sort());
  });

  it("home com ofertas: tipos, recentes e destaque seguem o catálogo (1.4)", () => {
    const presentation = buildPresentation(loadTheme(null));
    const row = searchInput().results[0];
    if (!row) throw new Error("sem linha de exemplo");
    const data = buildHomeView({
      currentPath: "/",
      searchTextEnabled: true,
      site: presentation.site,
      home: presentation.home,
      offers: { types: [{ type: "house", offerCount: 3 }], recent: [row], featured: [row] },
    });
    const homeCatalog: Fields = new Map(
      Object.entries(catalog.home ?? {})
        .filter(([key]) => key !== "rules")
        .map(([key, spec]) => [
          key,
          typeof spec === "string" && spec.startsWith("[{")
            ? parseFields(/^\[\{([^}]*)\}\]/.exec(spec)?.[1] ?? "")
            : null,
        ]),
    );
    expectMatches(shapeOf(data.home), homeCatalog, "home");
    expect(data.home.types).toEqual([
      { type: "house", label: "Casas", url: "/busca?tipo=casas", offerCount: 3 },
    ]);
    const cardCatalog = parseFields(catalog.OfferCard?.fields ?? "");
    expect(Object.keys(data.home.featured ?? {}).sort()).toEqual([...cardCatalog.keys()].sort());
    expectMatches(shapeOf(data.home.recentOffers), cardCatalog, "home.recentOffers");
    expect(data.home.featured?.photoCount).toBe(1);
  });

  it("search e OfferCard trazem só os campos do catálogo", () => {
    const presentation = buildPresentation(loadTheme(null));
    const context = { currentPath: "/busca", searchTextEnabled: true, site: presentation.site };
    const data = buildSearchPage(context, searchInput());
    // `rules` são as regras do catálogo, não um campo do modelo.
    const searchCatalog: Fields = new Map(
      Object.entries(catalog.search ?? {})
        .filter(([key]) => key !== "rules")
        .map(([key, spec]) => [
          key,
          typeof spec === "string" && !spec.startsWith("[") && /[{,|]/.test(spec)
            ? parseFields(spec)
            : null,
        ]),
    );
    expect(data.search.results).toHaveLength(1);
    expectMatches(shapeOf(data.search), searchCatalog, "search");
    // O cartão: o catálogo de OfferCard e as chaves de cada filho de results.
    const cardCatalog = parseFields(catalog.OfferCard?.fields ?? "");
    expectMatches(shapeOf(data.search.results[0]), cardCatalog, "OfferCard");
    expect(Object.keys(data.search.results[0] ?? {}).sort()).toEqual(
      [...cardCatalog.keys()].sort(),
    );
    expect([...searchCatalog.keys()].sort()).toEqual(Object.keys(data.search).sort());
    // A trilha (1.4): cada item com name e url, url null na página atual.
    expect(data.search.breadcrumbs).toEqual([
      { name: "Início", url: "/" },
      { name: "Porto Seguro - BA", url: "/busca?municipio=2925303" },
      { name: "Casas", url: null },
    ]);
    expect(data.search.total).toBe(30);
    expect(data.search.results[0]?.photoCount).toBe(1);
  });

  it("connect, redirect e result trazem só os campos do catálogo", () => {
    const presentation = buildPresentation(loadTheme(null));
    const context = { currentPath: "/conectar", searchTextEnabled: true, site: presentation.site };
    const connect = buildConnectView(context, {
      available: true,
      marketplaceName: "Vitrine",
      formAction: "/conectar",
      site: "https://imobiliaria.test",
      confirmHost: "imobiliaria.test",
      terms: { url: "/termo-de-adesao", version: "1" },
      agentSearch: true,
      error: { title: "t", message: "m", hint: null },
    });
    const redirect = buildRedirectView(context, { url: "https://imobiliaria.test/a", host: "h" });
    const result = buildResultView(context, {
      success: true,
      title: "t",
      message: "m",
      nextStep: null,
      host: null,
      status: "pending",
      errorCode: null,
      retryUrl: "/conectar",
    });
    const fieldsOf = (name: string) => parseFields(catalog[name]?.fields ?? "");
    expectMatches(shapeOf(connect.connect), fieldsOf("connect"), "connect");
    expectMatches(shapeOf(redirect.redirect), fieldsOf("redirect"), "redirect");
    expectMatches(shapeOf(result.result), fieldsOf("result"), "result");
    expect([...fieldsOf("connect").keys()]).toContain("confirmHost");
  });
});

/** Entrada mínima do modelo de visão da busca, com um cartão e um município. */
function searchInput(overrides: Partial<SearchInput> = {}): SearchInput {
  const row = {
    id: "6f1c2a7e-0000-4000-8000-000000000001",
    slug: "casa-com-piscina-6f1c2a7e0000",
    type: "house" as const,
    purpose: "sale" as const,
    priceCents: 25_000_000,
    sourceUpdatedAt: new Date("2026-12-01T12:00:00Z"),
    cityName: "Porto Seguro",
    cityState: "BA",
    offerState: "BA",
    property: { title: "Casa com piscina", bedrooms: 3, builtArea: 120 },
    location: { precision: "neighborhood", neighborhood: "Centro", city: "Porto Seguro" },
    photos: [copiedPhoto(1)],
    advertiser: { name: "Imobiliária Exemplo" },
    rank: null,
  };
  return {
    criteria: {
      cityCode: 2925303,
      type: "house",
      purpose: null,
      priceMinCents: null,
      priceMaxCents: null,
      bedroomsMin: null,
      q: "casa",
    },
    sort: "relevance",
    city: { code: 2925303, name: "Porto Seguro", state: "BA" },
    cities: [
      { code: 2925303, name: "Porto Seguro", state: "BA", slug: "porto-seguro", offerCount: 1 },
    ],
    results: [row],
    total: 30,
    suggestions: [],
    prevUrl: null,
    nextUrl: "/busca?apos=x",
    basePath: "/busca",
    omit: [],
    explicitSort: null,
    heading: "Casas em Porto Seguro - BA",
    ...overrides,
  };
}

describe("template de busca", () => {
  const presentation = buildPresentation(loadTheme(null));
  const context = (textEnabled: boolean) => ({
    currentPath: "/busca",
    searchTextEnabled: textEnabled,
    site: presentation.site,
  });

  it("renderiza a lista, os filtros e a paginação", async () => {
    const engine = createPublicEngine({ themeDir: null });
    const html = (
      await engine.renderFile("search", buildSearchPage(context(true), searchInput()))
    ).replaceAll("\u00a0", " ");
    expect(html).toContain("<h1>Casas em Porto Seguro - BA</h1>");
    expect(html).toContain('<option value="2925303" selected>Porto Seguro - BA</option>');
    expect(html).toContain('<option value="casas" selected>Casas</option>');
    expect(html).toContain('name="q"');
    expect(html).toContain('href="/imovel/casa-com-piscina-6f1c2a7e0000"');
    expect(html).toContain("R$ 250.000,00");
    expect(html).toContain("<span>3 quartos</span>");
    expect(html).toContain("<span>120,0 m²</span>");
    expect(html).toContain('rel="next" href="/busca?apos=x"');
    expect(html).not.toContain('rel="prev"');
    expect(html).toContain("1 imóvel nesta página");
    // O anunciante e a data de atualização ficam na página da oferta, não no cartão.
    expect(html).not.toContain("Imobiliária Exemplo");
    expect(html).not.toContain("atualizado em");
    // A ordenação fica acima da grade e usa o formulário dos filtros (GET, sem JavaScript).
    expect(html).toContain('<select id="filtro-ordem" name="ordem" form="filtros-busca">');
    expect(html).toContain('id="filtros-busca"');
    expect(html.match(/name="ordem"/g)).toHaveLength(1);
    // Celular (#60): filtros num <details> com o botão "Filtros (N)"; o menu também é <details>.
    expect(html).toContain('<details class="filters-panel">');
    expect(html).toMatch(/<summary class="filters-toggle[^"]*">Filtros( \(\d+\))?<\/summary>/);
    expect(html).toContain('<details class="nav-menu">');
  });

  it("o cartão mostra a foto, o selo, o preço e o /mês só no aluguel", async () => {
    const engine = createPublicEngine({ themeDir: null });
    const base = searchInput();
    const sale = (
      await engine.renderFile("search", buildSearchPage(context(true), base))
    ).replaceAll("\u00a0", " ");
    expect(sale).toContain('class="offer-card-photo"');
    expect(sale).toContain('width="800" height="533"');
    expect(sale).toMatch(
      /src="\/fotos\/[0-9a-f-]+-800\.jpg" srcset="[^"]+-480\.jpg 480w, [^"]+-800\.jpg 800w, [^"]+-1200\.jpg 1200w" sizes="\(min-width: 72rem\) 17rem, /,
    );
    expect(sale).toContain('<span class="badge badge-primary offer-card-badge">Venda</span>');
    expect(sale).not.toContain("/mês");
    expect(sale).not.toContain("sem foto");

    const rent = (
      await engine.renderFile(
        "search",
        buildSearchPage(
          context(true),
          searchInput({
            results: base.results.map((row) => ({ ...row, purpose: "rent" as const })),
          }),
        ),
      )
    ).replaceAll("\u00a0", " ");
    expect(rent).toContain('<span class="offer-card-period">/mês</span>');
    expect(rent).toContain('offer-card-badge">Aluguel</span>');
  });

  it("o cartão sem foto mostra o ícone do tipo e o texto 'sem foto', na mesma estrutura", async () => {
    const engine = createPublicEngine({ themeDir: null });
    const base = searchInput();
    const noPhoto = (type: "house" | "apartment" | "land" | "commercial" | "rural") =>
      engine.renderFile(
        "search",
        buildSearchPage(
          context(true),
          searchInput({ results: base.results.map((row) => ({ ...row, type, photos: [] })) }),
        ),
      );
    const icons = new Set<string>();
    for (const type of ["house", "apartment", "land", "commercial", "rural"] as const) {
      const html = await noPhoto(type);
      expect(html).toContain('class="offer-card-nophoto"');
      expect(html).toContain("<span>sem foto</span>");
      expect(html).not.toContain('class="offer-card-photo"');
      expect(html).toContain('class="offer-card-media"');
      // O ícone é SVG embutido e decorativo, sem estilo inline.
      const svg = /<div class="offer-card-nophoto">\s*(<svg[\s\S]*?<\/svg>)/.exec(html)?.[1] ?? "";
      expect(svg).toContain('aria-hidden="true"');
      expect(svg).not.toContain("style=");
      icons.add(svg);
    }
    expect(icons.size).toBe(5);
  });

  it("os chips removem só o seu filtro e mantêm os outros", async () => {
    const engine = createPublicEngine({ themeDir: null });
    const input = searchInput({
      criteria: {
        cityCode: 2925303,
        type: "apartment",
        purpose: "rent",
        priceMinCents: 100_000,
        priceMaxCents: 500_000,
        bedroomsMin: null,
        q: "praia",
      },
      explicitSort: "price_asc",
      sort: "price_asc",
    });
    const data = buildSearchPage(context(true), input);
    const urls = Object.fromEntries(data.search.activeFilters.map((f) => [f.key, f.removeUrl]));
    expect(data.search.activeFilters.map((f) => f.key)).toEqual([
      "q",
      "city",
      "type",
      "purpose",
      "priceMin",
      "priceMax",
    ]);
    expect(urls.q).toBe(
      "/busca?municipio=2925303&tipo=apartamentos&finalidade=aluguel&preco_min=1000&preco_max=5000&ordem=menor-preco",
    );
    expect(urls.city).toBe(
      "/busca?q=praia&tipo=apartamentos&finalidade=aluguel&preco_min=1000&preco_max=5000&ordem=menor-preco",
    );
    expect(urls.purpose).toBe(
      "/busca?q=praia&municipio=2925303&tipo=apartamentos&preco_min=1000&preco_max=5000&ordem=menor-preco",
    );
    expect(urls.priceMax).toBe(
      "/busca?q=praia&municipio=2925303&tipo=apartamentos&finalidade=aluguel&preco_min=1000&ordem=menor-preco",
    );
    const labels = data.search.activeFilters.map((f) => f.label.replaceAll("\u00a0", " "));
    expect(labels).toEqual([
      "“praia”",
      "Porto Seguro - BA",
      "Apartamentos",
      "Aluguel",
      "A partir de R$ 1.000,00",
      "Até R$ 5.000,00",
    ]);

    const html = await engine.renderFile("search", data);
    expect(html).toContain('class="chip" href="/busca?q=praia&amp;municipio=2925303');
    expect(html).toContain('<a class="active-filters-clear" href="/busca">Limpar filtros</a>');
    expect(html).toContain("(remover filtro)");
  });

  it("sem filtro ativo não há chips nem 'Limpar filtros'", async () => {
    const engine = createPublicEngine({ themeDir: null });
    const html = await engine.renderFile(
      "search",
      buildSearchPage(
        context(true),
        searchInput({
          criteria: {
            cityCode: null,
            type: null,
            purpose: null,
            priceMinCents: null,
            priceMaxCents: null,
            bedroomsMin: null,
            q: null,
          },
          sort: "recent",
          city: null,
        }),
      ),
    );
    expect(html).not.toContain("Limpar filtros");
    expect(html).not.toContain('class="chip"');
  });

  it("nas páginas por município, o chip do caminho sai para /busca e os outros ficam na página", () => {
    const input = searchInput({
      criteria: {
        cityCode: 2925303,
        type: "house",
        purpose: "sale",
        priceMinCents: null,
        priceMaxCents: null,
        bedroomsMin: null,
        q: null,
      },
      sort: "recent",
      basePath: "/ba/porto-seguro/casas",
      omit: ["city", "type"],
    });
    const urls = Object.fromEntries(
      buildSearchPage(context(false), input).search.activeFilters.map((f) => [f.key, f.removeUrl]),
    );
    expect(urls.purpose).toBe("/ba/porto-seguro/casas");
    expect(urls.type).toBe("/busca?municipio=2925303&finalidade=venda");
    expect(urls.city).toBe("/busca?tipo=casas&finalidade=venda");
  });

  it("remover o texto descarta a ordenação por relevância", () => {
    const input = searchInput({ explicitSort: "relevance", sort: "relevance" });
    const q = buildSearchPage(context(true), input).search.activeFilters.find((f) => f.key === "q");
    expect(q?.removeUrl).not.toContain("ordem=");
  });

  it("renderiza vazio, sem texto e com campos null", async () => {
    const engine = createPublicEngine({ themeDir: null });
    const html = await engine.renderFile(
      "search",
      buildSearchPage(
        context(false),
        searchInput({
          criteria: {
            cityCode: null,
            type: null,
            purpose: null,
            priceMinCents: null,
            priceMaxCents: null,
            bedroomsMin: null,
            q: null,
          },
          sort: "recent",
          city: null,
          results: [],
          nextUrl: null,
          heading: "Imóveis",
        }),
      ),
    );
    expect(html).toContain("Nenhum imóvel encontrado");
    expect(html).not.toContain('name="q"');
    expect(html).not.toContain('class="pagination"');
    // Sem resultados não há a barra acima da grade: a ordenação vai dentro do formulário,
    // e mudar um filtro mantém a ordem escolhida.
    expect(html).not.toContain('class="search-toolbar"');
    expect(html).toContain('<select id="filtro-ordem" name="ordem">');
    expect(html.match(/name="ordem"/g)).toHaveLength(1);
  });

  it("um tema 1.3 que sobrescreve só o search.liquid mantém a ordenação no formulário embutido", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "vitrine-tema-busca-"));
    try {
      mkdirSync(path.join(dir, "templates"), { recursive: true });
      writeFileSync(
        path.join(dir, "templates", "search.liquid"),
        '{% layout "layout" %}{% block content %}{% render "partials/search-form", page: page, search: search %}{% endblock %}',
      );
      const engine = createPublicEngine({ themeDir: dir });
      const html = await engine.renderFile("search", buildSearchPage(context(true), searchInput()));
      expect(html).toContain('<select id="filtro-ordem" name="ordem">');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("páginas de conexão e páginas legais", () => {
  let themeDir: string;

  beforeEach(() => {
    themeDir = mkdtempSync(path.join(tmpdir(), "vitrine-tema-legal-"));
    mkdirSync(path.join(themeDir, "templates", "legal"), { recursive: true });
    writeFileSync(
      path.join(themeDir, "theme.json"),
      JSON.stringify({ themeApi: "1.1", legal: { adhesionTermsVersion: "2026-12-10" } }),
    );
  });

  afterEach(() => rmSync(themeDir, { recursive: true, force: true }));

  it("serve as páginas legais do tema e responde 404 sem o template", async () => {
    writeFileSync(
      path.join(themeDir, "templates", "legal", "privacy.liquid"),
      "{% layout 'layout' %}{% block content %}<h1>Política fictícia</h1>{% endblock %}",
    );
    const app = await buildApp({
      config: { ...config, themeDir },
      checkDatabase: async () => true,
    });
    const privacy = await app.inject({ method: "GET", url: "/privacidade" });
    expect(privacy.statusCode).toBe(200);
    expect(privacy.body).toContain("<h1>Política fictícia</h1>");
    expect(privacy.body).toContain("<title>Política de privacidade |");
    expect(privacy.body).toContain('<a href="/privacidade">Política de privacidade</a>');
    const terms = await app.inject({ method: "GET", url: "/termo-de-adesao" });
    expect(terms.statusCode).toBe(404);
    await app.close();
  });

  it("os templates de conexão renderizam com campos null", async () => {
    const engine = createPublicEngine({ themeDir: null });
    const presentation = buildPresentation(loadTheme(null));
    const context = { currentPath: "/conectar", searchTextEnabled: true, site: presentation.site };
    const unavailable = await engine.renderFile(
      "connect",
      buildConnectView(context, {
        available: false,
        marketplaceName: "",
        formAction: "/conectar",
        site: null,
        confirmHost: null,
        terms: null,
        agentSearch: false,
        error: { title: "Conexão indisponível", message: "<b>indisponível</b>", hint: null },
      }),
    );
    expect(unavailable).toContain("&lt;b&gt;indisponível&lt;/b&gt;");
    expect(unavailable).not.toContain("<form");
    const failure = await engine.renderFile(
      "connect-result",
      buildResultView(context, {
        success: false,
        title: "Falhou",
        message: "m",
        nextStep: null,
        host: null,
        status: null,
        errorCode: null,
        retryUrl: "/conectar",
      }),
    );
    expect(failure).toContain('href="/conectar"');
    expect(failure).not.toMatch(/<script|style="|\son\w+="/);
  });
});
