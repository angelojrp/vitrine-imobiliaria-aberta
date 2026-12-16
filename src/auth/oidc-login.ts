import { randomUUID } from "node:crypto";
import { and, eq, isNotNull } from "drizzle-orm";
import { type Actor, recordAudit } from "../audit/log.js";
import type { OidcConfig } from "../config.js";
import { type Keyring, sha256Hex } from "../crypto/keyring.js";
import type { Db } from "../db/client.js";
import {
  accounts,
  activationTokens,
  type Role,
  type SessionStage,
  sessions,
} from "../db/schema.js";
import {
  findActivationByHash,
  lockActivation,
  normalizeUsername,
  type Tx,
  totpAad,
} from "./accounts.js";
import type { OidcIdentity } from "./oidc-client.js";
import {
  createSession,
  deleteAccountSessions,
  deleteSession,
  type LoadedSession,
} from "./sessions.js";
import { generateTotpSecret, verifyTotp } from "./totp.js";

/**
 * Da identidade conferida pelo provedor à sessão do painel (ADR-007, itens 2 a 4). A conta é
 * sempre a do par emissor + `sub`, nunca a do e-mail nem a do nome de usuário:
 *
 * - com OIDC_ROLE_CLAIM, a conta nasce na primeira entrada com um papel válido, e o papel é
 *   sincronizado a cada entrada;
 * - sem ele, a conta é a que o admin criou e o link de ativação vinculou.
 *
 * Com OIDC_MFA=totp, a sessão nasce pendente do código da vitrine, ou do cadastro dele.
 */

export type OidcRefusal =
  | "wrong_domain"
  | "no_role"
  | "unknown_account"
  | "not_active"
  | "invalid_link"
  | "already_linked";

export type OidcLoginResult =
  | { ok: true; sessionToken: string; stage: SessionStage }
  | { ok: false; reason: OidcRefusal };

export interface OidcLoginInput {
  identity: OidcIdentity;
  /** Hash do link de ativação, quando a ida ao provedor foi para vincular a conta. */
  activation: string | null;
  ip: string | null;
}

interface Account {
  id: string;
  totpSecretCiphertext: string | null;
}

/** A recusa, com a conta quando ela existe (alvo da auditoria). */
interface Refusal {
  refused: OidcRefusal;
  accountId?: string;
}

function identityOf(identity: OidcIdentity) {
  return and(eq(accounts.oidcIssuer, identity.issuer), eq(accounts.oidcSubject, identity.subject));
}

/** Emissor e `sub` vão para a auditoria; e-mail, nome e tokens, não (ADR-007, item 6). */
function auditDetails(identity: OidcIdentity) {
  return { issuer: identity.issuer, subject: identity.subject };
}

async function lockByIdentity(tx: Tx, identity: OidcIdentity) {
  const [account] = await tx
    .select({
      id: accounts.id,
      role: accounts.role,
      status: accounts.status,
      totpSecretCiphertext: accounts.totpSecretCiphertext,
    })
    .from(accounts)
    .where(identityOf(identity))
    .for("update");
  return account ?? null;
}

type LockedAccount = NonNullable<Awaited<ReturnType<typeof lockByIdentity>>>;

/** Sem OIDC_ROLE_CLAIM: só entra a conta já vinculada e ativa. */
async function linkedAccount(tx: Tx, identity: OidcIdentity): Promise<Account | Refusal> {
  const account = await lockByIdentity(tx, identity);
  if (!account) return { refused: "unknown_account" };
  if (account.status !== "active") return { refused: "not_active", accountId: account.id };
  // Um papel que veio do claim, antes de a instalação deixar de usá-lo, agora é do painel.
  await tx.update(accounts).set({ roleSource: "panel" }).where(eq(accounts.id, account.id));
  return account;
}

/** Vincula a pessoa à conta do link de ativação, gasta o link e ativa a conta. */
async function activateByLink(
  tx: Tx,
  input: OidcLoginInput & { activation: string },
  now: Date,
): Promise<Account | Refusal> {
  const { identity } = input;
  const activation = await findActivationByHash(tx, input.activation, now);
  if (!activation || !(await lockActivation(tx, activation, now))) {
    return { refused: "invalid_link" };
  }
  const { accountId } = activation;
  const [other] = await tx.select({ id: accounts.id }).from(accounts).where(identityOf(identity));
  if (other && other.id !== accountId) return { refused: "already_linked", accountId };
  await tx
    .update(activationTokens)
    .set({ usedAt: now })
    .where(eq(activationTokens.tokenHash, activation.tokenHash));
  await tx
    .update(accounts)
    .set({
      status: "active",
      oidcIssuer: identity.issuer,
      oidcSubject: identity.subject,
      roleSource: "panel",
      // Uma ativação local deixada no meio pode ter gravado senha e um segredo sem confirmar.
      passwordHash: null,
      totpSecretCiphertext: null,
      totpLastStep: null,
      activatedAt: now,
      updatedAt: now,
    })
    .where(eq(accounts.id, accountId));
  await recordAudit(tx, {
    actor: { kind: "account", accountId, ip: input.ip },
    action: "account.activated",
    target: { type: "account", id: accountId },
    details: auditDetails(identity),
    at: now,
  });
  return { id: accountId, totpSecretCiphertext: null };
}

