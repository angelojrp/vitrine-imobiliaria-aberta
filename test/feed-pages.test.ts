import { asc, eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FeedLimits } from "../src/config.js";
import { accounts, auditLog, offers, sessions, siteConnections } from "../src/db/schema.js";
import { checkFeedOffers, parseFeedPage } from "../src/feed/contract.js";
import {
  type FeedReadDependencies,
  MAX_PASS_MS,
  MAX_PASS_PAGES,
  REQUEST_SPACING_MS,
  type ReadResult,
  readSite,
} from "../src/feed/read.js";
import { runHousekeeping } from "../src/housekeeping/index.js";
import { storeOffers } from "../src/offers/store.js";
import { visibleOffers } from "../src/offers/visibility.js";
import { createFeedQueue, type FeedQueue } from "../src/queue/feed-queue.js";
import { LEASE_MARGIN_MS } from "../src/sites/lease.js";
import { changeStatus } from "../src/sites/moderation.js";
import { listReads } from "../src/sites/reads.js";
import { resetTestDatabase } from "./helpers/db.js";
import {
  anyFeedPage,
  extraOffer,
  type FeedRequest,
  type FixtureOffer,
  feedFixture,
  feedPage,
  mockFeed,
} from "./helpers/feed.js";
import { activeAccount } from "./helpers/panel-app.js";
import { markPhotosCopied } from "./helpers/photos.js";
import {
  connectSite,
  type SitesTestContext,
  sitesApp,
  type TestSite,
} from "./helpers/sites-app.js";

/**
 * A passada: leitura completa do feed v2 por páginas, com retirada por marcação
 * (ADR-009, itens 4 a 7).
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
const queues: FeedQueue[] = [];

beforeAll(async () => {
  databaseUrl = await resetTestDatabase();
});

beforeEach(async () => {
  ctx = await sitesApp(databaseUrl);
  logs = [];
  sleeps = [];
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

async function siteRow(id: string) {
  const [row] = await ctx.database.db
    .select()
    .from(siteConnections)
    .where(eq(siteConnections.id, id));
  if (!row) throw new Error("site não encontrado");
  return row;
}

async function offerRows(siteId: string) {
  return ctx.database.db
    .select()
    .from(offers)
    .where(eq(offers.siteId, siteId))
    .orderBy(asc(offers.offerId));
}

/** Ids ativos do site, na ordem. */
async function activeIds(siteId: string): Promise<string[]> {
  return (await offerRows(siteId)).filter((r) => r.status === "active").map((r) => r.offerId);
}

/** Ofertas no ar, com as fotos dadas por copiadas: a cópia tem os próprios testes. */
async function visibleIds(): Promise<string[]> {
  await markPhotosCopied(ctx.database.db);
  const rows = await visibleOffers(ctx.database.db, undefined, { now: ctx.clock.now() });
  return rows.map((row) => row.offerId).sort();
}

function fixtureOffers(site: TestSite): [FixtureOffer, FixtureOffer, FixtureOffer] {
  return feedFixture(site.origin).offers as [FixtureOffer, FixtureOffer, FixtureOffer];
}

/** Responde uma página com estas ofertas. */
function page(site: TestSite, list: FixtureOffer[], nextCursor: string | null): FeedRequest[] {
  return mockFeed(ctx.agent, site.origin, { body: feedPage(site.origin, list, nextCursor) });
}

/** Responde um pedido depois de rodar `during` (o que acontece no meio da passada). */
function pageDuring(
  site: TestSite,
  during: () => Promise<void>,
  reply: { status: number; body: unknown },
) {
  ctx.agent
    .get(site.origin)
    .intercept({ path: anyFeedPage, method: "GET" })
    .reply(async () => {
      await during();
      return { statusCode: reply.status, data: JSON.stringify(reply.body) };
    });
}

/** Grava as três ofertas do fixture com uma passada completa e deixa a próxima vencida. */
async function seed(site: TestSite) {
  page(site, fixtureOffers(site), null);
  expect((await readSite(deps(), site.id)).ok).toBe(true);
  // A fase do site pode adiar a próxima leitura em até uma vez e meia o intervalo.
  ctx.clock.advance(6 * HOUR);
  sleeps = [];
  return siteRow(site.id);
}

