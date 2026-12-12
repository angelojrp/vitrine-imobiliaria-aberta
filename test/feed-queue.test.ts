import { randomUUID } from "node:crypto";
import { asc, eq, sql } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { listAudit } from "../src/audit/log.js";
import type { FeedLimits } from "../src/config.js";
import { createDatabase } from "../src/db/client.js";
import {
  accounts,
  auditLog,
  offers,
  sessions,
  siteConnections,
  siteReads,
} from "../src/db/schema.js";
import {
  type Claim,
  claimDueSites,
  type FeedReadDependencies,
  type ReadResult,
  readSite,
} from "../src/feed/read.js";
import { runHousekeeping } from "../src/housekeeping/index.js";
import { visibleOffers } from "../src/offers/visibility.js";
import { createFeedQueue, type FeedQueue } from "../src/queue/feed-queue.js";
import {
  BACKOFF_BASE_MS,
  backoffDelay,
  MAX_RETRY_AFTER_MS,
  nextReadAfterFailure,
  nextReadAfterSuccess,
  parseRetryAfter,
  sitePhase,
} from "../src/queue/schedule.js";
import { changeStatus, deleteSite } from "../src/sites/moderation.js";
import { listReads, MAX_READ_WARNINGS } from "../src/sites/reads.js";
import { siteRow as siteRowView } from "../src/views/panel-sites.js";
import { resetTestDatabase } from "./helpers/db.js";
import { anyFeedPage, type FixtureFeed, feedFixture, mockFeed } from "./helpers/feed.js";
import { activeAccount } from "./helpers/panel-app.js";
import {
  connectSite,
  getStatus,
  type SitesTestContext,
  sitesApp,
  type TestSite,
} from "./helpers/sites-app.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const INTERVAL = 30 * MINUTE;

const LIMITS: FeedLimits = {
  timeoutMs: 5000,
  maxResponseBytes: 5 * 1024 * 1024,
  maxOfferBytes: 256 * 1024,
};

const SALE = "6f1c2a7e-0000-4000-8000-000000000101";
const RENT = "6f1c2a7e-0000-4000-8000-000000000102";
const LAND = "6f1c2a7e-0000-4000-8000-000000000201";

let databaseUrl: string;
let ctx: SitesTestContext;
let logs: { level: string; data: Record<string, unknown>; msg: string }[];
const queues: FeedQueue[] = [];

beforeAll(async () => {
  databaseUrl = await resetTestDatabase();
});

beforeEach(async () => {
  ctx = await sitesApp(databaseUrl);
  logs = [];
  const db = ctx.database.db;
  await db.delete(auditLog);
  await db.delete(sessions);
  await db.delete(accounts);
  await db.delete(siteConnections);
});

afterEach(async () => {
  for (const queue of queues.splice(0)) await queue.stop();
  await ctx.close();
});

function deps(overrides: Partial<FeedReadDependencies> = {}): FeedReadDependencies {
  const push = (level: string) => (data: unknown, msg?: string) => {
    logs.push({ level, data: data as Record<string, unknown>, msg: msg ?? "" });
  };
  return {
    db: ctx.database.db,
    keyring: ctx.keyring,
    safeFetch: ctx.safeFetch,
    limits: LIMITS,
    readIntervalMs: INTERVAL,
    log: { info: push("info"), warn: push("warn") } as FeedReadDependencies["log"],
    now: ctx.clock.now,
    ...overrides,
  };
}

function queueFor(
  readDeps: FeedReadDependencies,
  concurrency = 4,
  onRead?: (claim: Claim, result: ReadResult | { error: unknown }) => void,
): FeedQueue {
  const push = (level: string) => (data: object, msg: string) => {
    logs.push({ level, data: data as Record<string, unknown>, msg });
  };
  const queue = createFeedQueue({
    deps: readDeps,
    concurrency,
    log: { info: push("info"), warn: push("warn"), error: push("error") },
    ...(onRead ? { onRead } : {}),
  });
  queues.push(queue);
  return queue;
}

/** Um ciclo da fila: reivindica o que venceu e espera as leituras terminarem. */
async function runQueue(queue: FeedQueue) {
  await queue.fill();
  await queue.idle();
}

async function siteRow(id: string) {
  const [row] = await ctx.database.db
    .select()
    .from(siteConnections)
    .where(eq(siteConnections.id, id));
  return row;
}

async function offerRows(siteId: string) {
  return ctx.database.db
    .select()
    .from(offers)
    .where(eq(offers.siteId, siteId))
    .orderBy(asc(offers.offerId));
}

async function visibleIds(staleAfterMs?: number): Promise<string[]> {
  const rule = staleAfterMs ? { now: ctx.clock.now(), staleAfterMs } : { now: ctx.clock.now() };
  const rows = await visibleOffers(ctx.database.db, undefined, rule);
  return rows.map((row) => row.offerId).sort();
}

