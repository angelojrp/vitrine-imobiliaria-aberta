import { randomUUID } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { listAudit } from "../src/audit/log.js";
import type { FeedLimits } from "../src/config.js";
import { saveConnection } from "../src/connections/store.js";
import { createDatabase } from "../src/db/client.js";
import {
  accounts,
  auditLog,
  changeNotices,
  offers,
  sessions,
  siteConnections,
  siteReads,
} from "../src/db/schema.js";
import { lookupUrl, onlyRequested, parseFeedLookup } from "../src/feed/contract.js";
import { MAX_PENDING_OFFER_IDS, RESET_SPACING_MS } from "../src/feed/notices.js";
import {
  claimDueSites,
  type FeedReadDependencies,
  REQUEST_SPACING_MS,
  readSite,
  serveClaimed,
} from "../src/feed/read.js";
import { runHousekeeping } from "../src/housekeeping/index.js";
import { createFeedQueue, type FeedQueue } from "../src/queue/feed-queue.js";
import { lockLeased } from "../src/sites/lease.js";
import { changeStatus, getSite, requestReadNow } from "../src/sites/moderation.js";
import { type ChangeNotice, enqueueNotice, MAX_NOTICE_ATTEMPTS } from "../src/sites/notices.js";
import { listReads } from "../src/sites/reads.js";
import { resetTestDatabase } from "./helpers/db.js";
import {
  anyFeedPage,
  extraOffer,
  type FeedRequest,
  type FixtureOffer,
  feedFixture,
  feedLookup,
  feedPage,
  mockFeed,
  mockLookup,
  OPENAPI_LOOKUP_EXAMPLE,
  openapiLookupErrors,
} from "./helpers/feed.js";
import {
  connectSite,
  type SitesTestContext,
  sitesApp,
  type TestSite,
} from "./helpers/sites-app.js";

/**
 * Busca por ids e atendimento dos avisos de mudança no worker (ADR-009, itens 6 a 8; #94).
 * O MockAgent não responde pedido que o teste não previu: um pedido a mais vira falha.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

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
let logs: unknown[];
let sleeps: number[];
let results: unknown[];
const queues: FeedQueue[] = [];

beforeAll(async () => {
  databaseUrl = await resetTestDatabase();
});

beforeEach(async () => {
  ctx = await sitesApp(databaseUrl);
  logs = [];
  sleeps = [];
  results = [];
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

/** Dependências com o relógio do teste: esperar entre dois pedidos adianta o relógio. */
function deps(overrides: Partial<FeedReadDependencies> = {}): FeedReadDependencies {
  const push = (data: unknown, msg?: string) => void logs.push({ data, msg });
  return {
    db: ctx.database.db,
    keyring: ctx.keyring,
    safeFetch: ctx.safeFetch,
    limits: LIMITS,
    readIntervalMs: 4 * HOUR,
    maxPhotosPerOffer: 20,
    log: { info: push, warn: push } as FeedReadDependencies["log"],
    now: ctx.clock.now,
    sleep: async (ms) => {
      sleeps.push(ms);
      ctx.clock.advance(ms);
    },
    ...overrides,
  };
}

function newQueue(overrides: Partial<FeedReadDependencies> = {}): FeedQueue {
  const queue = createFeedQueue({
    deps: deps(overrides),
    concurrency: 4,
    log: { info: () => {}, warn: () => {}, error: (obj) => void results.push(obj) },
    onRead: (_claim, result) => results.push(result),
  });
  queues.push(queue);
  return queue;
}

/** Um ciclo do worker: reivindica e lê até a fila esvaziar. Devolve o resultado de cada leitura. */
async function runQueue(overrides: Partial<FeedReadDependencies> = {}): Promise<unknown[]> {
  results = [];
  const queue = newQueue(overrides);
  await queue.fill();
  await queue.idle();
  return results;
}

async function siteRow(id: string) {
  const [row] = await ctx.database.db
    .select()
    .from(siteConnections)
    .where(eq(siteConnections.id, id));
  if (!row) throw new Error("site não encontrado");
  return row;
}

async function activeRows(siteId: string) {
  const rows = await ctx.database.db
    .select()
    .from(offers)
    .where(eq(offers.siteId, siteId))
    .orderBy(asc(offers.offerId));
  return rows.filter((row) => row.status === "active");
}

async function activeIds(siteId: string): Promise<string[]> {
  return (await activeRows(siteId)).map((row) => row.offerId);
}

async function notices(siteId: string) {
  return ctx.database.db
    .select()
    .from(changeNotices)
    .where(eq(changeNotices.siteId, siteId))
    .orderBy(asc(changeNotices.id));
}

const noticeResults = async (siteId: string) => (await notices(siteId)).map((n) => n.result);

/** Linhas do histórico, na ordem em que foram gravadas. */
async function reads(siteId: string) {
  return ctx.database.db
    .select()
    .from(siteReads)
    .where(eq(siteReads.siteId, siteId))
    .orderBy(asc(siteReads.id));
}

/** Enfileira um aviso como a rota vai fazer: com a conexão lida pelo connection_token. */
async function notify(
  site: TestSite,
  type: ChangeNotice["type"],
  offerIds: string[] = [],
  eventId: string = randomUUID(),
) {
  const { id, status, keyVersion } = await siteRow(site.id);
  return enqueueNotice(
    ctx.database.db,
    { id, status, keyVersion },
    { eventId, type, offerIds, occurredAt: ctx.clock.now() },
    ctx.clock.now(),
  );
}

function fixtureOffers(site: TestSite): [FixtureOffer, FixtureOffer, FixtureOffer] {
  return feedFixture(site.origin).offers as [FixtureOffer, FixtureOffer, FixtureOffer];
}

function page(site: TestSite, list: FixtureOffer[], nextCursor: string | null): FeedRequest[] {
  return mockFeed(ctx.agent, site.origin, { body: feedPage(site.origin, list, nextCursor) });
}

