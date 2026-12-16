import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { contrastFailures, DERIVED_COLORS, THEME_COLOR_VARIABLES } from "../src/theme/derived.js";
import { DEFAULT_COLORS, type ThemeColors } from "../src/theme/identity.js";
import { generateThemeCss } from "../src/theme/presentation.js";

/**
 * assets/base.css do tema padrão (#57): as cinco cores do theme.json e as derivadas por
 * color-mix(). O teste avalia as derivadas como o navegador (mistura em sRGB) para
 * conferir o contraste AA com a paleta padrão e com outras paletas aprovadas.
 */
const css = readFileSync(new URL("../assets/base.css", import.meta.url), "utf8");
const rootBlock = css.match(/:root\s*{([^}]*)}/)?.[1] ?? "";

/** Declarações `--nome: valor;` do :root do base.css. */
const declarations = new Map<string, string>(
  [...rootBlock.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g)].map((m) => [
    m[1] as string,
    (m[2] as string).replace(/\s+/g, " ").trim(),
  ]),
);

const THEME_VARIABLES = THEME_COLOR_VARIABLES;

/** Pares que reprovam o AA com a paleta, avaliando as fórmulas declaradas no base.css. */
function failures(palette: ThemeColors): string[] {
  const derived = Object.fromEntries(
    Object.keys(DERIVED_COLORS).map((name) => [name, declarations.get(name) ?? ""]),
  );
  return contrastFailures(palette, derived).map(
    (f) => `${f.use}: --${f.foreground} em --${f.background} = ${f.ratio.toFixed(2)}:1`,
  );
}

describe("base.css: identidade do tema padrão", () => {
  it("usa Figtree servida pelo próprio tema, com system-ui de reserva", () => {
    expect(css).toMatch(/@font-face\s*{[^}]*font-family: "Figtree"/);
    expect(css).toContain('src: url("fonts/figtree.woff2") format("woff2")');
    expect(existsSync(new URL("../assets/fonts/figtree.woff2", import.meta.url))).toBe(true);
    expect(declarations.get("font-body")).toMatch(/^"Figtree", system-ui/);
    expect(css).not.toContain("@import");
    expect(css).not.toMatch(/url\(\s*["']?(https?:)?\/\//);
  });

  it("cantos retos, borda de 1 px, sem sombra e foco de 3 px no destaque", () => {
    expect(declarations.get("radius")).toBe("0");
    expect(declarations.get("border")).toBe("1px solid var(--color-border)");
    expect(declarations.get("shadow")).toBe("none");
    expect(declarations.get("focus-ring")).toBe("3px solid var(--color-accent)");
    expect(css).toMatch(/:focus-visible\s*{\s*outline: var\(--focus-ring\);/);
  });

  it("os padrões do base.css são os mesmos do theme.json padrão", () => {
    for (const [key, name] of Object.entries(THEME_VARIABLES)) {
      expect(declarations.get(name), name).toBe(DEFAULT_COLORS[key as keyof ThemeColors]);
    }
    expect(DEFAULT_COLORS).toEqual({
      primary: "#1f5f8b",
      primaryContrast: "#ffffff",
      accent: "#a15c07",
      background: "#f7f5f1",
      text: "#1c1a17",
    });
  });

  it("/tema.css sobrescreve só as cinco cores; as derivadas vêm delas", () => {
    const themeCss = generateThemeCss(DEFAULT_COLORS);
    for (const name of Object.values(THEME_VARIABLES)) expect(themeCss).toContain(`--${name}:`);
    for (const name of [
      "color-surface",
      "color-border",
      "color-text-muted",
      "color-primary-soft",
    ]) {
      expect(declarations.get(name), name).toMatch(/^color-mix\(in srgb, /);
      expect(themeCss).not.toContain(`--${name}:`);
    }
  });

  it("o :root declara as mesmas derivadas que o aviso de contraste confere (src/theme/derived.ts)", () => {
    for (const [name, value] of Object.entries(DERIVED_COLORS)) {
      expect(declarations.get(name), name).toBe(value);
    }
    const declared = [...declarations.entries()]
      .filter(([name, value]) => name.startsWith("color-") && /color-mix|var\(/.test(value))
      .map(([name]) => name);
    expect(declared.sort()).toEqual(Object.keys(DERIVED_COLORS).sort());
  });

  it("as derivadas passam no contraste AA com a paleta padrão", () => {
    expect(failures({ ...DEFAULT_COLORS })).toEqual([]);
  });

  it("as derivadas continuam AA com outras paletas que passam no aviso do log", () => {
    const palettes: ThemeColors[] = [
      // Exemplo de docs/exemplos/tema/theme.json.
      {
        primary: "#0f5132",
        primaryContrast: "#ffffff",
        accent: "#9a3412",
        background: "#fbfaf7",
        text: "#1c1917",
      },
      {
        primary: "#7a1f3d",
        primaryContrast: "#ffffff",
        accent: "#8a5a00",
        background: "#ffffff",
        text: "#111827",
      },
      {
        primary: "#1d4ed8",
        primaryContrast: "#ffffff",
        accent: "#b45309",
        background: "#ffffff",
        text: "#1f2937",
      },
    ];
    for (const palette of palettes) expect(failures(palette), palette.primary).toEqual([]);
  });

  it("as paletas prontas do docs/tema.md passam em todos os pares, derivadas incluídas", () => {
    const guide = readFileSync(new URL("../docs/tema.md", import.meta.url), "utf8");
    const rows = [
      ...guide.matchAll(
        /^\| ([^|]+) \| `(#[0-9a-f]{6})` \| `(#[0-9a-f]{6})` \| `(#[0-9a-f]{6})` \| `(#[0-9a-f]{6})` \| `(#[0-9a-f]{6})` \|/gm,
      ),
    ];
    expect(rows).toHaveLength(5);
    for (const row of rows) {
      const palette: ThemeColors = {
        primary: row[2] as string,
        primaryContrast: row[3] as string,
        accent: row[4] as string,
        background: row[5] as string,
        text: row[6] as string,
      };
      expect(failures(palette), (row[1] as string).trim()).toEqual([]);
    }
  });

  it("o link de anúncio ativo continua com texto claro sobre a primária", () => {
    const block = (selector: string) =>
      css.match(new RegExp(`${selector.replace(/[.[\]"=]/g, "\\$&")}\\s*{([^}]*)}`))?.[1] ?? "";
    const active = block('.site-nav .button,\n.site-nav .button[aria-current="page"]');
    expect(active).toContain("color: var(--color-primary-contrast);");
    expect(active).toContain("background: var(--color-primary);");
    const hover = block(".site-nav .button:hover");
    expect(hover).toContain("color: var(--color-primary-contrast);");
    expect(hover).toContain("background: color-mix(in srgb, var(--color-primary) 85%, #000000);");
  });

  it("o tema padrão não usa estilo de outra origem", () => {
    expect(css).not.toMatch(/https?:\/\//);
  });
});
