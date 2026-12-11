import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isCompatibleApi, parseApiVersion, THEME_API_VERSION } from "../src/theme/api.js";
import { AA_NON_TEXT, AA_TEXT, contrastRatio } from "../src/theme/contrast.js";
import { area, money, pluralize } from "../src/theme/filters.js";
import {
  DEFAULT_COLORS,
  DEFAULT_SITE_NAME,
  defaultIdentity,
  loadTheme,
  safeThemeUrl,
  whatsappUrl,
} from "../src/theme/identity.js";
import { buildPresentation, generateThemeCss } from "../src/theme/presentation.js";
import { isSafeRelativePath, StaticDir } from "../src/theme/static-files.js";

describe("versão da API do tema", () => {
  it("compatível com o mesmo MAJOR e MINOR menor ou igual", () => {
    expect(THEME_API_VERSION).toBe("1.4");
    expect(isCompatibleApi("1.0")).toBe(true);
    expect(isCompatibleApi("1.0", "1.3")).toBe(true);
    expect(isCompatibleApi("1.4", "1.3")).toBe(false);
    expect(isCompatibleApi("2.0", "1.3")).toBe(false);
    expect(isCompatibleApi("0.9", "1.0")).toBe(false);
    expect(isCompatibleApi("1", "1.0")).toBe(false);
    expect(parseApiVersion("01.0")).toBeNull();
  });
});

describe("contraste do tema padrão", () => {
  it("atende ao WCAG AA", () => {
    const c = DEFAULT_COLORS;
    expect(contrastRatio(c.text, c.background)).toBeGreaterThanOrEqual(AA_TEXT);
    expect(contrastRatio(c.primary, c.background)).toBeGreaterThanOrEqual(AA_TEXT);
    expect(contrastRatio(c.primaryContrast, c.primary)).toBeGreaterThanOrEqual(AA_TEXT);
    expect(contrastRatio(c.accent, c.background)).toBeGreaterThanOrEqual(AA_NON_TEXT);
  });

  it("calcula a razão pela fórmula do WCAG", () => {
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrastRatio("#777777", "#777777")).toBeCloseTo(1, 5);
  });

  it("o CSS base usa as mesmas cores do padrão", async () => {
    const { readFileSync } = await import("node:fs");
    const css = readFileSync(new URL("../assets/base.css", import.meta.url), "utf8");
    for (const color of Object.values(DEFAULT_COLORS)) expect(css).toContain(color);
  });
});

describe("URLs e contatos do theme.json", () => {
  it("aceita só https: ou caminho relativo", () => {
    expect(safeThemeUrl("https://vitrine.example.com/termos")).toBe(
      "https://vitrine.example.com/termos",
    );
    expect(safeThemeUrl("/privacidade")).toBe("/privacidade");
    for (const bad of [
      "javascript:alert(1)",
      "data:text/html,x",
      "http://vitrine.example.com",
      "//outro.example.com",
      "/a\\b",
      "https://user:pw@vitrine.example.com",
      "privacidade",
      "https://vitrine.example.com/ x",
    ]) {
      expect(safeThemeUrl(bad)).toBeNull();
    }
  });

  it("monta o link do WhatsApp só com dígitos", () => {
    expect(whatsappUrl("+55 (11) 90000-0000")).toBe("https://wa.me/5511900000000");
    expect(whatsappUrl("1234")).toBeNull();
  });
});

describe("filtros Liquid", () => {
  it("formata dinheiro, área e plural", () => {
    expect(money(123456)).toBe("R$ 1.234,56");
    expect(money("x")).toBe("");
    expect(area(72)).toBe("72,0 m²");
    expect(area(null)).toBe("");
    expect(pluralize(1, "quarto", "quartos")).toBe("1 quarto");
    expect(pluralize(3, "quarto", "quartos")).toBe("3 quartos");
    expect(pluralize(undefined, "quarto", "quartos")).toBe("");
  });
});