describe("passada completa", () => {
  it("segue o cursor até a última página, grava todas e retira só as que não vieram", async () => {
    const site = await connectSite(ctx, { approval: "auto" });
    await seed(site);
    const [sale, , land] = fixtureOffers(site);
    const added = extraOffer(site.origin, 301);
    const requests = [
      page(site, [{ ...sale, priceCents: 70000000 }], "cursor-1"),
      // Uma página pode vir vazia, inclusive no meio.
      page(site, [], "cursor-2"),
    ];
    const last = { ...feedPage(site.origin, [land, added], null) };
    last.advertiser = { ...last.advertiser, name: "Imobiliária Exemplo Nova" };
    // Na última página, a de aluguel ainda está no ar: a ausência nas outras não conta.
    pageDuring(site, async () => expect(await activeIds(site.id)).toContain(RENT), {
      status: 200,
      body: last,
    });

    const result = await readSite(deps(), site.id);
    expect(result).toMatchObject({
      ok: true,
      result: "ok",
      counts: { pages: 3, seen: 3, inserted: 1, updated: 1, unchanged: 1, removed: 1, active: 3 },
    });
    const key = `Bearer ${site.key}`;
    expect(requests.flat()).toEqual([
      { authorization: key, limit: "200", cursor: null },
      { authorization: key, limit: "200", cursor: "cursor-1" },
    ]);
    // O primeiro pedido não espera; os outros começam 1,2 s depois do anterior.
    expect(sleeps).toEqual([REQUEST_SPACING_MS, REQUEST_SPACING_MS]);

    expect(await activeIds(site.id)).toEqual([SALE, LAND, added.id].sort());
    expect(await visibleIds()).toEqual([SALE, LAND, added.id].sort());
    const row = await siteRow(site.id);
    expect(row).toMatchObject({
      offerCount: 3,
      leaseUntil: null,
      lastResult: "ok",
      lastSuccessAt: ctx.clock.now(),
      // Vale o anunciante da página mais recente.
      advertiser: expect.objectContaining({ name: "Imobiliária Exemplo Nova" }),
    });
    const [read] = await listReads(ctx.database.db, site.id);
    expect(read).toMatchObject({
      result: "ok",
      httpStatus: 200,
      pages: 3,
      offersSeen: 3,
      offersUpserted: 2,
      offersRemoved: 1,
      offersRejected: 0,
    });
    // A chave e o cursor não vão para o log.
    expect(JSON.stringify(logs)).not.toContain(site.key);
    expect(JSON.stringify(logs)).not.toContain("cursor-1");
  });

  it("catálogo vazio numa página só retira tudo: foi a última página", async () => {
    const site = await connectSite(ctx);
    await seed(site);
    page(site, [], null);
    expect(await readSite(deps(), site.id)).toMatchObject({
      ok: true,
      counts: { pages: 1, seen: 0, removed: 3, active: 0 },
    });
    expect(await activeIds(site.id)).toEqual([]);
  });

  it("a oferta recusada numa página não é confirmada e sai no fim da passada", async () => {
    const site = await connectSite(ctx);
    await seed(site);
    const [sale, rent, land] = fixtureOffers(site);
    page(site, [sale, { ...rent, url: "https://outro.example.net/imovel" }], "c1");
    page(site, [land], null);
    expect(await readSite(deps(), site.id)).toMatchObject({
      ok: true,
      result: "partial",
      counts: { seen: 3, unchanged: 2, rejected: 1, removed: 1, active: 2 },
      warning: "1 oferta recusada: 1 com url fora do domínio do site.",
    });
    expect(await activeIds(site.id)).toEqual([SALE, LAND]);
    const [read] = await listReads(ctx.database.db, site.id);
    expect(read?.warnings).toEqual([
      { kind: "rejected", offerId: RENT, reason: "url_other_domain" },
    ]);
  });

  it("a oferta confirmada por uma busca durante a passada não é retirada", async () => {
    const site = await connectSite(ctx);
    await seed(site);
    const [sale, rent, land] = fixtureOffers(site);
    const fresh = extraOffer(site.origin, 1);
    page(site, [sale], "c1");
    // Entre as páginas, uma busca por ids traz uma oferta nova (com id anterior ao cursor)
    // e a de aluguel, sem mudança. Nenhuma das duas vem nas páginas.
    pageDuring(
      site,
      async () => {
        const found = parseFeedPage(JSON.stringify(feedPage(site.origin, [fresh, rent], null)));
        const { keyVersion, leaseUntil } = await siteRow(site.id);
        const stored = await storeOffers(ctx.database.db, {
          lease: { siteId: site.id, keyVersion, leaseUntil: leaseUntil as Date },
          version: found.version,
          advertiser: found.advertiser,
          checked: checkFeedOffers(found, {
            siteBaseUrl: site.origin,
            maxOfferBytes: LIMITS.maxOfferBytes,
            now: ctx.clock.now(),
          }),
          now: ctx.clock.now(),
          maxPhotosPerOffer: 20,
        });
        expect(stored).toMatchObject({ stored: true, inserted: 1, unchanged: 1 });
      },
      { status: 200, body: feedPage(site.origin, [land], null) },
    );
    expect(await readSite(deps(), site.id)).toMatchObject({
      ok: true,
      counts: { removed: 0, active: 4 },
    });
    expect(await activeIds(site.id)).toEqual([fresh.id, SALE, RENT, LAND].sort());
  });

  it("a retirada não depende do relógio: ele volta entre duas passadas e no meio de uma", async () => {
    const site = await connectSite(ctx);
    await seed(site);
    const [sale, rent] = fixtureOffers(site);
    // O relógio volta para antes da passada anterior: o que saiu do feed ainda é retirado.
    ctx.clock.advance(-7 * HOUR);
    page(site, [sale, rent], null);
    expect(await readSite(deps(), site.id)).toMatchObject({ ok: true, counts: { removed: 1 } });
    expect(await activeIds(site.id)).toEqual([SALE, RENT]);

    // Volta de novo entre duas páginas: o que acabou de chegar não é retirado.
    page(site, [sale], "c1");
    page(site, [rent], null);
    const back = deps({ sleep: async () => ctx.clock.advance(-HOUR) });
    expect(await readSite(back, site.id)).toMatchObject({ ok: true, counts: { removed: 0 } });
    expect(await activeIds(site.id)).toEqual([SALE, RENT]);
  });

  it("num site novo, nada aparece antes do fim da primeira passada", async () => {
    const site = await connectSite(ctx, { approval: "auto" });
    const operator = await activeAccount(ctx, "oper1", "operator");
    const [sale, rent] = fixtureOffers(site);
    const during = async () => {
      expect(await activeIds(site.id)).toEqual([SALE]);
      expect(await visibleIds()).toEqual([]);
      const detail = await operator.browser.get(`/painel/sites/${site.id}`);
      expect(detail.body).toContain("aparecem quando a primeira leitura completa terminar");
      expect(detail.body).not.toContain("sem leitura com sucesso há muito tempo");
    };
    page(site, [sale], "c1");
    pageDuring(site, during, { status: 200, body: feedPage(site.origin, [rent], null) });
    expect((await readSite(deps(), site.id)).ok).toBe(true);
    expect(await visibleIds()).toEqual([SALE, RENT]);
    const detail = await operator.browser.get(`/painel/sites/${site.id}`);
    expect(detail.body).toContain("2 páginas: 2 no feed, 2 gravadas, 0 retiradas, 0 recusadas");
  });
});

