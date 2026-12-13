import { randomUUID } from "node:crypto";
import { and, asc, eq, gt, isNotNull, isNull, type SQL, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import type { Db } from "../db/client.js";
import { offerPhotos, offers, siteConnections } from "../db/schema.js";
import type { Tx } from "../offers/store.js";
import { planPhotos } from "./plan.js";

/**
 * Estado da cópia das fotos no banco (ADR-011, itens 5, 6, 7 e 9): o que cada gravação do
 * feed faz com `offer_photos` e quando a oferta fica pronta para aparecer. Só este módulo e
 * a cópia (copy.ts) mexem em `photos_ready_at` e `photos_settled`.
 *
 * Todas as funções com `tx` esperam a conexão do site **já travada** por quem chama: a trava
 * do site vem sempre primeiro, e é ela que separa uma gravação do feed, uma retirada e o fim
 * de um download.
 */

/** Linhas inseridas de uma vez, abaixo do limite de parâmetros do PostgreSQL. */
const INSERT_CHUNK = 1000;

/** Ids numa lista que vai como um só parâmetro jsonb, sem limite de itens. */
function idIn(column: PgColumn | SQL, ids: readonly string[]): SQL {
  return sql`${column} in (select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)::uuid)`;
}

/** Uma oferta ativa com o payload recém-gravado. */
export interface OfferToSync {
  /** Id interno da oferta. */
  id: string;
  payload: Record<string, unknown>;
}

/**
 * Ajusta as fotos das ofertas ao payload: cria `pending` para o endereço novo, corrige a
 * posição, solta a foto que saiu e põe na fila a versão que falta de uma foto já copiada (a
 * que virou principal). Um endereço já copiado não é baixado de novo, então mudar preço,
 * texto ou posição não gera download. Pode rodar sobre ofertas que não mudaram.
 */
export async function syncOfferPhotos(
  tx: Tx,
  siteId: string,
  list: readonly OfferToSync[],
  maxPerOffer: number,
  now: Date,
): Promise<void> {
  if (list.length === 0) return;
  const offerIds = list.map((offer) => offer.id);
  const current = await tx
    .select({
      id: offerPhotos.id,
      offerId: offerPhotos.offerId,
      sourceHash: offerPhotos.sourceHash,
      position: offerPhotos.position,
      status: offerPhotos.status,
      attempts: offerPhotos.attempts,
      nextAttemptAt: offerPhotos.nextAttemptAt,
      files: offerPhotos.files,
    })
    .from(offerPhotos)
    .where(idIn(offerPhotos.offerId, offerIds));
  const byOffer = Map.groupBy(current, (row) => row.offerId);

  const added: (typeof offerPhotos.$inferInsert)[] = [];
  const moved: { id: string; position: number }[] = [];
  const released: string[] = [];
  const incomplete: string[] = [];
  const replaced: string[] = [];
  for (const offer of list) {
    const planned = planPhotos(offer.payload.photos, maxPerOffer);
    const rows = byOffer.get(offer.id) ?? [];
    const byHash = new Map(rows.map((row) => [row.sourceHash, row]));
    for (const { sourceHash, position, versions } of planned) {
      const row = byHash.get(sourceHash);
      if (!row) {
        added.push({
          id: randomUUID(),
          siteId,
          offerId: offer.id,
          sourceHash,
          position,
          status: "pending",
        });
        continue;
      }
      byHash.delete(sourceHash);
      if (row.position !== position) moved.push({ id: row.id, position });
      const widths = new Set(row.files.map((file) => file.width));
      // Com tentativas e fora da fila, ela desistiu da versão: só a passada completa a devolve.
      if (
        row.status === "copied" &&
        row.nextAttemptAt === null &&
        row.attempts === 0 &&
        versions.some((version) => !widths.has(version.width))
      ) {
        incomplete.push(row.id);
      }
    }
    const gone = [...byHash.values()];
    for (const row of gone) released.push(row.id);
    // Saiu a última foto copiada e ainda há foto: a oferta espera a primeira nova.
    const copied = rows.filter((row) => row.status === "copied");
    if (planned.length > 0 && copied.length > 0 && copied.every((row) => gone.includes(row))) {
      replaced.push(offer.id);
    }
  }

  if (released.length > 0) {
    await tx.update(offerPhotos).set({ offerId: null }).where(idIn(offerPhotos.id, released));
  }
  if (moved.length > 0) {
    await tx.execute(sql`
      update ${offerPhotos} set position = moved.position
      from jsonb_to_recordset(${JSON.stringify(moved)}::jsonb) as moved(id uuid, position int)
      where ${offerPhotos.id} = moved.id`);
  }
  if (incomplete.length > 0) {
    await tx
      .update(offerPhotos)
      .set({ nextAttemptAt: now })
      .where(idIn(offerPhotos.id, incomplete));
  }
  for (let i = 0; i < added.length; i += INSERT_CHUNK) {
    await tx.insert(offerPhotos).values(added.slice(i, i + INSERT_CHUNK));
  }
  if (replaced.length > 0) {
    await tx.update(offers).set({ photosReadyAt: null }).where(idIn(offers.id, replaced));
  }
  await refreshPhotosReady(tx, offerIds, now);
}

/**
 * Põe no ar as ofertas com as fotos prontas (ADR-011, item 5). Nunca esconde:
 *
 * - sem foto a copiar, fica pronta na hora;
 * - na estreia, espera **todas** as fotos terem desfecho (copiada ou desistência), o que
 *   grava `photos_settled`, e precisa de ao menos uma copiada;
 * - depois disso, a primeira copiada basta (todas tinham desistido, ou foram trocadas).
 */
export async function refreshPhotosReady(
  tx: Tx,
  offerIds: readonly string[],
  now: Date,
): Promise<void> {
  await tx.execute(sql`
    with counted as (
      select o.id,
        o.photos_settled or count(p.id) filter (where p.status = 'pending') = 0 as settled,
        count(p.id) = 0 or count(p.id) filter (where p.status = 'copied') > 0 as enough
      from offers o left join offer_photos p on p.offer_id = o.id
      where ${idIn(sql`o.id`, offerIds)} and o.status = 'active'
      group by o.id
    )
    update offers set
      photos_settled = counted.settled,
      photos_ready_at = coalesce(offers.photos_ready_at,
        case when counted.settled and counted.enough then ${now.toISOString()}::timestamptz end)
    from counted
    where offers.id = counted.id and (
      offers.photos_settled <> counted.settled
      or (offers.photos_ready_at is null and counted.settled and counted.enough))`);
}

/**
 * Solta as fotos das ofertas retiradas: somem das páginas na hora, e o worker apaga os
 * arquivos no ciclo seguinte (cleanup.ts).
 */
export async function releaseOfferPhotos(tx: Tx, offerIds: readonly string[]): Promise<void> {
  if (offerIds.length === 0) return;
  await tx.update(offerPhotos).set({ offerId: null }).where(idIn(offerPhotos.offerId, offerIds));
}

/**
 * Uma passada completa terminou bem, então o site está no ar: as fotos que desistiram voltam
 * à fila. O último erro fica, para o painel mostrar o aviso até a foto ser copiada. Na oferta
 * que ainda não estreou (`photos_settled` falso), elas esperam o desfecho das outras: voltar
 * antes disso poderia manter sempre uma pendente, e a oferta nunca apareceria.
 */
export async function requeueFailedPhotos(tx: Tx, siteId: string, now: Date): Promise<void> {
  await tx
    .update(offerPhotos)
    .set({ status: "pending", attempts: 0, nextAttemptAt: null })
    .where(
      and(
        eq(offerPhotos.siteId, siteId),
        eq(offerPhotos.status, "failed"),
        sql`exists (select 1 from ${offers} where ${offers.id} = ${offerPhotos.offerId} and ${offers.photosSettled})`,
      ),
    );
  // A foto no ar que desistiu de uma versão (a que virou principal) volta do mesmo jeito.
  await tx
    .update(offerPhotos)
    .set({ attempts: 0, nextAttemptAt: now })
    .where(
      and(
        eq(offerPhotos.siteId, siteId),
        eq(offerPhotos.status, "copied"),
        isNull(offerPhotos.nextAttemptAt),
        gt(offerPhotos.attempts, 0),
        isNotNull(offerPhotos.offerId),
      ),
    );
}

/** Ofertas por transação ao pôr na fila as que já estavam gravadas. */
const STORED_BATCH = 200;

/**
 * Põe na fila as fotos das ofertas gravadas antes da cópia local (ADR-011): as ativas sem
 * `photos_ready_at` e sem nenhuma foto registrada. Sai do payload, sem falar com o site.
 * Devolve quantas ofertas entraram. Roda uma vez por início do worker.
 */
export async function queueStoredOffers(db: Db, maxPerOffer: number, now: Date): Promise<number> {
  const notQueued = and(
    eq(offers.status, "active"),
    isNull(offers.photosReadyAt),
    sql`not exists (select 1 from ${offerPhotos} where ${offerPhotos.offerId} = ${offers.id})`,
  );
  const sites = await db
    .selectDistinct({ id: offers.siteId })
    .from(offers)
    .where(notQueued)
    .orderBy(asc(offers.siteId));
  let total = 0;
  for (const { id: siteId } of sites) {
    for (;;) {
      const queued = await db.transaction(async (tx) => {
        await tx
          .select({ id: siteConnections.id })
          .from(siteConnections)
          .where(eq(siteConnections.id, siteId))
          .for("no key update");
        const batch = await tx
          .select({ id: offers.id, payload: offers.payload })
          .from(offers)
          .where(and(eq(offers.siteId, siteId), notQueued))
          .limit(STORED_BATCH);
        await syncOfferPhotos(
          tx,
          siteId,
          batch.map(({ id, payload }) => ({ id, payload: payload ?? {} })),
          maxPerOffer,
          now,
        );
        return batch.length;
      });
      total += queued;
      if (queued < STORED_BATCH) break;
    }
  }
  return total;
}
