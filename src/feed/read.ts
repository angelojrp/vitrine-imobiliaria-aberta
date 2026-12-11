import { and, asc, eq, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import type { Logger } from "pino";
import { type Actor, recordAudit } from "../audit/log.js";
import type { FeedLimits } from "../config.js";
import { CryptoError, type Keyring } from "../crypto/keyring.js";
import type { Db } from "../db/client.js";
import { type ReadWarning, siteConnections } from "../db/schema.js";
import { type SafeFetch, SafeFetchError } from "../net/safe-fetch.js";
import { retireAllSiteOffers, type StoreCounts, storeFeed, type Tx } from "../offers/store.js";
import { nextReadAfterFailure, nextReadAfterSuccess, parseRetryAfter } from "../queue/schedule.js";
import { recordRead } from "../sites/reads.js";
import { isReadable, READABLE_STATUSES } from "../sites/states.js";
import { checkFeedOffers, FeedError, parseEnvelope } from "./contract.js";

/**
 * Uma leitura do feed de um site (ADR-001, itens 4 e 6; blueprint de backend,
 * `feed_contract` e `worker_queue`): reivindica a conexão, decifra a chave, chama o
 * feed_endpoint pelo cliente seguro, confere o contrato e grava as ofertas numa
 * transação. O mesmo código atende a fila do worker (`claimDueSites` + `readClaimed`),
 * o "Ler agora" do painel (que só agenda a leitura para a fila) e o `read-site` do CLI
 * (`readSite`).
 *
 * - `200` válido: grava, zera as falhas e agenda a próxima leitura na fase do site.
 * - `401`: encerra a conexão (ended), apaga a chave cifrada e retira as ofertas, numa
 *   transação, com auditoria system (ADR-008, item 6).
 * - Demais falhas (rede, prazo, `5xx`, `429`, resposta inválida): mantêm as ofertas,
 *   somam uma falha e adiam com espera crescente; o `429` respeita o `Retry-After`.
 *
 * Toda leitura que reivindicou a conexão deixa uma linha em `site_reads`. A chave só é
 * decifrada aqui, vai só no cabeçalho Authorization e nunca entra em log, erro ou banco
 * em claro. O feed v1 entrega tudo numa resposta só; se um MINOR do contrato passar a
 * paginar, as páginas são lidas aqui, em sequência, na mesma concessão.
 */

export interface FeedReadDependencies {
  db: Db;
  keyring: Keyring;
  safeFetch: SafeFetch;
  limits: FeedLimits;
  /** Intervalo entre leituras de cada site (FEED_READ_INTERVAL). */
  readIntervalMs: number;
  log: Pick<Logger, "info" | "warn">;
  now?: () => Date;
}

export type ReadFailureCode =
  | "not_found"
  | "invalid_state"
  | "leased"
  | "no_key"
  | "undecryptable"
  | "unauthorized"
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
  unauthorized: "o feed recusou a chave (HTTP 401): a conexão foi encerrada",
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

/** Falhas que não encerram a conexão (todas menos o 401). */
type OtherFailureCode = Exclude<ReadFailureCode, "unauthorized">;

const DISCARD_MESSAGES = {
  not_found: "o site foi removido durante a leitura",
  closed: "a conexão foi recusada ou encerrada durante a leitura; nada foi gravado",
  reconnected: "o site foi reconectado durante a leitura; nada foi gravado",
  lease_lost: "a leitura passou da concessão e outra leitura assumiu o site; nada foi gravado",
} as const;

type DiscardReason = keyof typeof DISCARD_MESSAGES;

export type ReadResult =
  | {
      ok: true;
      result: "ok" | "partial";
      counts: StoreCounts;
      warning: string | null;
      nextReadAt: Date;
    }
  /** Leitura feita, mas a conexão fechou ou foi reconectada no meio: nada gravado. */
  | { ok: false; code: "discarded"; reason: DiscardReason }
  /** O feed respondeu 401: a conexão foi encerrada e as ofertas, retiradas. */
  | { ok: false; code: "unauthorized"; httpStatus: 401; offersRemoved: number }
  | {
      ok: false;
      code: OtherFailureCode;
      httpStatus?: number;
      nextReadAt?: Date;
    };

/** Folga da concessão além do prazo da leitura: cobre a validação e a gravação. */
const LEASE_MARGIN_MS = 60_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Uma conexão reivindicada: só esta leitura a lê até `leaseUntil`. */
export interface Claim {
  id: string;
  baseUrl: string;
  feedEndpoint: string;
  keyCiphertext: string;
  keyVersion: number;
  leaseUntil: Date;
  startedAt: Date;
}

const claimColumns = {
  id: siteConnections.id,
  baseUrl: siteConnections.baseUrl,
  status: siteConnections.status,
  feedEndpoint: siteConnections.feedEndpoint,
  keyCiphertext: siteConnections.keyCiphertext,
  keyVersion: siteConnections.keyVersion,
  leaseUntil: siteConnections.leaseUntil,
};

function leaseFor(deps: Pick<FeedReadDependencies, "limits">, now: Date): Date {
  return new Date(now.getTime() + deps.limits.timeoutMs + LEASE_MARGIN_MS);
}

/**
 * Reivindica uma conexão pelo id (CLI): estado legível, com chave e sem concessão em
 * vigor. Grava lease_until e fecha a transação antes da leitura (ADR-001, item 4).
 */
async function claimSite(
  deps: FeedReadDependencies,
  id: string,
  now: Date,
  requester: Actor | null,
): Promise<Claim | { failure: OtherFailureCode }> {
  if (!UUID.test(id)) return { failure: "not_found" };
  return deps.db.transaction(async (tx) => {
    const [site] = await tx
      .select(claimColumns)
      .from(siteConnections)
      .where(eq(siteConnections.id, id))
      .for("update");
    if (!site) return { failure: "not_found" as const };
    if (!isReadable(site.status)) return { failure: "invalid_state" as const };
    if (site.leaseUntil && site.leaseUntil.getTime() > now.getTime()) {
      return { failure: "leased" as const };
    }
    if (!site.keyCiphertext) return { failure: "no_key" as const };
    const leaseUntil = leaseFor(deps, now);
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
      startedAt: now,
    };
  });
}