describe("passada interrompida", () => {
  const interruptions: [
    string,
    (site: TestSite) => void,
    { code: string; httpStatus?: number },
    Partial<FeedReadDependencies>?,
  ][] = [
    [
      "5xx",
      (site) => void mockFeed(ctx.agent, site.origin, { status: 503, raw: "fora do ar" }),
      { code: "http_status", httpStatus: 503 },
    ],
    [
      "404",
      (site) => void mockFeed(ctx.agent, site.origin, { status: 404, raw: "" }),
      { code: "http_status", httpStatus: 404 },
    ],
    [
      "rede",
      (site) =>
        void ctx.agent
          .get(site.origin)
          .intercept({ path: anyFeedPage, method: "GET" })
          .replyWithError(new Error("conexão recusada")),
      { code: "network" },
    ],
    [
      "prazo",
      (site) =>
        void ctx.agent
          .get(site.origin)
          .intercept({ path: anyFeedPage, method: "GET" })
          .reply(200, "{}")
          .delay(500),
      { code: "timeout" },
      { limits: { ...LIMITS, timeoutMs: 100 } },
    ],
    [
      "página que não é JSON",
      (site) => void mockFeed(ctx.agent, site.origin, { status: 200, raw: "<html>" }),
      { code: "invalid_json" },
    ],
    [
      "página sem nextCursor",
      (site) => {
        const { nextCursor: _n, ...body } = feedPage(site.origin, [], null);
        mockFeed(ctx.agent, site.origin, { body });
      },
      { code: "invalid_envelope" },
    ],
    [
      "400 invalid_request",
      (site) =>
        void mockFeed(ctx.agent, site.origin, { status: 400, body: { error: "invalid_request" } }),
      { code: "invalid_request", httpStatus: 400 },
    ],
    [
      "400 sem um erro conhecido",
      (site) => void mockFeed(ctx.agent, site.origin, { status: 400, raw: "" }),
      { code: "http_status", httpStatus: 400 },
    ],
    ["cursor repetido", (site) => void page(site, [], "c1"), { code: "repeated_cursor" }],
  ];

  it.each(interruptions)(
    "%s no meio: nada é retirado, o que veio fica e a próxima recomeça",
    async (_name, interrupt, expected, overrides) => {
      const site = await connectSite(ctx, { approval: "auto" });
      const before = await seed(site);
      const [sale] = fixtureOffers(site);
      const added = extraOffer(site.origin, 301);
      page(site, [{ ...sale, priceCents: 70000000 }, added], "c1");
      interrupt(site);
      const result = await readSite(deps(overrides), site.id);
      expect(result).toMatchObject({ ok: false, ...expected });

      expect(await activeIds(site.id)).toEqual([SALE, RENT, LAND, added.id].sort());
      expect((await offerRows(site.id))[0]?.priceCents).toBe(70000000);
      const row = await siteRow(site.id);
      // Só a passada completa conta como sucesso do site.
      expect(row).toMatchObject({
        status: "approved",
        lastSuccessAt: before.lastSuccessAt,
        lastResult: expected.code,
        consecutiveFailures: 1,
        leaseUntil: null,
        offerCount: 4,
        nextReadAt: new Date(ctx.clock.now().getTime() + MINUTE),
      });
      const [read] = await listReads(ctx.database.db, site.id);
      expect(read).toMatchObject({ result: expected.code, offersUpserted: 2, offersRemoved: 0 });
      expect(read?.pages).toBe(expected.code === "repeated_cursor" ? 2 : 1);

      // A próxima começa do início, sem cursor, e aí retira o que saiu.
      ctx.clock.advance(MINUTE);
      const [request] = [page(site, [sale, added], null)];
      expect(await readSite(deps(), site.id)).toMatchObject({ ok: true, counts: { removed: 2 } });
      expect(request?.[0]?.cursor).toBeNull();
      expect(await siteRow(site.id)).toMatchObject({ consecutiveFailures: 0, lastError: null });
    },
  );

  it("404 diz que o site precisa ser atualizado e conectado de novo", async () => {
    const site = await connectSite(ctx);
    mockFeed(ctx.agent, site.origin, { status: 404, raw: "" });
    await readSite(deps(), site.id);
    expect((await siteRow(site.id)).lastError).toBe(
      "o feed respondeu HTTP 404: o endereço gravado não existe mais. O corretor precisa atualizar o site para a Imobiliária Aberta 0.11.0 ou superior, se for o caso, e conectá-lo de novo",
    );
    // Sem nenhuma página lida, as contagens ficam nulas: não é um catálogo vazio.
    const [read] = await listReads(ctx.database.db, site.id);
    expect(read).toMatchObject({ pages: 0, offersSeen: null, offersRemoved: null });
  });

  it("429 no meio respeita o Retry-After e não retira nada", async () => {
    const site = await connectSite(ctx);
    await seed(site);
    page(site, [], "c1");
    ctx.agent
      .get(site.origin)
      .intercept({ path: anyFeedPage, method: "GET" })
      .reply(429, "", { headers: { "retry-after": "300" } });
    expect(await readSite(deps(), site.id)).toMatchObject({ ok: false, httpStatus: 429 });
    expect((await siteRow(site.id)).nextReadAt?.getTime()).toBe(
      ctx.clock.now().getTime() + 5 * MINUTE,
    );
    expect(await activeIds(site.id)).toHaveLength(3);
  });

  it("401 no meio encerra a conexão e retira tudo, inclusive o que acabou de chegar", async () => {
    const site = await connectSite(ctx, { approval: "auto" });
    await seed(site);
    page(site, [extraOffer(site.origin, 301)], "c1");
    mockFeed(ctx.agent, site.origin, { status: 401, body: { error: "invalid_token" } });
    expect(await readSite(deps(), site.id)).toEqual({
      ok: false,
      code: "unauthorized",
      httpStatus: 401,
      offersRemoved: 4,
    });
    expect(await siteRow(site.id)).toMatchObject({ status: "ended", keyCiphertext: null });
    expect(await activeIds(site.id)).toEqual([]);
    const [read] = await listReads(ctx.database.db, site.id);
    expect(read).toMatchObject({ result: "unauthorized", pages: 1, offersRemoved: 4 });
  });
});

