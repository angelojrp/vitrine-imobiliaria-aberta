import { and, desc, eq, gte, inArray, isNull, lt, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  type ConnectionStatus,
  changeNotices,
  type NoticeResult,
  type NoticeType,
  siteConnections,
} from "../db/schema.js";
import { CLOSED_STATUSES, isReadable } from "./states.js";

/**
 * Avisos de mudança de um site (ADR-009, itens 7 e 8; #94): a tabela `change_notices` é a
 * fila e o registro. Aqui ficam as gravações; quem atende os avisos é src/feed/notices.ts.
 *
 * O aviso é só uma pista: nada aqui publica, retira ou encerra. `enqueueNotice` não altera
 * `site_connections`, para a rota que a chama não esperar a gravação de uma página.
 */

type Executor = Pick<Db, "select" | "insert" | "update">;

/** Falhas seguidas até o aviso sair da fila: depois delas, a passada cobre o que faltou. */
export const MAX_NOTICE_ATTEMPTS = 5;

/** Avisos atendidos de uma vez; os que sobram ficam para a reivindicação seguinte. */
export const NOTICE_GROUP_LIMIT = 200;

/** Um aviso já validado pelo esquema `change-notice-v1`. */
export interface ChangeNotice {
  eventId: string;
  type: NoticeType;
  /** Só em `offers.changed`: de 1 a 100 ids. */
  offerIds?: readonly string[];
  occurredAt: Date;
}

/** A conexão dona do `connection_token`, como a rota a leu. */
export interface NoticeSite {
  id: string;
  status: ConnectionStatus;
  keyVersion: number;
}

export type EnqueueOutcome =
  /** Gravado: o worker o atende no próximo ciclo. */
  | "queued"
  /** O mesmo `eventId` já tinha chegado neste site: só soma a repetição. */
  | "repeated"
  /** A conexão está recusada ou encerrada: gravado como descartado. */
  | "discarded";

/**
 * Enfileira um aviso já autenticado e validado. Não chama nenhum site. Um `eventId`
 * repetido não volta para a fila, mesmo que o primeiro já tenha sido atendido.
 */
export async function enqueueNotice(
  db: Pick<Db, "insert">,
  site: NoticeSite,
  notice: ChangeNotice,
  now = new Date(),
): Promise<EnqueueOutcome> {
  const open = isReadable(site.status);
  const [row] = await db
    .insert(changeNotices)
    .values({
      siteId: site.id,
      eventId: notice.eventId,
      keyVersion: site.keyVersion,
      type: notice.type,
      offerIds: [...(notice.offerIds ?? [])],
      occurredAt: notice.occurredAt,
      receivedAt: now,
      ...(open ? {} : { processedAt: now, result: "connection_closed" as const }),
    })
    .onConflictDoUpdate({
      target: [changeNotices.siteId, changeNotices.eventId],
      set: { repeats: sql`${changeNotices.repeats} + 1` },
    })
    .returning({ repeats: changeNotices.repeats });
  if (row && row.repeats > 0) return "repeated";
  return open ? "queued" : "discarded";
}

export interface PendingNotice {
  id: number;
  eventId: string;
  type: NoticeType;
  offerIds: string[];
}

/** Avisos com estes ids. A lista vai como um só parâmetro jsonb, sem limite de itens. */
function noticeIdIn(ids: readonly number[]): SQL {
  return sql`${changeNotices.id} in (select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)::bigint)`;
}

/** Descarta os avisos recebidos antes da última reconexão: a chave deles não vale mais. */
async function discardReconnected(
  executor: Executor,
  siteId: string,
  keyVersion: number,
  now: Date,
): Promise<void> {
  await executor
    .update(changeNotices)
    .set({ processedAt: now, result: "reconnected" })
    .where(
      and(
        eq(changeNotices.siteId, siteId),
        isNull(changeNotices.processedAt),
        lt(changeNotices.keyVersion, keyVersion),
      ),
    );
}

/**
 * O próximo grupo de avisos pendentes do site: `connection.revoked` primeiro, depois os
 * mais antigos. `except` deixa de fora os que a passada em andamento já cobre.
 */
export async function pendingNotices(
  db: Db,
  siteId: string,
  keyVersion: number,
  now: Date,
  except: readonly number[] = [],
): Promise<PendingNotice[]> {
  await discardReconnected(db, siteId, keyVersion, now);
  return db
    .select({
      id: changeNotices.id,
      eventId: changeNotices.eventId,
      type: changeNotices.type,
      offerIds: changeNotices.offerIds,
    })
    .from(changeNotices)
    .where(
      and(
        eq(changeNotices.siteId, siteId),
        isNull(changeNotices.processedAt),
        // Um aviso de uma chave mais nova fica para quem tem a chave nova.
        eq(changeNotices.keyVersion, keyVersion),
        ...(except.length > 0 ? [sql`not (${noticeIdIn(except)})`] : []),
      ),
    )
    .orderBy(
      sql`(${changeNotices.type} = 'connection.revoked') desc`,
      changeNotices.receivedAt,
      changeNotices.id,
    )
    .limit(NOTICE_GROUP_LIMIT);
}

/**
 * Todos os avisos pendentes agora, com o tipo e as falhas: o que uma passada que começa vai cobrir.
 * A fotografia é pelos ids, não pelo horário, para não depender do relógio do web.
 */
