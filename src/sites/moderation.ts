import { asc, eq, inArray, sql } from "drizzle-orm";
import { type Actor, type AuditAction, recordAudit } from "../audit/log.js";
import type { Db } from "../db/client.js";
import {
  adhesionTerms,
  type ConnectionKind,
  type ConnectionStatus,
  siteConnections,
} from "../db/schema.js";
import { retireAllSiteOffers } from "../offers/store.js";
import { discardPendingNotices } from "./notices.js";
import { CLOSED_STATUSES, isReadable, MAX_STATUS_MESSAGE } from "./states.js";

/**
 * Moderação das conexões pelo operador (ADR-008, itens 6 e 8): aprovar, recusar,
 * suspender, reativar, encerrar, ler agora e remover. Cada ação trava a linha, confere
 * o estado e grava a auditoria na mesma transação. A revogação da chave, que fala com
 * a instalação, fica fora da transação (src/sites/revocation.ts).
 */

export type SiteErrorCode =
  | "not_found"
  | "invalid_state"
  | "invalid_message"
  | "leased"
  | "revocation_pending";

export class SiteError extends Error {
  constructor(readonly code: SiteErrorCode) {
    super(`ação sobre o site recusada: ${code}`);
    this.name = "SiteError";
  }
}

/** Sem as esperas depois de uma falha, a do feed e a das fotos (ADR-011, item 4). */
const NO_WAIT = { retryAt: null, photosRetryAt: null, photosFailures: 0 };

/** Quem pede a ação: uma conta do painel (com o IP) ou o CLI. */
export type SiteRequester = Extract<Actor, { kind: "account" } | { kind: "cli" }>;

export type StatusAction = "approve" | "reject" | "suspend" | "reactivate" | "end";

interface Transition {
  from: readonly ConnectionStatus[];
  to: ConnectionStatus;
  audit: AuditAction;
  /** Aceita a mensagem do operador para o endpoint de status. */
  message: boolean;
}

/**
 * Transições permitidas (ADR-008, item 6). Recusar só vale para pending; encerrar,
 * para qualquer estado ativo.
 */
