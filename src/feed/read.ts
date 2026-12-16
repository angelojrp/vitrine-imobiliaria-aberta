import { and, eq, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { type Actor, recordAudit } from "../audit/log.js";
import type { Db } from "../db/client.js";
import { changeNotices, siteConnections } from "../db/schema.js";
import { finishPass, passStart, storeOffers } from "../offers/store.js";
import { nextReadAfterSuccess } from "../queue/schedule.js";
import { leaseDeadline } from "../sites/lease.js";
import { noticesToCover, resolveNotices, settleByResponse } from "../sites/notices.js";
import { recordRead } from "../sites/reads.js";
import { isReadable, READABLE_STATUSES } from "../sites/states.js";
import { checkFeedOffers, FeedError, type FeedPage, pageUrl, parseFeedPage } from "./contract.js";
import { type NoticesResult, readNotices, readNoticesBetweenPages } from "./notices.js";
import {
  adapterOrigin,
  type Claim,
  type FeedReadDependencies,
  failed,
  MAX_PASS_MS,
  MAX_PASS_PAGES,
  type OtherFailureCode,
  SiteSession,
  type Stop,
} from "./session.js";
import { readRecord, type StoppedRead, stopReading } from "./stop.js";
import type { PassCounts } from "./tally.js";

export {
  type Claim,
  type FeedReadDependencies,
  failureMessage,
  MAX_PASS_MS,
  MAX_PASS_PAGES,
  REQUEST_SPACING_MS,
  type ReadFailureCode,
} from "./session.js";

/**
 * Leitura completa do feed de um site, uma **passada** (ADR-001, itens 4 e 6; ADR-009;
 * blueprint de backend, `feed_contract` e `worker_queue`): reivindica a conexão e pede o
 * feed_endpoint página a página, pelo cliente seguro, até `nextCursor` nulo. A fila do
 * worker usa `claimDueSites` + `serveClaimed`, que faz a passada vencida ou atende os
 * avisos pendentes (notices.ts); o "Ler agora" do painel só agenda a passada para a fila; o
 * `read-site` do CLI usa `readSite`.
 *
 * - Cada página é gravada na própria transação, e as ofertas dela ficam confirmadas.
 * - Entre duas páginas, os avisos que chegaram depois do início são atendidos (#94). Se a
 *   passada anterior falhou, os de antes do início também.
 * - **Só depois da última página** a passada retira o que não foi confirmado desde o início,
 *   dá por atendidos os avisos de antes dele e grava o sucesso, que zera as falhas e agenda
 *   a próxima na fase do site.
 * - `401`, em qualquer pedido: encerra a conexão (ended), apaga a chave cifrada e retira as
 *   ofertas, numa transação, com auditoria system (ADR-008, item 6).
 * - `invalid_cursor`: recomeça na hora, com novo início, uma vez por passada.
 * - Demais interrupções (rede, prazo, `4xx`, `5xx`, `429`, página inválida, limites, busca
 *   por ids que falha): nada é retirado, o que já foi gravado fica, soma uma falha e adia
 *   com espera crescente; o `429` respeita o `Retry-After`. A próxima recomeça do início.
 * - Encerramento do worker: termina o pedido em andamento, libera a concessão e deixa a
 *   passada vencida na fila, sem contar falha.
 *
 * Os pedidos passam por `SiteSession` (session.ts), e as paradas, por `stopReading`
 * (stop.ts). Toda leitura que reivindicou a conexão deixa uma linha em `site_reads`.
 */

/** Ofertas por página (ADR-009, item 4): com muitas fotos, uma oferta passa de 20 KB. */
export const PAGE_LIMIT = 200;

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
  | StoppedRead;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const claimColumns = {
  id: siteConnections.id,
  kind: siteConnections.kind,
  baseUrl: siteConnections.baseUrl,
  status: siteConnections.status,
  feedEndpoint: siteConnections.feedEndpoint,
  keyCiphertext: siteConnections.keyCiphertext,
  keyVersion: siteConnections.keyVersion,
  leaseUntil: siteConnections.leaseUntil,
  consecutiveFailures: siteConnections.consecutiveFailures,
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
      .for("no key update");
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
      kind: site.kind,
      baseUrl: site.baseUrl,
      feedEndpoint: site.feedEndpoint,
      keyCiphertext: site.keyCiphertext,
      keyVersion: site.keyVersion,
      leaseUntil,
      startedAt: now,
      passDue: true,
      afterFailure: site.consecutiveFailures > 0,
    };
  });
}

