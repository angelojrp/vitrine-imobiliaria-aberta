/**
 * Cores derivadas do tema padrão (assets/base.css, #57): saem das cinco cores do
 * theme.json por color-mix(in srgb, …). As fórmulas ficam aqui para o aviso de contraste
 * do carregamento do tema conferir também as derivadas; test/theme-css.test.ts garante
 * que o :root do base.css declara exatamente estas fórmulas.
 */
import { AA_NON_TEXT, AA_TEXT, contrastRatio } from "./contrast.js";
import type { ThemeColors } from "./identity.js";

/** Variável CSS de cada uma das cinco cores do theme.json. */
export const THEME_COLOR_VARIABLES: Record<keyof ThemeColors, string> = {
  primary: "color-primary",
  primaryContrast: "color-primary-contrast",
  accent: "color-accent",
  background: "color-background",
  text: "color-text",
};

/** Derivadas do :root do base.css, com o valor exatamente como está declarado lá. */
export const DERIVED_COLORS: Record<string, string> = {
  "color-surface": "color-mix(in srgb, var(--color-background) 30%, #ffffff)",
  "color-border": "color-mix(in srgb, var(--color-text) 16%, var(--color-background))",
  "color-control-border": "color-mix(in srgb, var(--color-text) 62%, var(--color-background))",
  "color-text-muted": "color-mix(in srgb, var(--color-text) 72%, var(--color-background))",
  "color-primary-soft": "color-mix(in srgb, var(--color-primary) 12%, var(--color-background))",
  "color-ok-text": "color-mix(in srgb, #1e7b4a 70%, var(--color-text))",
  "color-ok-bg": "color-mix(in srgb, #1e7b4a 12%, var(--color-background))",
  "color-warning-text": "color-mix(in srgb, var(--color-accent) 60%, var(--color-text))",
  "color-warning-bg": "color-mix(in srgb, var(--color-accent) 14%, var(--color-background))",
  "color-footer-bg": "color-mix(in srgb, var(--color-text) 94%, #000000)",
  "color-footer-text": "var(--color-background)",
  "color-footer-muted": "color-mix(in srgb, var(--color-background) 78%, var(--color-text))",
};

/** Pares de texto (4,5:1): primeiro plano, fundo e onde aparecem. */
export const TEXT_PAIRS: readonly [string, string, string][] = [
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
export const NON_TEXT_PAIRS: readonly [string, string, string][] = [
  ["color-accent", "color-background", "foco"],
  ["color-accent", "color-surface", "foco em cartão"],
  ["color-control-border", "color-surface", "borda dos campos"],
  ["color-control-border", "color-background", "borda dos campos no fundo"],
  ["color-footer-text", "color-footer-bg", "foco no rodapé"],
];

function hexToRgb(hex: string): [number, number, number] {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

function rgbToHex(rgb: number[]): string {
  return `#${rgb.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;
}

/**
 * Resolve uma variável para #rrggbb como o navegador (mistura em sRGB), com as cinco
 * cores da paleta e as derivadas dadas (por padrão, DERIVED_COLORS).
 */
export function resolveColor(
  name: string,
  palette: ThemeColors,
  derived: Record<string, string> = DERIVED_COLORS,
  seen: string[] = [],
): string {
  if (seen.includes(name)) throw new Error(`ciclo em --${name}`);
  const key = (Object.keys(THEME_COLOR_VARIABLES) as (keyof ThemeColors)[]).find(
    (k) => THEME_COLOR_VARIABLES[k] === name,
  );
  if (key) return palette[key];
  const value = derived[name];
  if (!value) throw new Error(`token --${name} ausente`);
  return evaluate(value, palette, derived, [...seen, name]);
}

function evaluate(
  value: string,
  palette: ThemeColors,
  derived: Record<string, string>,
  seen: string[],
): string {
  if (/^#[0-9a-f]{6}$/i.test(value)) return value.toLowerCase();
  const variable = value.match(/^var\(--([a-z0-9-]+)\)$/);
  if (variable) return resolveColor(variable[1] as string, palette, derived, seen);
  const mix = value.match(/^color-mix\(in srgb, (.+?) (\d+)%, (.+)\)$/);
  if (!mix) throw new Error(`valor não suportado: ${value}`);
  const a = hexToRgb(evaluate(mix[1] as string, palette, derived, seen));
  const b = hexToRgb(evaluate(mix[3] as string, palette, derived, seen));
  const p = Number(mix[2]) / 100;
  return rgbToHex(a.map((v, i) => v * p + (b[i] as number) * (1 - p)));
}

export interface ContrastFailure {
  foreground: string;
  background: string;
  use: string;
  ratio: number;
  minimum: number;
}

/** Pares do tema padrão que reprovam o AA com a paleta dada. */
export function contrastFailures(
  palette: ThemeColors,
  derived: Record<string, string> = DERIVED_COLORS,
): ContrastFailure[] {
  const out: ContrastFailure[] = [];
  for (const [pairs, minimum] of [
    [TEXT_PAIRS, AA_TEXT],
    [NON_TEXT_PAIRS, AA_NON_TEXT],
  ] as const) {
    for (const [foreground, background, use] of pairs) {
      const ratio = contrastRatio(
        resolveColor(foreground, palette, derived),
        resolveColor(background, palette, derived),
      );
      if (ratio < minimum) out.push({ foreground, background, use, ratio, minimum });
    }
  }
  return out;
}

/** true se a variável é uma das cinco cores do theme.json. */
export function isThemeColorVariable(name: string): boolean {
  return Object.values(THEME_COLOR_VARIABLES).includes(name);
}