/** Responde o feed com status, cabeçalhos e corpo (uma vez). */
function reply(
  site: TestSite,
  status: number,
  body: unknown = {},
  headers: Record<string, string> = {},
) {
  ctx.agent
    .get(site.origin)
    .intercept({ path: anyFeedPage, method: "GET" })
    .reply(status, typeof body === "string" ? body : JSON.stringify(body), {
      headers: { "content-type": "application/json", ...headers },
    });
}

/** Avança o relógio até a próxima leitura agendada do site. */
async function untilNextRead(site: TestSite) {
  const row = await siteRow(site.id);
  if (!row?.nextReadAt) throw new Error("site sem próxima leitura");
  ctx.clock.current = new Date(Math.max(row.nextReadAt.getTime(), ctx.clock.now().getTime()));
}

function feedFor(site: TestSite): FixtureFeed {
  return feedFixture(site.origin);
}

// ─────────────────────────────────────────────────────────────────────────────

describe("agenda das leituras", () => {
  it("a fase de cada site fica dentro do intervalo e espalha os sites", () => {
    const buckets = new Array<number>(10).fill(0);
    for (let i = 0; i < 500; i++) {
      const phase = sitePhase(randomUUID(), INTERVAL);
      expect(phase).toBeGreaterThanOrEqual(0);
      expect(phase).toBeLessThan(INTERVAL);
      buckets[Math.floor((phase / INTERVAL) * 10)] =
        (buckets[Math.floor((phase / INTERVAL) * 10)] ?? 0) + 1;
    }
    // 500 sites em 10 faixas: nenhuma fica vazia nem concentra mais que o triplo da média.
    for (const count of buckets) {
      expect(count).toBeGreaterThan(0);
      expect(count).toBeLessThan(150);
    }
    const id = randomUUID();
    expect(sitePhase(id, INTERVAL)).toBe(sitePhase(id.toUpperCase(), INTERVAL));
  });

  it("depois do sucesso, a próxima leitura cai na fase, a pelo menos meio intervalo", () => {
    const id = randomUUID();
    const phase = sitePhase(id, INTERVAL);
    const now = new Date("2026-12-10T12:00:00Z");
    const next = nextReadAfterSuccess(id, now, INTERVAL);
    expect(next.getTime() % INTERVAL).toBe(phase);
    expect(next.getTime() - now.getTime()).toBeGreaterThanOrEqual(INTERVAL / 2);
    expect(next.getTime() - now.getTime()).toBeLessThan(INTERVAL * 1.5);
    // Lido na fase (com o atraso do ciclo), volta exatamente um intervalo depois.
    const onPhase = new Date(next.getTime() + 20_000);
    expect(nextReadAfterSuccess(id, onPhase, INTERVAL).getTime()).toBe(next.getTime() + INTERVAL);
  });

  it("espera crescente limitada a 1 hora, ou ao intervalo; o Retry-After pode alongar", () => {
    expect([5, 6, 7, 8, 50].map((n) => backoffDelay(n, 4 * HOUR) / MINUTE)).toEqual([
      16, 32, 60, 60, 60,
    ]);
    expect([1, 2, 3, 4, 5, 6, 7, 50].map((n) => backoffDelay(n, INTERVAL) / MINUTE)).toEqual([
      1, 2, 4, 8, 16, 30, 30, 30,
    ]);
    expect(backoffDelay(0, INTERVAL)).toBe(BACKOFF_BASE_MS);
    const now = new Date("2026-12-10T12:00:00Z");
    expect(nextReadAfterFailure(now, 1, INTERVAL, 120_000).getTime() - now.getTime()).toBe(120_000);
    expect(nextReadAfterFailure(now, 3, INTERVAL, 10_000).getTime() - now.getTime()).toBe(
      4 * MINUTE,
    );
  });

  it("Retry-After em segundos ou data HTTP, com teto", () => {
    const now = new Date("2026-12-10T12:00:00Z");
    expect(parseRetryAfter("90", now)).toBe(90_000);
    expect(parseRetryAfter(" 0 ", now)).toBe(0);
    expect(parseRetryAfter("Thu, 10 Dec 2026 12:05:00 GMT", now)).toBe(5 * MINUTE);
    expect(parseRetryAfter("Thu, 10 Dec 2026 11:00:00 GMT", now)).toBe(0);
    expect(parseRetryAfter("9999999", now)).toBe(MAX_RETRY_AFTER_MS);
    for (const invalid of [null, undefined, "", "-5", "1.5", "amanhã", "12:00"]) {
      expect(parseRetryAfter(invalid, now)).toBeNull();
    }
  });
});

