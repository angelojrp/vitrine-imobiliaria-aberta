import { randomUUID } from "node:crypto";
import { and, eq, getTableColumns, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { offers, type PropertyType, siteConnections } from "../db/schema.js";
import {
  type Advertiser,
  type CheckedFeed,
  type OfferRejection,
  REJECTION_LABELS,
  type ValidOffer,
} from "../feed/contract.js";
import { CityResolver } from "../places/resolve.js";
import { isReadable } from "../sites/states.js";
import { offerSlug } from "./slug.js";

/**
 * Gravação das ofertas de um site (ADR-001, item 3; ADR-003): numa transação por
 * site, insere e atualiza as ofertas que mudaram (`payload_hash`), transforma em
 * marcador as que saíram do feed e atualiza o `advertiser` e o resultado da leitura.
 * A transação trava a conexão e confere o estado e a `key_version`: uma conexão
 * fechada ou reconectada durante a leitura descarta o resultado, sem gravar nada.
 */

export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Tipo do imóvel em português, para a busca textual (peso B). */
const TYPE_TERMS: Readonly<Record<PropertyType, string>> = {
  house: "casa",
  apartment: "apartamento",
  land: "terreno",
  commercial: "comercial",
  rural: "rural",
};

/**
 * Caracteres da descrição e dos campos adicionais que entram na busca textual. O
 * PostgreSQL recusa um tsvector acima de 1 MB, e FEED_MAX_OFFER_BYTES vai até 16 MB:
 * sem o corte, uma oferta grande faria a gravação do site inteiro falhar.
 */
const SEARCH_TEXT_MAX_CHARS = 100_000;

/** Corta o texto sem deixar meio par substituto no fim. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/** Busca textual (ADR-001, item 7): título (A), bairro e tipo (B), descrição e campos adicionais (C). */
function searchVectorOf(offer: ValidOffer): SQL {
  const b = `${offer.neighborhood ?? ""} ${TYPE_TERMS[offer.type]}`.trim();
  const c = clip(`${offer.description} ${offer.attributesText}`.trim(), SEARCH_TEXT_MAX_CHARS);
  return sql`setweight(to_tsvector('public.vitrine_pt'::regconfig, ${offer.title}::text), 'A')
    || setweight(to_tsvector('public.vitrine_pt'::regconfig, ${b}::text), 'B')
    || setweight(to_tsvector('public.vitrine_pt'::regconfig, ${c}::text), 'C')`;
}

/** Título e bairro em minúsculas e sem acentos, para a similaridade (pg_trgm). */
function searchTermsOf(offer: ValidOffer): SQL {
  const text = `${offer.title} ${offer.neighborhood ?? ""}`.trim();
  return sql`lower(public.unaccent(${text}::text))`;
}

/**
 * Colunas do marcador (ADR-003, item 1): ficam só id, site, ids do feed, slug,
 * município, tipo, finalidade, primeira vez e retirada.
 */
function markerColumns(now: Date) {
  return {
    status: "removed" as const,
    removedAt: now,
    updatedAt: now,
    payload: null,
    payloadHash: null,
    priceCents: null,
    searchVector: null,
    searchTerms: null,
    feedVersion: null,
    state: null,
    publishedAt: null,
    availabilityCheckedAt: null,
    sourceUpdatedAt: null,
  };
}

/** Retira todas as ofertas ativas do site (conexão recusada ou encerrada). */
export async function retireAllSiteOffers(tx: Tx, siteId: string, now: Date): Promise<number> {
  const removed = await tx
    .update(offers)
    .set(markerColumns(now))
    .where(and(eq(offers.siteId, siteId), eq(offers.status, "active")))
    .returning({ id: offers.id });
  await tx.update(siteConnections).set({ offerCount: 0 }).where(eq(siteConnections.id, siteId));
  return removed.length;
}

export interface StoreFeedInput {
  siteId: string;
  /** key_version lida antes da leitura: outra significa que a conexão foi reconectada. */
  keyVersion: number;
  /**
   * Concessão da leitura (lease_until gravado na reivindicação). Se a conexão tem outra,
   * a concessão venceu e outra leitura assumiu o site: o resultado, mais antigo, é
   * descartado. Sem ele (testes), a concessão não é conferida.
   */
  leaseUntil?: Date;
  /** Versão do envelope (MAJOR.MINOR), gravada em feed_version. */
  version: string;
  advertiser: Advertiser;
  checked: CheckedFeed;
  now: Date;
  /** Próxima leitura do site (src/queue/schedule.ts). */
  nextReadAt: Date;
  /**
   * Chamado dentro da transação depois de gravar (o histórico da leitura entra junto).
   * Não é chamado quando o resultado é descartado.
   */
  onStored?: (tx: Tx, stored: StoredFeed) => Promise<void>;
}

export interface StoreCounts {
  /** Ofertas no feed (válidas e recusadas). */
  seen: number;
  inserted: number;
  /** Alteradas, inclusive marcadores que voltaram ao feed. */
  updated: number;
  unchanged: number;
  /** Viraram marcador nesta gravação. */
  removed: number;
  rejected: number;
  /** Ofertas ativas sem município resolvido (ADR-005). */
  unresolvedCities: number;
  discardedPhotos: number;
  /** Ofertas ativas do site depois da gravação. */
  active: number;
}

export interface StoredFeed {
  stored: true;
  result: "ok" | "partial";
  counts: StoreCounts;
  warning: string | null;
  /** Ids (do feed) das ofertas ativas sem município resolvido, para o histórico. */
  unresolvedOfferIds: string[];
}

export type StoreFeedResult =
  | StoredFeed
  /**
   * Nada gravado: a conexão sumiu, fechou ou foi reconectada durante a leitura, ou a
   * concessão venceu e outra leitura assumiu o site.
   */
  | { stored: false; reason: "not_found" | "closed" | "reconnected" | "lease_lost" };

/** Linhas inseridas de uma vez: bem abaixo do limite de parâmetros do PostgreSQL. */
const INSERT_CHUNK = 200;

/** Colunas atualizadas quando a oferta já existe: tudo menos o id e a primeira vez. */
const UPSERT_SET = Object.fromEntries(
  Object.entries(getTableColumns(offers))
    .filter(([key]) => key !== "id" && key !== "firstSeenAt")
    .map(([key, column]) => [key, sql.raw(`excluded."${column.name}"`)]),
);

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * Resumo das recusas e avisos da leitura, gravado em last_error (o painel o mostra).
 * Só contagens e motivos: nenhum dado da oferta.
 */
export function summarizeWarnings(counts: {
  rejectedBy: Partial<Record<OfferRejection, number>>;
  unresolvedCities: number;
  discardedPhotos: number;
}): string | null {
  const parts: string[] = [];
  const reasons = Object.entries(counts.rejectedBy).filter(([, n]) => (n ?? 0) > 0) as [
    OfferRejection,
    number,
  ][];
  if (reasons.length > 0) {
    const total = reasons.reduce((sum, [, n]) => sum + n, 0);
    const detail = reasons.map(([reason, n]) => `${n} ${REJECTION_LABELS[reason]}`).join("; ");
    parts.push(`${plural(total, "oferta recusada", "ofertas recusadas")}: ${detail}.`);
  }
  if (counts.unresolvedCities > 0) {
    parts.push(
      `Município não encontrado na tabela do IBGE em ${plural(counts.unresolvedCities, "oferta", "ofertas")}.`,
    );
  }
  if (counts.discardedPhotos > 0) {
    parts.push(
      `${plural(counts.discardedPhotos, "foto descartada", "fotos descartadas")} (url que não é https ou fora do contrato).`,
    );
  }
  return parts.length > 0 ? parts.join(" ") : null;
}

/**
 * Grava o resultado de uma leitura bem-sucedida. Oferta recusada conta como fora do
 * feed: se estava gravada, vira marcador (a vitrine não mostra uma versão que o site
 * já mudou).
 */
export async function storeFeed(db: Db, input: StoreFeedInput): Promise<StoreFeedResult> {
  const { siteId, now, checked } = input;
  return db.transaction(async (tx) => {
    const [site] = await tx
      .select({
        status: siteConnections.status,
        keyVersion: siteConnections.keyVersion,
        leaseUntil: siteConnections.leaseUntil,
      })
      .from(siteConnections)
      .where(eq(siteConnections.id, siteId))
      .for("update");
    if (!site) return { stored: false, reason: "not_found" } as const;
    if (!isReadable(site.status)) return { stored: false, reason: "closed" } as const;
    if (site.keyVersion !== input.keyVersion) {
      return { stored: false, reason: "reconnected" } as const;
    }
    if (input.leaseUntil && site.leaseUntil?.getTime() !== input.leaseUntil.getTime()) {
      return { stored: false, reason: "lease_lost" } as const;
    }

    const existing = await tx
      .select({
        id: offers.id,
        offerId: offers.offerId,
        status: offers.status,
        payloadHash: offers.payloadHash,
        cityCode: offers.cityCode,
      })
      .from(offers)
      .where(eq(offers.siteId, siteId));
    const byOfferId = new Map(existing.map((row) => [row.offerId, row]));

    const resolver = new CityResolver(tx);
    const rows: (typeof offers.$inferInsert)[] = [];
    let inserted = 0;
    let updated = 0;
    let unchanged = 0;
    const unresolvedOfferIds: string[] = [];
    for (const offer of checked.valid) {
      const current = byOfferId.get(offer.offerId);
      if (current?.status === "active" && current.payloadHash === offer.payloadHash) {
        unchanged += 1;
        if (current.cityCode === null) unresolvedOfferIds.push(offer.offerId);
        continue;
      }
      const city = await resolver.resolve(offer);
      if (!city) unresolvedOfferIds.push(offer.offerId);
      const id = current?.id ?? randomUUID();
      if (current) updated += 1;
      else inserted += 1;
      rows.push({
        id,
        siteId,
        offerId: offer.offerId,
        propertyId: offer.propertyId,
        slug: offerSlug(offer.title, id),
        status: "active",
        removedAt: null,
        firstSeenAt: now,
        updatedAt: now,
        cityCode: city?.code ?? null,
        state: city?.state ?? offer.state,
        type: offer.type,
        purpose: offer.purpose,
        priceCents: offer.priceCents,
        publishedAt: offer.publishedAt,
        availabilityCheckedAt: offer.availabilityCheckedAt,
        sourceUpdatedAt: offer.sourceUpdatedAt,
        payloadHash: offer.payloadHash,
        feedVersion: input.version,
        payload: offer.payload,
        searchVector: searchVectorOf(offer) as unknown as string,
        searchTerms: searchTermsOf(offer) as unknown as string,
      });
    }
    for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
      await tx
        .insert(offers)
        .values(rows.slice(i, i + INSERT_CHUNK))
        .onConflictDoUpdate({ target: [offers.siteId, offers.offerId], set: UPSERT_SET });
    }

    // As que saíram do feed (ou foram recusadas) viram marcador. A lista vai como um
    // só parâmetro jsonb: um feed grande passaria do limite de parâmetros.
    const kept = JSON.stringify(checked.valid.map((offer) => offer.offerId));
    const removed = await tx
      .update(offers)
      .set(markerColumns(now))
      .where(
        and(
          eq(offers.siteId, siteId),
          eq(offers.status, "active"),
          sql`${offers.offerId} not in (select jsonb_array_elements_text(${kept}::jsonb))`,
        ),
      )
      .returning({ id: offers.id });

    const active = checked.valid.length;
    const rejectedBy: Partial<Record<OfferRejection, number>> = {};
    for (const { reason } of checked.rejected) rejectedBy[reason] = (rejectedBy[reason] ?? 0) + 1;
    const unresolvedCities = unresolvedOfferIds.length;
    const warning = summarizeWarnings({
      rejectedBy,
      unresolvedCities,
      discardedPhotos: checked.discardedPhotos,
    });
    const result = checked.rejected.length > 0 ? "partial" : "ok";
    await tx
      .update(siteConnections)
      .set({
        advertiser: input.advertiser,
        offerCount: active,
        lastReadAt: now,
        lastSuccessAt: now,
        lastResult: result,
        lastError: warning,
        consecutiveFailures: 0,
        nextReadAt: input.nextReadAt,
        leaseUntil: null,
        updatedAt: now,
      })
      .where(eq(siteConnections.id, siteId));

    const stored: StoredFeed = {
      stored: true,
      result,
      warning,
      unresolvedOfferIds,
      counts: {
        seen: checked.valid.length + checked.rejected.length,
        inserted,
        updated,
        unchanged,
        removed: removed.length,
        rejected: checked.rejected.length,
        unresolvedCities,
        discardedPhotos: checked.discardedPhotos,
        active,
      },
    };
    await input.onStored?.(tx, stored);
    return stored;
  });
}