describe("invalid_cursor", () => {
  const invalidCursor = (site: TestSite) =>
    mockFeed(ctx.agent, site.origin, { status: 400, body: { error: "invalid_cursor" } });

  it("recomeça na hora, com novo início: o que sumiu entre as duas tentativas é retirado", async () => {
    const site = await connectSite(ctx);
    await seed(site);
    const [sale, rent, land] = fixtureOffers(site);
    // O relógio parado é o pior caso: o novo início cai no mesmo instante das confirmações.
    const frozen = deps({ sleep: async (ms) => void sleeps.push(ms) });
    const requests = [
      page(site, [sale, rent], "c1"),
      invalidCursor(site),
      // Do início de novo. O mesmo cursor pode voltar: é outra sequência de páginas.
      page(site, [sale], "c1"),
      page(site, [land], null),
    ];
    expect(await readSite(frozen, site.id)).toMatchObject({
      ok: true,
      counts: { pages: 3, seen: 2, unchanged: 2, removed: 1, active: 2 },
    });
    expect(requests.flat().map((r) => r.cursor)).toEqual([null, "c1", null, "c1"]);
    // O recomeço também respeita o espaçamento.
    expect(sleeps).toEqual([REQUEST_SPACING_MS, REQUEST_SPACING_MS, REQUEST_SPACING_MS]);
    expect(await activeIds(site.id)).toEqual([SALE, LAND]);
    expect(await siteRow(site.id)).toMatchObject({ consecutiveFailures: 0, lastResult: "ok" });
    expect(await listReads(ctx.database.db, site.id)).toHaveLength(2);
  });

  it("na segunda vez é falha da leitura, sem retirar nada", async () => {
    const site = await connectSite(ctx);
    await seed(site);
    const [sale] = fixtureOffers(site);
    page(site, [sale], "c1");
    invalidCursor(site);
    page(site, [sale], "c1");
    invalidCursor(site);
    expect(await readSite(deps(), site.id)).toMatchObject({
      ok: false,
      code: "invalid_cursor",
      httpStatus: 400,
    });
    expect(await activeIds(site.id)).toEqual([SALE, RENT, LAND]);
    expect(await siteRow(site.id)).toMatchObject({
      consecutiveFailures: 1,
      lastResult: "invalid_cursor",
    });
  });
});

