/**
 * Versão da API do tema (ADR-006, item 1): nomes dos templates sobrescrevíveis,
 * modelos de visão, filtros Liquid e formato do theme.json. Acrescentar sobe o
 * MINOR; remover, renomear ou mudar o sentido sobe o MAJOR.
 */
export const THEME_API_VERSION = "1.2";

const VERSION_PATTERN = /^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})$/;

export function parseApiVersion(value: string): { major: number; minor: number } | null {
  const match = VERSION_PATTERN.exec(value);
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]) };
}

/**
 * Compatível: mesmo MAJOR da vitrine e MINOR do tema menor ou igual ao da vitrine.
 */
export function isCompatibleApi(themeApi: string, siteApi: string = THEME_API_VERSION): boolean {
  const theme = parseApiVersion(themeApi);
  const site = parseApiVersion(siteApi);
  if (!theme || !site) return false;
  return theme.major === site.major && theme.minor <= site.minor;
}
