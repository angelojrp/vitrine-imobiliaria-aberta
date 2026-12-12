import { and, inArray, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import { deleteOldAudit } from "../audit/log.js";
import { deleteExpiredSessions } from "../auth/sessions.js";
import type { Db } from "../db/client.js";
import {
  activationTokens,
  changeNotices,
  offers,
  siteConnections,
  siteReads,
  workerState,
} from "../db/schema.js";
import { retireAllSiteOffers, type Tx } from "../offers/store.js";
import { discardNoticesOfClosedSites } from "../sites/notices.js";
import { READABLE_STATUSES } from "../sites/states.js";

/**
 * Limpeza periódica do worker (ADR-003): roda a cada hora, sob um advisory lock, para
 * dois workers não limparem ao mesmo tempo. Cobre o painel (sessões e links vencidos,
 * auditoria além de AUDIT_RETENTION_DAYS) e as ofertas (#5): retirada das ofertas dos
 * sites sem leitura bem-sucedida há mais que SITE_STALE_RETIRE_AFTER, marcadores além
 * de TOMBSTONE_RETENTION_DAYS e histórico de leituras e avisos de mudança já atendidos além
 * de READ_LOG_RETENTION_DAYS (#94). Marcadores, histórico e avisos saem em lotes, com um teto por execução: o que sobra fica
 * para a hora seguinte, sem segurar uma transação longa.
 */

export const HOUSEKEEPING_INTERVAL_MS = 60 * 60 * 1000;
/** Chave do pg_try_advisory_lock da limpeza ("vitrine-housekeeping"). */
const LOCK_KEY = 7_211_042_001;
/** Links usados ficam um dia, para a tela de ativação responder "link inválido". */
const USED_TOKEN_GRACE_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Linhas apagadas por comando e comandos por tabela em cada execução. */
export const DELETE_BATCH = 1000;
export const MAX_BATCHES = 20;

export interface HousekeepingOptions {
  auditRetentionDays: number;
  /** Dias de guarda dos marcadores (TOMBSTONE_RETENTION_DAYS). */
  tombstoneRetentionDays: number;
  /** Dias de guarda do histórico de leituras (READ_LOG_RETENTION_DAYS). */
  readLogRetentionDays: number;
  /** Prazo sem sucesso para retirar as ofertas do site (SITE_STALE_RETIRE_AFTER). */
  siteStaleRetireAfterMs: number;
  workerId: string;
}

export interface HousekeepingResult {
  /** false quando outro worker já estava limpando. */
  ran: boolean;
  sessions: number;
  activationTokens: number;
  audit: number;
  /** Sites parados que tiveram as ofertas retiradas nesta execução. */
  staleSites: number;
  /** Ofertas retiradas desses sites. */
  staleOffersRemoved: number;
  tombstones: number;
  reads: number;
  /** Avisos de mudança antigos apagados. */
  notices: number;
}

const NOTHING: Omit<HousekeepingResult, "ran"> = {
  sessions: 0,
  activationTokens: 0,
  audit: 0,
  staleSites: 0,
  staleOffersRemoved: 0,
  tombstones: 0,
  reads: 0,
  notices: 0,
};

/**
 * Retira as ofertas ativas dos sites lidos (pending, approved ou suspended) sem
 * sucesso há mais que o prazo (ADR-003, item 2). A conexão é travada com SKIP LOCKED e
 * a condição é conferida de novo na trava. Um site com concessão em vigor também fica para
 * a próxima execução: entre duas páginas a passada não segura a trava, e retirar ali
 * apagaria as ofertas que ela acabou de confirmar (ADR-009, item 4). Sem nenhum sucesso
 * ainda, o prazo conta da conexão: as páginas são gravadas antes de a passada terminar.
 */
async function retireStaleSites(tx: Tx, limit: Date, now: Date) {
  const stale = await tx
    .select({ id: siteConnections.id })
    .from(siteConnections)
    .where(
      and(
        inArray(siteConnections.status, [...READABLE_STATUSES]),
        sql`coalesce(${siteConnections.lastSuccessAt}, ${siteConnections.reconnectedAt}, ${siteConnections.connectedAt}) < ${limit.toISOString()}::timestamptz`,
        or(isNull(siteConnections.leaseUntil), lte(siteConnections.leaseUntil, now)),
        sql`exists (select 1 from ${offers} where ${offers.siteId} = ${siteConnections.id} and ${offers.status} = 'active')`,
      ),
    )
    .for("no key update", { skipLocked: true });
  let removed = 0;
  for (const site of stale) removed += await retireAllSiteOffers(tx, site.id, now);
  return { sites: stale.length, removed };
}

/** Apaga em lotes as linhas que `where` escolhe, até MAX_BATCHES lotes. */
async function deleteInBatches(
  tx: Tx,
  table: typeof offers | typeof siteReads | typeof changeNotices,
  where: ReturnType<typeof sql>,
): Promise<number> {
  let total = 0;
  for (let batch = 0; batch < MAX_BATCHES; batch++) {
    const rows = await tx.execute<{ id: unknown }>(
      sql`delete from ${table} where ${table.id} in (select ${table.id} from ${table} where ${where} limit ${DELETE_BATCH}) returning ${table.id} as id`,
    );
    total += rows.length;
    if (rows.length < DELETE_BATCH) break;
  }
  return total;
}

export async function runHousekeeping(
  db: Db,
  options: HousekeepingOptions,
  now = new Date(),
): Promise<HousekeepingResult> {
  return db.transaction(async (tx) => {
    const [lock] = await tx.execute<{ locked: boolean }>(
      sql`select pg_try_advisory_xact_lock(${LOCK_KEY}) as locked`,
    );
    if (!lock?.locked) return { ran: false, ...NOTHING };
    const txDb = tx as unknown as Db;
    const sessions = await deleteExpiredSessions(txDb, now);
    const tokens = await tx
      .delete(activationTokens)
      .where(
        or(
          lt(activationTokens.expiresAt, now),
          and(
            isNotNull(activationTokens.usedAt),
            lt(activationTokens.usedAt, new Date(now.getTime() - USED_TOKEN_GRACE_MS)),
          ),
        ),
      )
      .returning({ tokenHash: activationTokens.tokenHash });
    const auditLimit = new Date(now.getTime() - options.auditRetentionDays * 24 * 60 * 60 * 1000);
    const audit = await deleteOldAudit(txDb, auditLimit);
    const stale = await retireStaleSites(
      tx,
      new Date(now.getTime() - options.siteStaleRetireAfterMs),
      now,
    );
    const tombstoneLimit = new Date(now.getTime() - options.tombstoneRetentionDays * DAY_MS);
    const tombstones = await deleteInBatches(
      tx,
      offers,
      sql`${offers.status} = 'removed' and ${offers.removedAt} < ${tombstoneLimit.toISOString()}::timestamptz`,
    );
    const readsLimit = new Date(now.getTime() - options.readLogRetentionDays * DAY_MS);
    const reads = await deleteInBatches(
      tx,
      siteReads,
      sql`${siteReads.startedAt} < ${readsLimit.toISOString()}::timestamptz`,
    );
    await discardNoticesOfClosedSites(tx, now);
    // O prazo é de pelo menos 1 dia, o que cobre as 24 h de descarte dos repetidos. Um
    // aviso pendente não é apagado, por mais antigo que seja.
    const notices = await deleteInBatches(
      tx,
      changeNotices,
      sql`${changeNotices.processedAt} is not null and ${changeNotices.receivedAt} < ${readsLimit.toISOString()}::timestamptz`,
    );
    await tx
      .insert(workerState)
      .values({ workerId: options.workerId, heartbeatAt: now, lastHousekeepingAt: now })
      .onConflictDoUpdate({ target: workerState.workerId, set: { lastHousekeepingAt: now } });
    return {
      ran: true,
      sessions,
      activationTokens: tokens.length,
      audit,
      staleSites: stale.sites,
      staleOffersRemoved: stale.removed,
      tombstones,
      reads,
      notices,
    };
  });
}

/** Tarefa do ciclo do worker: chama a limpeza quando passou o intervalo desde a última. */
export function housekeepingTask(
  db: Db,
  options: HousekeepingOptions & {
    log: { info: (obj: object, msg: string) => void };
    now?: () => Date;
  },
): () => Promise<void> {
  let lastRun = 0;
  return async () => {
    const now = options.now?.() ?? new Date();
    if (now.getTime() - lastRun < HOUSEKEEPING_INTERVAL_MS) return;
    lastRun = now.getTime();
    const result = await runHousekeeping(db, options, now);
    if (result.ran) options.log.info(result, "limpeza executada");
  };
}
