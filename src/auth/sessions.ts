import { and, eq, gt, lt, or } from "drizzle-orm";
import { randomToken, sha256Hex } from "../crypto/keyring.js";
import type { Db } from "../db/client.js";
import {
  type AccountStatus,
  accounts,
  type Role,
  type SessionStage,
  sessions,
} from "../db/schema.js";

/**
 * Sessões do painel (ADR-002, item 2). O token tem 32 bytes aleatórios e só o SHA-256
 * fica no banco. A sessão expira depois de 1 hora sem uso ou 12 horas desde a entrada.
 * A etapa `totp` (senha ou provedor conferido, código pendente) vale 5 minutos e não dá
 * acesso. A `totp_setup` (modo oidc, código por cadastrar) vale 15 e também não.
 * O papel e o estado da conta são lidos do banco a cada requisição, junto com a sessão.
 */

export const SESSION_IDLE_MS = 60 * 60 * 1000;
export const SESSION_MAX_MS = 12 * 60 * 60 * 1000;
export const PENDING_TOTP_MS = 5 * 60 * 1000;
/** Dá tempo de instalar o aplicativo autenticador. */
export const TOTP_SETUP_MS = 15 * 60 * 1000;
export const STAGE_LIFETIME_MS: Readonly<Record<SessionStage, number>> = {
  totp: PENDING_TOTP_MS,
  totp_setup: TOTP_SETUP_MS,
  active: SESSION_MAX_MS,
};
/** last_seen_at só é regravado quando passou mais que isto (menos escrita por página). */
const TOUCH_INTERVAL_MS = 60 * 1000;

type Executor = Pick<Db, "insert" | "delete">;

export interface SessionAccount {
  id: string;
  username: string;
  displayName: string;
  role: Role;
  status: AccountStatus;
}

export interface LoadedSession {
  /** SHA-256 do token: vínculo do CSRF e chave da sessão no banco. */
  tokenHash: string;
  stage: SessionStage;
  account: SessionAccount;
}

/** Cria uma sessão e devolve o token para o cookie (o banco guarda só o hash). */
export async function createSession(
  executor: Executor,
  accountId: string,
  stage: SessionStage,
  now: Date,
  /** Segredo por confirmar, já cifrado; só (e sempre) na etapa totp_setup. */
  totpSecretCiphertext: string | null = null,
): Promise<string> {
  const token = randomToken(32);
  await executor.insert(sessions).values({
    tokenHash: sha256Hex(token),
    accountId,
    stage,
    totpSecretCiphertext,
    createdAt: now,
    lastSeenAt: now,
    expiresAt: new Date(now.getTime() + STAGE_LIFETIME_MS[stage]),
  });
  return token;
}

const TOKEN_FORMAT = /^[A-Za-z0-9_-]{43}$/;

/**
 * Sessão válida do token, na etapa pedida, de uma conta ativa; senão null. Renova o
 * last_seen_at quando a sessão está em uso.
 */
export async function loadSession(
  db: Db,
  token: string | undefined | null,
  stage: SessionStage,
  now: Date,
): Promise<LoadedSession | null> {
  if (!token || !TOKEN_FORMAT.test(token)) return null;
  const tokenHash = sha256Hex(token);
  const idleLimit = new Date(now.getTime() - SESSION_IDLE_MS);
  const [row] = await db
    .select({
      stage: sessions.stage,
      lastSeenAt: sessions.lastSeenAt,
      id: accounts.id,
      username: accounts.username,
      displayName: accounts.displayName,
      role: accounts.role,
      status: accounts.status,
    })
    .from(sessions)
    .innerJoin(accounts, eq(accounts.id, sessions.accountId))
    .where(
      and(
        eq(sessions.tokenHash, tokenHash),
        eq(sessions.stage, stage),
        gt(sessions.expiresAt, now),
        gt(sessions.lastSeenAt, idleLimit),
        eq(accounts.status, "active"),
      ),
    )
    .limit(1);
  if (!row) return null;
  if (now.getTime() - row.lastSeenAt.getTime() > TOUCH_INTERVAL_MS) {
    await db.update(sessions).set({ lastSeenAt: now }).where(eq(sessions.tokenHash, tokenHash));
  }
  const { stage: loadedStage, lastSeenAt: _seen, ...account } = row;
  return { tokenHash, stage: loadedStage, account };
}

export async function deleteSession(executor: Executor, tokenHash: string): Promise<void> {
  await executor.delete(sessions).where(eq(sessions.tokenHash, tokenHash));
}

/** Encerra todas as sessões da conta (senha, papel, bloqueio ou acesso redefinido). */
export async function deleteAccountSessions(executor: Executor, accountId: string): Promise<void> {
  await executor.delete(sessions).where(eq(sessions.accountId, accountId));
}

/** Limpeza (worker): sessões vencidas pelo limite total ou pelo tempo sem uso. */
export async function deleteExpiredSessions(db: Db, now: Date): Promise<number> {
  const idleLimit = new Date(now.getTime() - SESSION_IDLE_MS);
  const removed = await db
    .delete(sessions)
    .where(or(lt(sessions.expiresAt, now), lt(sessions.lastSeenAt, idleLimit)))
    .returning({ tokenHash: sessions.tokenHash });
  return removed.length;
}
