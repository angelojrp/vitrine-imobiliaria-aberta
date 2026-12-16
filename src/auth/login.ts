import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import { recordAudit } from "../audit/log.js";
import type { Keyring } from "../crypto/keyring.js";
import type { Db } from "../db/client.js";
import { accounts } from "../db/schema.js";
import { normalizeUsername, totpAad } from "./accounts.js";
import { hashPassword, needsRehash, verifyDummyPassword, verifyPassword } from "./password.js";
import { createSession, deleteSession, type LoadedSession } from "./sessions.js";
import { isThrottled, retryAfter } from "./throttle.js";
import { verifyTotp } from "./totp.js";

/**
 * Entrada em duas etapas (ADR-002, itens 1 e 5): senha e depois o código TOTP. A
 * resposta ao visitante é a mesma para qualquer falha (usuário inexistente, conta
 * bloqueada ou pendente, senha ou código errados, espera por conta), e o tempo de
 * resposta não revela se a conta existe. As falhas e as entradas vão para a auditoria.
 */

export type LoginFailureReason =
  | "unknown_account"
  | "not_active"
  | "throttled"
  | "wrong_password"
  | "wrong_code";

export type PasswordResult =
  | { ok: true; accountId: string; pendingToken: string }
  | { ok: false; reason: LoginFailureReason };

export type CodeResult =
  | { ok: true; sessionToken: string }
  | { ok: false; reason: LoginFailureReason };

const PASSWORD_INPUT_MAX = 1024;

/** Soma uma falha (incremento atômico no banco) e grava a espera, se houver. */
async function registerFailure(db: Db, accountId: string, now: Date): Promise<number> {
  const [row] = await db
    .update(accounts)
    .set({ failedAttempts: sql`${accounts.failedAttempts} + 1`, updatedAt: now })
    .where(eq(accounts.id, accountId))
    .returning({ failedAttempts: accounts.failedAttempts });
  const failures = row?.failedAttempts ?? 0;
  const until = retryAfter(failures, now);
  if (until) await db.update(accounts).set({ retryAfter: until }).where(eq(accounts.id, accountId));
  return failures;
}

/** Primeira etapa: confere a senha e abre uma sessão na etapa totp (5 minutos). */
export async function attemptPassword(
  db: Db,
  input: { username: unknown; password: unknown; ip: string | null },
  now = new Date(),
): Promise<PasswordResult> {
  const password =
    typeof input.password === "string" ? input.password.slice(0, PASSWORD_INPUT_MAX) : "";
  const username = normalizeUsername(input.username);
  const [account] = username
    ? await db
        .select({
          id: accounts.id,
          status: accounts.status,
          passwordHash: accounts.passwordHash,
          retryAfter: accounts.retryAfter,
        })
        .from(accounts)
        .where(eq(accounts.username, username))
        .limit(1)
    : [];

  const fail = async (reason: LoginFailureReason, accountId: string | null) => {
    await recordAudit(db, {
      actor: { kind: "anonymous", ip: input.ip },
      action: reason === "throttled" ? "auth.login_throttled" : "auth.login_failed",
      target: accountId ? { type: "account", id: accountId } : null,
      details: { stage: "password", reason },
      at: now,
    });
    return { ok: false as const, reason };
  };

  if (!account) {
    await verifyDummyPassword(password);
    return fail("unknown_account", null);
  }
  if (account.status !== "active" || !account.passwordHash) {
    await verifyDummyPassword(password);
    return fail("not_active", account.id);
  }
  if (isThrottled(account.retryAfter, now)) {
    await verifyDummyPassword(password);
    return fail("throttled", account.id);
  }
  if (!(await verifyPassword(password, account.passwordHash))) {
    await registerFailure(db, account.id, now);
    return fail("wrong_password", account.id);
  }
  if (needsRehash(account.passwordHash)) {
    await db
      .update(accounts)
      .set({ passwordHash: await hashPassword(password) })
      .where(eq(accounts.id, account.id));
  }
  const pendingToken = await createSession(db, account.id, "totp", now);
  return { ok: true, accountId: account.id, pendingToken };
}

