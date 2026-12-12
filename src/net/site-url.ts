/**
 * Quais endereços de site a vitrine aceita (ADR-010): o **único ponto de decisão** sobre o
 * esquema, usado pela conexão, pelo cliente seguro, pelo contrato do feed e pelas páginas.
 *
 * - Sempre: `https:`.
 * - `http:` só no **modo local** (FEED_ALLOW_PRIVATE=true, que a configuração só aceita com
 *   PUBLIC_URL local) e só para os hosts locais abaixo.
 *
 * O modo local é sempre um parâmetro, desligado por padrão: quem esquecer de passá-lo
 * recusa `http:`, em vez de liberá-lo.
 */

/** Hosts locais exatos. */
const LOCAL_HOSTS: readonly string[] = ["localhost", "127.0.0.1"];

/** Sufixos reservados (RFC 6761), que o DNS público não resolve. */
const LOCAL_SUFFIXES: readonly string[] = [".localhost", ".test"];

/** true para o host de um site local (o `hostname` de uma URL já normalizada). */
export function isLocalSiteHost(hostname: string): boolean {
  return (
    LOCAL_HOSTS.includes(hostname) || LOCAL_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
  );
}

/**
 * true para um host aceito em PUBLIC_URL com `http:`: os hosts dos sites locais e `[::1]`.
 * Um site em `http://[::1]` não é aceito, porque a CSP não tem como liberar as fotos de um
 * IPv6 literal.
 */
export function isLocalPublicHost(hostname: string): boolean {
  return hostname === "[::1]" || isLocalSiteHost(hostname);
}

/** A regra do esquema: `https:`, ou `http:` num host local com o modo local ligado. */
export function acceptsSiteScheme(url: URL, localMode: boolean): boolean {
  if (url.protocol === "https:") return true;
  return localMode && url.protocol === "http:" && isLocalSiteHost(url.hostname);
}

/** Endereço de site com o esquema aceito e sem credenciais; null se não for. */
export function parseSiteUrl(raw: string, localMode: boolean): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (!acceptsSiteScheme(url, localMode)) return null;
  if (url.username || url.password || !url.hostname) return null;
  return url;
}

/** Fontes da CSP (img-src) que liberam as fotos dos sites locais, em qualquer porta. */
export const LOCAL_IMAGE_SOURCES: readonly string[] = [
  ...LOCAL_HOSTS.map((host) => `http://${host}:*`),
  ...LOCAL_SUFFIXES.map((suffix) => `http://*${suffix}:*`),
];