describe("StaticDir", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "vitrine-static-"));
    mkdirSync(path.join(dir, "static", "img"), { recursive: true });
    writeFileSync(path.join(dir, "static", "img", "logo.svg"), "<svg/>");
    writeFileSync(path.join(dir, "static", "script.js"), "alert(1)");
    writeFileSync(path.join(dir, "static", ".oculto.css"), "x");
    writeFileSync(path.join(dir, "fora.css"), "x");
    symlinkSync(path.join(dir, "fora.css"), path.join(dir, "static", "link.css"));
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("resolve só arquivos permitidos dentro do diretório", () => {
    const s = new StaticDir(path.join(dir, "static"));
    expect(s.available).toBe(true);
    expect(s.resolve("img/logo.svg")).toBe(path.join(dir, "static", "img", "logo.svg"));
    expect(s.resolve("script.js")).toBeNull();
    expect(s.resolve(".oculto.css")).toBeNull();
    expect(s.resolve("../fora.css")).toBeNull();
    expect(s.resolve("link.css")).toBeNull();
    expect(s.resolve("img")).toBeNull();
    expect(s.resolve("nao-existe.png")).toBeNull();
    expect(s.url("/tema/", "img/logo.svg")).toMatch(/^\/tema\/img\/logo\.svg\?v=[0-9a-f]{12}$/);
    expect(s.url("/tema/", "script.js")).toBeNull();
  });

  it("recusa caminhos absolutos, vazios e com barra invertida", () => {
    expect(isSafeRelativePath("/etc/passwd")).toBe(false);
    expect(isSafeRelativePath("")).toBe(false);
    expect(isSafeRelativePath("a\\b.css")).toBe(false);
    expect(isSafeRelativePath("a//b.css")).toBe(false);
    expect(new StaticDir(path.join(dir, "nao-existe")).available).toBe(false);
    expect(new StaticDir(null).resolve("a.css")).toBeNull();
  });
});

