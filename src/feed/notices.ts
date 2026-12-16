import { eq } from "drizzle-orm";
import { siteConnections } from "../db/schema.js";
import { storeAdvertiser, storeOffers } from "../offers/store.js";
import { type LeaseLoss, lockLeased, releaseLease } from "../sites/lease.js";
import {
  type PendingNotice,
  pendingNotices,
  resolveNotices,
  settleByResponse,
} from "../sites/notices.js";
import { recordRead } from "../sites/reads.js";
import {
  checkFeedOffers,
  FeedError,
  lookupUrl,
  MAX_LOOKUP_IDS,
  onlyRequested,
  pageUrl,
  parseFeedLookup,
  parseFeedPage,
} from "./contract.js";
import { type ActiveRead, adapterOrigin, failed, type SiteSession, type Stop } from "./session.js";
import { readRecord, type StoppedRead, stopReading } from "./stop.js";
import type { PassCounts } from "./tally.js";

/**
 * Atendimento dos avisos de mudança (ADR-009, item 7; #94), com a concessão do site:
 *
 * - `readNotices`: o site entrou na fila só pelos avisos, sem a passada vencida;
 * - `readNoticesBetweenPages`: um aviso chegou durante uma passada, e quem a faz o atende
 *   antes da página seguinte.
 *
 * O aviso **nunca publica, retira nem encerra** por si: ele só diz o que buscar. As ofertas
 * pedidas que o feed não devolve saem; uma busca que falha não retira nada, e os avisos
 * continuam pendentes (src/feed/stop.ts).
 */

/** Ids pendentes até onde compensa buscar por id: acima disso, a passada é antecipada. */
export const MAX_PENDING_OFFER_IDS = 1000;

/** Intervalo mínimo entre a última passada e a antecipada por um `catalog.reset`. */
export const RESET_SPACING_MS = 5 * 60_000;

export interface NoticeCounts extends PassCounts {
  /** Avisos do grupo. */
  notices: number;
  /** Buscas por ids respondidas. */
  lookups: number;
  /** Viraram marcador: pedidas e não devolvidas, ou recusadas. */
  removed: number;
}

export type NoticesResult =
  | { ok: true; kind: "notices"; result: "ok" | "partial"; counts: NoticeCounts }
  | StoppedRead;

/** Ids a buscar, sem repetição, na ordem dos avisos. */
function offerIdsOf(notices: readonly PendingNotice[]): string[] {
  return [...new Set(notices.flatMap((notice) => notice.offerIds))];
}

const pendingOf = (session: SiteSession, except: readonly number[] = []) =>
  pendingNotices(
    session.deps.db,
    session.claim.id,
    session.lease.keyVersion,
    session.now(),
    except,
  );

/**
 * Busca os ids de 100 em 100 e grava cada resposta na própria transação, com os avisos que
 * ela completa. Para na primeira que falha.
 */
async function lookUp(
  session: SiteSession,
  read: ActiveRead,
  ids: readonly string[],
  passStart?: Date,
): Promise<Stop | null> {
  const { deps, claim } = session;
  const answered = new Set<string>();
  for (let i = 0; i < ids.length; i += MAX_LOOKUP_IDS) {
    const requestedIds = ids.slice(i, i + MAX_LOOKUP_IDS);
    const response = await session.get(lookupUrl(claim.feedEndpoint, requestedIds));
    if (response.stop) return withoutCursor(response.stop);
    let envelope: ReturnType<typeof parseFeedLookup>;
    try {
      envelope = onlyRequested(parseFeedLookup(response.body), requestedIds);
    } catch (err) {
      if (err instanceof FeedError) return failed(err.code);
      throw err;
    }
    const now = session.now();
    const checked = checkFeedOffers(envelope, {
      siteBaseUrl: claim.baseUrl,
      maxOfferBytes: deps.limits.maxOfferBytes,
      now,
      localMode: deps.localMode ?? false,
      adapterOrigin: adapterOrigin(claim),
    });
    for (const { offerId, reason } of checked.rejected) {
      deps.log.warn({ siteId: claim.id, offerId, reason }, "oferta do feed recusada");
    }
    for (const id of requestedIds) answered.add(id);
    const complete = read.notices.filter(
      ({ type, offerIds }) => type === "offers.changed" && offerIds.every((id) => answered.has(id)),
    );
    const stored = await storeOffers(deps.db, {
      lease: session.lease,
      version: envelope.version,
      advertiser: envelope.advertiser,
      checked,
      now,
      maxPhotosPerOffer: deps.maxPhotosPerOffer,
      requestedIds,
      ...(passStart ? { passStart } : {}),
      onStored: async (tx) => {
        await settleByResponse(tx, read.notices, now);
        await resolveNotices(
          tx,
          complete.map((notice) => notice.id),
          "done",
          now,
        );
      },
    });
    if (!stored.stored) return { kind: "lost", reason: stored.reason };
    read.tally.addLookup(checked, stored);
  }
  return null;
}

