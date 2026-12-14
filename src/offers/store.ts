import { randomUUID } from "node:crypto";
import { and, eq, getTableColumns, isNull, lt, max, not, or, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { offers, type PropertyType, siteConnections } from "../db/schema.js";
import type { Advertiser, CheckedFeed, ValidOffer } from "../feed/contract.js";
import {
  type OfferToSync,
  releaseOfferPhotos,
  requeueFailedPhotos,
  syncOfferPhotos,
} from "../photos/state.js";
import { CityResolver } from "../places/resolve.js";
import { type Lease, type LeaseLoss, lockLeased } from "../sites/lease.js";
import { offerSlug } from "./slug.js";

/**
 * Gravação das ofertas de um site (ADR-001, item 3; ADR-003; ADR-009, item 4), em dois
 * passos:
 *
 * - `storeOffers`, uma transação por resposta do feed: insere e atualiza as ofertas que
 *   mudaram (`payload_hash` ou a marca para agentes), anota em `confirmed_at` **todas** as que
 *   vieram válidas e atualiza o `advertiser`. Numa página, não retira nada: a ausência não
 *   quer dizer nada.
 *   Numa busca por ids (`requestedIds`), retira só as **pedidas** que não voltaram válidas.
 * - `finishPass`, só depois da última página: transforma em marcador as ofertas que a
 *   passada não confirmou e grava o sucesso do site.
 *
 * As duas ajustam `offer_photos` na mesma transação (src/photos/state.ts, ADR-011): a foto
 * nova entra na fila da cópia, e a que saiu, ou a da oferta retirada, é solta.
 *
 * `storeAdvertiser` grava só o anunciante, para a página pedida sem interesse nas ofertas.
 * As três travam a conexão e conferem o estado, a `key_version` e a concessão: se a
 * conexão foi fechada ou reconectada durante a leitura, ou se outra leitura assumiu o
 * site, nada é gravado.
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
    confirmedAt: null,
    payload: null,
    payloadHash: null,
    priceCents: null,
    bedrooms: null,
    shareWithAgents: false,
    searchVector: null,
    searchTerms: null,
    feedVersion: null,
    state: null,
    publishedAt: null,
    availabilityCheckedAt: null,
    sourceUpdatedAt: null,
    photosReadyAt: null,
    photosSettled: false,
  };
}

/**
 * Transforma ofertas ativas do site em marcadores e solta as fotos delas (ADR-011, item 9).
 * É o único caminho da retirada: nenhuma foto continua ligada a um marcador.
 */
async function retireOffers(tx: Tx, siteId: string, now: Date, which?: SQL): Promise<number> {
  const removed = await tx
    .update(offers)
    .set(markerColumns(now))
    .where(and(eq(offers.siteId, siteId), eq(offers.status, "active"), which))
    .returning({ id: offers.id });
  await releaseOfferPhotos(
    tx,
    removed.map((offer) => offer.id),
  );
  return removed.length;
}

/** Retira todas as ofertas ativas do site (conexão recusada ou encerrada). */
export async function retireAllSiteOffers(tx: Tx, siteId: string, now: Date): Promise<number> {
  const removed = await retireOffers(tx, siteId, now);
  await tx.update(siteConnections).set({ offerCount: 0 }).where(eq(siteConnections.id, siteId));
  return removed;
}

/** Linhas inseridas de uma vez: bem abaixo do limite de parâmetros do PostgreSQL. */
const INSERT_CHUNK = 200;

/**
 * Colunas atualizadas quando a oferta já existe: tudo menos o id, a primeira vez e o
 * estado das fotos, que é de src/photos/ (ADR-011).
 */
const KEPT_ON_UPSERT = new Set(["id", "firstSeenAt", "photosReadyAt", "photosSettled"]);
const UPSERT_SET = Object.fromEntries(
  Object.entries(getTableColumns(offers))
    .filter(([key]) => !KEPT_ON_UPSERT.has(key))
    .map(([key, column]) => [key, sql.raw(`excluded."${column.name}"`)]),
);

/** Ofertas com estes ids do feed. A lista vai como um só parâmetro jsonb, sem limite de itens. */
function offerIdIn(ids: readonly string[]): SQL {
  return sql`${offers.offerId} in (select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`;
}

async function countActive(tx: Tx, siteId: string): Promise<number> {
  return tx.$count(offers, and(eq(offers.siteId, siteId), eq(offers.status, "active")));
}

/**
 * Início de uma passada: agora, ou logo depois da última confirmação gravada do site, o
 * que for maior. A retirada compara `confirmed_at` com ele; se o relógio voltou desde a
 * leitura anterior, ou se a passada recomeçou no mesmo milissegundo, uma confirmação antiga
 * ainda fica antes do início.
 */
export async function passStart(db: Db, siteId: string, now: Date): Promise<Date> {
  const [row] = await db
    .select({ last: max(offers.confirmedAt) })
    .from(offers)
    .where(eq(offers.siteId, siteId));
  const last = row?.last?.getTime();
  return last !== undefined && last >= now.getTime() ? new Date(last + 1) : now;
}

export interface StoreOffersInput {
  lease: Lease;
  /** Versão do envelope (MAJOR.MINOR), gravada em feed_version. */
  version: string;
  advertiser: Advertiser;
  checked: CheckedFeed;
  now: Date;
  /** Fotos copiadas por oferta (PHOTOS_MAX_PER_OFFER). */
  maxPhotosPerOffer: number;
  /**
   * Início da passada em andamento. `confirmed_at` nunca fica antes dele, para um ajuste
   * do relógio não retirar o que acabou de chegar. Sem passada em andamento, vale `now`.
   */
  passStart?: Date;
  /**
   * Ids pedidos numa busca por ids (#94). As ofertas ativas com estes ids que não vieram
   * válidas são retiradas; nenhuma outra é. Sem isto, é uma página, e nada é retirado.
   */
  requestedIds?: readonly string[];
  /** Chamado dentro da transação depois de gravar (o resultado dos avisos entra junto). */
  onStored?: (tx: Tx) => Promise<void>;
}

export interface StoredOffers {
  stored: true;
  /** Viraram marcador: só numa busca por ids. */
  removed: number;
  inserted: number;
  /** Alteradas, inclusive marcadores que voltaram ao feed. */
  updated: number;
  /** Só confirmadas: o payload é o mesmo. */
  unchanged: number;
  /** Ids (do feed) das ofertas sem município resolvido (ADR-005), para o histórico. */
  unresolvedOfferIds: string[];
}

/** Nada gravado: a leitura precisa parar. */
export interface NotStored {
  stored: false;
  reason: LeaseLoss;
}

/**
 * Grava as ofertas de uma resposta do feed e as confirma. Vale igual para uma página da
 * leitura completa e para uma busca por ids (#94). A oferta recusada não é gravada nem
 * confirmada: se já estava na vitrine, sai no fim da passada, ou na hora quando foi pedida
 * por id, para não ficar no ar uma versão que o site já mudou.
 */
export async function storeOffers(
  db: Db,
  input: StoreOffersInput,
): Promise<StoredOffers | NotStored> {
  const { checked, now } = input;
  const { siteId } = input.lease;
  const confirmedAt = input.passStart && input.passStart > now ? input.passStart : now;
  return db.transaction(async (tx) => {
    const { loss } = await lockLeased(tx, input.lease);
    if (loss !== null) return { stored: false, reason: loss } as const;

    const existing = await tx
      .select({
        id: offers.id,
        offerId: offers.offerId,
        status: offers.status,
        payloadHash: offers.payloadHash,
        shareWithAgents: offers.shareWithAgents,
        bedrooms: offers.bedrooms,
        cityCode: offers.cityCode,
      })
      .from(offers)
      .where(and(eq(offers.siteId, siteId), offerIdIn(checked.valid.map((o) => o.offerId))));
    const byOfferId = new Map(existing.map((row) => [row.offerId, row]));

    const resolver = new CityResolver(tx);
    const rows: (typeof offers.$inferInsert)[] = [];
    const withPhotos: OfferToSync[] = [];
    const unchanged: string[] = [];
    const unresolvedOfferIds: string[] = [];
    let inserted = 0;
    let updated = 0;
    for (const offer of checked.valid) {
      const current = byOfferId.get(offer.offerId);
      // A marca e os quartos entram no hash, mas uma versão da vitrine que não conhece as colunas
      // grava o hash sem gravá-las (o worker antigo durante a atualização): comparar também as
      // colunas impede que um valor antigo sobreviva à leitura.
      if (
        current?.status === "active" &&
        current.payloadHash === offer.payloadHash &&
        current.shareWithAgents === offer.shareWithAgents &&
        current.bedrooms === offer.bedrooms
      ) {
        unchanged.push(offer.offerId);
        withPhotos.push({ id: current.id, payload: offer.payload });
        if (current.cityCode === null) unresolvedOfferIds.push(offer.offerId);
        continue;
      }
      const city = await resolver.resolve(offer);
      if (!city) unresolvedOfferIds.push(offer.offerId);
      const id = current?.id ?? randomUUID();
      withPhotos.push({ id, payload: offer.payload });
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
        confirmedAt,
        cityCode: city?.code ?? null,
        state: city?.state ?? offer.state,
        type: offer.type,
        purpose: offer.purpose,
        priceCents: offer.priceCents,
        bedrooms: offer.bedrooms,
        shareWithAgents: offer.shareWithAgents,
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
    if (unchanged.length > 0) {
      await tx
        .update(offers)
        .set({ confirmedAt })
        .where(and(eq(offers.siteId, siteId), offerIdIn(unchanged)));
    }
    // Também as que não mudaram: pega a mudança de PHOTOS_MAX_PER_OFFER e a versão que falta.
    await syncOfferPhotos(tx, siteId, withPhotos, input.maxPhotosPerOffer, now);
    const removed = input.requestedIds
      ? await retireOffers(
          tx,
          siteId,
          now,
          and(offerIdIn(input.requestedIds), not(offerIdIn(checked.valid.map((o) => o.offerId)))),
        )
      : 0;

    await tx
      .update(siteConnections)
      .set({
        advertiser: input.advertiser,
        offerCount: await countActive(tx, siteId),
        // Sem ofertas, a resposta não diz se o site autorizou agentes: fica o que se sabia.
        ...(checked.agentsAuthorized !== null
          ? { agentsAuthorized: checked.agentsAuthorized }
          : {}),
        updatedAt: now,
      })
      .where(eq(siteConnections.id, siteId));
    await input.onStored?.(tx);
    return {
      stored: true,
      removed,
      inserted,
      updated,
      unchanged: unchanged.length,
      unresolvedOfferIds,
    } as const;
  });
}

/** Grava só o anunciante de uma resposta do feed (aviso advertiser.changed, #94). */
export async function storeAdvertiser(
  db: Db,
  input: Pick<StoreOffersInput, "lease" | "advertiser" | "now" | "onStored">,
): Promise<{ stored: true } | NotStored> {
  return db.transaction(async (tx) => {
    const { loss } = await lockLeased(tx, input.lease);
    if (loss !== null) return { stored: false, reason: loss } as const;
    await tx
      .update(siteConnections)
      .set({ advertiser: input.advertiser, updatedAt: input.now })
      .where(eq(siteConnections.id, input.lease.siteId));
    await input.onStored?.(tx);
    return { stored: true } as const;
  });
}

export interface FinishPassInput {
  lease: Lease;
  /** Início da passada (`passStart`): o que não foi confirmado desde então sai. */
  passStart: Date;
  now: Date;
  /** Próxima leitura do site (src/queue/schedule.ts). */
  nextReadAt: Date;
  result: "ok" | "partial";
  /** Resumo das recusas e avisos, gravado em last_error. */
  warning: string | null;
  /**
   * Chamado dentro da transação depois de gravar (o histórico da leitura entra junto).
   * Não é chamado quando o resultado é descartado.
   */
  onFinished?: (tx: Tx, finished: FinishedPass) => Promise<void>;
}

export interface FinishedPass {
  stored: true;
  /** Viraram marcador agora. */
  removed: number;
  /** Ofertas ativas do site depois da retirada. */
  active: number;
}

/**
 * Fecha uma passada completa (ADR-009, itens 4 e 5). Só pode ser chamada depois da última
 * página: retira as ofertas ativas que não foram confirmadas desde o início e grava o
 * sucesso do site, que é o que mantém as ofertas visíveis.
 */
export async function finishPass(
  db: Db,
  input: FinishPassInput,
): Promise<FinishedPass | NotStored> {
  const { now } = input;
  const { siteId } = input.lease;
  return db.transaction(async (tx) => {
    const { loss } = await lockLeased(tx, input.lease);
    if (loss !== null) return { stored: false, reason: loss } as const;

    const removed = await retireOffers(
      tx,
      siteId,
      now,
      or(isNull(offers.confirmedAt), lt(offers.confirmedAt, input.passStart)),
    );
    await requeueFailedPhotos(tx, siteId, now);
    const active = await countActive(tx, siteId);
    await tx
      .update(siteConnections)
      .set({
        offerCount: active,
        lastReadAt: now,
        lastSuccessAt: now,
        lastResult: input.result,
        lastError: input.warning,
        consecutiveFailures: 0,
        nextReadAt: input.nextReadAt,
        retryAt: null,
        leaseUntil: null,
        updatedAt: now,
      })
      .where(eq(siteConnections.id, siteId));
    const finished: FinishedPass = { stored: true, removed, active };
    await input.onFinished?.(tx, finished);
    return finished;
  });
}