describe("leitura periódica pela fila", () => {
  it("criar, alterar e remover no site reflete na vitrine na leitura seguinte, sem ação manual", async () => {
    const site = await connectSite(ctx, { approval: "auto" });
    const queue = queueFor(deps());

    // A conexão agenda a primeira leitura para já.
    mockFeed(ctx.agent, site.origin, { body: feedFor(site) });
    await runQueue(queue);
    expect(await visibleIds()).toEqual([SALE, RENT, LAND].sort());
    const afterFirst = await siteRow(site.id);
    expect(afterFirst).toMatchObject({
      consecutiveFailures: 0,
      leaseUntil: null,
      lastResult: "ok",
    });
    expect(afterFirst?.nextReadAt?.getTime()).toBe(
      nextReadAfterSuccess(site.id, ctx.clock.now(), INTERVAL).getTime(),
    );

    // Antes de vencer, nada é lido (sem resposta simulada: ler seria um erro de rede).
    ctx.clock.advance(INTERVAL / 4);
    await runQueue(queue);
    expect((await siteRow(site.id))?.lastReadAt?.getTime()).toBe(afterFirst?.lastReadAt?.getTime());

    // No site: a oferta de venda muda de preço, a de aluguel sai e entra uma nova.
    const changed = feedFor(site);
    const [sale, , land] = changed.offers;
    if (!sale || !land) throw new Error("fixture incompleto");
    sale.priceCents = 70000000;
    const added = { ...land, id: "6f1c2a7e-0000-4000-8000-000000000301" };
    changed.offers = [sale, land, added];
    await untilNextRead(site);
    mockFeed(ctx.agent, site.origin, { body: changed });
    await runQueue(queue);

    expect(await visibleIds()).toEqual([SALE, LAND, added.id].sort());
    const rows = await offerRows(site.id);
    expect(rows.find((r) => r.offerId === SALE)?.priceCents).toBe(70000000);
    expect(rows.find((r) => r.offerId === RENT)).toMatchObject({
      status: "removed",
      payload: null,
    });

    // O histórico guarda as duas leituras, a mais recente primeiro.
    const reads = await listReads(ctx.database.db, site.id);
    expect(reads.map((r) => [r.result, r.httpStatus, r.offersSeen, r.offersRemoved])).toEqual([
      ["ok", 200, 3, 1],
      ["ok", 200, 3, 0],
    ]);
    expect(reads[0]?.offersUpserted).toBe(2);
  });

  it("só reivindica conexões legíveis, com chave, vencidas e sem concessão", async () => {
    const due = await connectSite(ctx);
    const later = await connectSite(ctx);
    const leased = await connectSite(ctx);
    const ended = await connectSite(ctx);
    const suspended = await connectSite(ctx, { approval: "auto" });
    const db = ctx.database.db;
    const now = ctx.clock.now();
    await db
      .update(siteConnections)
      .set({ nextReadAt: new Date(now.getTime() + MINUTE) })
      .where(eq(siteConnections.id, later.id));
    await db
      .update(siteConnections)
      .set({ leaseUntil: new Date(now.getTime() + MINUTE) })
      .where(eq(siteConnections.id, leased.id));
    await changeStatus(db, { kind: "cli" }, ended.id, "end", undefined, now);
    await changeStatus(db, { kind: "cli" }, suspended.id, "suspend", undefined, now);
    // Um next_read_at nulo num site legível não deixa o site fora da fila.
    await db
      .update(siteConnections)
      .set({ nextReadAt: null })
      .where(eq(siteConnections.id, suspended.id));

    const claims = await claimDueSites(deps(), 10);
    expect(claims.map((c) => c.id).sort()).toEqual([due.id, suspended.id].sort());
    for (const claim of claims) {
      expect(claim.leaseUntil.getTime()).toBe(now.getTime() + LIMITS.timeoutMs + MINUTE);
      expect((await siteRow(claim.id))?.leaseUntil?.getTime()).toBe(claim.leaseUntil.getTime());
    }
    // Já reivindicados: uma segunda chamada não os pega de novo.
    expect(await claimDueSites(deps(), 10)).toEqual([]);
    expect(await claimDueSites(deps(), 0)).toEqual([]);

    // A concessão vencida (worker que caiu no meio) volta para a fila.
    ctx.clock.advance(LIMITS.timeoutMs + MINUTE + 1000);
    const again = await claimDueSites(deps(), 10);
    expect(again.map((c) => c.id).sort()).toEqual(
      [due.id, later.id, leased.id, suspended.id].sort(),
    );
  });

  it("reativar uma conexão agenda a leitura imediata", async () => {
    const site = await connectSite(ctx, { approval: "auto" });
    const queue = queueFor(deps());
    mockFeed(ctx.agent, site.origin, { body: feedFor(site) });
    await runQueue(queue);
    const db = ctx.database.db;
    await changeStatus(db, { kind: "cli" }, site.id, "suspend", undefined, ctx.clock.now());
    expect(await visibleIds()).toEqual([]);
    ctx.clock.advance(MINUTE);
    expect(await claimDueSites(deps(), 10)).toEqual([]);
    await changeStatus(db, { kind: "cli" }, site.id, "reactivate", undefined, ctx.clock.now());
    mockFeed(ctx.agent, site.origin, { body: feedFor(site) });
    await runQueue(queue);
    expect((await siteRow(site.id))?.lastReadAt?.getTime()).toBe(ctx.clock.now().getTime());
    expect(await visibleIds()).toEqual([SALE, RENT, LAND].sort());
  });

  it("respeita FEED_CONCURRENCY e lê todos os vencidos, puxando o próximo ao terminar", async () => {
    const sites = await Promise.all([1, 2, 3, 4, 5].map(() => connectSite(ctx)));
    for (const site of sites) {
      ctx.agent
        .get(site.origin)
        .intercept({ path: anyFeedPage, method: "GET" })
        .reply(200, JSON.stringify(feedFor(site)), {
          headers: { "content-type": "application/json" },
        })
        .delay(30);
    }
    let maxInFlight = 0;
    const read: string[] = [];
    const queue = queueFor(deps(), 2, (claim) => {
      read.push(claim.id);
    });
    const sample = setInterval(() => {
      maxInFlight = Math.max(maxInFlight, queue.inFlight());
    }, 2);
    try {
      await runQueue(queue);
    } finally {
      clearInterval(sample);
    }
    expect(maxInFlight).toBeLessThanOrEqual(2);
    expect(read.sort()).toEqual(sites.map((s) => s.id).sort());
    for (const site of sites) {
      expect((await siteRow(site.id))?.lastResult).toBe("ok");
    }
  });

  it("uma falha inesperada na leitura não derruba a fila", async () => {
    const site = await connectSite(ctx);
    const results: unknown[] = [];
    const broken = deps({
      safeFetch: async () => {
        throw new Error("falha inesperada do teste");
      },
    });
    const queue = queueFor(broken, 4, (_claim, result) => results.push(result));
    await runQueue(queue);
    expect(results).toHaveLength(1);
    expect(logs.some((l) => l.level === "error" && l.msg.includes("falha inesperada"))).toBe(true);
    // A concessão fica até vencer; depois, o site volta para a fila.
    expect((await siteRow(site.id))?.leaseUntil).not.toBeNull();
    await queue.stop();
    await queue.fill();
    expect(queue.inFlight()).toBe(0);
  });
});