describe("loadTheme", () => {
  let themeDir: string;

  const writeTheme = (content: unknown) =>
    writeFileSync(
      path.join(themeDir, "theme.json"),
      typeof content === "string" ? content : JSON.stringify(content),
    );

  beforeEach(() => {
    themeDir = mkdtempSync(path.join(tmpdir(), "vitrine-tema-"));
    mkdirSync(path.join(themeDir, "static"));
    writeFileSync(path.join(themeDir, "static", "logo.png"), "png");
    writeFileSync(path.join(themeDir, "static", "favicon.ico"), "ico");
    writeFileSync(path.join(themeDir, "static", "tema.css"), "body{}");
  });

  afterEach(() => rmSync(themeDir, { recursive: true, force: true }));

  it("sem THEME_DIR usa a identidade padrão sem avisos", () => {
    const theme = loadTheme(null);
    expect(theme.identity).toEqual(defaultIdentity());
    expect(theme.identity.name).toBe(DEFAULT_SITE_NAME);
    expect(theme.templatesEnabled).toBe(false);
    expect(theme.warnings).toEqual([]);
  });

  it("sem theme.json ignora os templates do tema", () => {
    const theme = loadTheme(themeDir);
    expect(theme.templatesEnabled).toBe(false);
    expect(theme.warnings[0]).toContain("theme.json não encontrado");
  });

  it("JSON inválido ou que não é objeto vale o padrão", () => {
    writeTheme("{ nome");
    expect(loadTheme(themeDir).warnings[0]).toContain("JSON inválido");
    writeTheme([1, 2]);
    expect(loadTheme(themeDir).warnings[0]).toContain("deve ser um objeto");
  });

  it("aplica um theme.json completo", () => {
    writeTheme({
      themeApi: "1.0",
      name: "Imóveis do Vale",
      tagline: "Ofertas das imobiliárias do Vale Fictício",
      colors: { primary: "#0F5132", primaryContrast: "#FFFFFF" },
      logo: "logo.png",
      favicon: "favicon.ico",
      stylesheet: "tema.css",
      home: {
        title: "Encontre seu imóvel",
        intro: "Casas e apartamentos da região.",
        recentLimit: 8,
      },
      footer: {
        text: "Vitrine mantida pela Associação Fictícia.",
        links: [{ label: "Sobre", url: "/sobre" }],
      },
      operator: {
        name: "Associação Fictícia",
        email: "contato@vitrine.example.com",
        whatsapp: "+55 11 90000-0000",
        url: "https://associacao.example.com",
      },
      legal: {
        privacyUrl: "/privacidade",
        termsUrl: "https://vitrine.example.com/termos",
        adhesionTermsVersion: "2026-12-10",
      },
      madeWithBadge: false,
    });
    mkdirSync(path.join(themeDir, "templates", "legal"), { recursive: true });
    for (const page of ["privacy", "adhesion-terms"]) {
      writeFileSync(path.join(themeDir, "templates", "legal", `${page}.liquid`), "<p>texto</p>");
    }
    const theme = loadTheme(themeDir);
    expect(theme.warnings).toEqual([]);
    expect(theme.legalPages).toEqual({ privacy: true, adhesionTerms: true });
    expect(theme.templatesEnabled).toBe(true);
    expect(theme.identity).toEqual({
      name: "Imóveis do Vale",
      tagline: "Ofertas das imobiliárias do Vale Fictício",
      colors: { ...DEFAULT_COLORS, primary: "#0f5132", primaryContrast: "#ffffff" },
      logo: "logo.png",
      favicon: "favicon.ico",
      stylesheet: "tema.css",
      home: {
        title: "Encontre seu imóvel",
        intro: "Casas e apartamentos da região.",
        recentLimit: 8,
      },
      footer: {
        text: "Vitrine mantida pela Associação Fictícia.",
        links: [{ label: "Sobre", url: "/sobre" }],
      },
      operator: {
        name: "Associação Fictícia",
        email: "contato@vitrine.example.com",
        whatsappUrl: "https://wa.me/5511900000000",
        url: "https://associacao.example.com/",
      },
      legal: {
        privacyUrl: "/privacidade",
        termsUrl: "https://vitrine.example.com/termos",
        // Sem URL no theme.json, a página do tema vale como a URL do termo.
        adhesionTermsUrl: "/termo-de-adesao",
        adhesionTermsVersion: "2026-12-10",
      },
      madeWithBadge: false,
    });
    const site = buildPresentation(theme).site;
    expect(site.logoUrl).toMatch(/^\/tema\/logo\.png\?v=/);
    expect(site.faviconUrl).toMatch(/^\/tema\/favicon\.ico\?v=/);
    expect(site.stylesheetUrls).toHaveLength(3);
    expect(site.stylesheetUrls[0]).toMatch(/^\/assets\/base\.css\?v=/);
    expect(site.stylesheetUrls[1]).toMatch(/^\/tema\.css\?v=/);
    expect(site.stylesheetUrls[2]).toMatch(/^\/tema\/tema\.css\?v=/);
  });

  it("avisa quando a página legal ou a versão do termo faltam", () => {
    writeTheme({
      themeApi: "1.1",
      legal: { privacyUrl: "/privacidade", adhesionTermsUrl: "https://vitrine.example.com/termo" },
    });
    const theme = loadTheme(themeDir);
    expect(theme.identity.legal.privacyUrl).toBe("/privacidade");
    expect(theme.warnings).toEqual([
      "theme.json: legal.privacyUrl aponta para /privacidade, mas o tema não tem templates/legal/privacy.liquid (a página responde 404)",
      "theme.json: informe legal.adhesionTermsVersion, a versão do termo de adesão",
    ]);
    writeTheme({ themeApi: "1.1", legal: { adhesionTermsVersion: "versão com espaço" } });
    expect(loadTheme(themeDir).warnings).toContain("theme.json: campo legal inválido, ignorado");
  });

  it("home.recentLimit aceita de 0 a 24 e vale 6 sem ele (1.4)", () => {
    writeTheme({ themeApi: "1.4", home: { title: "Início" } });
    expect(loadTheme(themeDir).identity.home.recentLimit).toBe(6);
    writeTheme({ themeApi: "1.4", home: { recentLimit: 0 } });
    expect(loadTheme(themeDir).identity.home.recentLimit).toBe(0);
    for (const recentLimit of [25, -1, 2.5, "6"]) {
      writeTheme({ themeApi: "1.4", home: { title: "Início", recentLimit } });
      const theme = loadTheme(themeDir);
      expect(theme.warnings).toContain("theme.json: campo home inválido, ignorado");
      expect(theme.identity.home.recentLimit).toBe(6);
    }
  });

  it("ignora campos inválidos com aviso e mantém os válidos", () => {
    writeTheme({
      themeApi: "1.0",
      name: "x".repeat(61),
      tagline: "Chamada válida",
      colors: { primary: "red", accent: "#123456", sombra: "#000000" },
      logo: "logo.gif",
      favicon: "nao-existe.ico",
      stylesheet: "../fora.css",
      footer: { links: [{ label: "Mal", url: "javascript:alert(1)" }] },
      operator: { whatsapp: "+1 (000) 0000-0000-0000", url: "http://inseguro.example.com" },
      legal: { privacyUrl: "data:text/html,x" },
      madeWithBadge: "sim",
      extra: true,
    });
    const theme = loadTheme(themeDir);
    const { identity, warnings } = theme;
    expect(identity.name).toBe(DEFAULT_SITE_NAME);
    expect(identity.tagline).toBe("Chamada válida");
    expect(identity.colors.primary).toBe(DEFAULT_COLORS.primary);
    expect(identity.colors.accent).toBe("#123456");
    expect(identity.logo).toBeNull();
    expect(identity.favicon).toBeNull();
    expect(identity.stylesheet).toBeNull();
    expect(identity.footer.links).toEqual([]);
    expect(identity.operator.whatsappUrl).toBeNull();
    expect(identity.operator.url).toBeNull();
    expect(identity.legal.privacyUrl).toBeNull();
    expect(identity.madeWithBadge).toBe(true);
    const text = warnings.join("\n");
    for (const expected of [
      "campo name inválido",
      "colors.primary precisa ser #rrggbb",
      "cor desconhecida colors.sombra",
      "logo aceita só png, webp, svg",
      "favicon não encontrado",
      "stylesheet não encontrado",
      "footer.links[0].url precisa ser https:",
      "operator.whatsapp precisa ter de 8 a 15 dígitos",
      "operator.url precisa ser https:",
      "legal.privacyUrl precisa ser https:",
      "campo madeWithBadge inválido",
      "campo desconhecido extra",
    ]) {
      expect(text).toContain(expected);
    }
    // Sem o favicon do tema, vale o embutido.
    expect(buildPresentation(theme).site.faviconUrl).toMatch(/^\/assets\/favicon\.svg\?v=/);
  });

  it("tema incompatível mantém a identidade e ignora os templates", () => {
    writeTheme({ themeApi: "2.0", name: "Imóveis do Vale" });
    const theme = loadTheme(themeDir);
    expect(theme.templatesEnabled).toBe(false);
    expect(theme.identity.name).toBe("Imóveis do Vale");
    expect(theme.warnings[0]).toContain("tema incompatível: themeApi 2.0");
  });

  it("themeApi ausente ignora os templates", () => {
    writeTheme({ name: "Imóveis do Vale" });
    const theme = loadTheme(themeDir);
    expect(theme.templatesEnabled).toBe(false);
    expect(theme.warnings[0]).toContain("themeApi ausente ou inválida");
  });

  it("avisa quando as cores reprovam o contraste AA", () => {
    writeTheme({ themeApi: "1.0", colors: { text: "#cccccc", accent: "#eeeeee" } });
    const text = loadTheme(themeDir).warnings.join("\n");
    expect(text).toContain("colors.text sobre colors.background (texto)");
    expect(text).toContain("colors.accent sobre colors.background (indicador de foco)");
  });

  it("avisa quando uma derivada do tema padrão reprova, mesmo com as cinco cores aprovadas", () => {
    // #666666 sobre branco passa (5,7:1), mas o texto secundário (72% do texto) fica abaixo de 4,5:1.
    writeTheme({ themeApi: "1.4", colors: { text: "#666666", background: "#ffffff" } });
    const warnings = loadTheme(themeDir).warnings;
    expect(warnings.join("\n")).not.toContain("colors.text sobre colors.background");
    expect(warnings).toContainEqual(
      expect.stringContaining("--color-text-muted sobre --color-background (texto secundário)"),
    );
  });

  it("gera /tema.css com as cores como variáveis", () => {
    expect(generateThemeCss(DEFAULT_COLORS)).toContain("--color-primary: #1f5f8b;");
  });
});

describe("tema de exemplo da documentação", () => {
  it("carrega sem avisos", () => {
    const dir = new URL("../docs/exemplos/tema", import.meta.url).pathname;
    const theme = loadTheme(dir);
    expect(theme.warnings).toEqual([]);
    expect(theme.templatesEnabled).toBe(true);
    expect(theme.identity.logo).toBe("logo.svg");
    expect(theme.identity.stylesheet).toBe("tema.css");
    // O termo de adesão vem do template do tema, servido em /termo-de-adesao.
    expect(theme.legalPages).toEqual({ privacy: false, adhesionTerms: true });
    expect(theme.identity.legal.adhesionTermsUrl).toBe("/termo-de-adesao");
    expect(theme.identity.legal.adhesionTermsVersion).toBe("2026-12-10");
  });
});
