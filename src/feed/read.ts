import { and, eq, sql } from "drizzle-orm";
import type { Logger } from "pino";
import { type Actor, recordAudit } from "../audit/log.js";
import type { FeedLimits } from "../config.js";
import { CryptoError, type Keyring } from "../crypto/keyring.js";
import type { Db } from "../db/client.js";
import { siteConnections } from "../db/schema.js";
import { type SafeFetch, SafeFetchError } from "../net/safe-fetch.js";
import { type StoreCounts, storeFeed } from "../offers/store.js";
import { isReadable } from "../sites/states.js";
import { checkFeedOffers, FeedError, parseEnvelope } from "./contract.js";

/**
 * Uma leitura do feed de um site (ADR-001, itens 4 e 6; blueprint de backend,
 * `feed_contract`): reivindica a conexão, decifra a chave, chama o feed_endpoint pelo
 * cliente seguro, confere o contrato e grava as ofertas numa transação.
 *
 * A #44 usa esta função no comando `read-site`; a #5 a chama da fila do worker e
 * acrescenta paginação, `Retry-After`, o `401` encerrando a conexão e a espera
 * crescente. A chave só é decifrada aqui, vai só no cabeçalho Authorization e nunca
 * entra em log, erro ou banco em claro.
 */

export interface FeedReadDependencies {
  db: Db;
  keyring: Keyring;
  safeFetch: SafeFetch;
  limits: FeedLimits;
  log: Pick<Logger, "info" | "warn">;
  now?: () => Date;
}

export type ReadFailureCode =
  | "not_found"
  | "invalid_state"
  | "leased"
  | "no_key"
  | "undecryptable"
  | "http_status"
  | "invalid_json"
  | "invalid_envelope"
  | "unsupported_version"
  | SafeFetchError["code"];

/** Texto do erro gravado em last_error: sem URL, cabeçalhos, chave nem corpo. */
const FAILURE_MESSAGES: Record<Exclude<ReadFailureCode, "http_status">, string> = {
  not_found: "site não encontrado",
  invalid_state: "a conexão não está ativa (recusada ou encerrada)",
  leased: "o site já está sendo lido",
  no_key: "a conexão não tem chave do feed",
  undecryptable: "a chave do feed não decifra com as chaves mestras de FEED_KEYS",
  invalid_json: "a resposta do feed não é JSON",
  invalid_envelope: "a resposta do feed está fora do contrato v1",
  unsupported_version: "versão do feed não suportada (a vitrine lê a v1)",
  invalid_url: "endereço do feed inválido",
  not_https: "o feed não usa https",
  blocked_address: "o feed aponta para um endereço privado ou reservado",
  redirect: "o feed respondeu com redirecionamento",
  timeout: "o feed não respondeu no prazo",
  too_large: "a resposta do feed passou do limite de tamanho",
  network: "falha de rede ao ler o feed",
};

export function failureMessage(code: ReadFailureCode, httpStatus?: number): string {
  if (code === "http_status") return `o feed respondeu HTTP ${httpStatus ?? "?"}`;
  return FAILURE_MESSAGES[code];
}

export type ReadResult =
  | {
      ok: true;
      result: "ok" | "partial";
      counts: StoreCounts;
      warning: string | null;
    }
  /** Leitura feita, mas a conexão fechou ou foi reconectada no meio: nada gravado. */
  | { ok: false; code: "discarded"; reason: "not_found" | "closed" | "reconnected" }
  | { ok: false; code: ReadFailureCode; httpStatus?: number };

/** Folga da concessão além do prazo da leitura: cobre a validação e a gravação. */
const LEASE_MARGIN_MS = 60_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Claim {
  id: string;
  baseUrl: string;
  feedEndpoint: string;
  keyCiphertext: string;
  keyVersion: number;
  leaseUntil: Date;
}

/**
 * Reivindica a conexão para ler: estado legível, com chave e sem concessão em vigor.
 * Grava lease_until e fecha a transação antes da leitura (ADR-001, item 4).
 */
async function claimSite(
  deps: FeedReadDependencies,
  id: string,
  now: Date,
  requester: Actor | null,
): Promise<Claim | { failure: ReadFailureCode }> {
  if (!UUID.test(id)) return { failure: "not_found" };
  return deps.db.transaction(async (tx) => {
    const [site] = await tx
      .select({
        id: siteConnections.id,
        baseUrl: siteConnections.baseUrl,
        status: siteConnections.status,
        feedEndpoint: siteConnections.feedEndpoint,
        keyCiphertext: siteConnections.keyCiphertext,
        keyVersion: siteConnections.keyVersion,
        leaseUntil: siteConnections.leaseUntil,
      })
      .from(siteConnections)
      .where(eq(siteConnections.id, id))
      .for("update");
    if (!site) return { failure: "not_found" as const };
    if (!isReadable(site.status)) return { failure: "invalid_state" as const };
    if (site.leaseUntil && site.leaseUntil.getTime() > now.getTime()) {
      return { failure: "leased" as const };
    }
    if (!site.keyCiphertext) return { failure: "no_key" as const };
    const leaseUntil = new Date(now.getTime() + deps.limits.timeoutMs + LEASE_MARGIN_MS);
    await tx
      .update(siteConnections)
      .set({ leaseUntil, updatedAt: now })
      .where(eq(siteConnections.id, site.id));
    if (requester) {
      await recordAudit(tx, {
        actor: requester,
        action: "site.read_requested",
        target: { type: "site", id: site.id },
        details: { origin: site.baseUrl, status: site.status },
        at: now,
      });
    }
    return {
      id: site.id,
      baseUrl: site.baseUrl,
      feedEndpoint: site.feedEndpoint,
      keyCiphertext: site.keyCiphertext,
      keyVersion: site.keyVersion,
      leaseUntil,
    };
  });
}

