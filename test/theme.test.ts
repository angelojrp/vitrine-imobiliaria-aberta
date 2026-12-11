import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BUILTIN_PUBLIC_TEMPLATES,
  createPublicEngine,
  templateRoots,
} from "../src/theme/engine.js";
import { loadTheme } from "../src/theme/identity.js";
import { buildPresentation } from "../src/theme/presentation.js";
import { buildHomeView } from "../src/views/home.js";

const presentation = buildPresentation(loadTheme(null));
const homeContext = {
  currentPath: "/",
  searchTextEnabled: true,
  site: presentation.site,
  home: presentation.home,
};

describe("motor Liquid público", () => {
  let themeDir: string;

  beforeEach(() => {
    themeDir = mkdtempSync(path.join(tmpdir(), "vitrine-tema-"));
    mkdirSync(path.join(themeDir, "templates"));
  });

  afterEach(() => rmSync(themeDir, { recursive: true, force: true }));

  it("escapa a saída por padrão", async () => {
    const engine = createPublicEngine({ themeDir: null });
    const html = await engine.parseAndRender("{{ nome }}", { nome: '<script>alert("x")</script>' });
    expect(html).toBe("&lt;script&gt;alert(&#34;x&#34;)&lt;/script&gt;");
  });

  it("procura primeiro no tema e depois nos embutidos", async () => {
    expect(templateRoots(themeDir)).toEqual([
      path.join(themeDir, "templates"),
      BUILTIN_PUBLIC_TEMPLATES,
    ]);
    writeFileSync(
      path.join(themeDir, "templates", "home.liquid"),
      "{% layout 'layout' %}{% block content %}<p>Tema próprio</p>{% endblock %}",
    );
    const engine = createPublicEngine({ themeDir, cache: false });
    const html = await engine.renderFile("home", buildHomeView(homeContext));
    expect(html).toContain("<p>Tema próprio</p>");
    // O layout não foi sobrescrito: vem do tema embutido.
    expect(html).toContain('<html lang="pt-BR">');
  });

  it("ignora THEME_DIR sem a pasta templates", () => {
    rmSync(path.join(themeDir, "templates"), { recursive: true });
    expect(templateRoots(themeDir)).toEqual([BUILTIN_PUBLIC_TEMPLATES]);
  });

  it("não inclui arquivos fora da lista de diretórios", async () => {
    writeFileSync(path.join(themeDir, "segredo.liquid"), "SEGREDO");
    const engine = createPublicEngine({ themeDir, cache: false });
    await expect(engine.parseAndRender("{% include '../segredo' %}")).rejects.toThrow();
    await expect(
      engine.parseAndRender(`{% include '${path.join(themeDir, "segredo")}' %}`),
    ).rejects.toThrow();
    await expect(engine.parseAndRender("{% render '../segredo' %}")).rejects.toThrow();
  });

  it("não expõe propriedades herdadas dos objetos", async () => {
    const engine = createPublicEngine({ themeDir: null });
    const html = await engine.parseAndRender("[{{ obj.constructor }}][{{ obj.toString }}]", {
      obj: {},
    });
    expect(html).toBe("[][]");
  });

  it("renderiza o início com lista de municípios escapada", async () => {
    const engine = createPublicEngine({ themeDir: null });
    const data = buildHomeView(homeContext);
    data.home.cities.push({
      code: 3509502,
      name: "<b>Cidade</b>",
      state: "SP",
      url: "/sp/cidade",
      offerCount: 2,
    });
    const html = await engine.renderFile("home", data);
    expect(html).toContain('<span class="city-card-name">&lt;b&gt;Cidade&lt;/b&gt; - SP</span>');
    expect(html).toContain('<span class="city-card-count">2 imóveis</span>');
    expect(html).toContain('<option value="3509502">&lt;b&gt;Cidade&lt;/b&gt; - SP</option>');
    expect(html).not.toContain("<b>Cidade</b>");
    expect(html).not.toContain("Ainda não há ofertas");
  });

  it("ignora os templates do tema quando themeTemplates é falso", () => {
    const engine = createPublicEngine({ themeDir, themeTemplates: false });
    expect(engine.options.root).toEqual([BUILTIN_PUBLIC_TEMPLATES]);
  });

  it("mostra o campo de texto só com a busca textual ligada", async () => {
    const engine = createPublicEngine({ themeDir: null });
    const on = await engine.renderFile("home", buildHomeView(homeContext));
    expect(on).toContain('name="q"');
    const off = await engine.renderFile(
      "home",
      buildHomeView({ ...homeContext, searchTextEnabled: false }),
    );
    expect(off).not.toContain('name="q"');
    expect(off).toContain('href="/busca"');
  });
});

