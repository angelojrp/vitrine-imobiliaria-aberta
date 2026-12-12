import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { siteConnections } from "../db/schema.js";
import type { Tx } from "../offers/store.js";
import { isReadable, READABLE_STATUSES } from "./states.js";

/**
 * Concessão de leitura de um site (ADR-001, item 4; ADR-009, item 6). Quem a tem é o único
 * a falar com o feed daquele site. Ela é curta (o prazo de um pedido mais uma folga) e é
 * renovada antes de cada pedido, então um worker que cai libera o site em pouco tempo,
 * qualquer que seja o tamanho do catálogo.
 */

/** Folga da concessão além do prazo do pedido: cobre a validação e a gravação da página. */
export const LEASE_MARGIN_MS = 60_000;

/** A concessão de uma leitura. `leaseUntil` muda a cada renovação e identifica o dono. */
export interface Lease {
  siteId: string;
  /** key_version da reivindicação: outra significa que a conexão foi reconectada. */
  keyVersion: number;
  leaseUntil: Date;
}

/** Por que a leitura precisa parar sem gravar. */
export type LeaseLoss =
  /** O site foi removido. */
  | "not_found"
  /** A conexão foi recusada ou encerrada. */
  | "closed"
  /** A conexão foi reconectada: a chave desta leitura é a anterior. */
  | "reconnected"
  /** A concessão venceu e outra leitura assumiu o site. */
  | "lease_lost";

/** Prazo de uma concessão dada ou renovada agora. */
export function leaseDeadline(now: Date, requestTimeoutMs: number): Date {
  return new Date(now.getTime() + requestTimeoutMs + LEASE_MARGIN_MS);
}

const guardColumns = {
  status: siteConnections.status,
  keyVersion: siteConnections.keyVersion,
  leaseUntil: siteConnections.leaseUntil,
  consecutiveFailures: siteConnections.consecutiveFailures,
  nextReadAt: siteConnections.nextReadAt,
  lastReadAt: siteConnections.lastReadAt,
};

type GuardRow = Pick<
  typeof siteConnections.$inferSelect,
  "status" | "keyVersion" | "leaseUntil" | "consecutiveFailures" | "nextReadAt" | "lastReadAt"
>;

function lossOf(site: GuardRow | undefined, lease: Lease): LeaseLoss | null {
  if (!site) return "not_found";
  if (!isReadable(site.status)) return "closed";
  if (site.keyVersion !== lease.keyVersion) return "reconnected";
  if (site.leaseUntil?.getTime() !== lease.leaseUntil.getTime()) return "lease_lost";
  return null;
}

/**
 * Trava a conexão e confere o estado, a `key_version` e a concessão. Toda gravação de uma
 * leitura começa por aqui. `FOR NO KEY UPDATE` não bloqueia quem só referencia o site por
 * chave estrangeira (ADR-009, item 7).
 */
export async function lockLeased(
  tx: Tx,
  lease: Lease,
): Promise<{ site: GuardRow; loss: null } | { loss: LeaseLoss }> {
  const [site] = await tx
    .select(guardColumns)
    .from(siteConnections)
    .where(eq(siteConnections.id, lease.siteId))
    .for("no key update");
  const loss = lossOf(site, lease);
  return loss === null ? { site: site as GuardRow, loss } : { loss };
}

/**
 * Renova a concessão antes de um pedido, só se ela ainda for desta leitura, com a mesma
 * chave e num estado legível. Sem linha alterada, diz por que a leitura precisa parar.
 */
export async function renewLease(
  db: Db,
  lease: Lease,
  leaseUntil: Date,
): Promise<{ lease: Lease; loss: null } | { loss: LeaseLoss }> {
  const renewed = await db
    .update(siteConnections)
    .set({ leaseUntil })
    .where(
      and(
        eq(siteConnections.id, lease.siteId),
        eq(siteConnections.leaseUntil, lease.leaseUntil),
        eq(siteConnections.keyVersion, lease.keyVersion),
        inArray(siteConnections.status, [...READABLE_STATUSES]),
      ),
    )
    .returning({ id: siteConnections.id });
  if (renewed.length > 0) return { lease: { ...lease, leaseUntil }, loss: null };
  const [site] = await db
    .select(guardColumns)
    .from(siteConnections)
    .where(eq(siteConnections.id, lease.siteId));
  return { loss: lossOf(site, lease) ?? "lease_lost" };
}

/** Libera a concessão, se ainda for desta leitura. */
export async function releaseLease(executor: Pick<Db, "update">, lease: Lease): Promise<void> {
  await executor
    .update(siteConnections)
    .set({ leaseUntil: null })
    .where(
      and(eq(siteConnections.id, lease.siteId), eq(siteConnections.leaseUntil, lease.leaseUntil)),
    );
}