/**
 * Registra a falha da leitura no site e libera a concessão (só a desta leitura). As
 * ofertas ficam como estão: falha não retira nada.
 */
async function recordFailure(
  deps: FeedReadDependencies,
  claim: Claim,
  code: ReadFailureCode,
  now: Date,
  httpStatus?: number,
): Promise<void> {
  await deps.db
    .update(siteConnections)
    .set({
      lastReadAt: now,
      lastResult: code,
      lastError: failureMessage(code, httpStatus),
      consecutiveFailures: sql`${siteConnections.consecutiveFailures} + 1`,
      leaseUntil: null,
      updatedAt: now,
    })
    .where(and(eq(siteConnections.id, claim.id), eq(siteConnections.leaseUntil, claim.leaseUntil)));
}

async function releaseLease(deps: FeedReadDependencies, claim: Claim): Promise<void> {
  await deps.db
    .update(siteConnections)
    .set({ leaseUntil: null })
    .where(and(eq(siteConnections.id, claim.id), eq(siteConnections.leaseUntil, claim.leaseUntil)));
}

export interface ReadSiteOptions {
  /** Quem pediu a leitura imediata (CLI); entra na auditoria. A fila (#5) não audita. */
  requester?: Actor | null;
}

/** Lê o feed de um site uma vez e grava as ofertas. */
export async function readSite(
  deps: FeedReadDependencies,
  siteId: string,
  options: ReadSiteOptions = {},
): Promise<ReadResult> {
  const now = deps.now ?? (() => new Date());
  const claimed = await claimSite(deps, siteId, now(), options.requester ?? null);
  if ("failure" in claimed) return { ok: false, code: claimed.failure };
  const claim = claimed;
  const fail = async (code: ReadFailureCode, httpStatus?: number): Promise<ReadResult> => {
    await recordFailure(deps, claim, code, now(), httpStatus);
    deps.log.warn({ siteId: claim.id, result: code, httpStatus }, "leitura do feed sem sucesso");
    return httpStatus === undefined ? { ok: false, code } : { ok: false, code, httpStatus };
  };

  let key: string;
  try {
    key = deps.keyring.decrypt(claim.keyCiphertext, `site:${claim.id}`);
  } catch (err) {
    if (err instanceof CryptoError) return fail("undecryptable");
    throw err;
  }

  let response: Awaited<ReturnType<SafeFetch>>;
  try {
    response = await deps.safeFetch({
      url: claim.feedEndpoint,
      method: "GET",
      headers: { authorization: `Bearer ${key}`, accept: "application/json" },
      timeoutMs: deps.limits.timeoutMs,
      maxBytes: deps.limits.maxResponseBytes,
    });
  } catch (err) {
    if (err instanceof SafeFetchError) return fail(err.code);
    throw err;
  }
  if (response.status !== 200) return fail("http_status", response.status);

  let envelope: ReturnType<typeof parseEnvelope>;
  try {
    envelope = parseEnvelope(response.body);
  } catch (err) {
    if (err instanceof FeedError) return fail(err.code);
    throw err;
  }
  const checked = checkFeedOffers(envelope, {
    siteBaseUrl: claim.baseUrl,
    maxOfferBytes: deps.limits.maxOfferBytes,
  });
  for (const { offerId, reason } of checked.rejected) {
    deps.log.warn({ siteId: claim.id, offerId, reason }, "oferta do feed recusada");
  }

  const stored = await storeFeed(deps.db, {
    siteId: claim.id,
    keyVersion: claim.keyVersion,
    version: envelope.version,
    advertiser: envelope.advertiser,
    checked,
    now: now(),
  });
  if (!stored.stored) {
    await releaseLease(deps, claim);
    deps.log.warn(
      { siteId: claim.id, reason: stored.reason },
      "leitura descartada: a conexão mudou durante a leitura",
    );
    return { ok: false, code: "discarded", reason: stored.reason };
  }
  deps.log.info({ siteId: claim.id, result: stored.result, ...stored.counts }, "feed gravado");
  return { ok: true, result: stored.result, counts: stored.counts, warning: stored.warning };
}

/** Procura a conexão pelo id ou pela origem do site (para o CLI). */
export async function findSiteId(db: Db, idOrOrigin: string): Promise<string | null> {
  if (UUID.test(idOrOrigin)) return idOrOrigin.toLowerCase();
  let origin: string;
  try {
    origin = new URL(idOrOrigin).origin;
  } catch {
    return null;
  }
  const [row] = await db
    .select({ id: siteConnections.id })
    .from(siteConnections)
    .where(eq(siteConnections.baseUrl, origin));
  return row?.id ?? null;
}
