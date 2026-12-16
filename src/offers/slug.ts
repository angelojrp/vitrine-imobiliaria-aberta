import { nameKey } from "../places/normalize.js";

/**
 * Slug da oferta (ADR-004): `<titulo-normalizado>-<id-curto>`. O id curto são os 12
 * primeiros dígitos hexadecimais do id interno (uuid v4, aleatório): estável enquanto
 * a oferta existir, inclusive como marcador (ADR-003). O título pode mudar, e o slug
 * acompanha; a página da oferta (#7) procura pelo id curto e responde 301 ao slug
 * antigo.
 */

/** Tamanho máximo da parte do título, cortada numa fronteira de palavra. */
const MAX_TITLE_PART = 60;

/** Id curto: os 12 primeiros dígitos hexadecimais do id interno. */
export function shortId(id: string): string {
  return id.replace(/-/g, "").slice(0, 12).toLowerCase();
}

/** Parte do slug que vem do título; "imovel" se o título não tiver letra nem número. */
export function titleSlug(title: string): string {
  const words = nameKey(title).split(" ").filter(Boolean);
  let part = "";
  for (const word of words) {
    const next = part === "" ? word : `${part}-${word}`;
    if (next.length > MAX_TITLE_PART) break;
    part = next;
  }
  if (part === "" && words.length > 0) part = (words[0] as string).slice(0, MAX_TITLE_PART);
  return part === "" ? "imovel" : part;
}

export function offerSlug(title: string, id: string): string {
  return `${titleSlug(title)}-${shortId(id)}`;
}

/** Id curto do fim de um slug, ou null se o slug não termina num id curto. */
export function shortIdFromSlug(slug: string): string | null {
  const match = /-([0-9a-f]{12})$/.exec(slug);
  return match ? (match[1] as string) : null;
}