describe("respostas de erro", () => {
  it("401 encerra a conexão, apaga a chave e retira as ofertas na leitura seguinte", async () => {
    const site = await connectSite(ctx, { approval: "auto" });
    const queue = queueFor(deps());
    mockFeed(ctx.agent, site.origin, { body: feedFor(site) });
    await runQueue(queue);
    expect(await visibleIds()).toHaveLength(3);

    await untilNextRead(site);
    reply(
      site,
      401,
      { error: "invalid_token" },
      {
        "www-authenticate": 'Bearer realm="marketplace", error="invalid_token"',
      },
    );
    const results: ReadResult[] = [];
    const ending = queueFor(deps(), 4, (_c, r) => results.push(r as ReadResult));
    await runQueue(ending);
    expect(results).toEqual([
      { ok: false, code: "unauthorized", httpStatus: 401, offersRemoved: 3 },
    ]);

    const row = await siteRow(site.id);
    expect(row).toMatchObject({
      status: "ended",
      keyCiphertext: null,
      keyLast4: null,
      revocationPending: false,
      nextReadAt: null,
      leaseUntil: null,
      lastResult: "unauthorized",
      offerCount: 0,
    });
    expect(row?.statusChangedAt.getTime()).toBe(ctx.clock.now().getTime());
    expect(await visibleIds()).toEqual([]);
    expect(
      (await offerRows(site.id)).every((r) => r.status === "removed" && r.payload === null),
    ).toBe(true);

    const [audit] = (await listAudit(ctx.database.db, { action: "site.ended_by_feed" })).rows;
    expect(audit).toMatchObject({
      actorKind: "system",
      targetId: site.id,
      details: {
        origin: site.origin,
        previousStatus: "approved",
        status: "ended",
        offersRemoved: 3,
      },
    });
    const [last] = await listReads(ctx.database.db, site.id);
    expect(last).toMatchObject({ result: "unauthorized", httpStatus: 401, offersRemoved: 3 });

    // O endpoint de status passa a responder ended, e a fila não lê mais o site.
    const status = await getStatus(ctx, `Bearer ${site.connectionToken}`);
    expect(status.json()).toMatchObject({ status: "ended" });
    ctx.clock.advance(DAY);
    expect(await claimDueSites(deps(), 10)).toEqual([]);
    expect(JSON.stringify(logs)).not.toContain(site.key);
  });

  it("401 de uma chave trocada no meio (reconexão) não encerra a conexão nova", async () => {
    const site = await connectSite(ctx, { approval: "auto" });
    ctx.agent
      .get(site.origin)
      .intercept({ path: anyFeedPage, method: "GET" })
      .reply(async () => {
        await ctx.database.db
          .update(siteConnections)
          .set({ keyVersion: sql`${siteConnections.keyVersion} + 1` })
          .where(eq(siteConnections.id, site.id));
        return { statusCode: 401, data: JSON.stringify({ error: "invalid_token" }) };
      });
    expect(await readSite(deps(), site.id)).toEqual({
      ok: false,
      code: "discarded",
      reason: "reconnected",
    });
    const row = await siteRow(site.id);
    expect(row).toMatchObject({ status: "approved", leaseUntil: null, consecutiveFailures: 0 });
    expect(row?.keyCiphertext).not.toBeNull();
    const [last] = await listReads(ctx.database.db, site.id);
    expect(last).toMatchObject({ result: "discarded", httpStatus: 401 });
  });

  it("401 de uma leitura que perdeu a concessão não encerra a conexão", async () => {
    const site = await connectSite(ctx, { approval: "auto" });
    mockFeed(ctx.agent, site.origin, { body: feedFor(site) });
    expect((await readSite(deps(), site.id)).ok).toBe(true);
    await untilNextRead(site);
    const other = new Date(ctx.clock.now().getTime() + DAY);
    ctx.agent
      .get(site.origin)
      .intercept({ path: anyFeedPage, method: "GET" })
      .reply(async () => {
        // A concessão venceu e outra leitura assumiu o site.
        await ctx.database.db
          .update(siteConnections)
          .set({ leaseUntil: other })
          .where(eq(siteConnections.id, site.id));
        return { statusCode: 401, data: JSON.stringify({ error: "invalid_token" }) };
      });
    expect(await readSite(deps(), site.id)).toEqual({
      ok: false,
      code: "discarded",
      reason: "lease_lost",
    });
    const row = await siteRow(site.id);
    // A conexão, a chave, as ofertas e a concessão da outra leitura ficam como estavam.
    expect(row).toMatchObject({ status: "approved", leaseUntil: other, offerCount: 3 });
    expect(row?.keyCiphertext).not.toBeNull();
    const [last] = await listReads(ctx.database.db, site.id);
    expect(last).toMatchObject({ result: "discarded", httpStatus: 401 });
  });

  it("429 com Retry-After mantém as ofertas e adia pelo Retry-After", async () => {
    const site = await connectSite(ctx, { approval: "auto" });
    mockFeed(ctx.agent, site.origin, { body: feedFor(site) });
    expect((await readSite(deps(), site.id)).ok).toBe(true);

    await untilNextRead(site);
    reply(site, 429, "", { "retry-after": "300" });
    const result = await readSite(deps(), site.id);
    expect(result).toMatchObject({ ok: false, code: "http_status", httpStatus: 429 });
    let row = await siteRow(site.id);
    expect(row?.consecutiveFailures).toBe(1);
    expect(row?.nextReadAt?.getTime()).toBe(ctx.clock.now().getTime() + 5 * MINUTE);
    expect(row?.lastError).toBe("o feed respondeu HTTP 429");
    expect(await visibleIds()).toHaveLength(3);

    // Retry-After menor que a espera crescente: vale a espera (2 min na segunda falha).
    await untilNextRead(site);
    reply(site, 429, "", { "retry-after": "5" });
    await readSite(deps(), site.id);
    row = await siteRow(site.id);
    expect(row?.nextReadAt?.getTime()).toBe(ctx.clock.now().getTime() + 2 * MINUTE);

    // Sem Retry-After: espera crescente (4 min na terceira).
    await untilNextRead(site);
    reply(site, 429, "");
    await readSite(deps(), site.id);
    row = await siteRow(site.id);
    expect(row?.nextReadAt?.getTime()).toBe(ctx.clock.now().getTime() + 4 * MINUTE);
    expect(await visibleIds()).toHaveLength(3);
  });

  it("5xx e rede: espera crescente sem apagar ofertas; o painel mostra o problema; o sucesso zera", async () => {
    const site = await connectSite(ctx, { approval: "auto" });
    mockFeed(ctx.agent, site.origin, { body: feedFor(site) });
    expect((await readSite(deps(), site.id)).ok).toBe(true);

    const delays: number[] = [];
    for (let i = 0; i < 7; i++) {
      await untilNextRead(site);
      if (i % 2 === 0) {
        reply(site, 503, "indisponível");
      } else {
        ctx.agent
          .get(site.origin)
          .intercept({ path: anyFeedPage, method: "GET" })
          .replyWithError(new Error("conexão recusada"));
      }
      const result = await readSite(deps(), site.id);
      expect(result.ok).toBe(false);
      const row = await siteRow(site.id);
      delays.push(((row?.nextReadAt?.getTime() ?? 0) - ctx.clock.now().getTime()) / MINUTE);
      expect(await visibleIds()).toHaveLength(3);
    }
    expect(delays).toEqual([1, 2, 4, 8, 16, 30, 30]);
    const failing = await siteRow(site.id);
    expect(failing).toMatchObject({ consecutiveFailures: 7, lastResult: "http_status" });
    expect(siteRowView(failing as never, ctx.clock.now()).failing).toBe(true);

    const reads = await listReads(ctx.database.db, site.id);
    expect(reads.slice(0, 2).map((r) => [r.result, r.httpStatus])).toEqual([
      ["http_status", 503],
      ["network", null],
    ]);
    expect(JSON.stringify(reads)).not.toContain("indisponível");

    await untilNextRead(site);
    mockFeed(ctx.agent, site.origin, { body: feedFor(site) });
    expect((await readSite(deps(), site.id)).ok).toBe(true);
    const recovered = await siteRow(site.id);
    expect(recovered).toMatchObject({ consecutiveFailures: 0, lastResult: "ok", lastError: null });
    expect(siteRowView(recovered as never, ctx.clock.now()).failing).toBe(false);
  });

  it("falha de uma leitura com a conexão encerrada no meio só libera a concessão", async () => {
    const site = await connectSite(ctx, { approval: "auto" });
    ctx.agent
      .get(site.origin)
      .intercept({ path: anyFeedPage, method: "GET" })
      .reply(async () => {
        await changeStatus(
          ctx.database.db,
          { kind: "cli" },
          site.id,
          "end",
          undefined,
          ctx.clock.now(),
        );
        return { statusCode: 500, data: "" };
      });
    expect(await readSite(deps(), site.id)).toMatchObject({ ok: false, code: "http_status" });
    expect(await siteRow(site.id)).toMatchObject({
      status: "ended",
      consecutiveFailures: 0,
      nextReadAt: null,
    });
  });

  it("o histórico guarda as recusas com o id e o motivo, até o limite por leitura", async () => {
    const site = await connectSite(ctx);
    const feed = feedFor(site);
    const [first] = feed.offers;
    if (!first) throw new Error("fixture incompleto");
    const many = Array.from({ length: MAX_READ_WARNINGS + 20 }, (_, i) => ({
      ...first,
      id: `6f1c2a7e-0000-4000-8000-${String(900000000000 + i)}`,
      url: "https://outro.example.com/imovel",
    }));
    feed.offers = [...feed.offers, ...many];
    mockFeed(ctx.agent, site.origin, { body: feed });
    expect(await readSite(deps(), site.id)).toMatchObject({ ok: true, result: "partial" });
    const [entry] = await listReads(ctx.database.db, site.id);
    expect(entry).toMatchObject({ result: "partial", offersRejected: many.length });
    expect(entry?.warnings).toHaveLength(MAX_READ_WARNINGS);
    expect(entry?.warnings[0]).toEqual({
      kind: "rejected",
      offerId: many[0]?.id,
      reason: "url_other_domain",
    });
    expect(JSON.stringify(entry)).not.toContain("outro.example.com");
  });
});

