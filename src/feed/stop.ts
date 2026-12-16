import { eq } from "drizzle-orm";
import { recordAudit } from "../audit/log.js";
import { siteConnections } from "../db/schema.js";
import { retireAllSiteOffers, type Tx } from "../offers/store.js";
import { backoffDelay } from "../queue/schedule.js";
import { type LeaseLoss, lockLeased, releaseLease } from "../sites/lease.js";
import { closeNoticesByFeed, failNotices } from "../sites/notices.js";
import { recordRead } from "../sites/reads.js";
import {
  type ActiveRead,
  failureMessage,
  type OtherFailureCode,
  type SiteSession,
  type Stop,
} from "./session.js";

/**
 * O fim de uma leitura que não chegou até o fim (ADR-009, itens 4, 6 e 7), igual para a
 * passada e para os avisos. Em todos os casos a concessão é liberada, cada leitura em
 * andamento deixa uma linha em `site_reads`, e **nenhuma oferta é retirada**, menos no
 * `401`, que encerra a conexão.
 */

const DISCARD_MESSAGES: Readonly<Record<LeaseLoss, string>> = {
  not_found: "o site foi removido durante a leitura",
  closed: "a conexão foi recusada ou encerrada durante a leitura, que parou sem concluir",
  reconnected: "o site foi reconectado durante a leitura, que parou sem concluir",
  lease_lost:
    "a leitura passou da concessão e outra leitura assumiu o site; esta parou sem concluir",
};

const INTERRUPTED_MESSAGE =
  "o worker foi encerrado durante a leitura, que recomeça quando ele voltar";

export type StoppedRead =
  /** A conexão fechou, foi reconectada ou passou a outra leitura no meio: a leitura parou. */
  | { ok: false; code: "discarded"; reason: LeaseLoss }
  /** O worker encerrou no meio: o site continua na fila. */
  | { ok: false; code: "interrupted" }
  /** O feed respondeu 401: a conexão foi encerrada e as ofertas, retiradas. */
  | { ok: false; code: "unauthorized"; httpStatus: 401; offersRemoved: number }
  | {
      ok: false;
      code: OtherFailureCode;
      httpStatus?: number;
      /** Quando o site volta a ser lido. */
      nextReadAt?: Date;
    };

/** Colunas do histórico comuns a qualquer fim de leitura. */
export function readRecord(session: SiteSession, read: ActiveRead, finishedAt: Date) {
  return {
    siteId: session.claim.id,
    kind: read.kind,
    startedAt: read.startedAt,
    finishedAt,
    lookups: read.kind === "notices" ? read.tally.lookups : null,
    ...read.tally.record(),
  };
}

/** Uma linha no histórico por leitura em andamento: a passada, o grupo de avisos ou as duas. */
async function recordReads(
  tx: Tx,
  session: SiteSession,
  finishedAt: Date,
  outcome: { result: string; httpStatus?: number | null; error: string },
  offersRemoved?: number,
): Promise<void> {
  for (const [index, read] of session.reads.entries()) {
    await recordRead(tx, {
      ...readRecord(session, read, finishedAt),
      ...outcome,
      // As ofertas retiradas pelo 401 entram uma vez só, na leitura de fora.
      ...(offersRemoved !== undefined && index === 0 ? { offersRemoved } : {}),
    });
  }
}

/**
 * Falha temporária: adia **todo** o trabalho do site (`retry_at`) pela maior entre a espera
 * crescente e o Retry-After. A da passada soma uma falha do site; a dos avisos soma uma
 * tentativa em cada um, e na quinta eles saem da fila e a passada é antecipada, para cobrir
 * o que faltou. Uma busca que falha entre duas páginas interrompe a passada e conta nas
 * duas. Se a conexão fechou ou foi reconectada no meio, só libera a concessão: a falha era
 * da chave anterior.
 */
async function recordFailure(
  session: SiteSession,
  stop: Extract<Stop, { kind: "failed" }>,
  now: Date,
): Promise<{ retryAt: Date | null; gaveUp: number }> {
  const { deps, claim } = session;
  return deps.db.transaction(async (tx) => {
    const locked = await lockLeased(tx, session.lease);
    if (locked.loss === "not_found") return { retryAt: null, gaveUp: 0 };
    const error = failureMessage(stop.code, stop.httpStatus, claim.kind);
    let retryAt: Date | null = null;
    let gaveUp = 0;
    if (locked.loss === null) {
      const pass = session.reads.find((read) => read.kind === "full");
      const notices = session.reads.find((read) => read.kind === "notices");
      const failures = locked.site.consecutiveFailures + 1;
      let delay = stop.retryAfterMs ?? 0;
      if (pass) delay = Math.max(delay, backoffDelay(failures, deps.readIntervalMs));
      if (notices) {
        const ids = notices.notices.map((notice) => notice.id);
        const result = await failNotices(tx, ids, now);
        gaveUp = result.gaveUp;
        delay = Math.max(delay, backoffDelay(result.attempts, deps.readIntervalMs));
      }
      retryAt = new Date(now.getTime() + delay);
      const { nextReadAt } = locked.site;
      const overdue = nextReadAt !== null && nextReadAt < now ? nextReadAt : now;
      await tx
        .update(siteConnections)
        .set({
          retryAt,
          leaseUntil: null,
          updatedAt: now,
          ...(pass
            ? {
                lastReadAt: now,
                lastResult: stop.code,
                lastError: error,
                consecutiveFailures: failures,
                nextReadAt: retryAt,
              }
            : gaveUp > 0
              ? { nextReadAt: overdue }
              : {}),
        })
        .where(eq(siteConnections.id, claim.id));
    } else {
      await releaseLease(tx, session.lease);
    }
    await recordReads(tx, session, now, {
      result: stop.code,
      httpStatus: stop.httpStatus ?? null,
      error,
    });
    return { retryAt, gaveUp };
  });
}