/**
 * Pede uma página com uma oferta só: confere se a chave ainda vale (connection.revoked) e
 * traz o anunciante (advertiser.changed). A oferta que vem não é gravada.
 */
async function probe(session: SiteSession, read: ActiveRead): Promise<Stop | null> {
  const { deps, claim } = session;
  const response = await session.get(pageUrl(claim.feedEndpoint, 1));
  if (response.stop) return withoutCursor(response.stop);
  let page: ReturnType<typeof parseFeedPage>;
  try {
    page = parseFeedPage(response.body);
  } catch (err) {
    if (err instanceof FeedError) return failed(err.code);
    throw err;
  }
  const now = session.now();
  const stored = await storeAdvertiser(deps.db, {
    lease: session.lease,
    advertiser: page.advertiser,
    now,
    onStored: (tx) => settleByResponse(tx, read.notices, now),
  });
  if (!stored.stored) return { kind: "lost", reason: stored.reason };
  read.tally.addProbe();
  return null;
}

/** `invalid_cursor` num pedido sem cursor não quer dizer nada: fica só o HTTP 400. */
function withoutCursor(stop: Stop): Stop {
  return stop.kind === "failed" && stop.code === "invalid_cursor"
    ? failed("http_status", stop.httpStatus)
    : stop;
}

/**
 * Atende os `catalog.reset`: marca a passada para já, ou para 5 minutos depois da última.
 * Devolve quando ela vence, ou por que a leitura precisa parar.
 */
async function anticipatePass(
  session: SiteSession,
  resets: readonly PendingNotice[],
): Promise<{ loss: LeaseLoss } | { loss: null; at: Date }> {
  const now = session.now();
  return session.deps.db.transaction(async (tx) => {
    const locked = await lockLeased(tx, session.lease);
    if (locked.loss !== null) return { loss: locked.loss };
    const { lastReadAt, nextReadAt } = locked.site;
    const wait = lastReadAt ? lastReadAt.getTime() + RESET_SPACING_MS - now.getTime() : 0;
    // O relógio pode ter voltado: a espera nunca passa do próprio intervalo.
    const allowed = now.getTime() + Math.min(Math.max(wait, 0), RESET_SPACING_MS);
    const at = new Date(Math.min(allowed, nextReadAt?.getTime() ?? allowed));
    await tx
      .update(siteConnections)
      .set({ nextReadAt: at, updatedAt: now })
      .where(eq(siteConnections.id, session.claim.id));
    await resolveNotices(
      tx,
      resets.map((notice) => notice.id),
      "done",
      now,
    );
    return { loss: null, at };
  });
}

function countsOf(read: ActiveRead): NoticeCounts {
  const { tally, notices } = read;
  return {
    ...tally.counts(),
    notices: notices.length,
    lookups: tally.lookups,
    removed: tally.removed,
  };
}

/**
 * Registra o grupo atendido. Com `release`, também libera o site, sem mexer no resultado da
 * última passada: só ela conta como leitura bem-sucedida (ADR-009, item 5).
 */