/**
 * Reivindica até `limit` conexões vencidas para a fila (ADR-001, item 4): estado
 * legível, com chave, next_read_at vencido e sem concessão em vigor, as mais atrasadas
 * primeiro. `FOR UPDATE SKIP LOCKED` deixa dois workers reivindicarem ao mesmo tempo
 * sem pegar o mesmo site; a concessão é gravada e a transação fecha antes da leitura.
 */
export async function claimDueSites(
  deps: Pick<FeedReadDependencies, "db" | "limits" | "now">,
  limit: number,
): Promise<Claim[]> {
  if (limit <= 0) return [];
  const now = (deps.now ?? (() => new Date()))();
  return deps.db.transaction(async (tx) => {
    const due = await tx
      .select(claimColumns)
      .from(siteConnections)
      .where(
        and(
          inArray(siteConnections.status, [...READABLE_STATUSES]),
          isNotNull(siteConnections.keyCiphertext),
          or(isNull(siteConnections.nextReadAt), lte(siteConnections.nextReadAt, now)),
          or(isNull(siteConnections.leaseUntil), lte(siteConnections.leaseUntil, now)),
        ),
      )
      .orderBy(sql`${siteConnections.nextReadAt} asc nulls first`, asc(siteConnections.id))
      .limit(limit)
      .for("update", { skipLocked: true });
    if (due.length === 0) return [];
    const leaseUntil = leaseFor(deps, now);
    await tx
      .update(siteConnections)
      .set({ leaseUntil, updatedAt: now })
      .where(
        inArray(
          siteConnections.id,
          due.map((site) => site.id),
        ),
      );
    return due.map((site) => ({
      id: site.id,
      baseUrl: site.baseUrl,
      feedEndpoint: site.feedEndpoint,
      keyCiphertext: site.keyCiphertext as string,
      keyVersion: site.keyVersion,
      leaseUntil,
      startedAt: now,
    }));
  });
}

/** Trava a conexão da leitura; null se o site sumiu. */
async function lockClaimed(tx: Tx, claim: Claim) {
  const [site] = await tx
    .select({
      status: siteConnections.status,
      keyVersion: siteConnections.keyVersion,
      leaseUntil: siteConnections.leaseUntil,
      consecutiveFailures: siteConnections.consecutiveFailures,
    })
    .from(siteConnections)
    .where(eq(siteConnections.id, claim.id))
    .for("update");
  if (!site) return null;
  const ownsLease = site.leaseUntil?.getTime() === claim.leaseUntil.getTime();
  const current = isReadable(site.status) && site.keyVersion === claim.keyVersion;
  return { ...site, ownsLease, current };
}

/** Libera a concessão desta leitura (se ainda for dela). */
async function releaseLease(tx: Tx, claim: Claim): Promise<void> {
  await tx
    .update(siteConnections)
    .set({ leaseUntil: null })
    .where(and(eq(siteConnections.id, claim.id), eq(siteConnections.leaseUntil, claim.leaseUntil)));
}

