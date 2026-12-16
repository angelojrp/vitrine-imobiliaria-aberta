import type { Liquid } from "liquidjs";

/**
 * Filtros Liquid próprios da vitrine (API do tema). Nenhum dá acesso a arquivo,
 * rede, ambiente ou banco: `asset_url` só consulta a versão de um arquivo já
 * permitido em THEME_DIR/static.
 */

const moneyFormat = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
const areaFormat = new Intl.NumberFormat("pt-BR", {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});

function toNumber(value: unknown): number | null {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

/** Centavos para reais em pt-BR (`123456` → `R$ 1.234,56`); vazio se não for número. */
export function money(cents: unknown): string {
  const n = toNumber(cents);
  return n === null ? "" : moneyFormat.format(n / 100);
}

/** Área em m² com uma casa decimal (`72` → `72,0 m²`). */
export function area(squareMeters: unknown): string {
  const n = toNumber(squareMeters);
  return n === null ? "" : `${areaFormat.format(n)} m²`;
}

/** Contagem com singular ou plural (`3 | pluralize: "quarto", "quartos"` → `3 quartos`). */
export function pluralize(count: unknown, singular: unknown, plural: unknown): string {
  const n = toNumber(count);
  if (n === null) return "";
  return `${n} ${String(Math.abs(n) === 1 ? singular : plural)}`;
}

export function registerFilters(
  engine: Liquid,
  themeAssetUrl: (relativePath: string) => string | null,
): void {
  engine.registerFilter("money", money);
  engine.registerFilter("area", area);
  engine.registerFilter("pluralize", pluralize);
  engine.registerFilter("asset_url", (file: unknown) =>
    typeof file === "string" ? (themeAssetUrl(file) ?? "") : "",
  );
}