/**
 * Nomes de usuário a tentar para a conta nova. O nome do provedor é só um rótulo: se outra
 * conta já o usa, a nova ganha um sufixo, e nunca entra na que existe.
 */
function usernameCandidates(identity: OidcIdentity): string[] {
  const digest = sha256Hex(`${identity.issuer}\n${identity.subject}`);
  const preferred = normalizeUsername(identity.preferredUsername);
  return [
    ...(preferred ? [preferred, `${preferred.slice(0, 55)}-${digest.slice(0, 8)}`] : []),
    `idp-${digest.slice(0, 16)}`,
  ];
}

async function createFromClaim(
  tx: Tx,
  identity: OidcIdentity,
  role: Role,
  now: Date,
): Promise<Account | null> {
  for (const username of usernameCandidates(identity)) {
    const id = randomUUID();
    const inserted = await tx
      .insert(accounts)
      .values({
        id,
        username,
        displayName: identity.displayName ?? username,
        role,
        status: "active",
        oidcIssuer: identity.issuer,
        oidcSubject: identity.subject,
        roleSource: "claim",
        activatedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .returning({ id: accounts.id });
    if (inserted.length > 0) {
      await recordAudit(tx, {
        actor: { kind: "system" },
        action: "account.created",
        target: { type: "account", id },
        details: { username, role, ...auditDetails(identity) },
        at: now,
      });
      return { id, totpSecretCiphertext: null };
    }
    // O conflito foi com outra entrada da mesma pessoa, ao mesmo tempo: a conta já existe.
    if (await lockByIdentity(tx, identity)) return null;
  }
  return null;
}

/** Com OIDC_ROLE_CLAIM: cria ou sincroniza a conta. O bloqueio da vitrine prevalece. */
async function claimAccount(tx: Tx, identity: OidcIdentity, now: Date): Promise<Account | Refusal> {
  const { role } = identity;
  let account: LockedAccount | null = await lockByIdentity(tx, identity);
  if (!account && role) {
    const created = await createFromClaim(tx, identity, role, now);
    if (created) return created;
    account = await lockByIdentity(tx, identity);
  }
  if (!account) return { refused: role ? "not_active" : "no_role" };
  if (account.status === "blocked") return { refused: "not_active", accountId: account.id };
  if (!role) {
    // O provedor tirou o papel: as sessões abertas com o papel antigo também acabam.
    await deleteAccountSessions(tx, account.id);
    return { refused: "no_role", accountId: account.id };
  }
  // Pendente aqui é um reset-access do modo local que ficou sem ativar: o segredo do TOTP
  // que ele gravou não foi confirmado e não vale.
  const pending = account.status === "pending";
  await tx
    .update(accounts)
    .set({
      role,
      roleSource: "claim",
      ...(identity.displayName ? { displayName: identity.displayName } : {}),
      ...(pending
        ? {
            status: "active" as const,
            activatedAt: now,
            passwordHash: null,
            totpSecretCiphertext: null,
            totpLastStep: null,
          }
        : {}),
      updatedAt: now,
    })
    .where(eq(accounts.id, account.id));
  if (pending) {
    await recordAudit(tx, {
      actor: { kind: "system" },
      action: "account.activated",
      target: { type: "account", id: account.id },
      details: auditDetails(identity),
      at: now,
    });
  }
  if (account.role !== role) {
    await deleteAccountSessions(tx, account.id);
    await recordAudit(tx, {
      actor: { kind: "system" },
      action: "account.role_changed",
      target: { type: "account", id: account.id },
      details: { from: account.role, to: role, source: "claim" },
      at: now,
    });
  }
  return { id: account.id, totpSecretCiphertext: pending ? null : account.totpSecretCiphertext };
}

/** A sessão plena, com a entrada na auditoria. */
async function openActiveSession(
  tx: Tx,
  accountId: string,
  details: Record<string, unknown>,
  ip: string | null,
  now: Date,
): Promise<string> {
  await tx
    .update(accounts)
    // No modo oidc não há senha: a de uma emergência em modo local acaba aqui.
    .set({ passwordHash: null, failedAttempts: 0, retryAfter: null, lastLoginAt: now })
    .where(eq(accounts.id, accountId));
  const token = await createSession(tx, accountId, "active", now);
  await recordAudit(tx, {
    actor: { kind: "account", accountId, ip },
    action: "auth.login",
    target: { type: "account", id: accountId },
    details,
    at: now,
  });
  return token;
}

/** Duas contas não ficam com a mesma pessoa, nem com dois vínculos ao mesmo tempo. */
function isUniqueViolation(err: unknown): boolean {
  const cause = (err as { cause?: { code?: unknown } } | null)?.cause;
  return cause?.code === "23505";
}

export async function completeOidcLogin(
  db: Db,
  keyring: Keyring,
  config: Pick<OidcConfig, "roles" | "allowedDomain" | "mfa">,
  input: OidcLoginInput,
  now = new Date(),
): Promise<OidcLoginResult> {
  const { identity, activation } = input;

  const refuse = async (refusal: Refusal): Promise<OidcLoginResult> => {
    await recordOidcFailure(db, refusal.refused, input.ip, now, {
      identity,
      accountId: refusal.accountId ?? null,
    });
    return { ok: false, reason: refusal.refused };
  };

  if (config.allowedDomain && identity.hostedDomain !== config.allowedDomain) {
    return refuse({ refused: "wrong_domain" });
  }

  try {
    const outcome = await db.transaction(async (tx) => {
      const account = config.roles
        ? await claimAccount(tx, identity, now)
        : activation
          ? await activateByLink(tx, { ...input, activation }, now)
          : await linkedAccount(tx, identity);
      if ("refused" in account) return account;
      if (config.mfa === "idp") {
        const details = auditDetails(identity);
        const token = await openActiveSession(tx, account.id, details, input.ip, now);
        return { token, stage: "active" as const };
      }
      if (account.totpSecretCiphertext) {
        return { token: await createSession(tx, account.id, "totp", now), stage: "totp" as const };
      }
      const secret = keyring.encrypt(generateTotpSecret(), totpAad(account.id));
      const token = await createSession(tx, account.id, "totp_setup", now, secret);
      return { token, stage: "totp_setup" as const };
    });
    if ("refused" in outcome) return refuse(outcome);
    return { ok: true, sessionToken: outcome.token, stage: outcome.stage };
  } catch (err) {
    if (activation && isUniqueViolation(err)) return refuse({ refused: "already_linked" });
    throw err;
  }
}

/** Falha de entrada pelo provedor: ator anônimo, com o IP e o alvo quando a conta existe. */
export async function recordOidcFailure(
  db: Db,
  reason: string,
  ip: string | null,
  now: Date,
  known: { identity: OidcIdentity; accountId: string | null } | null = null,
): Promise<void> {
  const actor: Actor = { kind: "anonymous", ip };
  await recordAudit(db, {
    actor,
    action: "auth.login_failed",
    target: known?.accountId ? { type: "account", id: known.accountId } : null,
    details: { stage: "oidc", reason, ...(known ? auditDetails(known.identity) : {}) },
    at: now,
  });
}

// ── Cadastro do TOTP na primeira entrada ────────────────────────────────────

/** Segredo da sessão totp_setup, para a tela com o QR code. */
export async function totpSetupSecret(
  db: Db,
  keyring: Keyring,
  session: LoadedSession,
): Promise<string | null> {
  const [row] = await db
    .select({ secret: sessions.totpSecretCiphertext })
    .from(sessions)
    .where(eq(sessions.tokenHash, session.tokenHash));
  return row?.secret ? keyring.decrypt(row.secret, totpAad(session.account.id)) : null;
}

export type TotpSetupResult =
  | { ok: true; sessionToken: string }
  /** `expired`: a sessão acabou ou o código foi cadastrado em outra aba. */
  | { ok: false; reason: "wrong_code" | "expired" };

/**
 * Confere o primeiro código contra o segredo da própria sessão, grava-o na conta e abre a
 * sessão plena. A conta que já tem um código não o troca por aqui.
 */
export async function confirmTotpSetup(
  db: Db,
  keyring: Keyring,
  input: { pending: LoadedSession; code: string; ip: string | null },
  now = new Date(),
): Promise<TotpSetupResult> {
  const { pending } = input;
  const accountId = pending.account.id;
  return db.transaction(async (tx) => {
    // Conta primeiro, como em accounts.ts: bloquear trava a conta e depois apaga as sessões.
    const [account] = await tx
      .select({
        status: accounts.status,
        totpSecretCiphertext: accounts.totpSecretCiphertext,
        issuer: accounts.oidcIssuer,
        subject: accounts.oidcSubject,
      })
      .from(accounts)
      .where(eq(accounts.id, accountId))
      .for("update");
    const [session] = await tx
      .select({ secret: sessions.totpSecretCiphertext })
      .from(sessions)
      .where(
        and(eq(sessions.tokenHash, pending.tokenHash), isNotNull(sessions.totpSecretCiphertext)),
      );
    if (account?.status !== "active" || account.totpSecretCiphertext || !session?.secret) {
      return { ok: false, reason: "expired" };
    }
    const step = verifyTotp(
      keyring.decrypt(session.secret, totpAad(accountId)),
      input.code,
      now,
      null,
    );
    if (step === null) return { ok: false, reason: "wrong_code" };
    await tx
      .update(accounts)
      .set({ totpSecretCiphertext: session.secret, totpLastStep: step, updatedAt: now })
      .where(eq(accounts.id, accountId));
    await deleteSession(tx, pending.tokenHash);
    await recordAudit(tx, {
      actor: { kind: "account", accountId, ip: input.ip },
      action: "account.totp_registered",
      target: { type: "account", id: accountId },
      at: now,
    });
    const { issuer, subject } = account;
    const token = await openActiveSession(tx, accountId, { issuer, subject }, input.ip, now);
    return { ok: true, sessionToken: token };
  });
}
