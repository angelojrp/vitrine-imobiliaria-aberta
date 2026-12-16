import { and, desc, eq, inArray, lt, type SQL } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { type ActorKind, accounts, auditLog } from "../db/schema.js";

/**
 * Auditoria do painel (ADR-002, item 6; ADR-008, item 8). A gravação acontece na mesma
 * transação da ação, e `details` nunca guarda segredo (senha, código, token ou chave).
 */

/** Ações auditadas. O identificador fica em inglês; o rótulo, em português. */
export const AUDIT_ACTIONS = {
  "auth.login": "Entrada",
  "auth.login_failed": "Falha de entrada",
  "auth.login_throttled": "Entrada recusada pela espera",
  "auth.logout": "Saída",
  "account.created": "Conta criada",
  "account.activated": "Conta ativada",
  "account.blocked": "Conta bloqueada",
  "account.unblocked": "Conta desbloqueada",
  "account.role_changed": "Papel alterado",
  "account.access_reset": "Acesso redefinido",
  "account.totp_registered": "Código de verificação cadastrado",
  "site.connected": "Site conectado",
  "site.reconnected": "Site reconectado",
  "site.adapter_added": "Adaptador cadastrado",
  "site.adapter_updated": "Adaptador alterado",
  "site.approved": "Conexão aprovada",
  "site.rejected": "Conexão recusada",
  "site.suspended": "Conexão suspensa",
  "site.reactivated": "Conexão reativada",
  "site.ended": "Conexão encerrada",
  "site.ended_by_feed": "Conexão encerrada pelo feed (chave recusada)",
  "site.key_revoked": "Chave revogada na instalação",
  "site.revocation_failed": "Revogação da chave sem sucesso",
  "site.read_requested": "Leitura imediata pedida",
  "site.deleted": "Registro do site removido",
  "terms.draft_saved": "Rascunho do termo de adesão salvo",
  "terms.published": "Termo de adesão publicado",
  "city.released": "Município liberado",
  "city.closed": "Município fechado",
  "publication.mode_changed": "Modo de publicação alterado",
  "publication.threshold_changed": "Limite de referência alterado",
  "api_key.created": "Chave da API criada",
  "api_key.revoked": "Chave da API revogada",
} as const;
export type AuditAction = keyof typeof AUDIT_ACTIONS;

export const ACTOR_LABELS: Readonly<Record<Exclude<ActorKind, "account">, string>> = {
  cli: "Linha de comando",
  system: "Sistema",
  anonymous: "Visitante",
};

/** Quem agiu: uma conta (com o IP), o CLI ou a vitrine (sem IP), ou um visitante. */
export type Actor =
  | { kind: "account"; accountId: string; ip: string | null }
  | { kind: "cli" }
  | { kind: "system" }
  | { kind: "anonymous"; ip: string | null };

export interface AuditEntry {
  actor: Actor;
  action: AuditAction;
  target?: { type: string; id: string } | null;
  details?: Record<string, unknown>;
  at?: Date;
}

/** Transação ou banco: a auditoria entra na transação da ação quando há uma. */
type Executor = Pick<Db, "insert">;

/** Campos que nunca podem ir para `details`, mesmo por engano. */
const SECRET_KEYS = /pass|senha|code|codigo|token|secret|segredo|key|chave|cookie/i;

function assertNoSecrets(details: Record<string, unknown>): void {
  for (const key of Object.keys(details)) {
    if (SECRET_KEYS.test(key)) throw new Error(`campo proibido na auditoria: ${key}`);
  }
}

export async function recordAudit(executor: Executor, entry: AuditEntry): Promise<void> {
  const details = entry.details ?? {};
  assertNoSecrets(details);
  const { actor } = entry;
  await executor.insert(auditLog).values({
    at: entry.at ?? new Date(),
    actorKind: actor.kind,
    actorAccountId: actor.kind === "account" ? actor.accountId : null,
    ip: actor.kind === "account" || actor.kind === "anonymous" ? actor.ip : null,
    action: entry.action,
    targetType: entry.target?.type ?? null,
    targetId: entry.target?.id ?? null,
    details,
  });
}

export interface AuditFilter {
  /** id da conta, ou cli, system ou anonymous. */
  actor?: string | null;
  action?: string | null;
  targetType?: string | null;
  targetId?: string | null;
  /** Paginação por chave: registros com id menor que este. */
  before?: number | null;
  limit?: number;
}

export interface AuditRow {
  id: number;
  at: Date;
  actorKind: ActorKind;
  actorAccountId: string | null;
  actorUsername: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  ip: string | null;
  details: Record<string, unknown>;
}

export interface AuditPage {
  rows: AuditRow[];
  /** id para a próxima página (mais antiga), ou null quando acabou. */
  nextBefore: number | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Consulta paginada (mais recentes primeiro) e filtrável por ator, ação e alvo. */
export async function listAudit(db: Db, filter: AuditFilter = {}): Promise<AuditPage> {
  const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
  const conditions: SQL[] = [];
  const actor = filter.actor ?? null;
  if (actor) {
    if (actor === "cli" || actor === "system" || actor === "anonymous") {
      conditions.push(eq(auditLog.actorKind, actor));
    } else if (UUID.test(actor)) {
      conditions.push(eq(auditLog.actorAccountId, actor));
    } else {
      return { rows: [], nextBefore: null };
    }
  }
  if (filter.action) conditions.push(eq(auditLog.action, filter.action));
  if (filter.targetType) conditions.push(eq(auditLog.targetType, filter.targetType));
  if (filter.targetId) conditions.push(eq(auditLog.targetId, filter.targetId));
  if (filter.before) conditions.push(lt(auditLog.id, filter.before));

  const rows = await db
    .select({
      id: auditLog.id,
      at: auditLog.at,
      actorKind: auditLog.actorKind,
      actorAccountId: auditLog.actorAccountId,
      actorUsername: accounts.username,
      action: auditLog.action,
      targetType: auditLog.targetType,
      targetId: auditLog.targetId,
      ip: auditLog.ip,
      details: auditLog.details,
    })
    .from(auditLog)
    .leftJoin(accounts, eq(accounts.id, auditLog.actorAccountId))
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(auditLog.id))
    .limit(limit + 1);
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  return { rows: page, nextBefore: hasMore ? (page[page.length - 1]?.id ?? null) : null };
}

/** Apaga a auditoria mais antiga que o prazo (ADR-003), em lotes. Devolve quantas. */
export async function deleteOldAudit(db: Db, before: Date, batch = 5000): Promise<number> {
  let total = 0;
  for (;;) {
    const oldest = db
      .select({ id: auditLog.id })
      .from(auditLog)
      .where(lt(auditLog.at, before))
      .limit(batch);
    const removed = await db
      .delete(auditLog)
      .where(inArray(auditLog.id, oldest))
      .returning({ id: auditLog.id });
    total += removed.length;
    if (removed.length < batch) return total;
  }
}