describe("site parado e limpeza (ADR-003)", () => {
  it("sem sucesso há mais que SITE_STALE_AFTER as ofertas somem; voltam na leitura seguinte", async () => {
    const site = await connectSite(ctx, { approval: "auto" });
    mockFeed(ctx.agent, site.origin, { body: feedFor(site) });
    await readSite(deps(), site.id);
    expect(await visibleIds()).toHaveLength(3);

    ctx.clock.advance(72 * HOUR - MINUTE);
    expect(await visibleIds()).toHaveLength(3);
    ctx.clock.advance(2 * MINUTE);
    expect(await visibleIds()).toEqual([]);
    // Um SITE_STALE_AFTER maior na configuração mostra de novo.
    expect(await visibleIds(96 * HOUR)).toHaveLength(3);
    // As ofertas continuam guardadas.
    expect((await offerRows(site.id)).every((r) => r.status === "active")).toBe(true);

    mockFeed(ctx.agent, site.origin, { body: feedFor(site) });
    await readSite(deps(), site.id);
    expect(await visibleIds()).toHaveLength(3);
  });

  it("sem argumentos, a regra usa 72 h contra o relógio do banco", async () => {
    const site = await connectSite(ctx, { approval: "auto" });
    mockFeed(ctx.agent, site.origin, { body: feedFor(site) });
    await readSite(deps(), site.id);
    const db = ctx.database.db;
    const setLastSuccess = (hoursAgo: number) =>
      db
        .update(siteConnections)
        .set({ lastSuccessAt: sql`now() - ${hoursAgo} * interval '1 hour'` })
        .where(eq(siteConnections.id, site.id));
    await setLastSuccess(71);
    expect(await visibleOffers(db)).toHaveLength(3);
    await setLastSuccess(73);
    expect(await visibleOffers(db)).toHaveLength(0);
  });

  it("a limpeza retira as ofertas dos sites parados e apaga marcadores e histórico antigos", async () => {
    const stale = await connectSite(ctx, { approval: "auto" });
    const fresh = await connectSite(ctx, { approval: "auto" });
    for (const site of [stale, fresh]) {
      mockFeed(ctx.agent, site.origin, { body: feedFor(site) });
      await readSite(deps(), site.id);
    }
    // Uma oferta do site ativo sai do feed: vira marcador.
    const fewer = feedFor(fresh);
    fewer.offers = fewer.offers.slice(0, 2);
    await untilNextRead(fresh);
    mockFeed(ctx.agent, fresh.origin, { body: fewer });
    await readSite(deps(), fresh.id);
    expect((await offerRows(fresh.id)).filter((r) => r.status === "removed")).toHaveLength(1);

    const db = ctx.database.db;
    const options = {
      auditRetentionDays: 365,
      tombstoneRetentionDays: 180,
      readLogRetentionDays: 30,
      siteStaleRetireAfterMs: 30 * DAY,
      workerId: "w-teste",
    };
    // 31 dias sem sucesso no primeiro site; o segundo continua sendo lido.
    await db
      .update(siteConnections)
      .set({ lastSuccessAt: new Date(ctx.clock.now().getTime() - 31 * DAY) })
      .where(eq(siteConnections.id, stale.id));
    const first = await runHousekeeping(db, options, ctx.clock.now());
    expect(first).toMatchObject({
      ran: true,
      staleSites: 1,
      staleOffersRemoved: 3,
      tombstones: 0,
      reads: 0,
    });
    expect((await offerRows(stale.id)).every((r) => r.status === "removed")).toBe(true);
    expect((await offerRows(fresh.id)).filter((r) => r.status === "active")).toHaveLength(2);
    expect((await siteRow(stale.id))?.offerCount).toBe(0);
    // Executar de novo não acha nada a retirar.
    expect(await runHousekeeping(db, options, ctx.clock.now())).toMatchObject({ staleSites: 0 });

    // 181 dias depois: os marcadores e o histórico antigo saem; o site fica.
    const later = new Date(ctx.clock.now().getTime() + 181 * DAY);
    await db
      .update(siteConnections)
      .set({ lastSuccessAt: later })
      .where(eq(siteConnections.id, fresh.id));
    const second = await runHousekeeping(db, options, later);
    expect(second).toMatchObject({ tombstones: 4, reads: 3 });
    expect(await offerRows(stale.id)).toEqual([]);
    expect((await offerRows(fresh.id)).map((r) => r.status)).toEqual(["active", "active"]);
    expect(await listReads(db, stale.id)).toEqual([]);
  });

  it("a limpeza não retira as ofertas de um site que está gravando uma leitura agora", async () => {
    const site = await connectSite(ctx, { approval: "auto" });
    mockFeed(ctx.agent, site.origin, { body: feedFor(site) });
    await readSite(deps(), site.id);
    const db = ctx.database.db;
    await db
      .update(siteConnections)
      .set({ lastSuccessAt: new Date(ctx.clock.now().getTime() - 31 * DAY) })
      .where(eq(siteConnections.id, site.id));
    // Outra transação segura a linha (como a gravação de uma página): a limpeza pula o site.
    const other = createDatabase(databaseUrl, { max: 1 });
    try {
      let release: () => void = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let locked: () => void = () => {};
      const isLocked = new Promise<void>((resolve) => {
        locked = resolve;
      });
      const holder = other.db.transaction(async (tx) => {
        await tx
          .select({ id: siteConnections.id })
          .from(siteConnections)
          .where(eq(siteConnections.id, site.id))
          .for("update");
        locked();
        await held;
      });
      await isLocked;
      const result = await runHousekeeping(
        db,
        {
          auditRetentionDays: 365,
          tombstoneRetentionDays: 180,
          readLogRetentionDays: 30,
          siteStaleRetireAfterMs: 30 * DAY,
          workerId: "w-teste",
        },
        ctx.clock.now(),
      );
      release();
      await holder;
      expect(result.staleSites).toBe(0);
      expect((await offerRows(site.id)).every((r) => r.status === "active")).toBe(true);
    } finally {
      await other.close();
    }
  });

  it("remover o site apaga o histórico de leituras dele", async () => {
    const site = await connectSite(ctx);
    mockFeed(ctx.agent, site.origin, { body: feedFor(site) });
    await readSite(deps(), site.id);
    const db = ctx.database.db;
    await changeStatus(db, { kind: "cli" }, site.id, "end", undefined, ctx.clock.now());
    await db
      .update(siteConnections)
      .set({ revocationPending: false })
      .where(eq(siteConnections.id, site.id));
    expect(await listReads(db, site.id)).toHaveLength(1);
    await deleteSite(db, { kind: "cli" }, site.id, ctx.clock.now());
    const left = await db.select().from(siteReads).where(eq(siteReads.siteId, site.id));
    expect(left).toEqual([]);
  });
});