/**
 * Segunda etapa, nos dois modos: confere o código. Na entrada, zera o contador de falhas, grava o passo
 * aceito (o mesmo código não vale de novo), troca a sessão pendente por uma sessão nova
 * e audita. Com `oidc`, a etapa anterior foi o provedor: a auditoria leva o emissor e o
 * `sub`, e a senha deixada por uma emergência em modo local é apagada (ADR-007).
 */
export async function attemptCode(
  db: Db,
  keyring: Keyring,
  input: { pending: LoadedSession; code: unknown; ip: string | null; oidc?: boolean },
  now = new Date(),
): Promise<CodeResult> {
  const accountId = input.pending.account.id;
  const code = typeof input.code === "string" ? input.code.slice(0, 32) : "";
  const [account] = await db
    .select({
      totpSecretCiphertext: accounts.totpSecretCiphertext,
      totpLastStep: accounts.totpLastStep,
      retryAfter: accounts.retryAfter,
    })
    .from(accounts)
    .where(eq(accounts.id, accountId))
    .limit(1);

  const fail = async (reason: LoginFailureReason) => {
    await recordAudit(db, {
      actor: { kind: "anonymous", ip: input.ip },
      action: reason === "throttled" ? "auth.login_throttled" : "auth.login_failed",
      target: { type: "account", id: accountId },
      details: { stage: "totp", reason },
      at: now,
    });
    return { ok: false as const, reason };
  };

  if (!account?.totpSecretCiphertext) return fail("not_active");
  if (isThrottled(account.retryAfter, now)) return fail("throttled");
  const secret = keyring.decrypt(account.totpSecretCiphertext, totpAad(accountId));
  const step = verifyTotp(secret, code, now, account.totpLastStep);
  if (step === null) {
    await registerFailure(db, accountId, now);
    return fail("wrong_code");
  }

  const sessionToken = await db.transaction(async (tx) => {
    // Grava o passo só se ainda for maior que o último: dois envios do mesmo código ao
    // mesmo tempo não entram os dois.
    const accepted = await tx
      .update(accounts)
      .set({
        totpLastStep: step,
        failedAttempts: 0,
        retryAfter: null,
        lastLoginAt: now,
        updatedAt: now,
        ...(input.oidc ? { passwordHash: null } : {}),
      })
      .where(
        and(
          eq(accounts.id, accountId),
          eq(accounts.status, "active"),
          or(isNull(accounts.totpLastStep), lt(accounts.totpLastStep, step)),
        ),
      )
      .returning({ issuer: accounts.oidcIssuer, subject: accounts.oidcSubject });
    const [entered] = accepted;
    if (!entered) return null;
    await deleteSession(tx, input.pending.tokenHash);
    const token = await createSession(tx, accountId, "active", now);
    await recordAudit(tx, {
      actor: { kind: "account", accountId, ip: input.ip },
      action: "auth.login",
      target: { type: "account", id: accountId },
      ...(input.oidc ? { details: entered } : {}),
      at: now,
    });
    return token;
  });
  if (!sessionToken) {
    await registerFailure(db, accountId, now);
    return fail("wrong_code");
  }
  return { ok: true, sessionToken };
}

/** Sair: encerra a sessão atual e audita. */
export async function logout(
  db: Db,
  session: LoadedSession,
  ip: string | null,
  now = new Date(),
): Promise<void> {
  await db.transaction(async (tx) => {
    await deleteSession(tx, session.tokenHash);
    await recordAudit(tx, {
      actor: { kind: "account", accountId: session.account.id, ip },
      action: "auth.logout",
      target: { type: "account", id: session.account.id },
      at: now,
    });
  });
}