export async function noticesToCover(
  db: Db,
  siteId: string,
  keyVersion: number,
  now: Date,
): Promise<{ id: number; type: NoticeType; attempts: number }[]> {
  await discardReconnected(db, siteId, keyVersion, now);
  return db
    .select({ id: changeNotices.id, type: changeNotices.type, attempts: changeNotices.attempts })
    .from(changeNotices)
    .where(
      and(
        eq(changeNotices.siteId, siteId),
        isNull(changeNotices.processedAt),
        eq(changeNotices.keyVersion, keyVersion),
      ),
    );
}

/** Grava o resultado dos avisos que ainda estão pendentes. */
export async function resolveNotices(
  executor: Executor,
  ids: readonly number[],
  result: NoticeResult,
  now: Date,
): Promise<void> {
  if (ids.length === 0) return;
  await executor
    .update(changeNotices)
    .set({ processedAt: now, result })
    .where(and(noticeIdIn(ids), isNull(changeNotices.processedAt)));
}

/**
 * Resolve os avisos que qualquer resposta `200` do feed, pedida depois deles, responde: o
 * anunciante veio nela, e a chave continua valendo.
 */
export async function settleByResponse(
  executor: Executor,
  notices: readonly { id: number; type: NoticeType }[],
  now: Date,
): Promise<void> {
  const ids = (type: NoticeType) => notices.filter((n) => n.type === type).map((n) => n.id);
  await resolveNotices(executor, ids("advertiser.changed"), "done", now);
  await resolveNotices(executor, ids("connection.revoked"), "not_confirmed", now);
}

/**
 * Soma uma falha nos avisos do grupo que continuam pendentes. Na quinta, o aviso sai da
 * fila. Devolve o maior número de falhas e quantos saíram.
 */
export async function failNotices(
  executor: Executor,
  ids: readonly number[],
  now: Date,
): Promise<{ attempts: number; gaveUp: number }> {
  const pending = and(noticeIdIn(ids), isNull(changeNotices.processedAt));
  const failed = await executor
    .update(changeNotices)
    .set({ attempts: sql`${changeNotices.attempts} + 1` })
    .where(pending)
    .returning({ attempts: changeNotices.attempts });
  const gaveUp = await executor
    .update(changeNotices)
    .set({ processedAt: now, result: "gave_up" })
    .where(and(pending, gte(changeNotices.attempts, MAX_NOTICE_ATTEMPTS)))
    .returning({ id: changeNotices.id });
  return { attempts: Math.max(0, ...failed.map((n) => n.attempts)), gaveUp: gaveUp.length };
}

/**
 * Descarta os avisos pendentes de um site cuja conexão mudou: recusada, encerrada ou
 * reconectada (que já agenda uma passada). Roda na transação da mudança.
 */
export async function discardPendingNotices(
  executor: Executor,
  siteId: string,
  result: "connection_closed" | "reconnected",
  now: Date,
): Promise<void> {
  await executor
    .update(changeNotices)
    .set({ processedAt: now, result })
    .where(and(eq(changeNotices.siteId, siteId), isNull(changeNotices.processedAt)));
}

/**
 * O feed respondeu `401` e a conexão foi encerrada: o aviso de desligamento se confirmou, e
 * os demais pendentes são descartados.
 */
export async function closeNoticesByFeed(
  executor: Executor,
  siteId: string,
  now: Date,
): Promise<void> {
  await executor
    .update(changeNotices)
    .set({
      processedAt: now,
      result: sql`case when ${changeNotices.type} = 'connection.revoked' then 'done' else 'connection_closed' end`,
    })
    .where(and(eq(changeNotices.siteId, siteId), isNull(changeNotices.processedAt)));
}

/**
 * Descarta os avisos pendentes de conexões fechadas. Só sobra algum quando o aviso foi
 * gravado ao mesmo tempo em que a conexão fechava; a limpeza chama isto.
 */
export async function discardNoticesOfClosedSites(executor: Executor, now: Date): Promise<number> {
  const closed = executor
    .select({ id: siteConnections.id })
    .from(siteConnections)
    .where(inArray(siteConnections.status, [...CLOSED_STATUSES]));
  const discarded = await executor
    .update(changeNotices)
    .set({ processedAt: now, result: "connection_closed" })
    .where(and(isNull(changeNotices.processedAt), inArray(changeNotices.siteId, closed)))
    .returning({ id: changeNotices.id });
  return discarded.length;
}

export interface NoticeEntry {
  type: NoticeType;
  offerCount: number;
  receivedAt: Date;
  repeats: number;
  attempts: number;
  /** null enquanto o aviso está pendente. */
  processedAt: Date | null;
  result: NoticeResult | null;
}

/** Avisos mais recentes de um site, para o painel. */
export async function listNotices(db: Db, siteId: string, limit = 20): Promise<NoticeEntry[]> {
  return db
    .select({
      type: changeNotices.type,
      offerCount: sql<number>`cardinality(${changeNotices.offerIds})`,
      receivedAt: changeNotices.receivedAt,
      repeats: changeNotices.repeats,
      attempts: changeNotices.attempts,
      processedAt: changeNotices.processedAt,
      result: changeNotices.result,
    })
    .from(changeNotices)
    .where(eq(changeNotices.siteId, siteId))
    .orderBy(desc(changeNotices.receivedAt), desc(changeNotices.id))
    .limit(limit);
}