function lookup(site: TestSite, list: FixtureOffer[], during?: () => Promise<unknown>) {
  const body = feedLookup(site.origin, list);
  return mockLookup(ctx.agent, site.origin, { body, ...(during ? { during } : {}) });
}

/** Responde uma página depois de rodar `during`: o que acontece no meio da passada. */
function pageDuring(
  site: TestSite,
  during: () => Promise<unknown>,
  list: FixtureOffer[],
  next: string | null,
) {
  ctx.agent
    .get(site.origin)
    .intercept({ path: anyFeedPage, method: "GET" })
    .reply(async () => {
      await during();
      return { statusCode: 200, data: JSON.stringify(feedPage(site.origin, list, next)) };
    });
}

/**
 * Site com as três ofertas do fixture, a próxima passada longe de vencer e a última há mais
 * de 5 minutos.
 */
async function quietSite(): Promise<TestSite> {
  const site = await connectSite(ctx, { approval: "auto" });
  page(site, fixtureOffers(site), null);
  expect((await readSite(deps(), site.id)).ok).toBe(true);
  ctx.clock.advance(10 * MINUTE);
  sleeps = [];
  return site;
}

/** Deixa a passada do site vencida. */
async function makePassDue(site: TestSite) {
  await ctx.database.db
    .update(siteConnections)
    .set({ nextReadAt: ctx.clock.now() })
    .where(eq(siteConnections.id, site.id));
}

const manyIds = (count: number, base = 0) =>
  Array.from(
    { length: count },
    (_, i) => `6f1c2a7e-1111-4000-8000-${String(base + i).padStart(12, "0")}`,
  );

describe("contrato da busca por ids", () => {
  it("o exemplo do OpenAPI e o fixture passam no schema FeedLookup e na validação da vitrine", () => {
    expect(openapiLookupErrors(OPENAPI_LOOKUP_EXAMPLE)).toEqual([]);
    expect(parseFeedLookup(JSON.stringify(OPENAPI_LOOKUP_EXAMPLE)).offers).toHaveLength(1);
    const fixture = feedLookup("https://imobiliaria.example.com", []);
    expect(openapiLookupErrors(fixture)).toEqual([]);
    expect(parseFeedLookup(JSON.stringify(fixture))).not.toHaveProperty("nextCursor");
  });

  it("monta o endereço a partir do feed_endpoint, com os ids separados por vírgula", () => {
    const feed = "https://imobiliaria.example.com/api/marketplace/v2/offers";
    expect(lookupUrl(feed, [SALE, RENT]).href).toBe(`${feed}/lookup?ids=${SALE},${RENT}`);
    expect(lookupUrl(`${feed}/?site=1&ids=x`, [SALE]).href).toBe(
      `${feed}/lookup?site=1&ids=${SALE}`,
    );
  });

  it("ignora a oferta não pedida e mantém a que veio sem id, para ser recusada", () => {
    const [sale, rent] = feedFixture().offers as [FixtureOffer, FixtureOffer];
    const envelope = { version: "2.0", advertiser: { name: "x", url: "x" } };
    const list = [{ ...sale, id: SALE.toUpperCase() }, rent, { semId: true }];
    const kept = onlyRequested({ ...envelope, offers: list }, [SALE]);
    expect(kept.offers).toEqual([list[0], list[2]]);
  });
});

