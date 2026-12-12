import { setTimeout as delay } from "node:timers/promises";
import { and, asc, eq, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import type { Logger } from "pino";
import { type Actor, recordAudit } from "../audit/log.js";
import type { FeedLimits } from "../config.js";
import { CryptoError, type Keyring } from "../crypto/keyring.js";
import type { Db } from "../db/client.js";
import { siteConnections } from "../db/schema.js";
import { type SafeFetch, SafeFetchError } from "../net/safe-fetch.js";
import { finishPass, passStart, retireAllSiteOffers, storeOffers } from "../offers/store.js";
import { nextReadAfterFailure, nextReadAfterSuccess, parseRetryAfter } from "../queue/schedule.js";
import {
  type Lease,
  type LeaseLoss,
  leaseDeadline,
  lockLeased,
  releaseLease,
  renewLease,
} from "../sites/lease.js";
import { recordRead } from "../sites/reads.js";
import { isReadable, READABLE_STATUSES } from "../sites/states.js";
import {
  checkFeedOffers,
  FEED_ERROR_MESSAGES,
  FeedError,
  type FeedPage,
  parseFeedPage,
  parseFeedRequestError,
} from "./contract.js";
import { type PassCounts, PassTally } from "./tally.js";

/**
 * Leitura completa do feed de um site, uma **passada** (ADR-001, itens 4 e 6; ADR-009;
 * blueprint de backend, `feed_contract` e `worker_queue`): reivindica a conexão, decifra a
 * chave e pede o feed_endpoint página a página, pelo cliente seguro, até `nextCursor` nulo.
 * O mesmo código atende a fila do worker (`claimDueSites` + `readClaimed`), o "Ler agora"
 * do painel (que só agenda a leitura para a fila) e o `read-site` do CLI (`readSite`).
 *
 * - Cada página é gravada na própria transação, e as ofertas dela ficam confirmadas.
 * - **Só depois da última página** a passada retira o que não foi confirmado desde o início
 *   e grava o sucesso, que zera as falhas e agenda a próxima na fase do site.
 * - `401`, em qualquer página: encerra a conexão (ended), apaga a chave cifrada e retira as
 *   ofertas, numa transação, com auditoria system (ADR-008, item 6).
 * - `invalid_cursor`: recomeça na hora, com novo início, uma vez por passada.
 * - Demais interrupções (rede, prazo, `4xx`, `5xx`, `429`, página inválida, limites): nada é
 *   retirado, o que já foi gravado fica, soma uma falha e adia com espera crescente; o
 *   `429` respeita o `Retry-After`. A próxima passada recomeça do início.
 * - Encerramento do worker: termina o pedido em andamento, libera a concessão e deixa a
 *   passada vencida na fila, sem contar falha.
 *
 * Antes de cada pedido a concessão é renovada; se ela não for mais desta leitura, a passada
 * para ali. Toda passada que reivindicou a conexão deixa uma linha em `site_reads`. A chave
 * só é decifrada aqui, vai só no cabeçalho Authorization e nunca entra em log, erro ou banco
 * em claro; o cursor também não vai para o log.
 */

/** Ofertas por página (ADR-009, item 4): com muitas fotos, uma oferta passa de 20 KB. */
export const PAGE_LIMIT = 200;

/** Intervalo entre o início de um pedido e o do seguinte: até 50 por minuto, dos 60 da chave. */
export const REQUEST_SPACING_MS = 1200;

/** Teto de páginas e de duração de uma passada, contra um feed que não termina. */
export const MAX_PASS_PAGES = 100;
export const MAX_PASS_MS = 10 * 60_000;

export interface FeedReadDependencies {
  db: Db;
  keyring: Keyring;
  safeFetch: SafeFetch;
  limits: FeedLimits;
  /** Intervalo entre leituras completas de cada site (FEED_READ_INTERVAL). */
  readIntervalMs: number;
  log: Pick<Logger, "info" | "warn">;
  now?: () => Date;
  /** Abortado no encerramento do worker: a passada para antes do pedido seguinte. */
  signal?: AbortSignal;
  /** Espera entre dois pedidos, interrompida pelo `signal`. Os testes trocam o relógio. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

async function sleepUntilAborted(ms: number, signal?: AbortSignal): Promise<void> {
  try {
    await delay(ms, undefined, signal ? { signal } : {});
  } catch (err) {
    if (!signal?.aborted) throw err;
  }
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
  | "invalid_cursor"
  | "invalid_request"
  | "repeated_cursor"
  | "too_many_pages"
  | "pass_timeout"
  | SafeFetchError["code"];

/** Texto do erro gravado em last_error: sem URL, cabeçalhos, chave, cursor nem corpo. */
const FAILURE_MESSAGES: Record<Exclude<ReadFailureCode, "http_status">, string> = {
  not_found: "site não encontrado",
  invalid_state: "a conexão não está ativa (recusada ou encerrada)",
  leased: "o site já está sendo lido",
  no_key: "a conexão não tem chave do feed",
  undecryptable: "a chave do feed não decifra com as chaves mestras de FEED_KEYS",
  unauthorized: "o feed recusou a chave (HTTP 401): a conexão foi encerrada",
  ...FEED_ERROR_MESSAGES,
  invalid_cursor: "o feed recusou o cursor da página duas vezes na mesma leitura",
  invalid_request: "o feed recusou o pedido da vitrine (invalid_request)",
  repeated_cursor: "o feed repetiu o cursor de uma página, e a leitura não terminaria",
  too_many_pages: `a leitura passou do limite de ${MAX_PASS_PAGES} páginas sem chegar ao fim`,
  pass_timeout: `a leitura passou do limite de ${MAX_PASS_MS / 60_000} minutos sem chegar ao fim`,
  invalid_url: "endereço do feed inválido",
  not_https: "o feed não usa https",
  blocked_address: "o feed aponta para um endereço privado ou reservado",
  redirect: "o feed respondeu com redirecionamento",
  timeout: "o feed não respondeu no prazo",
  too_large: "a resposta do feed passou do limite de tamanho",
  network: "falha de rede ao ler o feed",
};

export function failureMessage(code: ReadFailureCode, httpStatus?: number): string {
  if (code === "http_status") {
    const message = `o feed respondeu HTTP ${httpStatus ?? "?"}`;
    // O endereço só muda na reconexão (ADR-009, item 2).
    return httpStatus === 404
      ? `${message}: o endereço gravado não existe mais. O corretor precisa atualizar o site para a Imobiliária Aberta 0.10.0 ou superior, se for o caso, e conectá-lo de novo`
      : message;
  }
  return FAILURE_MESSAGES[code];
}

/** Falhas que não encerram a conexão (todas menos o 401). */
type OtherFailureCode = Exclude<ReadFailureCode, "unauthorized">;

const DISCARD_MESSAGES: Readonly<Record<LeaseLoss, string>> = {
  not_found: "o site foi removido durante a leitura",
  closed: "a conexão foi recusada ou encerrada durante a leitura, que parou sem concluir",
  reconnected: "o site foi reconectado durante a leitura, que parou sem concluir",
  lease_lost:
    "a leitura passou da concessão e outra leitura assumiu o site; esta parou sem concluir",
};

const INTERRUPTED_MESSAGE =
  "o worker foi encerrado durante a leitura, que recomeça quando ele voltar";

/** Contagens de uma passada completa. */
export interface ReadCounts extends PassCounts {
  /** Viraram marcador no fim da passada. */
  removed: number;
  /** Ofertas ativas do site depois da passada. */
  active: number;
}

export type ReadResult =
  | {
      ok: true;
      result: "ok" | "partial";
      counts: ReadCounts;
      warning: string | null;
      nextReadAt: Date;
    }
  /** A conexão fechou, foi reconectada ou passou a outra leitura no meio: a passada parou. */
  | { ok: false; code: "discarded"; reason: LeaseLoss }
  /** O worker encerrou no meio: a passada continua vencida na fila. */
  | { ok: false; code: "interrupted" }
  /** O feed respondeu 401: a conexão foi encerrada e as ofertas, retiradas. */
  | { ok: false; code: "unauthorized"; httpStatus: 401; offersRemoved: number }
  | {
      ok: false;
      code: OtherFailureCode;
      httpStatus?: number;
      nextReadAt?: Date;
    };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Uma conexão reivindicada: só esta leitura fala com o feed dela até `leaseUntil`. */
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
    const leaseUntil = leaseDeadline(now, deps.limits.timeoutMs);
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
    const leaseUntil = leaseDeadline(now, deps.limits.timeoutMs);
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

/** Uma passada em andamento: a concessão atual e o que já foi feito. */
interface Pass {
  claim: Claim;
  /** Renovada antes de cada pedido. */
  lease: Lease;
  tally: PassTally;
}

/** Colunas do histórico comuns a qualquer fim de passada. */
function readRecord(pass: Pass, finishedAt: Date) {
  return {
    siteId: pass.claim.id,
    kind: "full" as const,
    startedAt: pass.claim.startedAt,
    finishedAt,
    ...pass.tally.record(),
  };
}

/**
 * Registra a falha temporária: soma uma falha, adia com espera crescente (o 429 espera
 * pelo menos o Retry-After), libera a concessão e grava o histórico. Nenhuma oferta é
 * retirada. Se a conexão fechou ou foi reconectada no meio, só libera a concessão: a
 * falha era da chave anterior.
 */
async function recordFailure(
  deps: FeedReadDependencies,
  pass: Pass,
  code: ReadFailureCode,
  now: Date,
  httpStatus?: number,
  retryAfterMs: number | null = null,
): Promise<Date | null> {
  return deps.db.transaction(async (tx) => {
    const locked = await lockLeased(tx, pass.lease);
    if (locked.loss === "not_found") return null;
    const error = failureMessage(code, httpStatus);
    let nextReadAt: Date | null = null;
    if (locked.loss === null) {
      const failures = locked.site.consecutiveFailures + 1;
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
        .where(eq(siteConnections.id, pass.claim.id));
    } else {
      await releaseLease(tx, pass.lease);
    }
    await recordRead(tx, {
      ...readRecord(pass, now),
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
  pass: Pass,
  now: Date,
): Promise<{ ended: true; offersRemoved: number } | { ended: false; reason: LeaseLoss }> {
  const { claim } = pass;
  return deps.db.transaction(async (tx) => {
    const locked = await lockLeased(tx, pass.lease);
    if (locked.loss !== null) {
      if (locked.loss !== "not_found") {
        await releaseLease(tx, pass.lease);
        await recordRead(tx, {
          ...readRecord(pass, now),
          result: "discarded",
          httpStatus: 401,
          error: DISCARD_MESSAGES[locked.loss],
        });
      }
      return { ended: false, reason: locked.loss } as const;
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
        previousStatus: locked.site.status,
        status: "ended",
        httpStatus: 401,
        offersRemoved,
      },
      at: now,
    });
    await recordRead(tx, {
      ...readRecord(pass, now),
      result: "unauthorized",
      httpStatus: 401,
      offersRemoved,
      error: failureMessage("unauthorized"),
    });
    return { ended: true, offersRemoved } as const;
  });
}

/**
 * A passada parou sem ser falha do site (a conexão mudou no meio ou o worker encerrou):
 * libera a concessão e registra o que foi feito. A próxima leitura fica como estava.
 */
async function recordStop(
  deps: FeedReadDependencies,
  pass: Pass,
  result: "discarded" | "interrupted",
  error: string,
  now: Date,
): Promise<void> {
  await deps.db.transaction(async (tx) => {
    const locked = await lockLeased(tx, pass.lease);
    if (locked.loss === "not_found") return;
    await releaseLease(tx, pass.lease);
    await recordRead(tx, { ...readRecord(pass, now), result, error });
  });
}

/** Endereço de uma página: o feed_endpoint dos metadados, com `limit` e o cursor como veio. */
function pageUrl(feedEndpoint: string, cursor: string | null): URL {
  const url = new URL(feedEndpoint);
  url.searchParams.set("limit", String(PAGE_LIMIT));
  if (cursor !== null) url.searchParams.set("cursor", cursor);
  return url;
}

/** Faz uma passada completa num site já reivindicado. */
export async function readClaimed(deps: FeedReadDependencies, claim: Claim): Promise<ReadResult> {
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? sleepUntilAborted;
  const pass: Pass = {
    claim,
    lease: { siteId: claim.id, keyVersion: claim.keyVersion, leaseUntil: claim.leaseUntil },
    tally: new PassTally(),
  };
  const fail = async (
    code: OtherFailureCode,
    httpStatus?: number,
    retryAfterMs: number | null = null,
  ): Promise<ReadResult> => {
    const nextReadAt = await recordFailure(deps, pass, code, now(), httpStatus, retryAfterMs);
    deps.log.warn(
      { siteId: claim.id, result: code, httpStatus, pages: pass.tally.counts().pages, nextReadAt },
      "leitura do feed sem sucesso",
    );
    return {
      ok: false,
      code,
      ...(httpStatus === undefined ? {} : { httpStatus }),
      ...(nextReadAt ? { nextReadAt } : {}),
    };
  };
  const discard = async (reason: LeaseLoss): Promise<ReadResult> => {
    await recordStop(deps, pass, "discarded", DISCARD_MESSAGES[reason], now());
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

  let start = await passStart(deps.db, claim.id, now());
  let cursor: string | null = null;
  let cursors = new Set<string>();
  let restarted = false;
  let lastRequestAt: number | null = null;

  for (;;) {
    if (pass.tally.counts().pages >= MAX_PASS_PAGES) return fail("too_many_pages");
    if (lastRequestAt !== null) {
      const elapsed = now().getTime() - lastRequestAt;
      // O relógio pode voltar: a espera nunca passa do próprio espaçamento.
      const wait = Math.min(REQUEST_SPACING_MS - elapsed, REQUEST_SPACING_MS);
      if (wait > 0) await sleep(wait, deps.signal);
    }
    if (deps.signal?.aborted) {
      await recordStop(deps, pass, "interrupted", INTERRUPTED_MESSAGE, now());
      deps.log.info(
        { siteId: claim.id, pages: pass.tally.counts().pages },
        "leitura interrompida pelo encerramento do worker",
      );
      return { ok: false, code: "interrupted" };
    }
    if (now().getTime() - claim.startedAt.getTime() >= MAX_PASS_MS) return fail("pass_timeout");
    const renewed = await renewLease(
      deps.db,
      pass.lease,
      leaseDeadline(now(), deps.limits.timeoutMs),
    );
    if (renewed.loss !== null) return discard(renewed.loss);
    pass.lease = renewed.lease;

    let response: Awaited<ReturnType<SafeFetch>>;
    lastRequestAt = now().getTime();
    try {
      response = await deps.safeFetch({
        url: pageUrl(claim.feedEndpoint, cursor),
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
      const ended = await endByFeed(deps, pass, now());
      if (!ended.ended) {
        // endByFeed já liberou a concessão e registrou o histórico.
        deps.log.warn(
          { siteId: claim.id, reason: ended.reason },
          "401 descartado: a conexão mudou durante a leitura",
        );
        return { ok: false, code: "discarded", reason: ended.reason };
      }
      const { offersRemoved } = ended;
      deps.log.warn(
        { siteId: claim.id, offersRemoved },
        "o feed recusou a chave (401): conexão encerrada",
      );
      return { ok: false, code: "unauthorized", httpStatus: 401, offersRemoved };
    }
    if (response.status === 429) {
      const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"), now());
      return fail("http_status", 429, retryAfterMs);
    }
    if (response.status === 400) {
      const error = parseFeedRequestError(response.body);
      if (error === "invalid_cursor" && !restarted) {
        // O cursor deixou de valer (a instalação foi atualizada, por exemplo).
        restarted = true;
        cursor = null;
        cursors = new Set();
        start = await passStart(deps.db, claim.id, now());
        pass.tally.restart();
        deps.log.info({ siteId: claim.id }, "cursor recusado: a leitura recomeça do início");
        continue;
      }
      return fail(error ?? "http_status", 400);
    }
    if (response.status !== 200) return fail("http_status", response.status);

    let page: FeedPage;
    try {
      page = parseFeedPage(response.body);
    } catch (err) {
      if (err instanceof FeedError) return fail(err.code);
      throw err;
    }
    const checked = checkFeedOffers(page, {
      siteBaseUrl: claim.baseUrl,
      maxOfferBytes: deps.limits.maxOfferBytes,
      now: now(),
    });
    for (const { offerId, reason } of checked.rejected) {
      deps.log.warn({ siteId: claim.id, offerId, reason }, "oferta do feed recusada");
    }
    const stored = await storeOffers(deps.db, {
      lease: pass.lease,
      version: page.version,
      advertiser: page.advertiser,
      checked,
      now: now(),
      passStart: start,
    });
    if (!stored.stored) return discard(stored.reason);
    pass.tally.add(checked, stored);

    if (page.nextCursor === null) break;
    if (cursors.has(page.nextCursor)) return fail("repeated_cursor");
    cursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }

  const counts = pass.tally.counts();
  const warning = pass.tally.summary();
  const result = counts.rejected > 0 ? "partial" : "ok";
  const finishedAt = now();
  const nextReadAt = nextReadAfterSuccess(claim.id, finishedAt, deps.readIntervalMs);
  const finished = await finishPass(deps.db, {
    lease: pass.lease,
    passStart: start,
    now: finishedAt,
    nextReadAt,
    result,
    warning,
    onFinished: (tx, { removed }) =>
      recordRead(tx, {
        ...readRecord(pass, finishedAt),
        result,
        httpStatus: 200,
        offersRemoved: removed,
        error: warning,
      }),
  });
  if (!finished.stored) return discard(finished.reason);
  const { removed, active } = finished;
  deps.log.info({ siteId: claim.id, result, ...counts, removed, active }, "feed gravado");
  return { ok: true, result, counts: { ...counts, removed, active }, warning, nextReadAt };
}

export interface ReadSiteOptions {
  /** Quem pediu a leitura imediata (CLI); entra na auditoria. A fila não audita. */
  requester?: Actor | null;
}

/** Faz uma passada completa num site, já (CLI), respeitando a concessão. */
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