describe("painel", () => {
  it("o detalhe do site mostra o histórico e o site parado", async () => {
    const site = await connectSite(ctx, { approval: "auto" });
    reply(site, 503, "");
    await readSite(deps(), site.id);
    await untilNextRead(site);
    mockFeed(ctx.agent, site.origin, { body: feedFor(site) });
    await readSite(deps(), site.id);
    const operator = await activeAccount(ctx, "oper1", "operator");
    let page = await operator.browser.get(`/painel/sites/${site.id}`);
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain("Histórico");
    expect(page.body).toContain("Sucesso");
    expect(page.body).toContain("HTTP 503");
    expect(page.body).toContain("Exibidas");

    await ctx.database.db
      .update(siteConnections)
      .set({ lastSuccessAt: new Date(ctx.clock.now().getTime() - 73 * HOUR) })
      .where(eq(siteConnections.id, site.id));
    page = await operator.browser.get(`/painel/sites/${site.id}`);
    expect(page.body).toContain("Escondidas: o site está sem leitura com sucesso");
    expect(page.body).not.toContain(site.key);
  });
});

describe("dois workers ao mesmo tempo (PostgreSQL real)", () => {
  it("a reivindicação simultânea não entrega o mesmo site a dois workers", async () => {
    const sites = await Promise.all(Array.from({ length: 12 }, () => connectSite(ctx)));
    const a = createDatabase(databaseUrl, { max: 2 });
    const b = createDatabase(databaseUrl, { max: 2 });
    try {
      const [first, second] = await Promise.all([
        claimDueSites(deps({ db: a.db }), 8),
        claimDueSites(deps({ db: b.db }), 8),
      ]);
      const ids = [...first, ...second].map((c) => c.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids.sort()).toEqual(sites.map((s) => s.id).sort());
    } finally {
      await a.close();
      await b.close();
    }
  });

  it("dois pools lendo a mesma fila: cada site é lido uma só vez", async () => {
    const sites = await Promise.all(Array.from({ length: 10 }, () => connectSite(ctx)));
    const requests = new Map<string, number>();
    for (const site of sites) {
      ctx.agent
        .get(site.origin)
        .intercept({ path: anyFeedPage, method: "GET" })
        .reply(() => {
          requests.set(site.origin, (requests.get(site.origin) ?? 0) + 1);
          return {
            statusCode: 200,
            data: JSON.stringify(feedFor(site)),
            responseOptions: { headers: { "content-type": "application/json" } },
          };
        })
        .delay(20)
        .persist();
    }
    const a = createDatabase(databaseUrl, { max: 3 });
    const b = createDatabase(databaseUrl, { max: 3 });
    try {
      const byWorker = { a: [] as string[], b: [] as string[] };
      const workerA = queueFor(deps({ db: a.db }), 3, (claim) => byWorker.a.push(claim.id));
      const workerB = queueFor(deps({ db: b.db }), 3, (claim) => byWorker.b.push(claim.id));
      await Promise.all([workerA.fill(), workerB.fill(), workerA.fill(), workerB.fill()]);
      await Promise.all([workerA.idle(), workerB.idle()]);
      await Promise.all([workerA.stop(), workerB.stop()]);

      expect([...requests.values()].every((n) => n === 1)).toBe(true);
      expect(requests.size).toBe(sites.length);
      expect(byWorker.a.length).toBeGreaterThan(0);
      expect(byWorker.b.length).toBeGreaterThan(0);
      const all = [...byWorker.a, ...byWorker.b];
      expect(new Set(all).size).toBe(all.length);
      const reads = await ctx.database.db
        .select({ siteId: siteReads.siteId })
        .from(siteReads)
        .where(sql`true`);
      expect(reads).toHaveLength(sites.length);
    } finally {
      await a.close();
      await b.close();
    }
  });
});