describe("offers.changed", () => {
  it("busca e grava só os ids avisados e retira só os pedidos que não voltaram", async () => {
    const site = await quietSite();
    const before = await siteRow(site.id);
    const [sale] = fixtureOffers(site);
    const added = extraOffer(site.origin, 301);
    expect(await notify(site, "offers.changed", [SALE, RENT, added.id])).toBe("queued");
    const requests = lookup(site, [{ ...sale, priceCents: 70000000 }, added]);

    expect(await runQueue()).toEqual([
      {
        ok: true,
        kind: "notices",
        result: "ok",
        counts: expect.objectContaining({
          notices: 1,
          lookups: 1,
          pages: 0,
          seen: 2,
          inserted: 1,
          updated: 1,
          removed: 1,
        }),
      },
    ]);
    expect(requests).toEqual([
      { authorization: `Bearer ${site.key}`, ids: [SALE, RENT, added.id] },
    ]);
    // O terreno não foi pedido: a ausência dele na resposta não quer dizer nada.
    const rows = await activeRows(site.id);
    expect(rows.map((r) => r.offerId)).toEqual([SALE, LAND, added.id].sort());
    expect(rows.find((r) => r.offerId === SALE)?.priceCents).toBe(70000000);

    // Só a passada completa conta como sucesso do site (ADR-009, item 5).
    expect(await siteRow(site.id)).toMatchObject({
      lastSuccessAt: before.lastSuccessAt,
      lastReadAt: before.lastReadAt,
      nextReadAt: before.nextReadAt,
      offerCount: 3,
      leaseUntil: null,
      retryAt: null,
    });
    expect(await notices(site.id)).toMatchObject([
      { result: "done", attempts: 0, repeats: 0, processedAt: ctx.clock.now() },
    ]);
    const history = await reads(site.id);
    expect(history).toHaveLength(2);
    expect(history[0]).toMatchObject({ kind: "full", lookups: null });
    expect(history[1]).toMatchObject({
      kind: "notices",
      result: "ok",
      httpStatus: 200,
      pages: 0,
      lookups: 1,
      offersSeen: 2,
      offersUpserted: 2,
      offersRemoved: 1,
      offersRejected: 0,
    });
    // O painel da #75 lista só as passadas.
    expect(await listReads(ctx.database.db, site.id)).toHaveLength(1);
    expect(JSON.stringify(logs)).not.toContain(site.key);
  });

  it("ignora a oferta não pedida e retira a pedida que foi recusada", async () => {
    const site = await quietSite();
    const [sale, rent] = fixtureOffers(site);
    await notify(site, "offers.changed", [SALE]);
    lookup(site, [
      { ...sale, url: "https://outro.example.net/imovel" },
      { ...rent, priceCents: 1 },
    ]);
    expect(await runQueue()).toMatchObject([
      { ok: true, result: "partial", counts: { seen: 1, rejected: 1, removed: 1, updated: 0 } },
    ]);
    const rows = await activeRows(site.id);
    expect(rows.map((r) => r.offerId)).toEqual([RENT, LAND]);
    expect(rows[0]?.priceCents).not.toBe(1);
    expect((await reads(site.id)).at(-1)).toMatchObject({
      result: "partial",
      warnings: [{ kind: "rejected", offerId: SALE, reason: "url_other_domain" }],
    });
  });

  it("o eventId repetido no mesmo site não gera nova busca; em outro site, é outro aviso", async () => {
    const site = await quietSite();
    const eventId = randomUUID();
    expect(await notify(site, "offers.changed", [SALE], eventId)).toBe("queued");
    expect(await notify(site, "offers.changed", [SALE], eventId)).toBe("repeated");
    const requests = lookup(site, fixtureOffers(site).slice(0, 1));
    expect(await runQueue()).toHaveLength(1);
    expect(requests).toHaveLength(1);

    // Também depois de atendido: só soma a repetição.
    expect(await notify(site, "offers.changed", [RENT], eventId.toUpperCase())).toBe("repeated");
    expect(await runQueue()).toEqual([]);
    expect(await notices(site.id)).toMatchObject([
      { result: "done", repeats: 2, offerIds: [SALE] },
    ]);

    const other = await quietSite();
    expect(await notify(other, "offers.changed", [SALE], eventId)).toBe("queued");
  });

  it("junta os ids dos avisos sem repetição, 100 por busca, com o espaçamento", async () => {
    const site = await quietSite();
    const ids = manyIds(150);
    await notify(site, "offers.changed", ids.slice(0, 100));
    await notify(site, "offers.changed", ids.slice(50));
    // Na primeira resposta só o primeiro aviso está completo.
    const first = lookup(site, []);
    const second = lookup(site, [], async () =>
      expect(await noticeResults(site.id)).toEqual(["done", null]),
    );
    expect(await runQueue()).toMatchObject([{ ok: true, counts: { notices: 2, lookups: 2 } }]);
    expect([...first, ...second].map((r) => r.ids)).toEqual([ids.slice(0, 100), ids.slice(100)]);
    expect(sleeps).toEqual([REQUEST_SPACING_MS]);
    expect(await noticeResults(site.id)).toEqual(["done", "done"]);
    expect(await activeIds(site.id)).toHaveLength(3);
  });

  it("com mais de 1.000 ids pendentes, antecipa a passada, que cobre todos os avisos", async () => {
    const site = await quietSite();
    for (let i = 0; i <= MAX_PENDING_OFFER_IDS / 100; i++) {
      await notify(site, "offers.changed", manyIds(100, i * 100));
    }
    const requests = page(site, fixtureOffers(site), null);
    expect(await runQueue()).toMatchObject([{ ok: true, counts: { pages: 1, active: 3 } }]);
    expect(requests).toHaveLength(1);
    expect(new Set(await noticeResults(site.id))).toEqual(new Set(["covered"]));
  });
});

