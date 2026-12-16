import { randomUUID } from "node:crypto";
import { and, asc, eq, gt, isNull, sql } from "drizzle-orm";
import { type Actor, recordAudit } from "../audit/log.js";
import type { OidcConfig } from "../config.js";
import { type Keyring, randomToken, sha256Hex } from "../crypto/keyring.js";
import type { Db } from "../db/client.js";
import {
  type AccountStatus,
  accounts,
  activationTokens,
  ROLES,
  type Role,
  type RoleSource,
} from "../db/schema.js";
import { checkPasswordPolicy, hashPassword } from "./password.js";
import { deleteAccountSessions } from "./sessions.js";
import { generateTotpSecret, verifyTotp } from "./totp.js";

/**
 * Contas do painel (ADR-002, item 4): criação pelo admin ou pelo CLI, ativação por
 * link de uso único (24 h), bloqueio, mudança de papel e redefinição do acesso. O
 * último admin ativo não pode ser bloqueado nem rebaixado, e um admin não muda o
 * próprio papel nem bloqueia a si mesmo. Toda ação grava a auditoria na mesma
 * transação.
 */

export const ACTIVATION_TTL_MS = 24 * 60 * 60 * 1000;
export const ACTIVATION_PATH = "/painel/ativar";

export type AccountErrorCode =
  | "invalid_username"
  | "invalid_display_name"
  | "invalid_role"
  | "username_taken"
  | "not_found"
  | "self_action"
  | "last_admin"
  | "blocked"
  | "not_blocked"
  | "same_role"
  | "managed_by_idp"
  | "not_linked";

/**
 * Como as contas entram (ADR-007): `local`, com senha; `oidc_link`, pelo provedor, com a
 * conta criada no painel e vinculada pelo link de ativação; `oidc_claim`, pelo provedor, que
 * também cria a conta e manda no papel (OIDC_ROLE_CLAIM).
 */
export type AccessMode = "local" | "oidc_link" | "oidc_claim";

export function accessMode(oidc: Pick<OidcConfig, "roles"> | null): AccessMode {
  if (!oidc) return "local";
  return oidc.roles ? "oidc_claim" : "oidc_link";
}

export class AccountError extends Error {
  constructor(readonly code: AccountErrorCode) {
    super(code);
    this.name = "AccountError";
  }
}

const USERNAME = /^[a-z0-9][a-z0-9._-]{2,63}$/;
const CONTROL = /\p{Cc}/u;

/** Nome de usuário em minúsculas, sem espaços nas pontas; null se não atende o formato. */
export function normalizeUsername(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim().toLowerCase();
  return USERNAME.test(value) ? value : null;
}

function normalizeDisplayName(raw: unknown, fallback: string): string {
  if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) {
    return fallback;
  }
  if (typeof raw !== "string") throw new AccountError("invalid_display_name");
  if (CONTROL.test(raw)) throw new AccountError("invalid_display_name");
  const value = raw.trim().replace(/\s+/g, " ");
  if (value.length > 100) throw new AccountError("invalid_display_name");
  return value;
}

export function isRole(value: unknown): value is Role {
  return typeof value === "string" && (ROLES as readonly string[]).includes(value);
}

export function activationUrl(publicUrl: string, token: string): string {
  return `${publicUrl}${ACTIVATION_PATH}/${token}`;
}

/** Ator da auditoria que é uma conta do painel. */
export interface AccountActor {
  accountId: string;
  ip: string | null;
}

/** Quem pede a ação: uma conta do painel ou o CLI. */
export type Requester = { kind: "account"; accountId: string; ip: string | null } | { kind: "cli" };

function auditActor(requester: Requester): Actor {
  return requester.kind === "cli"
    ? { kind: "cli" }
    : { kind: "account", accountId: requester.accountId, ip: requester.ip };
}

export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Link novo para a conta; os links anteriores ainda não usados deixam de valer. */
async function issueActivationToken(
  tx: Tx,
  accountId: string,
  createdBy: string | null,
  now: Date,
): Promise<string> {
  await tx
    .delete(activationTokens)
    .where(and(eq(activationTokens.accountId, accountId), isNull(activationTokens.usedAt)));
  const token = randomToken(32);
  await tx.insert(activationTokens).values({
    tokenHash: sha256Hex(token),
    accountId,
    createdBy,
    createdAt: now,
    expiresAt: new Date(now.getTime() + ACTIVATION_TTL_MS),
  });
  return token;
}