/**
 * Registra a falha temporária: soma uma falha, adia com espera crescente (o 429 espera
 * pelo menos o Retry-After), libera a concessão e grava o histórico. As ofertas ficam
 * como estão. Se a conexão fechou ou foi reconectada no meio, só libera a concessão: a
 * falha era da chave anterior.
 */
async function recordFailure(
  deps: FeedReadDependencies,
  claim: Claim,
  code: ReadFailureCode,
  now: Date,
  httpStatus?: number,
  retryAfterMs: number | null = null,
): Promise<Date | null> {
  return deps.db.transaction(async (tx) => {
    const site = await lockClaimed(tx, claim);
    if (!site) return null;
    const error = failureMessage(code, httpStatus);
    let nextReadAt: Date | null = null;
    if (site.current && site.ownsLease) {
      const failures = site.consecutiveFailures + 1;
      nextReadAt = nextReadAfterFailure(now, failures, deps.readIntervalMs, retryAfterMs);
      await tx
        .update(siteConnections)
        .set({
          lastReadAt: now,
          lastResult: code,
          lastError: error,
          consecutiveFailures: failures,
          nextReadAt,
          leaseUntil: null,
          updatedAt: now,
        })
        .where(eq(siteConnections.id, claim.id));
    } else {
      await releaseLease(tx, claim);
    }
    await recordRead(tx, {
      siteId: claim.id,
      startedAt: claim.startedAt,
      finishedAt: now,
      result: code,
      httpStatus: httpStatus ?? null,
      error,
    });
    return nextReadAt;
  });
}

/**
 * 401 do feed (ADR-008, item 6; ADR-003, item 2): encerra a conexão, apaga a chave
 * cifrada (a instalação já a recusou: não há o que revogar) e retira as ofertas como
 * marcadores, na mesma transação, com auditoria system. Se a conexão fechou ou foi
 * reconectada no meio, o 401 era da chave anterior e nada muda. Se a concessão venceu e
 * outra leitura assumiu o site, esta é a mais antiga: também não muda nada (a outra
 * leitura recebe o 401, se a chave foi mesmo recusada).
 */
async function endByFeed(
  deps: FeedReadDependencies,
  claim: Claim,
  now: Date,
): Promise<{ ended: true; offersRemoved: number } | { ended: false; reason: DiscardReason }> {
  return deps.db.transaction(async (tx) => {
    const site = await lockClaimed(tx, claim);
    if (!site) return { ended: false, reason: "not_found" } as const;
    if (!site.current || !site.ownsLease) {
      await releaseLease(tx, claim);
      const reason = !site.current
        ? isReadable(site.status)
          ? "reconnected"
          : "closed"
        : "lease_lost";
      await recordRead(tx, {
        siteId: claim.id,
        startedAt: claim.startedAt,
        finishedAt: now,
        result: "discarded",
        httpStatus: 401,
        error: DISCARD_MESSAGES[reason],
      });
      return { ended: false, reason } as const;
    }
    await tx
      .update(siteConnections)
      .set({
        status: "ended",
        statusChangedAt: now,
        statusMessage: null,
        keyCiphertext: null,
        keyLast4: null,
        revocationPending: false,
        revocationAttempts: 0,
        revocationFailedAt: null,
        nextReadAt: null,
        leaseUntil: null,
        lastReadAt: now,
        lastResult: "unauthorized",
        lastError: failureMessage("unauthorized"),
        updatedAt: now,
      })
      .where(eq(siteConnections.id, claim.id));
    const offersRemoved = await retireAllSiteOffers(tx, claim.id, now);
    await recordAudit(tx, {
      actor: { kind: "system" },
      action: "site.ended_by_feed",
      target: { type: "site", id: claim.id },
      details: {
        origin: claim.baseUrl,
        previousStatus: site.status,
        status: "ended",
        httpStatus: 401,
        offersRemoved,
      },
      at: now,
    });
    await recordRead(tx, {
      siteId: claim.id,
      startedAt: claim.startedAt,
      finishedAt: now,
      result: "unauthorized",
      httpStatus: 401,
      offersRemoved,
      error: failureMessage("unauthorized"),
    });
    return { ended: true, offersRemoved } as const;
  });
}