describe("avisos e a passada", () => {
  it("com a passada vencida, ela vem primeiro e cobre os avisos pendentes, sem busca", async () => {
    const site = await quietSite();
    await notify(site, "offers.changed", [SALE]);
    await notify(site, "catalog.reset");
    await notify(site, "advertiser.changed");
    await notify(site, "connection.revoked");
    await makePassDue(site);
    const [, rent, land] = fixtureOffers(site);
    page(site, [rent], "c1");
    // A primeira página já responde o anunciante e o desligamento; o resto espera o fim.
    pageDuring(
      site,
      async () =>
        expect(await noticeResults(site.id)).toEqual([null, null, "done", "not_confirmed"]),
      [land],
      null,
    );
    expect(await runQueue()).toMatchObject([{ ok: true, counts: { pages: 2, removed: 1 } }]);
    expect(await noticeResults(site.id)).toEqual(["covered", "covered", "done", "not_confirmed"]);
    expect((await siteRow(site.id)).status).toBe("approved");
  });

  it("uma oferta trazida pela busca entre duas páginas não é retirada no fim da passada", async () => {
    const site = await quietSite();
    await makePassDue(site);
    const [sale, rent, land] = fixtureOffers(site);
    const fresh = extraOffer(site.origin, 1);
    // O aviso chega com a primeira página em andamento. Nem a oferta nova nem a de aluguel
    // vêm nas páginas.
    pageDuring(
      site,
      () => notify(site, "offers.changed", [fresh.id, RENT, SALE]),
      [sale, land],
      "c1",
    );
    const requests = lookup(site, [fresh, rent]);
    pageDuring(
      site,
      async () => {
        // A busca veio antes da segunda página, e a de venda saiu na hora.
        expect(await noticeResults(site.id)).toEqual(["done"]);
        expect(await activeIds(site.id)).toEqual([fresh.id, RENT, LAND].sort());
      },
      [],
      null,
    );
    expect(await runQueue()).toMatchObject([
      { ok: true, counts: { pages: 2, removed: 0, active: 3 } },
    ]);
    expect(requests).toHaveLength(1);
    // Páginas e buscas dividem o mesmo espaçamento.
    expect(sleeps).toEqual([REQUEST_SPACING_MS, REQUEST_SPACING_MS]);
    expect(await activeIds(site.id)).toEqual([fresh.id, RENT, LAND].sort());
    const history = (await reads(site.id)).slice(1);
    expect(history).toMatchObject([
      { kind: "notices", lookups: 1, offersSeen: 2, offersRemoved: 1 },
      { kind: "full", pages: 2, lookups: null, offersRemoved: 0 },
    ]);
  });

  it("os avisos que chegam no meio sem ofertas a buscar esperam a página ou o fim", async () => {
    const site = await quietSite();
    await makePassDue(site);
    pageDuring(
      site,
      async () => {
        await notify(site, "advertiser.changed");
        await notify(site, "connection.revoked");
        await notify(site, "catalog.reset");
      },
      fixtureOffers(site),
      "c1",
    );
    pageDuring(
      site,
      async () => expect(await noticeResults(site.id)).toEqual([null, null, null]),
      [],
      null,
    );
    // A passada não cobre o catalog.reset que chegou no meio: outra fica para 5 min depois.
    expect(await runQueue()).toMatchObject([
      { ok: true, counts: { pages: 2 } },
      { ok: true, kind: "notices", counts: { notices: 1, pages: 0, lookups: 0 } },
    ]);
    expect(await noticeResults(site.id)).toEqual(["done", "not_confirmed", "done"]);
    const row = await siteRow(site.id);
    expect(row.nextReadAt?.getTime()).toBe((row.lastReadAt?.getTime() ?? 0) + RESET_SPACING_MS);
  });

  it("uma busca que falha entre duas páginas interrompe a passada, sem retirar nada", async () => {
    const site = await quietSite();
    await makePassDue(site);
    const [sale] = fixtureOffers(site);
    pageDuring(site, () => notify(site, "offers.changed", [RENT]), [sale], "c1");
    mockLookup(ctx.agent, site.origin, { status: 503, raw: "fora do ar" });
    const retryAt = () => new Date(ctx.clock.now().getTime() + MINUTE);
    expect(await runQueue()).toMatchObject([{ ok: false, code: "http_status", httpStatus: 503 }]);
    expect(await activeIds(site.id)).toEqual([SALE, RENT, LAND]);
    expect(await siteRow(site.id)).toMatchObject({
      consecutiveFailures: 1,
      lastResult: "http_status",
      retryAt: retryAt(),
      nextReadAt: retryAt(),
      leaseUntil: null,
    });
    expect(await notices(site.id)).toMatchObject([{ result: null, attempts: 1 }]);
    expect((await reads(site.id)).slice(1)).toMatchObject([
      { kind: "full", result: "http_status", pages: 1 },
      { kind: "notices", result: "http_status", lookups: 0 },
    ]);

    // A passada seguinte começa do início e cobre o aviso.
    ctx.clock.advance(MINUTE);
    page(site, fixtureOffers(site), null);
    expect(await runQueue()).toMatchObject([{ ok: true }]);
    expect(await noticeResults(site.id)).toEqual(["covered"]);
    expect(await siteRow(site.id)).toMatchObject({ consecutiveFailures: 0, retryAt: null });
  });

  it("com a passada sempre falhando, o aviso que chega na espera é buscado na tentativa seguinte", async () => {
    const site = await quietSite();
    await makePassDue(site);
    const [sale, rent] = fixtureOffers(site);
    const failLater = () => mockFeed(ctx.agent, site.origin, { status: 500, raw: "" });
    page(site, [sale], "c1");
    failLater();
    expect(await runQueue()).toMatchObject([{ ok: false, code: "http_status" }]);

    // A oferta de aluguel sai do site durante a espera, e a segunda página continua falhando.
    await notify(site, "offers.changed", [RENT]);
    ctx.clock.advance(MINUTE);
    page(site, [sale], "c1");
    const requests = lookup(site, []);
    failLater();
    expect(await runQueue()).toMatchObject([{ ok: false, code: "http_status" }]);
    expect(requests).toMatchObject([{ ids: [RENT] }]);
    expect(await noticeResults(site.id)).toEqual(["done"]);
    expect(await activeIds(site.id)).toEqual([SALE, LAND]);

    // Um aviso cuja busca já falhou não é buscado de novo: fica para o fim da passada.
    await notify(site, "offers.changed", [LAND]);
    ctx.clock.advance(2 * MINUTE);
    page(site, [sale], "c1");
    mockLookup(ctx.agent, site.origin, { status: 503, raw: "" });
    expect(await runQueue()).toMatchObject([{ ok: false, httpStatus: 503 }]);
    ctx.clock.advance(4 * MINUTE);
    page(site, [sale], "c1");
    page(site, [rent], null);
    expect(await runQueue()).toMatchObject([{ ok: true, counts: { pages: 2, removed: 1 } }]);
    expect(await noticeResults(site.id)).toEqual(["done", "covered"]);
    expect(await activeIds(site.id)).toEqual([SALE, RENT]);
  });

  it("um invalid_cursor no meio passa a cobrir também os avisos que chegaram até ali", async () => {
    const site = await quietSite();
    await makePassDue(site);
    page(site, [], "c1");
    ctx.agent
      .get(site.origin)
      .intercept({ path: anyFeedPage, method: "GET" })
      .reply(async () => {
        await notify(site, "offers.changed", [SALE]);
        return { statusCode: 400, data: JSON.stringify({ error: "invalid_cursor" }) };
      });
    page(site, fixtureOffers(site), null);
    expect(await runQueue()).toMatchObject([{ ok: true, counts: { active: 3 } }]);
    expect(await noticeResults(site.id)).toEqual(["covered"]);
  });
});

