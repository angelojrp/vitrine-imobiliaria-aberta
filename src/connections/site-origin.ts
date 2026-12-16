import { acceptsSiteScheme } from "../net/site-url.js";

/**
 * Reduz o endereço informado pelo corretor (ou vindo de `?site=`) à origem do site:
 * esquema, host e porta (especificação v1, "Início"). O esquema é `https`; no modo local,
 * também o `http` de um host local (src/net/site-url.ts).
 */

export type SiteInputError = "site_empty" | "site_invalid" | "site_not_https";

export interface SiteOrigin {
  /** Origem normalizada, sem barra final (ex.: https://imobiliaria.example.com). */
  origin: string;
  /** Host para exibição (com a porta, se houver). */
  host: string;
}

const MAX_INPUT = 2000;

export function normalizeSiteOrigin(
  input: string | undefined,
  localMode = false,
): SiteOrigin | SiteInputError {
  const text = (input ?? "").trim();
  if (text === "") return "site_empty";
  if (text.length > MAX_INPUT || /[\s\0]/.test(text)) return "site_invalid";
  // Só "esquema://" conta como esquema: "site.example.com:8443" é host e porta.
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return "site_invalid";
  }
  if (!acceptsSiteScheme(url, localMode)) {
    return url.protocol === "http:" ? "site_not_https" : "site_invalid";
  }
  if (url.username || url.password || !url.hostname) return "site_invalid";
  return { origin: url.origin, host: url.host };
}
