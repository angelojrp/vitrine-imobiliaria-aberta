import { desc } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { workerState } from "../db/schema.js";

/** Idade máxima do batimento para o worker ser considerado saudável. */
export const HEARTBEAT_MAX_AGE_MS = 2 * 60 * 1000;

/** Grava o batimento do worker (um registro por worker_id). */
export async function writeHeartbeat(db: Db, workerId: string, now = new Date()): Promise<void> {
  await db
    .insert(workerState)
    .values({ workerId, heartbeatAt: now })
    .onConflictDoUpdate({ target: workerState.workerId, set: { heartbeatAt: now } });
}

/** Batimento mais recente entre todos os workers, ou null se nenhum gravou ainda. */
export async function latestHeartbeat(db: Db): Promise<Date | null> {
  const rows = await db
    .select({ heartbeatAt: workerState.heartbeatAt })
    .from(workerState)
    .orderBy(desc(workerState.heartbeatAt))
    .limit(1);
  return rows[0]?.heartbeatAt ?? null;
}

/** true quando o batimento de algum worker tem menos de HEARTBEAT_MAX_AGE_MS. */
export async function isWorkerHealthy(db: Db, now = new Date()): Promise<boolean> {
  const last = await latestHeartbeat(db);
  return last !== null && now.getTime() - last.getTime() < HEARTBEAT_MAX_AGE_MS;
}