describe("busca que falha", () => {
  const failures: [
    string,
    Parameters<typeof mockLookup>[2],
    { code: string; httpStatus?: number },
    number,
    Partial<FeedReadDependencies>?,
  ][] = [
    ["5xx", { status: 503, raw: "" }, { code: "http_status", httpStatus: 503 }, MINUTE],
    [
      "429 com Retry-After",
      { status: 429, raw: "", headers: { "retry-after": "300" } },
      { code: "http_status", httpStatus: 429 },
      5 * MINUTE,
    ],
    [
      "prazo vencido",
      { during: () => new Promise((resolve) => setTimeout(resolve, 400)) },
      { code: "timeout" },
      MINUTE,
      { limits: { ...LIMITS, timeoutMs: 100 } },
    ],
    ["corpo que não é JSON", { raw: "<html>" }, { code: "invalid_json" }, MINUTE],
    ["envelope fora do contrato", { body: {} }, { code: "invalid_envelope" }, MINUTE],
    [
      "400 invalid_request",
      { status: 400, body: { error: "invalid_request" } },
      { code: "invalid_request", httpStatus: 400 },
      MINUTE,
    ],
    [
      "400 com um erro sem sentido na busca",
      { status: 400, body: { error: "invalid_cursor" } },
      { code: "http_status", httpStatus: 400 },
      MINUTE,
    ],
  ];

  it.each(failures)(
    "%s: não retira nada, adia o site e tenta de novo",
    async (_name, reply, expected, wait, overrides) => {
      const site = await quietSite();
      const before = await siteRow(site.id);
      await notify(site, "offers.changed", [SALE, RENT]);
      mockLookup(ctx.agent, site.origin, reply);
      const retryAt = new Date(ctx.clock.now().getTime() + wait);
      expect(await runQueue(overrides)).toEqual([{ ok: false, ...expected, nextReadAt: retryAt }]);

      expect(await activeIds(site.id)).toEqual([SALE, RENT, LAND]);
      expect(await notices(site.id)).toMatchObject([{ result: null, attempts: 1 }]);
      // A falha do aviso não aparece como problema do site: isso é da passada.
      expect(await siteRow(site.id)).toMatchObject({
        retryAt,
        leaseUntil: null,
        nextReadAt: before.nextReadAt,
        consecutiveFailures: 0,
        lastResult: "ok",
        lastError: null,
      });
      expect((await reads(site.id)).at(-1)).toMatchObject({
        kind: "notices",
        result: expected.code,
        httpStatus: expected.httpStatus ?? null,
        offersSeen: null,
      });

      // Antes da hora, nem os avisos nem uma passada vencida saem da fila.
      await notify(site, "offers.changed", [LAND]);
      await makePassDue(site);
      ctx.clock.advance(wait - 1000);
      expect(await runQueue()).toEqual([]);
      await ctx.database.db
        .update(siteConnections)
        .set({ nextReadAt: before.nextReadAt })
        .where(eq(siteConnections.id, site.id));

      ctx.clock.advance(1000);
      const requests = lookup(site, fixtureOffers(site));
      expect(await runQueue()).toMatchObject([{ ok: true, counts: { notices: 2, unchanged: 3 } }]);
      expect(requests[0]?.ids).toEqual([SALE, RENT, LAND]);
      expect(await noticeResults(site.id)).toEqual(["done", "done"]);
      expect((await siteRow(site.id)).retryAt).toBeNull();
    },
  );

  it("espera 1, 2, 4 e 8 minutos; na quinta falha, desiste e antecipa a passada", async () => {
    const site = await quietSite();
    await notify(site, "offers.changed", [SALE]);
    const waits: number[] = [];
    for (let attempt = 1; attempt <= MAX_NOTICE_ATTEMPTS; attempt++) {
      mockLookup(ctx.agent, site.origin, { status: 500, raw: "" });
      expect(await runQueue()).toHaveLength(1);
      const { retryAt } = await siteRow(site.id);
      waits.push(((retryAt?.getTime() ?? 0) - ctx.clock.now().getTime()) / MINUTE);
      if (attempt < MAX_NOTICE_ATTEMPTS) {
        expect(await notices(site.id)).toMatchObject([{ result: null, attempts: attempt }]);
        ctx.clock.current = retryAt as Date;
      }
    }
    expect(waits).toEqual([1, 2, 4, 8, 16]);
    expect(await notices(site.id)).toMatchObject([{ result: "gave_up", attempts: 5 }]);
    const row = await siteRow(site.id);
    expect(row.nextReadAt).toEqual(ctx.clock.now());
    expect(await activeIds(site.id)).toEqual([SALE, RENT, LAND]);

    // A passada antecipada cobre o que faltou, e a falha dela é a que aparece.
    ctx.clock.current = row.retryAt as Date;
    mockFeed(ctx.agent, site.origin, { status: 500, raw: "" });
    await runQueue();
    expect(await siteRow(site.id)).toMatchObject({
      consecutiveFailures: 1,
      lastResult: "http_status",
    });
    ctx.clock.advance(MINUTE);
    page(site, fixtureOffers(site).slice(1), null);
    expect(await runQueue()).toMatchObject([{ ok: true, counts: { removed: 1 } }]);
  });

  it("a segunda busca falha: a primeira fica gravada, e só o aviso incompleto volta", async () => {
    const site = await quietSite();
    await notify(site, "offers.changed", [SALE, ...manyIds(99)]);
    await notify(site, "offers.changed", [RENT]);
    lookup(site, []);
    mockLookup(ctx.agent, site.origin, { status: 500, raw: "" });
    expect(await runQueue()).toMatchObject([{ ok: false, code: "http_status" }]);
    expect(await activeIds(site.id)).toEqual([RENT, LAND]);
    expect(await notices(site.id)).toMatchObject([
      { result: "done", attempts: 0 },
      { result: null, attempts: 1 },
    ]);
    expect((await reads(site.id)).at(-1)).toMatchObject({ lookups: 1, offersRemoved: 1 });
  });

  it("a chave que não decifra é falha do aviso", async () => {
    const site = await quietSite();
    await notify(site, "advertiser.changed");
    const [row] = await ctx.database.db
      .update(siteConnections)
      .set({ keyCiphertext: "v1:k9:AAAA:AAAA:AAAA" })
      .where(eq(siteConnections.id, site.id))
      .returning({ id: siteConnections.id });
    expect(row).toBeDefined();
    expect(await runQueue()).toMatchObject([{ ok: false, code: "undecryptable" }]);
    expect(await notices(site.id)).toMatchObject([{ result: null, attempts: 1 }]);
  });

  it("Ler agora limpa a espera, e o painel mostra a hora da espera", async () => {
    const site = await quietSite();
    await notify(site, "offers.changed", [SALE]);
    mockLookup(ctx.agent, site.origin, { status: 500, raw: "" });
    await runQueue();
    const { db } = ctx.database;
    expect((await getSite(db, site.id))?.retryAt).not.toBeNull();
    await requestReadNow(db, { kind: "cli" }, site.id, ctx.clock.now());
    expect((await siteRow(site.id)).retryAt).toBeNull();
    page(site, fixtureOffers(site), null);
    expect(await runQueue()).toMatchObject([{ ok: true, counts: { pages: 1 } }]);
    expect(await noticeResults(site.id)).toEqual(["covered"]);
  });
});