async function finishNotices(
  session: SiteSession,
  read: ActiveRead,
  release: boolean,
): Promise<Stop | null> {
  const now = session.now();
  const counts = countsOf(read);
  const answered = counts.pages + counts.lookups > 0;
  const loss = await session.deps.db.transaction(async (tx) => {
    const locked = await lockLeased(tx, session.lease);
    if (locked.loss !== null) return locked.loss;
    if (release) {
      await tx
        .update(siteConnections)
        .set({ leaseUntil: null, retryAt: null, updatedAt: now })
        .where(eq(siteConnections.id, session.claim.id));
    }
    await recordRead(tx, {
      ...readRecord(session, read, now),
      result: counts.rejected > 0 ? "partial" : "ok",
      httpStatus: answered ? 200 : null,
      error: read.tally.summary(),
    });
    return null;
  });
  if (loss !== null) return { kind: "lost", reason: loss };
  session.end(read);
  session.deps.log.info(
    {
      siteId: session.claim.id,
      ...counts,
      events: read.notices.slice(0, 20).map(({ eventId, type }) => ({ eventId, type })),
    },
    "avisos atendidos",
  );
  return null;
}

/**
 * Atende um grupo de avisos de um site reivindicado sem a passada vencida. Devolve
 * `pass_due` quando a passada precisa vir antes: `catalog.reset` ou ids demais. Nesse caso
 * a concessão continua, e os avisos são cobertos por ela.
 */
export async function readNotices(session: SiteSession): Promise<NoticesResult | "pass_due"> {
  const startedAt = session.now();
  const notices = await pendingOf(session);
  const read = session.begin("notices", startedAt, notices);
  const result = (): NoticesResult => {
    const counts = countsOf(read);
    const partial = counts.rejected > 0;
    return { ok: true, kind: "notices", result: partial ? "partial" : "ok", counts };
  };
  if (notices.length === 0) {
    // Todos eram da chave anterior, ou outra leitura os atendeu: não há o que registrar.
    await releaseLease(session.deps.db, session.lease);
    return result();
  }

  const resets = notices.filter((notice) => notice.type === "catalog.reset");
  if (resets.length > 0) {
    const pass = await anticipatePass(session, resets);
    if (pass.loss !== null) return stopReading(session, { kind: "lost", reason: pass.loss });
    if (pass.at <= session.now()) {
      session.end(read);
      return "pass_due";
    }
  }
  const ids = offerIdsOf(notices);
  if (ids.length > MAX_PENDING_OFFER_IDS) {
    session.end(read);
    return "pass_due";
  }

  const has = (type: PendingNotice["type"]) => notices.some((notice) => notice.type === type);
  let stop: Stop | null = null;
  // O desligamento vem primeiro: com 401, as buscas nem são feitas.
  if (has("connection.revoked") || (ids.length === 0 && has("advertiser.changed"))) {
    stop = await probe(session, read);
  }
  stop ??= await lookUp(session, read, ids);
  stop ??= await finishNotices(session, read, true);
  return stop ? stopReading(session, stop) : result();
}

/**
 * Entre duas páginas de uma passada: busca as ofertas dos avisos que chegaram depois do
 * início dela. Os de `leftToPass` ficam de fora, porque a própria passada os cobre. Devolve os
 * avisos que a página seguinte responde. `catalog.reset` e ids demais esperam a passada
 * terminar.
 */
export async function readNoticesBetweenPages(
  session: SiteSession,
  leftToPass: readonly number[],
  passStart: Date,
): Promise<{ stop: Stop | null; waiting: PendingNotice[] }> {
  const startedAt = session.now();
  const notices = (await pendingOf(session, leftToPass)).filter(
    ({ type }) => type !== "catalog.reset",
  );
  const ids = offerIdsOf(notices);
  if (ids.length === 0 || ids.length > MAX_PENDING_OFFER_IDS) {
    return { stop: null, waiting: notices };
  }
  const read = session.begin("notices", startedAt, notices);
  let stop = await lookUp(session, read, ids, passStart);
  stop ??= await finishNotices(session, read, false);
  return { stop, waiting: [] };
}
