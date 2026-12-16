import { asc, gt } from "drizzle-orm";
import { countBySite } from "../cities/counts.js";
import type { Db } from "../db/client.js";
import { type ConnectionStatus, siteConnections } from "../db/schema.js";
import { parseSiteUrl } from "../net/site-url.js";
import type { VisibilityRule } from "../offers/visibility.js";
import { CLOSED_STATUSES } from "../sites/states.js";
import { API_VERSION, type PageRequest, slicePage } from "./page.js";

/**
 * GET /api/v1/conexoes (ADR-014): os sites conectados e onde eles têm ofertas. As colunas
 * são escolhidas uma a uma: chave, connection_token, anotações, mensagem do operador e erros
 * de leitura nem saem do banco.
 */

/** A chave do cursor: o id da conexão. */
export const CONNECTION_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface AdvertiserDocument {
  name: string;
  url: string | null;
  creci: string | null;
  whatsapp: string | null;
  email: string | null;
}

export interface OfferCounts {
  stored: number;
  visible: number;
}

export interface ConnectionDocument {
  id: string;
  url: string;
  status: ConnectionStatus;
  connectedAt: string;
  reconnectedAt: string | null;
  lastReadAt: string | null;
  lastSuccessAt: string | null;
  /** null antes da primeira leitura e na conexão recusada ou encerrada. */
  advertiser: AdvertiserDocument | null;
  cities: { code: number; name: string; state: string; offers: OfferCounts }[];
  /** Ofertas sem município resolvido. */
  unresolvedOffers: OfferCounts;
}

export interface ConnectionsDocument {
  version: string;
  generatedAt: string;
  connections: ConnectionDocument[];
  nextCursor: string | null;
}

const text = (value: unknown) =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : null;

/**
 * Só os campos do contrato do feed: um campo desconhecido que o site mande fica guardado, mas
 * não sai. Com a conexão fechada, a autorização do corretor acabou, e os dados dele não saem.
 */
function advertiserDocument(
  advertiser: unknown,
  status: ConnectionStatus,
  localMode: boolean,
): AdvertiserDocument | null {
  if (CLOSED_STATUSES.includes(status) || !advertiser || typeof advertiser !== "object") {
    return null;
  }
  const { name, url, creci, whatsapp, email } = advertiser as Record<string, unknown>;
  const label = text(name);
  if (label === null) return null;
  const address = text(url);
  return {
    name: label,
    // O feed não confere o endereço do anunciante: o que não é de site não vira link.
    url: address ? (parseSiteUrl(address, localMode)?.href ?? null) : null,
    creci: text(creci),
    whatsapp: text(whatsapp),
    email: text(email),
  };
}

const iso = (date: Date | null) => date?.toISOString() ?? null;

export async function connectionsDocument(
  db: Db,
  rule: VisibilityRule,
  page: PageRequest,
  now: Date,
  localMode: boolean,
): Promise<ConnectionsDocument> {
  return db.transaction(
    async (tx) => {
      const rows = await tx
        .select({
          id: siteConnections.id,
          baseUrl: siteConnections.baseUrl,
          status: siteConnections.status,
          connectedAt: siteConnections.connectedAt,
          reconnectedAt: siteConnections.reconnectedAt,
          lastReadAt: siteConnections.lastReadAt,
          lastSuccessAt: siteConnections.lastSuccessAt,
          advertiser: siteConnections.advertiser,
        })
        .from(siteConnections)
        .where(page.after === null ? undefined : gt(siteConnections.id, page.after))
        .orderBy(asc(siteConnections.id))
        .limit(page.limit + 1);
      const { items, nextCursor } = slicePage(rows, page.limit, (row) => row.id);
      const counts = Map.groupBy(
        await countBySite(
          tx,
          items.map((row) => row.id),
          rule,
        ),
        (count) => count.siteId,
      );

      return {
        version: API_VERSION,
        generatedAt: now.toISOString(),
        connections: items.map((row) => {
          const ofSite = counts.get(row.id) ?? [];
          const unresolved = ofSite.find((count) => count.city === null);
          return {
            id: row.id,
            url: row.baseUrl,
            status: row.status,
            connectedAt: row.connectedAt.toISOString(),
            reconnectedAt: iso(row.reconnectedAt),
            lastReadAt: iso(row.lastReadAt),
            lastSuccessAt: iso(row.lastSuccessAt),
            advertiser: advertiserDocument(row.advertiser, row.status, localMode),
            cities: ofSite.flatMap(({ city, stored, visible }) =>
              city ? [{ ...city, offers: { stored, visible } }] : [],
            ),
            unresolvedOffers: {
              stored: unresolved?.stored ?? 0,
              visible: unresolved?.visible ?? 0,
            },
          };
        }),
        nextCursor,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