describe("advertiser.changed", () => {
  it("pede uma página com limit=1 e atualiza só o anunciante", async () => {
    const site = await quietSite();
    await notify(site, "advertiser.changed");
    await notify(site, "advertiser.changed");
    const [sale] = fixtureOffers(site);
    const body = feedPage(site.origin, [{ ...sale, priceCents: 1 }], "c1");
    body.advertiser = { ...body.advertiser, name: "Imobiliária Exemplo Nova" };
    const requests = mockFeed(ctx.agent, site.origin, { body });
    expect(await runQueue()).toMatchObject([
      { ok: true, kind: "notices", counts: { notices: 2, pages: 1, lookups: 0, seen: 0 } },
    ]);
    expect(requests).toMatchObject([{ limit: "1", cursor: null }]);
    expect((await siteRow(site.id)).advertiser).toMatchObject({ name: "Imobiliária Exemplo Nova" });
    const rows = await activeRows(site.id);
    expect(rows).toHaveLength(3);
    expect(rows[0]?.priceCents).not.toBe(1);
    expect(await noticeResults(site.id)).toEqual(["done", "done"]);
  });

  it("uma busca por ids também traz o anunciante, sem outro pedido", async () => {
    const site = await quietSite();
    await notify(site, "advertiser.changed");
    await notify(site, "offers.changed", [SALE]);
    const body = feedLookup(site.origin, fixtureOffers(site).slice(0, 1));
    body.advertiser = { ...(body.advertiser as object), name: "Imobiliária Exemplo Nova" };
    mockLookup(ctx.agent, site.origin, { body });
    expect(await runQueue()).toMatchObject([{ ok: true, counts: { pages: 0, lookups: 1 } }]);
    expect((await siteRow(site.id)).advertiser).toMatchObject({ name: "Imobiliária Exemplo Nova" });
    expect(await noticeResults(site.id)).toEqual(["done", "done"]);
  });

  it("uma página inválida é falha, e o aviso continua pendente", async () => {
    const site = await quietSite();
    await notify(site, "advertiser.changed");
    mockFeed(ctx.agent, site.origin, { status: 200, raw: "{}" });
    expect(await runQueue()).toMatchObject([{ ok: false, code: "invalid_envelope" }]);
    expect(await notices(site.id)).toMatchObject([{ result: null, attempts: 1 }]);
  });
});

describe("catalog.reset", () => {
  it("antecipa a passada para já quando a última tem mais de 5 minutos", async () => {
    const site = await quietSite();
    await notify(site, "catalog.reset");
    await notify(site, "offers.changed", [SALE]);
    const requests = page(site, fixtureOffers(site).slice(0, 2), null);
    expect(await runQueue()).toMatchObject([{ ok: true, counts: { pages: 1, removed: 1 } }]);
    expect(requests).toMatchObject([{ limit: "200" }]);
    expect(await noticeResults(site.id)).toEqual(["done", "covered"]);
  });

  it("logo depois de uma passada, espera completar 5 minutos, e os outros avisos seguem", async () => {
    const site = await quietSite();
    ctx.clock.advance(-8 * MINUTE);
    const { lastReadAt } = await siteRow(site.id);
    const next = new Date((lastReadAt?.getTime() ?? 0) + RESET_SPACING_MS);
    await notify(site, "catalog.reset");
    await notify(site, "catalog.reset");
    await notify(site, "offers.changed", [SALE]);
    lookup(site, fixtureOffers(site).slice(0, 1));
    expect(await runQueue()).toMatchObject([{ ok: true, kind: "notices", counts: { lookups: 1 } }]);
    expect(await noticeResults(site.id)).toEqual(["done", "done", "done"]);
    expect((await siteRow(site.id)).nextReadAt).toEqual(next);
    expect(await runQueue()).toEqual([]);

    ctx.clock.current = next;
    page(site, fixtureOffers(site), null);
    expect(await runQueue()).toMatchObject([{ ok: true, counts: { pages: 1 } }]);
  });
});