/**
 * 401 do feed (ADR-008, item 6; ADR-003, item 2): encerra a conexão, apaga a chave
 * cifrada (a instalação já a recusou: não há o que revogar) e retira as ofertas como
 * marcadores, na mesma transação, com auditoria system. Se a conexão fechou ou foi
 * reconectada no meio, o 401 era da chave anterior e nada muda. Se a concessão venceu e
 * outra leitura assumiu o site, esta é a mais antiga: também não muda nada (a outra
 * leitura recebe o 401, se a chave foi mesmo recusada). Os avisos de desligamento ficam
 * como atendidos, e os demais pendentes, como descartados.
 */
async function endByFeed(
  session: SiteSession,
  now: Date,
): Promise<{ ended: true; offersRemoved: number } | { ended: false; reason: LeaseLoss }> {
  const { deps, claim } = session;
  const error = failureMessage("unauthorized", 401, claim.kind);
  return deps.db.transaction(async (tx) => {
    const locked = await lockLeased(tx, session.lease);
    if (locked.loss !== null) {
      if (locked.loss !== "not_found") {
        await releaseLease(tx, session.lease);
        await recordReads(tx, session, now, {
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
        retryAt: null,
        leaseUntil: null,
        lastReadAt: now,
        lastResult: "unauthorized",
        lastError: error,
        updatedAt: now,
      })
      .where(eq(siteConnections.id, claim.id));
    const offersRemoved = await retireAllSiteOffers(tx, claim.id, now);
    await closeNoticesByFeed(tx, claim.id, now);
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
    await recordReads(
      tx,
      session,
      now,
      { result: "unauthorized", httpStatus: 401, error },
      offersRemoved,
    );
    return { ended: true, offersRemoved } as const;
  });
}

/**
 * A leitura parou sem ser falha do site (a conexão mudou no meio ou o worker encerrou):
 * libera a concessão e registra o que foi feito. A fila e os avisos ficam como estavam.
 */
async function recordStop(
  session: SiteSession,
  result: "discarded" | "interrupted",
  error: string,
  now: Date,
): Promise<void> {
  await session.deps.db.transaction(async (tx) => {
    const locked = await lockLeased(tx, session.lease);
    if (locked.loss === "not_found") return;
    await releaseLease(tx, session.lease);
    await recordReads(tx, session, now, { result, error });
  });
}

/** Grava o fim de uma leitura interrompida e diz o que aconteceu. */
export async function stopReading(session: SiteSession, stop: Stop): Promise<StoppedRead> {
  const { deps, claim } = session;
  const now = session.now();
  const progress = {
    siteId: claim.id,
    pages: session.reads.reduce((sum, read) => sum + read.tally.counts().pages, 0),
    lookups: session.reads.reduce((sum, read) => sum + read.tally.lookups, 0),
  };
  switch (stop.kind) {
    case "lost": {
      const { reason } = stop;
      await recordStop(session, "discarded", DISCARD_MESSAGES[reason], now);
      deps.log.warn(
        { siteId: claim.id, reason },
        "leitura descartada: a conexão mudou durante a leitura",
      );
      return { ok: false, code: "discarded", reason };
    }
    case "aborted":
      await recordStop(session, "interrupted", INTERRUPTED_MESSAGE, now);
      deps.log.info(progress, "leitura interrompida pelo encerramento do worker");
      return { ok: false, code: "interrupted" };
    case "unauthorized": {
      const ended = await endByFeed(session, now);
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
    case "failed": {
      const { code, httpStatus } = stop;
      const { retryAt, gaveUp } = await recordFailure(session, stop, now);
      deps.log.warn(
        { ...progress, result: code, httpStatus, retryAt, ...(gaveUp > 0 ? { gaveUp } : {}) },
        "leitura do feed sem sucesso",
      );
      return {
        ok: false,
        code,
        ...(httpStatus === undefined ? {} : { httpStatus }),
        ...(retryAt ? { nextReadAt: retryAt } : {}),
      };
    }
  }
}
