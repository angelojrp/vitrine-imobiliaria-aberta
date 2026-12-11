import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AA_NON_TEXT, AA_TEXT, contrastRatio } from "../src/theme/contrast.js";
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

const THEME_VARIABLES: Record<keyof ThemeColors, string> = {
  primary: "color-primary",
  primaryContrast: "color-primary-contrast",
  accent: "color-accent",
  background: "color-background",
  text: "color-text",
};

function hexToRgb(hex: string): [number, number, number] {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

function rgbToHex(rgb: number[]): string {
  return `#${rgb.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;
}

/** Resolve um token para #rrggbb, com as cinco cores da paleta no lugar das do :root. */
function resolve(name: string, palette: ThemeColors, seen: string[] = []): string {
  if (seen.includes(name)) throw new Error(`ciclo em --${name}`);
  const key = (Object.keys(THEME_VARIABLES) as (keyof ThemeColors)[]).find(
    (k) => THEME_VARIABLES[k] === name,
  );
  if (key) return palette[key];
  const value = declarations.get(name);
  if (!value) throw new Error(`token --${name} ausente`);
  return evaluate(value, palette, [...seen, name]);
}

function evaluate(value: string, palette: ThemeColors, seen: string[]): string {
  if (/^#[0-9a-f]{6}$/i.test(value)) return value.toLowerCase();
  const variable = value.match(/^var\(--([a-z0-9-]+)\)$/);
  if (variable) return resolve(variable[1] as string, palette, seen);
  const mix = value.match(/^color-mix\(in srgb, (.+?) (\d+)%, (.+)\)$/);
  if (!mix) throw new Error(`valor não suportado: ${value}`);
  const a = hexToRgb(evaluate(mix[1] as string, palette, seen));
  const b = hexToRgb(evaluate(mix[3] as string, palette, seen));
  const p = Number(mix[2]) / 100;
  return rgbToHex(a.map((v, i) => v * p + (b[i] as number) * (1 - p)));
}

/** Pares de texto (4,5:1): primeiro plano, fundo e onde aparecem. */
const TEXT_PAIRS: [string, string, string][] = [
  ["color-text", "color-background", "texto"],
  ["color-text", "color-surface", "texto em cartão"],
  ["color-text-muted", "color-background", "texto secundário"],
  ["color-text-muted", "color-surface", "texto secundário em cartão"],
  ["color-primary", "color-background", "links"],
  ["color-primary", "color-surface", "links em cartão e botão secundário"],
  ["color-primary", "color-primary-soft", "item ativo do menu e chip"],
  ["color-primary-contrast", "color-primary", "botão primário e faixa do topo"],
  ["color-ok-text", "color-ok-bg", "selo de ok"],
  ["color-warning-text", "color-warning-bg", "selo de aviso"],
  ["color-text", "color-warning-bg", "aviso de erro"],
  ["color-text", "color-ok-bg", "aviso de sucesso"],
  ["color-footer-text", "color-footer-bg", "rodapé"],
  ["color-footer-muted", "color-footer-bg", "texto secundário do rodapé"],
];

/** Pares de componente (3:1): foco e bordas de controle. */
const NON_TEXT_PAIRS: [string, string, string][] = [
  ["color-accent", "color-background", "foco"],
  ["color-accent", "color-surface", "foco em cartão"],
  ["color-control-border", "color-surface", "borda dos campos"],
  ["color-control-border", "color-background", "borda dos campos no fundo"],
  ["color-footer-text", "color-footer-bg", "foco no rodapé"],
];

function failures(palette: ThemeColors): string[] {
  const out: string[] = [];
  for (const [pairs, minimum] of [
    [TEXT_PAIRS, AA_TEXT],
    [NON_TEXT_PAIRS, AA_NON_TEXT],
  ] as const) {
    for (const [fg, bg, use] of pairs) {
      const ratio = contrastRatio(resolve(fg, palette), resolve(bg, palette));
      if (ratio < minimum) out.push(`${use}: --${fg} em --${bg} = ${ratio.toFixed(2)}:1`);
    }
  }
  return out;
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