describe("limites da passada", () => {
  /** Um feed que não termina: cada página aponta para outra. */
  function endless(site: TestSite, requests: { count: number }) {
    ctx.agent
      .get(site.origin)
      .intercept({ path: anyFeedPage, method: "GET" })
      .reply(() => {
        requests.count += 1;
        return {
          statusCode: 200,
          data: JSON.stringify(feedPage(site.origin, [], `cursor-${requests.count}`)),
        };
      })
      .persist();
  }

  it("para em 100 páginas, sem retirar nada", async () => {
    const site = await connectSite(ctx);
    await seed(site);
    const requests = { count: 0 };
    endless(site, requests);
    expect(await readSite(deps(), site.id)).toMatchObject({ ok: false, code: "too_many_pages" });
    expect(requests.count).toBe(MAX_PASS_PAGES);
    expect(await activeIds(site.id)).toHaveLength(3);
    expect((await siteRow(site.id)).lastError).toBe(
      "a leitura passou do limite de 100 páginas sem chegar ao fim",
    );
  });

  it("para em 10 minutos, sem retirar nada", async () => {
    const site = await connectSite(ctx);
    await seed(site);
    const requests = { count: 0 };
    endless(site, requests);
    const slow = deps({ sleep: async () => ctx.clock.advance(MAX_PASS_MS / 4) });
    expect(await readSite(slow, site.id)).toMatchObject({ ok: false, code: "pass_timeout" });
    expect(requests.count).toBe(4);
    expect(await activeIds(site.id)).toHaveLength(3);
  });
});

