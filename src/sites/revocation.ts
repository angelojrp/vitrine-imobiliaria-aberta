import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { type Actor, recordAudit } from "../audit/log.js";
import { RevocationError, revokeKeyAtOrigin } from "../connections/oauth.js";
import { CryptoError, type Keyring } from "../crypto/keyring.js";
import type { Db } from "../db/client.js";
import { siteConnections } from "../db/schema.js";
import type { SafeFetch } from "../net/safe-fetch.js";
import { pendingRevocations } from "./moderation.js";
import { CLOSED_STATUSES } from "./states.js";

/**
 * Revogação da chave na instalação ao recusar ou encerrar (ADR-008, item 6; RFC 7009).
 * A chave cifrada fica guardada enquanto a revogação está pendente, para o worker
 * tentar de novo, e é apagada quando a revogação dá certo ou quando as tentativas
 * acabam. A chave só é decifrada aqui, no momento da chamada.
 */

export interface RevocationDependencies {
  db: Db;
  keyring: Keyring;
  safeFetch: SafeFetch;
  /** client_id da vitrine (PUBLIC_URL + /oauth/client.json). */
  clientId: string;
  /** Modo local (FEED_ALLOW_PRIVATE): aceita sites locais por `http:` (ADR-010). */
  localMode?: boolean;
}

/**
 * Espera de cada retentativa do worker, contada da mudança de estado. A primeira
 * tentativa é a da ação no painel; depois vêm até cinco retentativas.
 */
export const REVOCATION_RETRY_DELAYS_MS = [
  60_000,
  5 * 60_000,
  30 * 60_000,
  2 * 3_600_000,
  12 * 3_600_000,
] as const;

/** Tentativas no total: a da ação mais as retentativas. */
export const MAX_REVOCATION_ATTEMPTS = 1 + REVOCATION_RETRY_DELAYS_MS.length;

/**
 * Tempo de revogação por ciclo do worker. Cada tentativa faz até duas chamadas à
 * instalação, de até 10 s cada (PROTOCOL_LIMITS); sem teto, muitas instalações fora do
 * ar seguram o ciclo além da idade máxima do batimento (HEARTBEAT_MAX_AGE_MS, 2 min) e
 * o healthcheck dá o worker como parado. Uma tentativa começa só dentro do orçamento,
 * então o ciclo leva no máximo o orçamento mais uma tentativa (cerca de 50 s).
 */
export const REVOCATION_CYCLE_BUDGET_MS = 30_000;

export type RevocationOutcome =
  /** Revogada na instalação; a chave cifrada foi apagada. */
  | { result: "revoked" }
  /** Falhou; fica pendente para o worker. */
  | { result: "retry"; reason: RevocationError["kind"] }
  /** Falhou na última tentativa (ou a chave não decifra): a vitrine desiste. */
  | { result: "gave_up"; reason: RevocationError["kind"] | "undecryptable" }
  /** Nada a fazer: já revogada, reconectada ou outra tentativa em andamento. */
  | { result: "skipped" };

/**
 * Quando a próxima tentativa vence. Sem tentativa ainda (a ação parou antes), vence
 * na hora; além da última espera, usa a última (a tentativa seguinte desiste).
 */
export function nextRevocationAt(statusChangedAt: Date, attempts: number): Date {
  if (attempts <= 0) return statusChangedAt;
  const delays = REVOCATION_RETRY_DELAYS_MS;
  const delay = delays[Math.min(attempts, delays.length) - 1] as number;
  return new Date(statusChangedAt.getTime() + delay);
}

/**
 * Tenta revogar a chave da conexão. `expectedAttempts` é o número de tentativas que
 * quem chama leu: a tentativa é reivindicada por um UPDATE condicional, então duas
 * chamadas ao mesmo tempo (painel e worker) não revogam duas vezes. A conclusão só
 * apaga a chave se ela ainda é a mesma (key_version): uma reconexão no meio troca a
 * chave e cancela a pendência.
 */
