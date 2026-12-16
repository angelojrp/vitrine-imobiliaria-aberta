import { and, desc, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { type ReadKind, type ReadWarning, siteReads } from "../db/schema.js";

/**
 * Histórico de leituras por site (ADR-003, item 3; #5; ADR-009, item 8). Cada leitura que
 * reivindicou a conexão deixa uma linha, gravada na mesma transação do resultado; a
 * passada interrompida registra o que fez até parar. Cada grupo de avisos atendido deixa
 * uma linha `notices`, inclusive no meio de uma passada (#94). Guarda contagens, o código do
 * resultado, o texto do erro e avisos com o id da oferta e o motivo: nunca dados da
 * oferta, URL, cabeçalho, chave, cursor ou corpo da resposta. A limpeza do worker apaga
 * as linhas além de READ_LOG_RETENTION_DAYS, e a remoção do site, as dele.
 */

/** Avisos guardados por leitura: um feed com milhares de ofertas recusadas não infla a linha. */
export const MAX_READ_WARNINGS = 100;

type Executor = Pick<Db, "insert">;

export interface ReadRecord {
  siteId: string;
  /** Padrão: `full`, a passada completa. */
  kind?: ReadKind;
  startedAt: Date;
  finishedAt: Date;
  result: string;
  httpStatus?: number | null;
  /** Páginas lidas e gravadas. */
  pages?: number | null;
  /** Buscas por ids respondidas (só em `notices`). */
  lookups?: number | null;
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
    kind: record.kind ?? "full",
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
    result: record.result,
    httpStatus: record.httpStatus ?? null,
    pages: record.pages ?? null,
    lookups: record.lookups ?? null,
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
  pages: number | null;
  offersSeen: number | null;
  offersUpserted: number | null;
  offersRemoved: number | null;
  offersRejected: number | null;
  warnings: ReadWarning[];
  error: string | null;
}

/** Passadas completas mais recentes de um site, para o painel. */
export async function listReads(db: Db, siteId: string, limit = 20): Promise<ReadEntry[]> {
  return db
    .select({
      startedAt: siteReads.startedAt,
      finishedAt: siteReads.finishedAt,
      result: siteReads.result,
      httpStatus: siteReads.httpStatus,
      pages: siteReads.pages,
      offersSeen: siteReads.offersSeen,
      offersUpserted: siteReads.offersUpserted,
      offersRemoved: siteReads.offersRemoved,
      offersRejected: siteReads.offersRejected,
      warnings: siteReads.warnings,
      error: siteReads.error,
    })
    .from(siteReads)
    .where(and(eq(siteReads.siteId, siteId), eq(siteReads.kind, "full")))
    .orderBy(desc(siteReads.startedAt), desc(siteReads.id))
    .limit(limit);
}