describe("concessão da passada", () => {
  it("é renovada antes de cada pedido, e um catálogo grande passa do prazo inicial", async () => {
    const site = await connectSite(ctx);
    const leases: number[] = [];
    const lease = async () => {
      const until = (await siteRow(site.id)).leaseUntil?.getTime() ?? 0;
      leases.push(until - ctx.clock.now().getTime());
    };
    const [sale, rent, land] = fixtureOffers(site);
    const reply = (list: FixtureOffer[], next: string | null) => ({
      status: 200,
      body: feedPage(site.origin, list, next),
    });
    pageDuring(site, lease, reply([sale], "c1"));
    pageDuring(site, lease, reply([rent], "c2"));
    pageDuring(site, lease, reply([land], null));
    // Cada espera consome quase a concessão inteira.
    const slow = deps({ sleep: async () => ctx.clock.advance(LEASE_MARGIN_MS) });
    expect((await readSite(slow, site.id)).ok).toBe(true);
    const full = LIMITS.timeoutMs + LEASE_MARGIN_MS;
    expect(leases).toEqual([full, full, full]);
    expect((await siteRow(site.id)).leaseUntil).toBeNull();
  });

  const losses: [string, string, (site: TestSite) => Promise<unknown>][] = [
    [
      "outra leitura assumiu o site",
      "lease_lost",
      (site) =>
        ctx.database.db
          .update(siteConnections)
          .set({ leaseUntil: new Date("2027-01-01T00:00:00Z") })
          .where(eq(siteConnections.id, site.id)),
    ],
    [
      "o site foi reconectado",
      "reconnected",
      (site) =>
        ctx.database.db
          .update(siteConnections)
          .set({ keyVersion: 2 })
          .where(eq(siteConnections.id, site.id)),
    ],
    [
      "a conexão foi encerrada",
      "closed",
      (site) =>
        changeStatus(ctx.database.db, { kind: "cli" }, site.id, "end", undefined, ctx.clock.now()),
    ],
    [
      "o site foi removido",
      "not_found",
      (site) => ctx.database.db.delete(siteConnections).where(eq(siteConnections.id, site.id)),
    ],
  ];

  it.each(losses)(
    "entre duas páginas, %s: a passada para sem outro pedido",
    async (_name, reason, change) => {
      const site = await connectSite(ctx);
      await seed(site);
      const [sale] = fixtureOffers(site);
      page(site, [sale], "c1");
      // Sem outra resposta simulada: um segundo pedido seria erro de rede, não descarte.
      const changed = deps({ sleep: async () => void (await change(site)) });
      expect(await readSite(changed, site.id)).toEqual({ ok: false, code: "discarded", reason });
      if (reason === "not_found") return;
      const row = await siteRow(site.id);
      expect(row.consecutiveFailures).toBe(0);
      // A concessão da outra leitura fica; a desta é liberada.
      expect(row.leaseUntil).toEqual(
        reason === "lease_lost" ? new Date("2027-01-01T00:00:00Z") : null,
      );
      expect(await activeIds(site.id)).toHaveLength(reason === "closed" ? 0 : 3);
      const [read] = await listReads(ctx.database.db, site.id);
      expect(read).toMatchObject({ result: "discarded", pages: 1 });
    },
  );

  it("a limpeza não retira as ofertas de um site no meio de uma passada", async () => {
    const site = await connectSite(ctx);
    await seed(site);
    await ctx.database.db
      .update(siteConnections)
      .set({ lastSuccessAt: new Date(ctx.clock.now().getTime() - 31 * DAY) })
      .where(eq(siteConnections.id, site.id));
    const clean = () =>
      runHousekeeping(
        ctx.database.db,
        {
          auditRetentionDays: 365,
          tombstoneRetentionDays: 180,
          readLogRetentionDays: 30,
          siteStaleRetireAfterMs: 30 * DAY,
          workerId: "w-teste",
        },
        ctx.clock.now(),
      );
    const [sale, rent, land] = fixtureOffers(site);
    page(site, [sale, rent], "c1");
    page(site, [land], null);
    const cleaning = deps({
      sleep: async () => expect((await clean()).staleSites).toBe(0),
    });
    expect(await readSite(cleaning, site.id)).toMatchObject({ ok: true, counts: { active: 3 } });
    expect(await activeIds(site.id)).toEqual([SALE, RENT, LAND]);
  });
});