/** O aviso pendente mais antigo do site (null sem nenhum). */
const oldestNotice = sql`(select min(${changeNotices.receivedAt}) from ${changeNotices} where ${changeNotices.siteId} = ${siteConnections.id} and ${changeNotices.processedAt} is null)`;

/**
 * Reivindica até `limit` conexões para a fila (ADR-001, item 4; ADR-009, item 7): estado
 * legível, com chave, sem concessão em vigor nem espera depois de uma falha (`retry_at`),
 * com a passada vencida **ou** aviso pendente. Vem primeiro o que venceu ou chegou há mais
 * tempo, sem prioridade fixa. `SKIP LOCKED` deixa dois workers reivindicarem ao mesmo tempo
 * sem pegar o mesmo site; a concessão é gravada e a transação fecha antes da leitura.
 * `FOR NO KEY UPDATE` não disputa a trava com a inclusão de um aviso.
 */
export async function claimDueSites(
  deps: Pick<FeedReadDependencies, "db" | "limits" | "now">,
  limit: number,
): Promise<Claim[]> {
  if (limit <= 0) return [];
  const now = (deps.now ?? (() => new Date()))();
  return deps.db.transaction(async (tx) => {
    const due = await tx
      .select({ ...claimColumns, nextReadAt: siteConnections.nextReadAt })
      .from(siteConnections)
      .where(
        and(
          inArray(siteConnections.status, [...READABLE_STATUSES]),
          isNotNull(siteConnections.keyCiphertext),
          or(isNull(siteConnections.retryAt), lte(siteConnections.retryAt, now)),
          or(isNull(siteConnections.leaseUntil), lte(siteConnections.leaseUntil, now)),
          or(
            isNull(siteConnections.nextReadAt),
            lte(siteConnections.nextReadAt, now),
            sql`${oldestNotice} is not null`,
          ),
        ),
      )
      .orderBy(
        sql`least(coalesce(${siteConnections.nextReadAt}, '-infinity'), ${oldestNotice})`,
        siteConnections.id,
      )
      .limit(limit)
      .for("no key update", { skipLocked: true });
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
      kind: site.kind,
      baseUrl: site.baseUrl,
      feedEndpoint: site.feedEndpoint,
      keyCiphertext: site.keyCiphertext as string,
      keyVersion: site.keyVersion,
      leaseUntil,
      startedAt: now,
      passDue: site.nextReadAt === null || site.nextReadAt <= now,
      afterFailure: site.consecutiveFailures > 0,
    }));
  });
}