export async function revokeSiteKey(
  deps: RevocationDependencies,
  id: string,
  expectedAttempts: number,
  actor: Actor,
  now = new Date(),
): Promise<RevocationOutcome> {
  const [claimed] = await deps.db
    .update(siteConnections)
    .set({ revocationAttempts: expectedAttempts + 1, updatedAt: now })
    .where(
      and(
        eq(siteConnections.id, id),
        eq(siteConnections.revocationPending, true),
        eq(siteConnections.revocationAttempts, expectedAttempts),
        isNotNull(siteConnections.keyCiphertext),
        inArray(siteConnections.status, [...CLOSED_STATUSES]),
      ),
    )
    .returning({
      baseUrl: siteConnections.baseUrl,
      keyCiphertext: siteConnections.keyCiphertext,
      keyVersion: siteConnections.keyVersion,
    });
  if (!claimed?.keyCiphertext) return { result: "skipped" };
  const attempts = expectedAttempts + 1;

  let key: string;
  try {
    key = deps.keyring.decrypt(claimed.keyCiphertext, `site:${id}`);
  } catch (err) {
    if (!(err instanceof CryptoError)) throw err;
    // Sem a chave mestra, não há como revogar: o dono desliga na instalação.
    await finish(deps.db, id, claimed, "site.revocation_failed", { kind: "system" }, now, {
      attempts,
      reason: "undecryptable",
    });
    return { result: "gave_up", reason: "undecryptable" };
  }

  try {
    await revokeKeyAtOrigin(claimed.baseUrl, deps.clientId, key, deps.safeFetch, deps.localMode);
  } catch (err) {
    if (!(err instanceof RevocationError)) throw err;
    if (attempts < MAX_REVOCATION_ATTEMPTS) return { result: "retry", reason: err.kind };
    await finish(deps.db, id, claimed, "site.revocation_failed", { kind: "system" }, now, {
      attempts,
      reason: err.kind,
    });
    return { result: "gave_up", reason: err.kind };
  }
  const done = await finish(deps.db, id, claimed, "site.key_revoked", actor, now, { attempts });
  return done ? { result: "revoked" } : { result: "skipped" };
}

/** Apaga a chave cifrada, desliga a pendência e audita, se a chave ainda é a mesma. */
async function finish(
  db: Db,
  id: string,
  claimed: { baseUrl: string; keyVersion: number },
  action: "site.key_revoked" | "site.revocation_failed",
  actor: Actor,
  now: Date,
  details: Record<string, unknown>,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const updated = await tx
      .update(siteConnections)
      .set({
        keyCiphertext: null,
        keyLast4: null,
        revocationPending: false,
        revocationFailedAt: action === "site.revocation_failed" ? now : null,
        updatedAt: now,
      })
      .where(
        and(
          eq(siteConnections.id, id),
          eq(siteConnections.keyVersion, claimed.keyVersion),
          eq(siteConnections.revocationPending, true),
        ),
      )
      .returning({ id: siteConnections.id });
    if (updated.length === 0) return false;
    await recordAudit(tx, {
      actor,
      action,
      target: { type: "site", id },
      details: { origin: claimed.baseUrl, ...details },
      at: now,
    });
    return true;
  });
}

export interface RevocationTaskLog {
  info: (obj: object, msg: string) => void;
  warn: (obj: object, msg: string) => void;
}

/**
 * Tarefa do worker: tenta de novo as revogações pendentes cuja espera venceu, as mais
 * antigas primeiro, até REVOCATION_CYCLE_BUDGET_MS; as que sobram ficam para o próximo
 * ciclo. `now` também mede o tempo gasto no ciclo.
 */
export function revocationTask(
  deps: RevocationDependencies,
  log: RevocationTaskLog,
  now: () => Date = () => new Date(),
  budgetMs = REVOCATION_CYCLE_BUDGET_MS,
): () => Promise<void> {
  return async () => {
    const current = now();
    const pendings = await pendingRevocations(deps.db);
    for (const [index, pending] of pendings.entries()) {
      const due = nextRevocationAt(pending.statusChangedAt, pending.revocationAttempts);
      if (due.getTime() > current.getTime()) continue;
      if (now().getTime() - current.getTime() >= budgetMs) {
        log.info(
          { left: pendings.length - index },
          "revogações restantes ficam para o próximo ciclo",
        );
        return;
      }
      const outcome = await revokeSiteKey(
        deps,
        pending.id,
        pending.revocationAttempts,
        { kind: "system" },
        current,
      );
      if (outcome.result === "revoked") {
        log.info({ site: pending.id }, "chave revogada na instalação");
      } else if (outcome.result !== "skipped") {
        log.warn(
          { site: pending.id, result: outcome.result, reason: outcome.reason },
          "revogação da chave falhou",
        );
      }
    }
  };
}