describe("site sem nenhuma passada completa", () => {
  it("a limpeza retira as ofertas das páginas gravadas, contando o prazo da conexão", async () => {
    const site = await connectSite(ctx);
    const [sale, rent] = fixtureOffers(site);
    page(site, [sale, rent], "c1");
    mockFeed(ctx.agent, site.origin, { status: 500, raw: "" });
    expect(await readSite(deps(), site.id)).toMatchObject({ ok: false, code: "http_status" });
    expect(await activeIds(site.id)).toEqual([SALE, RENT]);
    const cleanAfter = (days: number) =>
      runHousekeeping(
        ctx.database.db,
        {
          auditRetentionDays: 365,
          tombstoneRetentionDays: 180,
          readLogRetentionDays: 30,
          siteStaleRetireAfterMs: 30 * DAY,
          workerId: "w-teste",
        },
        new Date(ctx.clock.now().getTime() + days * DAY),
      );
    expect(await cleanAfter(29)).toMatchObject({ staleSites: 0 });
    expect(await cleanAfter(31)).toMatchObject({ staleSites: 1, staleOffersRemoved: 2 });
    expect(await activeIds(site.id)).toEqual([]);
  });
});

describe("encerramento do worker", () => {
  it("termina o pedido em andamento, libera o site e deixa a passada vencida, sem falha", async () => {
    const site = await connectSite(ctx);
    const before = await seed(site);
    const results: unknown[] = [];
    const start = () => {
      const queue = createFeedQueue({
        // A espera real entre páginas: o encerramento a interrompe.
        deps: { ...deps(), sleep: undefined as never },
        concurrency: 1,
        log: { info: () => {}, warn: () => {}, error: (obj) => void logs.push(obj) },
        onRead: (_claim, result) => results.push(result),
      });
      queues.push(queue);
      return queue;
    };
    const [sale] = fixtureOffers(site);
    const added = extraOffer(site.origin, 301);
    const queue = start();
    let stopped: Promise<void> | undefined;
    pageDuring(
      site,
      async () => {
        stopped = queue.stop();
      },
      { status: 200, body: feedPage(site.origin, [sale, added], "c1") },
    );
    await queue.fill();
    await queue.idle();
    await stopped;
    expect(results).toEqual([{ ok: false, code: "interrupted" } satisfies ReadResult]);

    // A página em andamento foi gravada, e nada foi retirado.
    expect(await activeIds(site.id)).toEqual([SALE, RENT, LAND, added.id].sort());
    const row = await siteRow(site.id);
    expect(row).toMatchObject({
      leaseUntil: null,
      consecutiveFailures: 0,
      nextReadAt: before.nextReadAt,
      lastSuccessAt: before.lastSuccessAt,
      lastResult: "ok",
    });
    const [read] = await listReads(ctx.database.db, site.id);
    expect(read).toMatchObject({ result: "interrupted", pages: 1, offersUpserted: 1 });
  });
});
