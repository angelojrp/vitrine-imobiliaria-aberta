import { desc, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { type ReadWarning, siteReads } from "../db/schema.js";

/**
 * Histórico de leituras por site (ADR-003, item 3; #5). Cada leitura que reivindicou a
 * conexão deixa uma linha, gravada na mesma transação do resultado. Guarda contagens,
 * o código do resultado, o texto do erro e avisos com o id da oferta e o motivo: nunca
 * dados da oferta, URL, cabeçalho, chave ou corpo da resposta. A limpeza do worker
 * apaga as linhas além de READ_LOG_RETENTION_DAYS, e a remoção do site, as dele.
 */

/** Avisos guardados por leitura: um feed com milhares de ofertas recusadas não infla a linha. */
export const MAX_READ_WARNINGS = 100;

type Executor = Pick<Db, "insert">;

export interface ReadRecord {
  siteId: string;
  startedAt: Date;
  finishedAt: Date;
  result: string;
  httpStatus?: number | null;
  offersSeen?: number | null;
  offersUpserted?: number | null;
  offersRemoved?: number | null;
  offersRejected?: number | null;
  warnings?: ReadWarning[];
  error?: string | null;
}

export async function recordRead(executor: Executor, record: ReadRecord): Promise<void> {
  await executor.insert(siteReads).values({
    siteId: record.siteId,
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
    result: record.result,
    httpStatus: record.httpStatus ?? null,
    offersSeen: record.offersSeen ?? null,
    offersUpserted: record.offersUpserted ?? null,
    offersRemoved: record.offersRemoved ?? null,
    offersRejected: record.offersRejected ?? null,
    warnings: (record.warnings ?? []).slice(0, MAX_READ_WARNINGS),
    error: record.error ?? null,
  });
}

export interface ReadEntry {
  startedAt: Date;
  finishedAt: Date;
  result: string;
  httpStatus: number | null;
  offersSeen: number | null;
  offersUpserted: number | null;
  offersRemoved: number | null;
  offersRejected: number | null;
  warnings: ReadWarning[];
  error: string | null;
}

/** Leituras mais recentes de um site, para o painel. */
export async function listReads(db: Db, siteId: string, limit = 20): Promise<ReadEntry[]> {
  return db
    .select({
      startedAt: siteReads.startedAt,
      finishedAt: siteReads.finishedAt,
      result: siteReads.result,
      httpStatus: siteReads.httpStatus,
      offersSeen: siteReads.offersSeen,
      offersUpserted: siteReads.offersUpserted,
      offersRemoved: siteReads.offersRemoved,
      offersRejected: siteReads.offersRejected,
      warnings: siteReads.warnings,
      error: siteReads.error,
    })
    .from(siteReads)
    .where(eq(siteReads.siteId, siteId))
    .orderBy(desc(siteReads.startedAt), desc(siteReads.id))
    .limit(limit);
}
