import { and, eq, gte, lte, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  type ConnectionStatus,
  municipalities,
  type OfferStatus,
  offers,
  type PropertyType,
  siteConnections,
} from "../db/schema.js";
import { type CopiedPhoto, copiedPhotosColumn } from "../photos/gallery.js";
import { shortIdFromSlug } from "./slug.js";
import { type VisibilityRule, visibleOfferCondition } from "./visibility.js";

/** Oferta encontrada pelo id curto do slug, com o que a página precisa da conexão. */
export interface OfferPageRow {
  slug: string;
  status: OfferStatus;
  payload: Record<string, unknown> | null;
  sourceUpdatedAt: Date | null;
  siteBaseUrl: string;
  advertiser: unknown;
  /** Fotos copiadas, na ordem da galeria. */
  photos: CopiedPhoto[] | null;
  connectionStatus: ConnectionStatus;
  type: PropertyType;
  /** Município resolvido (tabela do IBGE), para a trilha da página; null sem ele. */
  city: { name: string; state: string; slug: string } | null;
}

/**
 * Resultado da busca pela página da oferta (ADR-003, ADR-004):
 * - `found`: ativa e de uma conexão que exibe ofertas (200, ou 301 se o slug mudou);
 * - `gone`: marcador, a oferta saiu do feed (410);
 * - `hidden`: ativa, mas fora da regra de visibilidade (conexão pending ou suspended, site
 *   parado há mais que SITE_STALE_AFTER ou município não liberado): 404, sem revelar;
 * - `missing`: id curto desconhecido (404).
 */
export type OfferLookup =
  | { kind: "found"; row: OfferPageRow & { payload: Record<string, unknown> } }
  | { kind: "gone"; cityCode: number | null; type: PropertyType }
  | { kind: "hidden" }
  | { kind: "missing" };

/**
 * Faixa do uuid que começa pelo id curto (12 dígitos hexadecimais = 48 bits). A
 * comparação de uuid é por bytes, então a faixa usa o índice da chave primária.
 */
function idRange(short: string): [string, string] {
  const head = `${short.slice(0, 8)}-${short.slice(8, 12)}`;
  return [`${head}-0000-0000-000000000000`, `${head}-ffff-ffff-ffffffffffff`];
}

export async function findOfferBySlug(
  db: Db,
  slug: string,
  rule: VisibilityRule = {},
): Promise<OfferLookup> {
  const short = shortIdFromSlug(slug);
  if (!short) return { kind: "missing" };
  const [low, high] = idRange(short);
  const [row] = await db
    .select({
      slug: offers.slug,
      cityCode: offers.cityCode,
      type: offers.type,
      status: offers.status,
      payload: offers.payload,
      sourceUpdatedAt: offers.sourceUpdatedAt,
      siteBaseUrl: siteConnections.baseUrl,
      advertiser: siteConnections.advertiser,
      photos: copiedPhotosColumn(),
      connectionStatus: siteConnections.status,
      cityName: municipalities.name,
      cityState: sql<string | null>`${municipalities.state}::text`,
      citySlug: municipalities.slug,
      // A mesma regra das demais consultas públicas (src/offers/visibility.ts).
      visible: sql<boolean>`${visibleOfferCondition(rule)}`,
    })
    .from(offers)
    .innerJoin(siteConnections, eq(siteConnections.id, offers.siteId))
    .leftJoin(municipalities, eq(municipalities.code, offers.cityCode))
    .where(
      and(gte(sql`${offers.id}`, sql`${low}::uuid`), lte(sql`${offers.id}`, sql`${high}::uuid`)),
    )
    .limit(1);
  if (!row) return { kind: "missing" };
  if (row.status === "removed" || row.payload === null) {
    return { kind: "gone", cityCode: row.cityCode, type: row.type };
  }
  const { visible, cityCode: _city, cityName, cityState, citySlug, ...found } = row;
  if (!visible) return { kind: "hidden" };
  const city =
    cityName !== null && cityState !== null && citySlug !== null
      ? { name: cityName, state: cityState, slug: citySlug }
      : null;
  return { kind: "found", row: { ...found, city, payload: row.payload } };
}