describe("connection.revoked", () => {
  it("com o feed respondendo, o aviso é descartado e nada muda", async () => {
    const site = await quietSite();
    await notify(site, "offers.changed", [SALE]);
    await notify(site, "connection.revoked");
    const probe = page(site, [], null);
    const requests = lookup(site, fixtureOffers(site).slice(0, 1), async () =>
      // A conferência da chave vem antes das buscas, mesmo com o aviso mais novo.
      expect(await noticeResults(site.id)).toEqual([null, "not_confirmed"]),
    );
    expect(await runQueue()).toMatchObject([{ ok: true, counts: { pages: 1, lookups: 1 } }]);
    expect(probe).toMatchObject([{ limit: "1" }]);
    expect(requests).toHaveLength(1);
    expect(await siteRow(site.id)).toMatchObject({ status: "approved", offerCount: 3 });
    expect(await noticeResults(site.id)).toEqual(["done", "not_confirmed"]);
  });

  it("só o 401 do feed encerra a conexão, e os outros avisos são descartados", async () => {
    const site = await quietSite();
    await notify(site, "offers.changed", [SALE]);
    await notify(site, "connection.revoked");
    mockFeed(ctx.agent, site.origin, { status: 401, body: { error: "invalid_token" } });
    expect(await runQueue()).toEqual([
      { ok: false, code: "unauthorized", httpStatus: 401, offersRemoved: 3 },
    ]);
    expect(await siteRow(site.id)).toMatchObject({
      status: "ended",
      keyCiphertext: null,
      nextReadAt: null,
      retryAt: null,
      offerCount: 0,
    });
    expect(await activeIds(site.id)).toEqual([]);
    expect(await noticeResults(site.id)).toEqual(["connection_closed", "done"]);
    const audit = (await listAudit(ctx.database.db, { action: "site.ended_by_feed" })).rows;
    expect(audit).toHaveLength(1);
    expect((await reads(site.id)).at(-1)).toMatchObject({
      kind: "notices",
      result: "unauthorized",
      offersRemoved: 3,
    });
  });

  it("uma falha que não é 401 não encerra: o aviso espera e tenta de novo", async () => {
    const site = await quietSite();
    await notify(site, "connection.revoked");
    mockFeed(ctx.agent, site.origin, { status: 403, raw: "" });
    expect(await runQueue()).toMatchObject([{ ok: false, httpStatus: 403 }]);
    expect(await siteRow(site.id)).toMatchObject({ status: "approved", offerCount: 3 });
    expect(await notices(site.id)).toMatchObject([{ result: null, attempts: 1 }]);
  });

  it("um 401 numa busca entre duas páginas também encerra", async () => {
    const site = await quietSite();
    await makePassDue(site);
    pageDuring(site, () => notify(site, "offers.changed", [SALE]), fixtureOffers(site), "c1");
    mockLookup(ctx.agent, site.origin, { status: 401, raw: "" });
    expect(await runQueue()).toMatchObject([{ ok: false, code: "unauthorized", offersRemoved: 3 }]);
    expect(await noticeResults(site.id)).toEqual(["connection_closed"]);
    expect((await reads(site.id)).slice(1)).toMatchObject([
      { kind: "full", result: "unauthorized", offersRemoved: 3 },
      { kind: "notices", result: "unauthorized", offersRemoved: null },
    ]);
  });
});

describe("conexão fechada ou reconectada", () => {
  const reconnect = (site: TestSite) =>
    saveConnection(
      ctx.database.db,
      ctx.keyring,
      "auto",
      {
        origin: site.origin,
        metadata: {
          issuer: site.origin,
          authorization_endpoint: `${site.origin}/oauth/authorize`,
          token_endpoint: `${site.origin}/oauth/token`,
          revocation_endpoint: `${site.origin}/oauth/revoke`,
          feed_endpoint: `${site.origin}/api/marketplace/v2/offers`,
        },
        key: `${site.key}-nova`,
        connectionToken: `${site.connectionToken}-novo`,
        termsVersion: "2026-12-10",
        termsAcceptedAt: ctx.clock.now(),
      },
      ctx.clock.now(),
    );
  const end = (site: TestSite) =>
    changeStatus(ctx.database.db, { kind: "cli" }, site.id, "end", undefined, ctx.clock.now());

  it("os pendentes são descartados na hora; numa conexão fechada, o aviso já entra descartado", async () => {
    const site = await quietSite();
    await notify(site, "offers.changed", [SALE]);
    await reconnect(site);
    expect(await noticeResults(site.id)).toEqual(["reconnected"]);
    await notify(site, "offers.changed", [RENT]);
    await end(site);
    expect(await notify(site, "offers.changed", [LAND])).toBe("discarded");
    expect(await noticeResults(site.id)).toEqual([
      "reconnected",
      "connection_closed",
      "connection_closed",
    ]);
    expect(await runQueue()).toEqual([]);
  });

  it.each([
    ["encerrada", "closed", "connection_closed", end],
    ["reconectada", "reconnected", "reconnected", reconnect],
  ] as const)(
    "%s no meio da busca: a resposta não é gravada e o aviso é descartado",
    async (_name, reason, result, change) => {
      const site = await quietSite();
      await notify(site, "offers.changed", [SALE, RENT]);
      lookup(site, [], () => change(site));
      // Direto, sem a fila: depois da reconexão, ela já puxaria a passada agendada.
      const [claim] = await claimDueSites(deps(), 1);
      if (!claim) throw new Error("site não reivindicado");
      expect(await serveClaimed(deps(), claim)).toEqual({ ok: false, code: "discarded", reason });
      expect(await noticeResults(site.id)).toEqual([result]);
      // Encerrar retira tudo por conta própria; a reconexão mantém as três.
      expect(await activeIds(site.id)).toHaveLength(reason === "closed" ? 0 : 3);
      expect((await siteRow(site.id)).leaseUntil).toBeNull();
      expect((await reads(site.id)).at(-1)).toMatchObject({ kind: "notices", result: "discarded" });
    },
  );

  it("um aviso gravado com a chave anterior é descartado sem pedido ao feed", async () => {
    const site = await quietSite();
    const { id, status, keyVersion } = await siteRow(site.id);
    // A rota leu a conexão antes da reconexão e gravou o aviso depois.
    await reconnect(site);
    page(site, fixtureOffers(site), null);
    expect(await runQueue()).toHaveLength(1);
    const notice = { eventId: randomUUID(), type: "offers.changed", offerIds: [SALE] } as const;
    const stale = { id, status, keyVersion };
    const now = ctx.clock.now();
    await enqueueNotice(ctx.database.db, stale, { ...notice, occurredAt: now }, now);
    const before = (await reads(site.id)).length;
    expect(await runQueue()).toMatchObject([{ ok: true, counts: { notices: 0 } }]);
    expect(await noticeResults(site.id)).toEqual(["reconnected"]);
    expect(await reads(site.id)).toHaveLength(before);
    expect((await siteRow(site.id)).leaseUntil).toBeNull();
  });

  it("uma concessão perdida antes de antecipar a passada não muda o site", async () => {
    const site = await quietSite();
    await notify(site, "catalog.reset");
    const [claim] = await claimDueSites(deps(), 1);
    if (!claim) throw new Error("site não reivindicado");
    const stale = { ...claim, leaseUntil: new Date(claim.leaseUntil.getTime() - 1) };
    expect(await serveClaimed(deps(), stale)).toEqual({
      ok: false,
      code: "discarded",
      reason: "lease_lost",
    });
    expect((await siteRow(site.id)).leaseUntil).toEqual(claim.leaseUntil);
    expect(await noticeResults(site.id)).toEqual([null]);
  });
});