/** Faz uma passada completa, com a concessão da sessão. */
async function runPass(session: SiteSession): Promise<ReadResult> {
  const { deps, claim } = session;
  const { db } = deps;
  const pass = session.begin("full", claim.startedAt);
  const { tally } = pass;
  const stop = (reason: Stop) => stopReading(session, reason);
  const deadlineAt = claim.startedAt.getTime() + MAX_PASS_MS;

  // O que chegou até aqui a passada cobre: toda página é pedida depois dos avisos.
  const snapshot = () => noticesToCover(db, claim.id, claim.keyVersion, session.now());
  let start = await passStart(db, claim.id, session.now());
  let covered = await snapshot();
  /** Avisos que a próxima resposta do feed resolve: anunciante e desligamento. */
  let waiting: Parameters<typeof settleByResponse>[1] = covered;
  let cursor: string | null = null;
  let cursors = new Set<string>();
  let restarted = false;

  for (;;) {
    if (tally.counts().pages >= MAX_PASS_PAGES) return stop(failed("too_many_pages"));
    const response = await session.get(pageUrl(claim.feedEndpoint, PAGE_LIMIT, cursor), deadlineAt);
    if (response.stop) {
      const { stop: reason } = response;
      if (reason.kind !== "failed" || reason.code !== "invalid_cursor" || restarted) {
        return stop(reason);
      }
      // O cursor deixou de valer (a instalação foi atualizada, por exemplo).
      restarted = true;
      cursor = null;
      cursors = new Set();
      start = await passStart(db, claim.id, session.now());
      covered = await snapshot();
      waiting = covered;
      tally.restart();
      deps.log.info({ siteId: claim.id }, "cursor recusado: a leitura recomeça do início");
      continue;
    }

    let page: FeedPage;
    try {
      page = parseFeedPage(response.body);
    } catch (err) {
      if (err instanceof FeedError) return stop(failed(err.code));
      throw err;
    }
    const now = session.now();
    const checked = checkFeedOffers(page, {
      siteBaseUrl: claim.baseUrl,
      maxOfferBytes: deps.limits.maxOfferBytes,
      now,
      localMode: deps.localMode ?? false,
      adapterOrigin: adapterOrigin(claim),
    });
    for (const { offerId, reason } of checked.rejected) {
      deps.log.warn({ siteId: claim.id, offerId, reason }, "oferta do feed recusada");
    }
    const answered = waiting;
    const stored = await storeOffers(db, {
      lease: session.lease,
      version: page.version,
      advertiser: page.advertiser,
      checked,
      now,
      maxPhotosPerOffer: deps.maxPhotosPerOffer,
      passStart: start,
      onStored: (tx) => settleByResponse(tx, answered, now),
    });
    if (!stored.stored) return stop({ kind: "lost", reason: stored.reason });
    tally.add(checked, stored);

    if (page.nextCursor === null) break;
    if (cursors.has(page.nextCursor)) return stop(failed("repeated_cursor"));
    cursors.add(page.nextCursor);
    cursor = page.nextCursor;

    // Depois de uma falha, esta passada também pode não terminar: os avisos cobertos são
    // buscados já, para uma oferta retirada no site não ficar no ar a cada nova tentativa. O
    // que já falhou numa busca fica para o fim, para a busca não impedir a passada.
    const leftToPass = covered.filter((n) => !claim.afterFailure || n.attempts > 0);
    const between = await readNoticesBetweenPages(
      session,
      leftToPass.map((notice) => notice.id),
      start,
    );
    if (between.stop) return stop(between.stop);
    waiting = between.waiting;
  }

  const counts = tally.counts();
  const warning = tally.summary();
  const result = counts.rejected > 0 ? "partial" : "ok";
  const finishedAt = session.now();
  const nextReadAt = nextReadAfterSuccess(claim.id, finishedAt, deps.readIntervalMs);
  const finished = await finishPass(db, {
    lease: session.lease,
    passStart: start,
    now: finishedAt,
    nextReadAt,
    result,
    warning,
    onFinished: async (tx, { removed }) => {
      const ids = covered.map((notice) => notice.id);
      await resolveNotices(tx, ids, "covered", finishedAt);
      await recordRead(tx, {
        ...readRecord(session, pass, finishedAt),
        result,
        httpStatus: 200,
        offersRemoved: removed,
        error: warning,
      });
    },
  });
  if (!finished.stored) return stop({ kind: "lost", reason: finished.reason });
  session.end(pass);
  const { removed, active } = finished;
  deps.log.info({ siteId: claim.id, result, ...counts, removed, active }, "feed gravado");
  return { ok: true, result, counts: { ...counts, removed, active }, warning, nextReadAt };
}

/** Faz uma passada completa num site já reivindicado. */
export async function readClaimed(deps: FeedReadDependencies, claim: Claim): Promise<ReadResult> {
  return runPass(new SiteSession(deps, claim));
}

/**
 * Atende um site reivindicado pela fila: a passada, se venceu (ela cobre os avisos
 * pendentes), ou os avisos, que também podem antecipá-la.
 */
export async function serveClaimed(
  deps: FeedReadDependencies,
  claim: Claim,
): Promise<ReadResult | NoticesResult> {
  const session = new SiteSession(deps, claim);
  if (claim.passDue) return runPass(session);
  const result = await readNotices(session);
  return result === "pass_due" ? runPass(session) : result;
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
