/** Landing page (site/): contraste, CSP, nada de terceiros e textos que precisam acompanhar o repositório. */
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AA_NON_TEXT, AA_TEXT, contrastRatio } from "../src/theme/contrast.js";

const read = (file: string) => readFileSync(file, "utf8");
const html = read("site/index.html");
const text = html.replace(/\s+/g, " ");
const tokens = new Map(
  [...read("site/tokens.css").matchAll(/--site-([\w-]+):\s*([^;]+);/g)].map(
    ([, name = "", value = ""]) => [name, value.trim()],
  ),
);

function color(name: string): string {
  const value = tokens.get(name) ?? "";
  const alias = /^var\(--site-([\w-]+)\)$/.exec(value)?.[1];
  if (alias) return color(alias);
  expect(value, `--site-${name}`).toMatch(/^#[0-9a-f]{6}$/);
  return value;
}

// Pares usados na página. Os títulos com degradê são texto grande: 3:1.
const PAIRS: [foreground: string, background: string, minimum: number][] = [
  ["text", "bg", AA_TEXT],
  ["text", "surface", AA_TEXT],
  ["text", "surface-alt", AA_TEXT],
  ["text-soft", "bg", AA_TEXT],
  ["text-soft", "surface", AA_TEXT],
  ["text-faint", "bg", AA_TEXT],
  ["text-faint", "surface", AA_TEXT],
  ["brand", "bg", AA_TEXT],
  ["brand", "surface", AA_TEXT],
  ["link", "bg", AA_TEXT],
  ["link", "surface", AA_TEXT],
  ["link", "brand-soft", AA_TEXT],
  ["link-hover", "bg", AA_TEXT],
  ["link-hover", "surface", AA_TEXT],
  ["support", "support-soft", AA_TEXT],
  ["button-text", "button-from", AA_TEXT],
  ["button-text", "button-to", AA_TEXT],
  ["button-text", "button-hover", AA_TEXT],
  ["button-text", "brand-strong", AA_TEXT],
  ["button-text", "brand-deep", AA_TEXT],
  ["brand-soft", "brand-strong", AA_TEXT],
  ["brand-soft", "brand-deep", AA_TEXT],
  ["band-title", "band", AA_TEXT],
  ["band-title", "band-alt", AA_TEXT],
  ["band-text", "band", AA_TEXT],
  ["band-text", "band-alt", AA_TEXT],
  ["band-accent", "band", AA_TEXT],
  ["band-accent", "band-alt", AA_NON_TEXT],
  ["brand-strong", "bg", AA_NON_TEXT],
  ["brand-bright", "bg", AA_NON_TEXT],
  ["support", "bg", AA_NON_TEXT],
  ["support", "surface", AA_NON_TEXT],
  ["focus", "bg", AA_NON_TEXT],
  ["focus", "surface", AA_NON_TEXT],
  ["focus-on-dark", "band", AA_NON_TEXT],
];

describe("landing page (site/)", () => {
  it.each(PAIRS)("%s sobre %s passa no AA", (foreground, background, minimum) => {
    expect(contrastRatio(color(foreground), color(background))).toBeGreaterThanOrEqual(minimum);
  });

  it("as folhas de estilo só usam as cores dos tokens", () => {
    for (const file of ["site/landing.css", "site/vitrine.css"]) {
      expect(read(file), file).not.toMatch(/:[^;{]*(#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\()/i);
    }
  });

  it("não tem JavaScript nem estilo na página, e a CSP só libera o próprio site", () => {
    expect(html).not.toMatch(/<script|<style|<iframe|<form|\sstyle=|\son\w+=|javascript:/i);
    expect(text).toContain(
      "default-src 'none'; style-src 'self'; img-src 'self'; font-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'",
    );
  });

  it("não carrega nada de outro domínio", () => {
    expect(html).not.toMatch(/\ssrc(?:set)?="(?:[a-z]+:)?\/\//i);
    for (const [tag] of html.matchAll(/<link\b[^>]*>/g)) {
      if (!tag.includes('rel="canonical"')) expect(tag).not.toMatch(/href="(?:[a-z]+:)?\/\//i);
    }
    for (const file of readdirSync("site").filter((name) => name.endsWith(".css"))) {
      expect(read(`site/${file}`), file).not.toMatch(/@import|url\(["']?(?:[a-z]+:|\/)/i);
    }
  });

  it("tem título, descrição e imagem de compartilhamento de 1200 × 630", () => {
    const address = "https://angelojrp.github.io/vitrine-imobiliaria-aberta/";
    expect(html).toMatch(/<title>[^<]+<\/title>/);
    for (const name of ['name="description"', 'property="og:title"', 'property="og:description"']) {
      expect(html).toMatch(new RegExp(`<meta ${name} content="[^"]{20,}" />`));
    }
    expect(html).toContain(`<meta property="og:url" content="${address}" />`);
    expect(html).toContain(`<meta property="og:image" content="${address}og-image.png" />`);
    const png = readFileSync("site/og-image.png");
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1200, 630]);
  });

  it("toda imagem tem texto alternativo e medidas, e a página avisa que os dados são fictícios", () => {
    const images = [...html.matchAll(/<img\b[^>]*>/g)].map(([tag]) => tag);
    expect(images.length).toBeGreaterThan(0);
    for (const tag of images) {
      expect(tag).toMatch(/\salt="/);
      expect(tag).toMatch(/\swidth="\d+" height="\d+"/);
    }
    expect(text).toContain("são fictícios, e as imagens dos imóveis foram geradas por IA");
  });

  it("mostra o comando de demonstração do README e as mesmas capturas", () => {
    const command = /<code>(docker run [^<]+)<\/code>/.exec(html)?.[1] ?? "ausente";
    expect(read("README.md")).toContain(`\n${command}\n`);
    expect(read("docs/avaliacao.md")).toContain(`\n${command}\n`);
    for (const name of ["busca", "oferta", "painel"]) {
      const same = readFileSync(`site/img/${name}.webp`).equals(
        readFileSync(`docs/imagens/${name}.webp`),
      );
      expect(same, name).toBe(true);
    }
  });

  it("fica fora da imagem Docker", () => {
    expect(read(".dockerignore")).toMatch(/^site$/m);
  });
});