/** Resultado descartado (a conexão mudou no meio): libera a concessão e registra. */
async function recordDiscard(
  deps: FeedReadDependencies,
  claim: Claim,
  reason: DiscardReason,
  now: Date,
): Promise<void> {
  if (reason === "not_found") return;
  await deps.db.transaction(async (tx) => {
    await releaseLease(tx, claim);
    await recordRead(tx, {
      siteId: claim.id,
      startedAt: claim.startedAt,
      finishedAt: now,
      result: "discarded",
      error: DISCARD_MESSAGES[reason],
    });
  });
}

/** Lê o feed de um site já reivindicado e grava o resultado. */
export async function readClaimed(deps: FeedReadDependencies, claim: Claim): Promise<ReadResult> {
  const now = deps.now ?? (() => new Date());
  const fail = async (
    code: OtherFailureCode,
    httpStatus?: number,
    retryAfterMs: number | null = null,
  ): Promise<ReadResult> => {
    const nextReadAt = await recordFailure(deps, claim, code, now(), httpStatus, retryAfterMs);
    deps.log.warn(
      { siteId: claim.id, result: code, httpStatus, nextReadAt },
      "leitura do feed sem sucesso",
    );
    return {
      ok: false,
      code,
      ...(httpStatus === undefined ? {} : { httpStatus }),
      ...(nextReadAt ? { nextReadAt } : {}),
    };
  };
  const discard = async (reason: DiscardReason): Promise<ReadResult> => {
    await recordDiscard(deps, claim, reason, now());
    deps.log.warn(
      { siteId: claim.id, reason },
      "leitura descartada: a conexão mudou durante a leitura",
    );
    return { ok: false, code: "discarded", reason };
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
  if (response.status === 401) {
    const ended = await endByFeed(deps, claim, now());
    if (!ended.ended) {
      // endByFeed já liberou a concessão e registrou o histórico.
      deps.log.warn(
        { siteId: claim.id, reason: ended.reason },
        "401 descartado: a conexão mudou durante a leitura",
      );
      return { ok: false, code: "discarded", reason: ended.reason };
    }
    deps.log.warn(
      { siteId: claim.id, offersRemoved: ended.offersRemoved },
      "o feed recusou a chave (401): conexão encerrada",
    );
    return { ok: false, code: "unauthorized", httpStatus: 401, offersRemoved: ended.offersRemoved };
  }
  if (response.status === 429) {
    const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"), now());
    return fail("http_status", 429, retryAfterMs);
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
    now: now(),
  });
  for (const { offerId, reason } of checked.rejected) {
    deps.log.warn({ siteId: claim.id, offerId, reason }, "oferta do feed recusada");
  }

  const storedAt = now();
  const nextReadAt = nextReadAfterSuccess(claim.id, storedAt, deps.readIntervalMs);
  const stored = await storeFeed(deps.db, {
    siteId: claim.id,
    keyVersion: claim.keyVersion,
    leaseUntil: claim.leaseUntil,
    version: envelope.version,
    advertiser: envelope.advertiser,
    checked,
    now: storedAt,
    nextReadAt,
    onStored: async (tx, result) => {
      const warnings: ReadWarning[] = [
        ...checked.rejected.map(({ offerId, reason }) => ({
          kind: "rejected" as const,
          offerId,
          reason,
        })),
        ...result.unresolvedOfferIds.map((offerId) => ({
          kind: "unresolved_city" as const,
          offerId,
        })),
      ];
      await recordRead(tx, {
        siteId: claim.id,
        startedAt: claim.startedAt,
        finishedAt: storedAt,
        result: result.result,
        httpStatus: 200,
        offersSeen: result.counts.seen,
        offersUpserted: result.counts.inserted + result.counts.updated,
        offersRemoved: result.counts.removed,
        offersRejected: result.counts.rejected,
        warnings,
        error: result.warning,
      });
    },
  });
  if (!stored.stored) return discard(stored.reason);
  deps.log.info({ siteId: claim.id, result: stored.result, ...stored.counts }, "feed gravado");
  return {
    ok: true,
    result: stored.result,
    counts: stored.counts,
    warning: stored.warning,
    nextReadAt,
  };
}

export interface ReadSiteOptions {
  /** Quem pediu a leitura imediata (CLI); entra na auditoria. A fila não audita. */
  requester?: Actor | null;
}

/** Lê o feed de um site uma vez, já (CLI), respeitando a concessão. */
export async function readSite(
  deps: FeedReadDependencies,
  siteId: string,
  options: ReadSiteOptions = {},
): Promise<ReadResult> {
  const now = deps.now ?? (() => new Date());
  const claimed = await claimSite(deps, siteId, now(), options.requester ?? null);
  if ("failure" in claimed) return { ok: false, code: claimed.failure };
  return readClaimed(deps, claimed);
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
