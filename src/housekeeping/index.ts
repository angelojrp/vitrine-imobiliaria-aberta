import { and, isNotNull, lt, or, sql } from "drizzle-orm";
import { deleteOldAudit } from "../audit/log.js";
import { deleteExpiredSessions } from "../auth/sessions.js";
import type { Db } from "../db/client.js";
import { activationTokens, workerState } from "../db/schema.js";

/**
 * Limpeza periódica do worker (ADR-003): roda a cada hora, sob um advisory lock, para
 * dois workers não limparem ao mesmo tempo. Hoje cobre o painel (sessões e links
 * vencidos, auditoria além de AUDIT_RETENTION_DAYS); marcadores, histórico de leituras
 * e retirada por site parado entram com a #5.
 */

export const HOUSEKEEPING_INTERVAL_MS = 60 * 60 * 1000;
/** Chave do pg_try_advisory_lock da limpeza ("vitrine-housekeeping"). */
const LOCK_KEY = 7_211_042_001;
/** Links usados ficam um dia, para a tela de ativação responder "link inválido". */
const USED_TOKEN_GRACE_MS = 24 * 60 * 60 * 1000;

export interface HousekeepingOptions {
  auditRetentionDays: number;
  workerId: string;
}

export interface HousekeepingResult {
  /** false quando outro worker já estava limpando. */
  ran: boolean;
  sessions: number;
  activationTokens: number;
  audit: number;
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
    if (!lock?.locked) return { ran: false, sessions: 0, activationTokens: 0, audit: 0 };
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
    await tx
      .insert(workerState)
      .values({ workerId: options.workerId, heartbeatAt: now, lastHousekeepingAt: now })
      .onConflictDoUpdate({ target: workerState.workerId, set: { lastHousekeepingAt: now } });
    return { ran: true, sessions, activationTokens: tokens.length, audit };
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
