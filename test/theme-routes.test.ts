import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { buildApp } from "../src/app.js";
import { PUBLIC_CSP, STATIC_CSP } from "../src/security/headers.js";
import { loadTheme } from "../src/theme/identity.js";
import { buildPresentation } from "../src/theme/presentation.js";
import { buildHomeView } from "../src/views/home.js";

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
    const homeCatalog: Fields = new Map(Object.keys(catalog.home ?? {}).map((k) => [k, null]));
    expectMatches(shapeOf(data.home), homeCatalog, "home");
  });
});