export const TRANSITIONS: Readonly<Record<StatusAction, Transition>> = {
  approve: { from: ["pending"], to: "approved", audit: "site.approved", message: false },
  reject: { from: ["pending"], to: "rejected", audit: "site.rejected", message: true },
  suspend: { from: ["approved"], to: "suspended", audit: "site.suspended", message: true },
  reactivate: { from: ["suspended"], to: "approved", audit: "site.reactivated", message: false },
  end: {
    from: ["pending", "approved", "suspended"],
    to: "ended",
    audit: "site.ended",
    message: true,
  },
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Controle (menos quebra de linha e tabulação) não entra num texto simples. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: é a lista de controles recusados
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

/**
 * Mensagem do operador: texto simples de até 500 caracteres. Vazia vira null (o
 * endpoint usa o texto padrão do estado).
 */
export function normalizeStatusMessage(raw: string | undefined | null): string | null {
  const text = (raw ?? "").replace(/\r\n?/g, "\n").trim();
  if (text === "") return null;
  if (CONTROL.test(text) || [...text].length > MAX_STATUS_MESSAGE) {
    throw new SiteError("invalid_message");
  }
  return text;
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

async function lockSite(tx: Tx, id: string) {
  if (!UUID.test(id)) return null;
  const [row] = await tx
    .select({
      id: siteConnections.id,
      baseUrl: siteConnections.baseUrl,
      kind: siteConnections.kind,
      status: siteConnections.status,
      leaseUntil: siteConnections.leaseUntil,
      hasKey: sql<boolean>`${siteConnections.keyCiphertext} is not null`,
      revocationPending: siteConnections.revocationPending,
    })
    .from(siteConnections)
    .where(eq(siteConnections.id, id))
    .for("update");
  return row ?? null;
}

export interface StatusChange {
  id: string;
  origin: string;
  previous: ConnectionStatus;
  status: ConnectionStatus;
  /** A chave precisa ser revogada na instalação (recusa ou encerramento). */
  revoke: boolean;
}

/**
 * Muda o estado da conexão. Recusar e encerrar param a leitura (sem next_read_at e
 * sem concessão), retiram todas as ofertas como marcadores na mesma transação (ADR-003,
 * item 2), descartam os avisos pendentes e marcam a revogação pendente; quem chama tenta
 * revogar em seguida.
 * Suspender só esconde as ofertas. Reativar agenda leitura imediata.
 */
export async function changeStatus(
  db: Db,
  requester: SiteRequester,
  id: string,
  action: StatusAction,
  rawMessage: string | undefined,
  now = new Date(),
): Promise<StatusChange> {
  const transition = TRANSITIONS[action];
  const message = transition.message ? normalizeStatusMessage(rawMessage) : null;
  return db.transaction(async (tx) => {
    const site = await lockSite(tx, id);
    if (!site) throw new SiteError("not_found");
    if (!transition.from.includes(site.status)) throw new SiteError("invalid_state");
    const closing = CLOSED_STATUSES.includes(transition.to);
    // Um adaptador não tem revogação: a chave é do operador, e a vitrine só apaga a cópia.
    const revoke = closing && site.hasKey && site.kind === "oauth";
    await tx
      .update(siteConnections)
      .set({
        status: transition.to,
        statusChangedAt: now,
        statusMessage: message,
        updatedAt: now,
        ...(closing
          ? {
              nextReadAt: null,
              retryAt: null,
              leaseUntil: null,
              revocationPending: revoke,
              ...(site.kind === "adapter" ? { keyCiphertext: null, keyLast4: null } : {}),
              revocationAttempts: 0,
              revocationFailedAt: null,
            }
          : {}),
        ...(action === "reactivate" ? { nextReadAt: now, ...NO_WAIT } : {}),
      })
      .where(eq(siteConnections.id, site.id));
    const offersRemoved = closing ? await retireAllSiteOffers(tx, site.id, now) : 0;
    if (closing) await discardPendingNotices(tx, site.id, "connection_closed", now);
    await recordAudit(tx, {
      actor: requester,
      action: transition.audit,
      target: { type: "site", id: site.id },
      details: {
        origin: site.baseUrl,
        previousStatus: site.status,
        status: transition.to,
        withMessage: message !== null,
        ...(closing ? { offersRemoved } : {}),
      },
      at: now,
    });
    return {
      id: site.id,
      origin: site.baseUrl,
      previous: site.status,
      status: transition.to,
      revoke,
    };
  });
}

/**
 * Ler agora: agenda a leitura para já (o worker a faz no próximo ciclo, #5) e limpa a
 * espera depois de uma falha, do feed e das fotos. Respeita a concessão: um site que está sendo lido não é agendado de novo.
 */
export async function requestReadNow(
  db: Db,
  requester: SiteRequester,
  id: string,
  now = new Date(),
): Promise<void> {
  await db.transaction(async (tx) => {
    const site = await lockSite(tx, id);
    if (!site) throw new SiteError("not_found");
    if (!isReadable(site.status)) throw new SiteError("invalid_state");
    if (site.leaseUntil && site.leaseUntil.getTime() > now.getTime()) {
      throw new SiteError("leased");
    }
    await tx
      .update(siteConnections)
      .set({ nextReadAt: now, ...NO_WAIT, updatedAt: now })
      .where(eq(siteConnections.id, site.id));
    await recordAudit(tx, {
      actor: requester,
      action: "site.read_requested",
      target: { type: "site", id: site.id },
      details: { origin: site.baseUrl, status: site.status },
      at: now,
    });
  });
}

/**
 * Remove o registro de uma conexão recusada ou encerrada (ADR-003, item 2): o site e,
 * pela chave estrangeira em cascata, os marcadores das ofertas (#44) e o histórico de
 * leituras (#5). Com a revogação ainda pendente, a chave cifrada é
 * necessária para tentar de novo, e a remoção espera.
 * A auditoria guarda só o id e o domínio.
 */
export async function deleteSite(
  db: Db,
  requester: SiteRequester,
  id: string,
  now = new Date(),
): Promise<{ host: string }> {
  return db.transaction(async (tx) => {
    const site = await lockSite(tx, id);
    if (!site) throw new SiteError("not_found");
    if (!CLOSED_STATUSES.includes(site.status)) throw new SiteError("invalid_state");
    if (site.revocationPending) throw new SiteError("revocation_pending");
    await tx.delete(siteConnections).where(eq(siteConnections.id, site.id));
    const host = new URL(site.baseUrl).host;
    await recordAudit(tx, {
      actor: requester,
      action: "site.deleted",
      target: { type: "site", id: site.id },
      details: { host, status: site.status },
      at: now,
    });
    return { host };
  });
}

// ── Consultas do painel ─────────────────────────────────────────────────────────

export interface SiteSummary {
  id: string;
  kind: ConnectionKind;
  baseUrl: string;
  status: ConnectionStatus;
  statusChangedAt: Date;
  revocationPending: boolean;
  advertiser: unknown;
  offerCount: number;
  lastSuccessAt: Date | null;
  lastError: string | null;
  consecutiveFailures: number;
  /** O site autorizou agentes? null enquanto não se sabe (ADR-015, item 5). */
  agentsAuthorized: boolean | null;
}

const summaryColumns = {
  id: siteConnections.id,
  kind: siteConnections.kind,
  baseUrl: siteConnections.baseUrl,
  status: siteConnections.status,
  statusChangedAt: siteConnections.statusChangedAt,
  revocationPending: siteConnections.revocationPending,
  advertiser: siteConnections.advertiser,
  offerCount: siteConnections.offerCount,
  lastSuccessAt: siteConnections.lastSuccessAt,
  lastError: siteConnections.lastError,
  consecutiveFailures: siteConnections.consecutiveFailures,
  agentsAuthorized: siteConnections.agentsAuthorized,
};

/** Conexões de um estado (ou todas), as mais antigas no estado primeiro. */
export async function listSites(db: Db, status: ConnectionStatus | null): Promise<SiteSummary[]> {
  return db
    .select(summaryColumns)
    .from(siteConnections)
    .where(status ? eq(siteConnections.status, status) : undefined)
    .orderBy(asc(siteConnections.statusChangedAt), asc(siteConnections.baseUrl));
}

/** Quantas conexões há em cada estado. */
export async function countByStatus(db: Db): Promise<Record<ConnectionStatus, number>> {
  const rows = await db
    .select({ status: siteConnections.status, total: sql<number>`count(*)::int` })
    .from(siteConnections)
    .groupBy(siteConnections.status);
  const counts: Record<ConnectionStatus, number> = {
    pending: 0,
    approved: 0,
    suspended: 0,
    rejected: 0,
    ended: 0,
  };
  for (const row of rows) counts[row.status] = row.total;
  return counts;
}

export interface SiteDetail extends SiteSummary {
  /** Endereço do feed, mostrado só no adaptador (é da rede do operador). */
  feedEndpoint: string;
  authorizationNote: string | null;
  statusMessage: string | null;
  keyLast4: string | null;
  hasKey: boolean;
  revocationAttempts: number;
  revocationFailedAt: Date | null;
  termsVersion: string;
  termsAcceptedAt: Date;
  /** O texto da versão aceita está guardado (publicada no painel, ADR-012). */
  termsStored: boolean;
  connectedAt: Date;
  reconnectedAt: Date | null;
  nextReadAt: Date | null;
  retryAt: Date | null;
  leaseUntil: Date | null;
  lastReadAt: Date | null;
  lastResult: string | null;
}

/** Detalhe de uma conexão para o painel. Nunca traz a chave cifrada nem o hash do token. */
export async function getSite(db: Db, id: string): Promise<SiteDetail | null> {
  if (!UUID.test(id)) return null;
  const [row] = await db
    .select({
      ...summaryColumns,
      feedEndpoint: siteConnections.feedEndpoint,
      authorizationNote: siteConnections.authorizationNote,
      statusMessage: siteConnections.statusMessage,
      keyLast4: siteConnections.keyLast4,
      hasKey: sql<boolean>`${siteConnections.keyCiphertext} is not null`,
      revocationAttempts: siteConnections.revocationAttempts,
      revocationFailedAt: siteConnections.revocationFailedAt,
      termsVersion: siteConnections.termsVersion,
      termsAcceptedAt: siteConnections.termsAcceptedAt,
      termsStored: sql<boolean>`exists (select 1 from ${adhesionTerms} where ${adhesionTerms.version} = ${siteConnections.termsVersion})`,
      connectedAt: siteConnections.connectedAt,
      reconnectedAt: siteConnections.reconnectedAt,
      nextReadAt: siteConnections.nextReadAt,
      retryAt: siteConnections.retryAt,
      leaseUntil: siteConnections.leaseUntil,
      lastReadAt: siteConnections.lastReadAt,
      lastResult: siteConnections.lastResult,
    })
    .from(siteConnections)
    .where(eq(siteConnections.id, id));
  return row ?? null;
}

/** Conexões com a revogação pendente (para o worker). */
export async function pendingRevocations(db: Db) {
  return db
    .select({
      id: siteConnections.id,
      revocationAttempts: siteConnections.revocationAttempts,
      statusChangedAt: siteConnections.statusChangedAt,
    })
    .from(siteConnections)
    .where(
      sql`${siteConnections.revocationPending} and ${inArray(siteConnections.status, [...CLOSED_STATUSES])}`,
    )
    .orderBy(asc(siteConnections.statusChangedAt), asc(siteConnections.id));
}