describe("tema padrão com a identidade do Imobiliária Aberta (#57)", () => {
  const engine = createPublicEngine({ themeDir: null });
  const site = {
    ...presentation.site,
    tagline: "Ofertas das imobiliárias do Vale Fictício",
    operator: {
      name: "Associação Fictícia do Vale",
      email: "contato@vitrine.example.com",
      whatsappUrl: "https://wa.me/5511900000000",
      url: "https://associacao.example.com",
    },
    footer: {
      text: "Vitrine mantida pela associação.",
      links: [{ label: "Sobre", url: "/sobre" }],
    },
    legal: {
      privacyUrl: "/privacidade",
      termsUrl: "https://associacao.example.com/termos",
      adhesionTermsUrl: "/termo-de-adesao",
    },
    madeWithBadge: true,
  };
  const render = (overrides: Partial<typeof homeContext> & { connectUrl?: string | null } = {}) =>
    engine.renderFile("home", buildHomeView({ ...homeContext, site, ...overrides }));

  it("cabeçalho: faixa com o tagline, menu com item ativo e o link de anúncio", async () => {
    const html = await render({ connectUrl: "/conectar" });
    expect(html).toContain(
      '<div class="site-strip">\n    <div class="container"><p>Ofertas das imobiliárias do Vale Fictício</p></div>',
    );
    expect(html).toContain('<a href="/" aria-current="page">Início</a>');
    expect(html).toContain('<a href="/busca">Buscar imóveis</a>');
    expect(html).toContain('<a class="button" href="/conectar">Anuncie seu imóvel</a>');

    const search = await render({ currentPath: "/busca" });
    expect(search).toContain('<a href="/busca" aria-current="page">Buscar imóveis</a>');
    expect(search).toContain('<a href="/">Início</a>');
    expect(search).not.toContain("Anuncie seu imóvel");
  });

  it("cabeçalho sem tagline não mostra a faixa", async () => {
    const html = await render({ site: { ...site, tagline: null } });
    expect(html).not.toContain("site-strip");
  });

  it("rodapé: links agrupados em operador, corretores e legal, e o selo", async () => {
    const html = await render({ connectUrl: "/conectar" });
    const footer = html.slice(html.indexOf('<footer class="site-footer">'));
    const operator = footer.indexOf('id="rodape-operador">Associação Fictícia do Vale</h2>');
    const brokers = footer.indexOf('id="rodape-corretores">Para corretores</h2>');
    const legal = footer.indexOf('id="rodape-legal">Legal</h2>');
    expect(operator).toBeGreaterThan(-1);
    expect(brokers).toBeGreaterThan(operator);
    expect(legal).toBeGreaterThan(brokers);
    const between = (from: number, to: number) => footer.slice(from, to);
    expect(between(operator, brokers)).toContain("Vitrine mantida pela associação.");
    expect(between(operator, brokers)).toContain('href="mailto:contato@vitrine.example.com"');
    expect(between(operator, brokers)).toContain('<a href="/sobre">Sobre</a>');
    expect(between(brokers, legal)).toContain(
      '<a href="/conectar">Conecte o site da sua imobiliária</a>',
    );
    expect(between(brokers, legal)).toContain('<a href="/termo-de-adesao">Termo de adesão</a>');
    expect(footer.slice(legal)).toContain('<a href="/privacidade">Política de privacidade</a>');
    expect(footer).toContain('<span class="badge">Feita com Imobiliária Aberta</span>');
    expect(footer).toContain("não é um site oficial do projeto");
  });

  it("rodapé sem corretores, sem legal e sem selo não mostra os grupos vazios", async () => {
    const html = await render({
      site: {
        ...site,
        operator: { name: null, email: null, whatsappUrl: null, url: null },
        footer: { text: null, links: [] },
        legal: { privacyUrl: null, termsUrl: null, adhesionTermsUrl: null },
        madeWithBadge: false,
      },
    });
    expect(html).toContain(`id="rodape-operador">${presentation.site.name}</h2>`);
    expect(html).not.toContain("<address>");
    expect(html).not.toContain("rodape-corretores");
    expect(html).not.toContain("rodape-legal");
    expect(html).not.toContain("Feita com Imobiliária Aberta");
  });

  it("início: destaque com o formulário de busca e municípios em cartões", async () => {
    const data = buildHomeView({
      ...homeContext,
      site,
      cities: [
        { code: 3509502, name: "Campinas", state: "SP", slug: "campinas", offerCount: 1 },
        { code: 3550308, name: "São Paulo", state: "SP", slug: "sao-paulo", offerCount: 12 },
      ],
    });
    expect(data.home.cities[0]).toEqual({
      code: 3509502,
      name: "Campinas",
      state: "SP",
      url: "/sp/campinas",
      offerCount: 1,
    });
    const html = await engine.renderFile("home", data);
    expect(html).toContain('<section class="home-hero" aria-labelledby="inicio-titulo">');
    expect(html).toContain(
      '<form class="search-form home-search card" action="/busca" method="get" role="search">',
    );
    for (const [value, label] of [
      ["", "Todos"],
      ["venda", "Comprar"],
      ["aluguel", "Alugar"],
    ]) {
      expect(html).toMatch(
        new RegExp(
          `<input id="([a-z-]+)" type="radio" name="finalidade" value="${value}"[^>]*>\\s*<label for="\\1">${label}</label>`,
        ),
      );
    }
    expect(html).toContain('<select id="inicio-tipo" name="tipo">');
    expect(html).toContain('<option value="apartamentos">Apartamentos</option>');
    expect(html).toContain('<option value="3550308">São Paulo - SP</option>');
    expect(html).toContain('<label for="inicio-preco-max">Preço até (R$)</label>');
    expect(html).toContain('name="preco_max"');
    expect(html).toContain('<a class="card city-card" href="/sp/campinas">');
    expect(html).toContain('<span class="city-card-count">1 imóvel</span>');
    expect(html).toContain('<span class="city-card-count">12 imóveis</span>');
    expect(html).not.toContain("home-hero-image");
    expect(html).not.toMatch(/<script|style="|\son\w+="/);
  });

  it("início sem municípios não mostra o filtro de município", async () => {
    const html = await render();
    expect(html).not.toContain('name="municipio"');
    expect(html).toContain("Ainda não há ofertas publicadas.");
  });
});
