/**
 * Paginação da API de leitura (ADR-014): `limit` e um cursor opaco, que leva a chave do
 * último item entregue. O cursor não é segredo nem prende uma foto dos dados: cada página
 * sai do que o banco diz na hora.
 */

/** MAJOR.MINOR do contrato (docs/api/leitura-v1.openapi.json). */
export const API_VERSION = "1.0";

export const DEFAULT_PAGE_LIMIT = 100;
export const MAX_PAGE_LIMIT = 200;

export interface PageRequest {
  limit: number;
  /** Chave do último item da página anterior; null na primeira. */
  after: string | null;
}

export function encodeCursor(key: string): string {
  return Buffer.from(key, "utf8").toString("base64url");
}

/**
 * Lê `limit` e `cursor` da query; null se um deles é inválido (inclusive o cursor de outra
 * coleção, cuja chave não passa em `keyFormat`). Parâmetros desconhecidos são ignorados.
 */
export function parsePage(query: unknown, keyFormat: RegExp): PageRequest | null {
  const { limit, cursor } = (query ?? {}) as { limit?: unknown; cursor?: unknown };
  let size = DEFAULT_PAGE_LIMIT;
  if (limit !== undefined) {
    if (typeof limit !== "string" || !/^[1-9]\d{0,2}$/.test(limit)) return null;
    size = Number(limit);
    if (size > MAX_PAGE_LIMIT) return null;
  }
  if (cursor === undefined) return { limit: size, after: null };
  if (typeof cursor !== "string" || cursor.length > 100) return null;
  const after = Buffer.from(cursor, "base64url").toString("utf8");
  return keyFormat.test(after) ? { limit: size, after } : null;
}

/** Corta a página de uma lista que traz, se houver, ao menos um item além do limite. */
export function slicePage<T>(
  items: readonly T[],
  limit: number,
  key: (item: T) => string,
): { items: T[]; nextCursor: string | null } {
  const page = items.slice(0, limit);
  const last = page.at(-1);
  const more = items.length > limit && last !== undefined;
  return { items: page, nextCursor: more ? encodeCursor(key(last)) : null };
}