export interface CreatedAccount {
  id: string;
  username: string;
  /** Token do link de ativação: mostrado uma vez, nunca gravado em claro. */
  activationToken: string;
}

export async function createAccount(
  db: Db,
  input: { username: unknown; displayName?: unknown; role: unknown; requester: Requester },
  now = new Date(),
  access: AccessMode = "local",
): Promise<CreatedAccount> {
  // Com OIDC_ROLE_CLAIM, a conta nasce na entrada pelo provedor (ADR-007, item 5).
  if (access === "oidc_claim") throw new AccountError("managed_by_idp");
  const username = normalizeUsername(input.username);
  if (!username) throw new AccountError("invalid_username");
  if (!isRole(input.role)) throw new AccountError("invalid_role");
  const role = input.role;
  const displayName = normalizeDisplayName(input.displayName, username);
  const createdBy = input.requester.kind === "account" ? input.requester.accountId : null;

  return db.transaction(async (tx) => {
    const id = randomUUID();
    const inserted = await tx
      .insert(accounts)
      .values({
        id,
        username,
        displayName,
        role,
        status: "pending",
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing({ target: accounts.username })
      .returning({ id: accounts.id });
    if (inserted.length === 0) throw new AccountError("username_taken");
    const activationToken = await issueActivationToken(tx, id, createdBy, now);
    await recordAudit(tx, {
      actor: auditActor(input.requester),
      action: "account.created",
      target: { type: "account", id },
      details: { username, role },
      at: now,
    });
    return { id, username, activationToken };
  });
}

export interface AccountSummary {
  id: string;
  username: string;
  displayName: string;
  role: Role;
  roleSource: RoleSource;
  /** Vinculada a uma pessoa no provedor de identidade (modo oidc). */
  linked: boolean;
  status: AccountStatus;
  activatedAt: Date | null;
  lastLoginAt: Date | null;
  createdAt: Date;
}

const SUMMARY = {
  id: accounts.id,
  username: accounts.username,
  displayName: accounts.displayName,
  role: accounts.role,
  roleSource: accounts.roleSource,
  linked: sql<boolean>`${accounts.oidcSubject} is not null`,
  status: accounts.status,
  activatedAt: accounts.activatedAt,
  lastLoginAt: accounts.lastLoginAt,
  createdAt: accounts.createdAt,
};

export async function listAccounts(db: Db): Promise<AccountSummary[]> {
  return db.select(SUMMARY).from(accounts).orderBy(asc(accounts.username));
}

export async function getAccount(db: Db, id: string): Promise<AccountSummary | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const [row] = await db.select(SUMMARY).from(accounts).where(eq(accounts.id, id)).limit(1);
  return row ?? null;
}

export async function findAccountByUsername(db: Db, raw: unknown): Promise<AccountSummary | null> {
  const username = normalizeUsername(raw);
  if (!username) return null;
  const [row] = await db
    .select(SUMMARY)
    .from(accounts)
    .where(eq(accounts.username, username))
    .limit(1);
  return row ?? null;
}

/**
 * Trava as contas admin ativas e a conta alvo, para a regra do último admin valer
 * mesmo com dois admins agindo ao mesmo tempo.
 */
async function lockForAdminChange(tx: Tx, targetId: string) {
  const activeAdmins = await tx
    .select({ id: accounts.id })
    .from(accounts)
    .where(and(eq(accounts.role, "admin"), eq(accounts.status, "active")))
    .orderBy(asc(accounts.id))
    .for("update");
  const [target] = await tx
    .select({
      id: accounts.id,
      role: accounts.role,
      roleSource: accounts.roleSource,
      oidcSubject: accounts.oidcSubject,
      status: accounts.status,
      activatedAt: accounts.activatedAt,
    })
    .from(accounts)
    .where(eq(accounts.id, targetId))
    .for("update");
  if (!target) throw new AccountError("not_found");
  const isLastActiveAdmin =
    target.role === "admin" &&
    target.status === "active" &&
    activeAdmins.length === 1 &&
    activeAdmins[0]?.id === target.id;
  return { target, isLastActiveAdmin };
}

function assertNotSelf(requester: Requester, targetId: string): void {
  if (requester.kind === "account" && requester.accountId === targetId) {
    throw new AccountError("self_action");
  }
}

/** Bloqueia a conta e encerra as sessões dela. */
export async function blockAccount(
  db: Db,
  requester: Requester,
  targetId: string,
  now = new Date(),
): Promise<void> {
  assertNotSelf(requester, targetId);
  await db.transaction(async (tx) => {
    const { target, isLastActiveAdmin } = await lockForAdminChange(tx, targetId);
    if (target.status === "blocked") throw new AccountError("blocked");
    if (isLastActiveAdmin) throw new AccountError("last_admin");
    await tx
      .update(accounts)
      .set({ status: "blocked", updatedAt: now })
      .where(eq(accounts.id, targetId));
    await deleteAccountSessions(tx, targetId);
    await recordAudit(tx, {
      actor: auditActor(requester),
      action: "account.blocked",
      target: { type: "account", id: targetId },
      details: { previousStatus: target.status },
      at: now,
    });
  });
}

/** Desbloqueia: volta a active se a conta já foi ativada; senão, a pending. */
export async function unblockAccount(
  db: Db,
  requester: Requester,
  targetId: string,
  now = new Date(),
): Promise<void> {
  await db.transaction(async (tx) => {
    const { target } = await lockForAdminChange(tx, targetId);
    if (target.status !== "blocked") throw new AccountError("not_blocked");
    const status: AccountStatus = target.activatedAt ? "active" : "pending";
    await tx
      .update(accounts)
      .set({ status, failedAttempts: 0, retryAfter: null, updatedAt: now })
      .where(eq(accounts.id, targetId));
    await recordAudit(tx, {
      actor: auditActor(requester),
      action: "account.unblocked",
      target: { type: "account", id: targetId },
      details: { status },
      at: now,
    });
  });
}

/**
 * Muda o papel e encerra as sessões da conta. Com OIDC_ROLE_CLAIM, o papel da conta que
 * entra pelo provedor é o do claim, e o painel não o muda (ADR-007, item 2).
 */
export async function changeRole(
  db: Db,
  requester: Requester,
  targetId: string,
  role: unknown,
  now = new Date(),
  access: AccessMode = "local",
): Promise<void> {
  if (!isRole(role)) throw new AccountError("invalid_role");
  assertNotSelf(requester, targetId);
  await db.transaction(async (tx) => {
    const { target, isLastActiveAdmin } = await lockForAdminChange(tx, targetId);
    if (access === "oidc_claim" && target.roleSource === "claim") {
      throw new AccountError("managed_by_idp");
    }
    if (target.role === role) throw new AccountError("same_role");
    if (isLastActiveAdmin) throw new AccountError("last_admin");
    await tx.update(accounts).set({ role, updatedAt: now }).where(eq(accounts.id, targetId));
    await deleteAccountSessions(tx, targetId);
    await recordAudit(tx, {
      actor: auditActor(requester),
      action: "account.role_changed",
      target: { type: "account", id: targetId },
      details: { from: target.role, to: role },
      at: now,
    });
  });
}

/**
 * Redefine o acesso (senha esquecida, celular perdido): apaga a senha e o TOTP,
 * encerra as sessões e gera um link novo. Pelo painel, não vale para a própria conta
 * nem para uma conta bloqueada (desbloqueie antes). Pelo CLI, vale para qualquer conta
 * e também a desbloqueia: é a recuperação quando nenhum admin consegue entrar.
 *
 * No modo oidc, desfaz também o vínculo, e o link novo vincula de novo. No modo local o
 * vínculo fica: depois da emergência (ADR-007, item 5), a pessoa volta a entrar pelo
 * provedor sem outro link. Com OIDC_ROLE_CLAIM não há link: use resetSecondFactor.
 */
export async function resetAccess(
  db: Db,
  requester: Requester,
  targetId: string,
  now = new Date(),
  access: AccessMode = "local",
): Promise<string> {
  if (access === "oidc_claim") throw new AccountError("managed_by_idp");
  assertNotSelf(requester, targetId);
  return db.transaction(async (tx) => {
    const { target } = await lockForAdminChange(tx, targetId);
    if (requester.kind === "account" && target.status === "blocked") {
      throw new AccountError("blocked");
    }
    await tx
      .update(accounts)
      .set({
        status: "pending",
        passwordHash: null,
        totpSecretCiphertext: null,
        totpLastStep: null,
        activatedAt: null,
        failedAttempts: 0,
        retryAfter: null,
        updatedAt: now,
        ...(access === "oidc_link"
          ? { oidcIssuer: null, oidcSubject: null, roleSource: "panel" as const }
          : {}),
      })
      .where(eq(accounts.id, targetId));
    await deleteAccountSessions(tx, targetId);
    const createdBy = requester.kind === "account" ? requester.accountId : null;
    const token = await issueActivationToken(tx, targetId, createdBy, now);
    await recordAudit(tx, {
      actor: auditActor(requester),
      action: "account.access_reset",
      target: { type: "account", id: targetId },
      details: { previousStatus: target.status },
      at: now,
    });
    return token;
  });
}

/**
 * O "redefinir o acesso" das contas que nascem no provedor (OIDC_ROLE_CLAIM): apaga o TOTP
 * e encerra as sessões; a pessoa entra pelo provedor e cadastra o código de novo. Não há
 * link, porque o vínculo é do provedor. Pelo CLI, também desbloqueia.
 */
export async function resetSecondFactor(
  db: Db,
  requester: Requester,
  targetId: string,
  now = new Date(),
): Promise<void> {
  assertNotSelf(requester, targetId);
  await db.transaction(async (tx) => {
    const { target } = await lockForAdminChange(tx, targetId);
    if (requester.kind === "account" && target.status === "blocked") {
      throw new AccountError("blocked");
    }
    if (target.oidcSubject === null) throw new AccountError("not_linked");
    await tx
      .update(accounts)
      .set({
        status: "active",
        passwordHash: null,
        totpSecretCiphertext: null,
        totpLastStep: null,
        activatedAt: target.activatedAt ?? now,
        failedAttempts: 0,
        retryAfter: null,
        updatedAt: now,
      })
      .where(eq(accounts.id, targetId));
    await deleteAccountSessions(tx, targetId);
    await recordAudit(tx, {
      actor: auditActor(requester),
      action: "account.access_reset",
      target: { type: "account", id: targetId },
      details: { previousStatus: target.status },
      at: now,
    });
  });
}

// ── Ativação ────────────────────────────────────────────────────────────────

export interface Activation {
  tokenHash: string;
  accountId: string;
  username: string;
  displayName: string;
  /** Senha já definida e segredo do TOTP gerado: falta confirmar o código. */
  totpSecretCiphertext: string | null;
}

const TOKEN_FORMAT = /^[A-Za-z0-9_-]{43}$/;

/** Link válido (não usado, no prazo, conta pendente); senão null. */
export async function findActivation(
  db: Db,
  token: string,
  now = new Date(),
): Promise<Activation | null> {
  return TOKEN_FORMAT.test(token) ? findActivationByHash(db, sha256Hex(token), now) : null;
}

/** O mesmo, pelo hash do link, que é o que o retorno do provedor conhece (ADR-007). */
export async function findActivationByHash(
  db: Pick<Db, "select">,
  tokenHash: string,
  now = new Date(),
): Promise<Activation | null> {
  const [row] = await db
    .select({
      accountId: accounts.id,
      username: accounts.username,
      displayName: accounts.displayName,
      passwordHash: accounts.passwordHash,
      totpSecretCiphertext: accounts.totpSecretCiphertext,
    })
    .from(activationTokens)
    .innerJoin(accounts, eq(accounts.id, activationTokens.accountId))
    .where(
      and(
        eq(activationTokens.tokenHash, tokenHash),
        isNull(activationTokens.usedAt),
        gt(activationTokens.expiresAt, now),
        eq(accounts.status, "pending"),
      ),
    )
    .limit(1);
  if (!row) return null;
  return {
    tokenHash,
    accountId: row.accountId,
    username: row.username,
    displayName: row.displayName,
    totpSecretCiphertext: row.passwordHash ? row.totpSecretCiphertext : null,
  };
}

export function totpAad(accountId: string): string {
  return `account:${accountId}`;
}

/**
 * Trava a conta e o link, nesta ordem, e diz se o link ainda vale. É a mesma ordem da
 * confirmação do código: duas etapas do mesmo link não se intercalam.
 */
export async function lockActivation(
  tx: Tx,
  activation: Pick<Activation, "accountId" | "tokenHash">,
  now: Date,
): Promise<boolean> {
  const [account] = await tx
    .select({ status: accounts.status })
    .from(accounts)
    .where(eq(accounts.id, activation.accountId))
    .for("update");
  if (account?.status !== "pending") return false;
  const [link] = await tx
    .select({ tokenHash: activationTokens.tokenHash })
    .from(activationTokens)
    .where(
      and(
        eq(activationTokens.tokenHash, activation.tokenHash),
        isNull(activationTokens.usedAt),
        gt(activationTokens.expiresAt, now),
      ),
    )
    .for("update");
  return link !== undefined;
}

/**
 * Primeira etapa da ativação: grava o hash da senha e um segredo TOTP novo, cifrado.
 * A conta continua pendente até o código ser confirmado. Devolve o segredo em base32
 * para a tela de cadastro do TOTP, ou null se o link deixou de valer nesse meio-tempo
 * (usado, vencido ou conta fora de pending): nada é gravado.
 */
export async function setActivationPassword(
  db: Db,
  keyring: Keyring,
  activation: Activation,
  password: string,
  now = new Date(),
): Promise<string | null> {
  const policy = checkPasswordPolicy(password);
  if (policy) throw new Error(policy);
  const passwordHash = await hashPassword(password);
  const secret = generateTotpSecret();
  return db.transaction(async (tx) => {
    if (!(await lockActivation(tx, activation, now))) return null;
    await tx
      .update(accounts)
      .set({
        passwordHash,
        totpSecretCiphertext: keyring.encrypt(secret, totpAad(activation.accountId)),
        totpLastStep: null,
        updatedAt: now,
      })
      .where(eq(accounts.id, activation.accountId));
    return secret;
  });
}

/** Segredo TOTP da etapa de confirmação (para mostrar o QR de novo). */
export function activationSecret(keyring: Keyring, activation: Activation): string | null {
  if (!activation.totpSecretCiphertext) return null;
  return keyring.decrypt(activation.totpSecretCiphertext, totpAad(activation.accountId));
}

/**
 * Segunda etapa: confere o código do aplicativo e ativa a conta, gastando o link.
 * O código é conferido contra o segredo **gravado agora**, com a conta travada: se a
 * etapa da senha rodou de novo em outra aba e trocou o segredo, o código do segredo
 * antigo não ativa a conta. Devolve false se o código não confere ou se o link
 * deixou de valer (nesse caso o link continua como estava).
 */
export async function confirmActivation(
  db: Db,
  keyring: Keyring,
  activation: Activation,
  code: string,
  ip: string | null,
  now = new Date(),
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [account] = await tx
      .select({
        status: accounts.status,
        passwordHash: accounts.passwordHash,
        totpSecretCiphertext: accounts.totpSecretCiphertext,
      })
      .from(accounts)
      .where(eq(accounts.id, activation.accountId))
      .for("update");
    if (account?.status !== "pending" || !account.passwordHash || !account.totpSecretCiphertext) {
      return false;
    }
    const secret = keyring.decrypt(account.totpSecretCiphertext, totpAad(activation.accountId));
    const step = verifyTotp(secret, code, now, null);
    if (step === null) return false;
    const used = await tx
      .update(activationTokens)
      .set({ usedAt: now })
      .where(
        and(
          eq(activationTokens.tokenHash, activation.tokenHash),
          isNull(activationTokens.usedAt),
          gt(activationTokens.expiresAt, now),
        ),
      )
      .returning({ tokenHash: activationTokens.tokenHash });
    if (used.length === 0) return false;
    await tx
      .update(accounts)
      .set({ status: "active", totpLastStep: step, activatedAt: now, updatedAt: now })
      .where(eq(accounts.id, activation.accountId));
    await recordAudit(tx, {
      actor: { kind: "account", accountId: activation.accountId, ip },
      action: "account.activated",
      target: { type: "account", id: activation.accountId },
      at: now,
    });
    return true;
  });
}