describe("fila", () => {
  it("reivindica pelo que venceu ou chegou há mais tempo, passada ou aviso", async () => {
    const [byNotice, byPass, newer, quiet] = [
      await quietSite(),
      await quietSite(),
      await quietSite(),
      await quietSite(),
    ];
    const t = ctx.clock.now().getTime();
    await notify(byNotice, "offers.changed", [SALE]);
    ctx.clock.advance(MINUTE);
    await makePassDue(byPass);
    ctx.clock.advance(MINUTE);
    await notify(newer, "offers.changed", [SALE]);
    const order: [string, boolean][] = [];
    for (let i = 0; i < 4; i++) {
      for (const claim of await claimDueSites(deps(), 1)) order.push([claim.id, claim.passDue]);
    }
    expect(order).toEqual([
      [byNotice.id, false],
      [byPass.id, true],
      [newer.id, false],
    ]);
    expect((await siteRow(quiet.id)).leaseUntil).toBeNull();
    expect(ctx.clock.now().getTime()).toBe(t + 2 * MINUTE);
  });

  it("dois workers ao mesmo tempo: cada aviso gera uma busca só", async () => {
    const sites = [await quietSite(), await quietSite(), await quietSite()];
    const requests = [];
    for (const site of sites) {
      await notify(site, "offers.changed", [SALE]);
      requests.push(lookup(site, fixtureOffers(site).slice(0, 1)));
    }
    const other = createDatabase(databaseUrl, { max: 2 });
    try {
      const workers = [newQueue(), newQueue({ db: other.db })];
      await Promise.all(workers.map((queue) => queue.fill()));
      await Promise.all(workers.map((queue) => queue.idle()));
    } finally {
      for (const queue of queues.splice(0)) await queue.stop();
      await other.close();
    }
    expect(requests.map((list) => list.length)).toEqual([1, 1, 1]);
    for (const site of sites) expect(await noticeResults(site.id)).toEqual(["done"]);
  });

  it("a gravação de uma página não segura a inclusão de um aviso", async () => {
    const site = await quietSite();
    await makePassDue(site);
    const [claim] = await claimDueSites(deps(), 1);
    if (!claim) throw new Error("site não reivindicado");
    const { keyVersion, leaseUntil } = claim;
    await ctx.database.db.transaction(async (tx) => {
      const locked = await lockLeased(tx, { siteId: site.id, keyVersion, leaseUntil });
      expect(locked.loss).toBeNull();
      // Em outra conexão, com a trava desta transação em vigor.
      expect(await notify(site, "offers.changed", [SALE])).toBe("queued");
    });
  });

  it("o encerramento do worker termina a busca em andamento e deixa o resto pendente, sem falha", async () => {
    const site = await quietSite();
    await notify(site, "offers.changed", manyIds(100));
    await notify(site, "offers.changed", [SALE]);
    const queue = newQueue({ sleep: undefined as never });
    let stopped: Promise<void> | undefined;
    lookup(site, [], async () => {
      stopped = queue.stop();
    });
    await queue.fill();
    await queue.idle();
    await stopped;
    expect(results).toEqual([{ ok: false, code: "interrupted" }]);
    expect(await notices(site.id)).toMatchObject([
      { result: "done" },
      { result: null, attempts: 0 },
    ]);
    expect(await siteRow(site.id)).toMatchObject({ leaseUntil: null, retryAt: null });
    expect((await reads(site.id)).at(-1)).toMatchObject({ result: "interrupted", lookups: 1 });
  });
});

describe("limpeza dos avisos", () => {
  const clean = (readLogRetentionDays: number) =>
    runHousekeeping(
      ctx.database.db,
      {
        auditRetentionDays: 365,
        tombstoneRetentionDays: 180,
        readLogRetentionDays,
        siteStaleRetireAfterMs: 30 * DAY,
        workerId: "w-teste",
      },
      ctx.clock.now(),
    );

  it("apaga os atendidos antigos e nunca um pendente", async () => {
    const site = await quietSite();
    const eventId = randomUUID();
    await notify(site, "offers.changed", [SALE], eventId);
    lookup(site, fixtureOffers(site).slice(0, 1));
    await runQueue();
    await notify(site, "offers.changed", [RENT]);

    // No prazo mínimo (1 dia), as primeiras 24 horas ainda descartam o repetido.
    ctx.clock.advance(DAY - MINUTE);
    expect(await clean(1)).toMatchObject({ ran: true, notices: 0 });
    expect(await notify(site, "offers.changed", [SALE], eventId)).toBe("repeated");
    ctx.clock.advance(2 * MINUTE);
    expect(await clean(1)).toMatchObject({ notices: 1 });
    expect(await notices(site.id)).toMatchObject([{ result: null, offerIds: [RENT] }]);
  });

  it("descarta o aviso que sobrou pendente numa conexão fechada", async () => {
    const site = await quietSite();
    const { id, status, keyVersion } = await siteRow(site.id);
    await changeStatus(
      ctx.database.db,
      { kind: "cli" },
      site.id,
      "end",
      undefined,
      ctx.clock.now(),
    );
    // Gravado com o estado lido antes do encerramento.
    const notice = { eventId: randomUUID(), type: "catalog.reset" } as const;
    const now = ctx.clock.now();
    await enqueueNotice(
      ctx.database.db,
      { id, status, keyVersion },
      { ...notice, occurredAt: now },
      now,
    );
    expect(await noticeResults(site.id)).toEqual([null]);
    expect(await clean(30)).toMatchObject({ notices: 0 });
    expect(await noticeResults(site.id)).toEqual(["connection_closed"]);
  });
});
