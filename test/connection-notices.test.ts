import { randomUUID } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FeedLimits } from "../src/config.js";
import { parseChangeNotice } from "../src/connections/change-notice.js";
import {
  accounts,
  auditLog,
  changeNotices,
  offers,
  sessions,
  siteConnections,
} from "../src/db/schema.js";
import { type FeedReadDependencies, readSite } from "../src/feed/read.js";
import { createFeedQueue } from "../src/queue/feed-queue.js";
import { noticeEntryView } from "../src/views/panel-sites.js";
import { resetTestDatabase } from "./helpers/db.js";
import {
  extraOffer,
  type FixtureOffer,
  feedFixture,
  feedLookup,
  feedPage,
  mockFeed,
  mockLookup,
} from "./helpers/feed.js";
import { schemaErrors } from "./helpers/marketplace-schemas.js";
import { activeAccount } from "./helpers/panel-app.js";
import {
  connectSite,
  type SitesTestContext,
  sitesApp,
  type TestSite,
} from "./helpers/sites-app.js";

/**
 * A rota do aviso de mudança e os avisos no painel (ADR-009, itens 3 e 8; #95). O que o
 * worker faz com cada tipo é coberto em feed-notices.test.ts; aqui o aviso entra por HTTP.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const PATH = "/api/conexoes/avisos";

const LIMITS: FeedLimits = {
  timeoutMs: 5000,
  maxResponseBytes: 5 * 1024 * 1024,
  maxOfferBytes: 256 * 1024,
};

const SALE = "6f1c2a7e-0000-4000-8000-000000000101";
const RENT = "6f1c2a7e-0000-4000-8000-000000000102";

let databaseUrl: string;
let ctx: SitesTestContext;

beforeAll(async () => {
  databaseUrl = await resetTestDatabase();
});

beforeEach(async () => {
  ctx = await sitesApp(databaseUrl);
  const db = ctx.database.db;
  await db.delete(auditLog);
  await db.delete(sessions);
  await db.delete(accounts);
  await db.delete(siteConnections);
});

afterEach(async () => {
  await ctx.close();
});

function deps(): FeedReadDependencies {
  return {
    db: ctx.database.db,
    keyring: ctx.keyring,
    safeFetch: ctx.safeFetch,
    limits: LIMITS,
    readIntervalMs: 4 * HOUR,
    maxPhotosPerOffer: 20,
    log: { info: () => {}, warn: () => {} } as FeedReadDependencies["log"],
    now: ctx.clock.now,
    sleep: async (ms) => void ctx.clock.advance(ms),
  };
}

/** Um ciclo do worker: reivindica e lê até a fila esvaziar. */
async function runQueue(): Promise<unknown[]> {
  const results: unknown[] = [];
  const queue = createFeedQueue({
    deps: deps(),
    concurrency: 4,
    log: { info: () => {}, warn: () => {}, error: (obj) => void results.push(obj) },
    onRead: (_claim, result) => results.push(result),
  });
  await queue.fill();
  await queue.idle();
  await queue.stop();
  return results;
}

function fixtureOffers(site: TestSite): [FixtureOffer, FixtureOffer, FixtureOffer] {
  return feedFixture(site.origin).offers as [FixtureOffer, FixtureOffer, FixtureOffer];
}

function page(site: TestSite, list: FixtureOffer[]) {
  return mockFeed(ctx.agent, site.origin, { body: feedPage(site.origin, list, null) });
}

/** Site lido há 10 minutos, com as três ofertas do fixture e a próxima passada longe. */
async function quietSite(): Promise<TestSite> {
  const site = await connectSite(ctx, { approval: "auto" });
  page(site, fixtureOffers(site));
  expect((await readSite(deps(), site.id)).ok).toBe(true);
  ctx.clock.advance(10 * MINUTE);
  return site;
}

/** Corpo de um aviso como a instalação manda. */
function body(type = "offers.changed", extra: Record<string, unknown> = {}) {
  return {
    version: "1",
    eventId: randomUUID(),
    type,
    ...(type === "offers.changed" ? { offerIds: [SALE] } : {}),
    occurredAt: "2026-12-11T15:00:00Z",
    ...extra,
  };
}

interface SendOptions {
  /** Cabeçalho Authorization; por padrão, o connection_token do site; null não manda. */
  authorization?: string | null;
  contentType?: string;
  ip?: string;
}

function send(site: TestSite, payload: unknown, options: SendOptions = {}) {
  const authorization =
    options.authorization === undefined ? `Bearer ${site.connectionToken}` : options.authorization;
  return ctx.app.inject({
    method: "POST",
    url: PATH,
    headers: {
      "content-type": options.contentType ?? "application/json",
      ...(authorization !== null ? { authorization } : {}),
    },
    payload: typeof payload === "string" ? payload : JSON.stringify(payload),
    ...(options.ip ? { remoteAddress: options.ip } : {}),
  });
}

async function notices(siteId: string) {
  return ctx.database.db
    .select()
    .from(changeNotices)
    .where(eq(changeNotices.siteId, siteId))
    .orderBy(asc(changeNotices.id));
}

async function activeIds(siteId: string): Promise<string[]> {
  const rows = await ctx.database.db.select().from(offers).where(eq(offers.siteId, siteId));
  return rows
    .filter((row) => row.status === "active")
    .map((row) => row.offerId)
    .sort();
}

async function siteRow(id: string) {
  const [row] = await ctx.database.db
    .select()
    .from(siteConnections)
    .where(eq(siteConnections.id, id));
  if (!row) throw new Error("site não encontrado");
  return row;
}

async function setStatus(site: TestSite, status: "suspended" | "rejected" | "ended") {
  await ctx.database.db
    .update(siteConnections)
    .set({ status })
    .where(eq(siteConnections.id, site.id));
}

describe("POST /api/conexoes/avisos: os quatro tipos", () => {
  it("offers.changed: responde 202 sem chamar o site, e o worker busca só os ids avisados", async () => {
    const site = await quietSite();
    const [sale] = fixtureOffers(site);
    const added = extraOffer(site.origin, 301);
    const notice = body("offers.changed", {
      offerIds: [SALE.toUpperCase(), RENT, added.id],
      campoNovo: { qualquer: true },
    });

    const response = await send(site, notice);
    expect(response.statusCode).toBe(202);
    expect(response.body).toBe("");
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(await notices(site.id)).toMatchObject([
      {
        eventId: notice.eventId,
        type: "offers.changed",
        offerIds: [SALE, RENT, added.id],
        occurredAt: new Date("2026-12-11T15:00:00Z"),
        receivedAt: ctx.clock.now(),
        processedAt: null,
        result: null,
      },
    ]);

    const requests = mockLookup(ctx.agent, site.origin, {
      body: feedLookup(site.origin, [{ ...sale, priceCents: 70000000 }, added]),
    });
    expect(await runQueue()).toMatchObject([{ ok: true, kind: "notices" }]);
    expect(requests).toEqual([
      { authorization: `Bearer ${site.key}`, ids: [SALE, RENT, added.id] },
    ]);
    // O aluguel foi pedido e não voltou; o terreno não foi pedido e fica.
    expect(await activeIds(site.id)).toEqual(
      [SALE, "6f1c2a7e-0000-4000-8000-000000000201", added.id].sort(),
    );
    expect(await notices(site.id)).toMatchObject([{ result: "done" }]);
  });

  it("advertiser.changed: o worker lê uma página de um item", async () => {
    const site = await quietSite();
    expect((await send(site, body("advertiser.changed"))).statusCode).toBe(202);
    const requests = page(site, []);
    await runQueue();
    expect(requests).toMatchObject([{ limit: "1" }]);
    expect(await notices(site.id)).toMatchObject([{ offerIds: [], result: "done" }]);
    expect(await activeIds(site.id)).toHaveLength(3);
  });

  it("catalog.reset: o worker antecipa a passada", async () => {
    const site = await quietSite();
    // Ids num tipo sem ids são um campo desconhecido.
    expect((await send(site, body("catalog.reset", { offerIds: "x" }))).statusCode).toBe(202);
    const requests = page(site, fixtureOffers(site).slice(0, 2));
    await runQueue();
    expect(requests).toMatchObject([{ limit: "200" }]);
    expect(await notices(site.id)).toMatchObject([{ offerIds: [], result: "done" }]);
    expect(await activeIds(site.id)).toHaveLength(2);
  });

  it("connection.revoked: falso não encerra; com o 401 do feed, encerra", async () => {
    const site = await quietSite();
    expect((await send(site, body("connection.revoked"))).statusCode).toBe(202);
    expect((await siteRow(site.id)).status).toBe("approved");
    page(site, []);
    await runQueue();
    expect((await siteRow(site.id)).status).toBe("approved");

    expect((await send(site, body("connection.revoked"))).statusCode).toBe(202);
    mockFeed(ctx.agent, site.origin, { status: 401, body: { error: "invalid_token" } });
    await runQueue();
    expect((await siteRow(site.id)).status).toBe("ended");
    expect((await notices(site.id)).map((n) => n.result)).toEqual(["not_confirmed", "done"]);
  });

  it.each(["pending", "suspended"] as const)("conexão %s entra na fila", async (status) => {
    const site = await connectSite(ctx);
    if (status === "suspended") await setStatus(site, status);
    expect((await send(site, body())).statusCode).toBe(202);
    expect(await notices(site.id)).toMatchObject([{ processedAt: null }]);
  });

  it.each(["rejected", "ended"] as const)(
    "conexão %s responde 202 e grava o aviso como descartado",
    async (status) => {
      const site = await connectSite(ctx);
      await setStatus(site, status);
      expect((await send(site, body())).statusCode).toBe(202);
      expect(await notices(site.id)).toMatchObject([
        { result: "connection_closed", processedAt: ctx.clock.now() },
      ]);
      expect(await runQueue()).toEqual([]);
    },
  );

  it("eventId repetido responde 202, soma a repetição e não gera nova busca", async () => {
    const site = await quietSite();
    const notice = body();
    expect((await send(site, notice)).statusCode).toBe(202);
    const requests = mockLookup(ctx.agent, site.origin, {
      body: feedLookup(site.origin, fixtureOffers(site).slice(0, 1)),
    });
    await runQueue();

    const again = await send(site, { ...notice, eventId: notice.eventId.toUpperCase() });
    expect(again.statusCode).toBe(202);
    expect(await runQueue()).toEqual([]);
    expect(requests).toHaveLength(1);
    expect(await notices(site.id)).toMatchObject([{ repeats: 1, result: "done" }]);
  });
});

describe("recusas", () => {
  it("token ausente, mal formado ou desconhecido responde o mesmo 401, sem ler o corpo", async () => {
    const site = await connectSite(ctx);
    const attempts = [
      null,
      "Bearer curto",
      `Basic ${site.connectionToken}`,
      `Bearer ${"A".repeat(43)}`,
    ];
    for (const authorization of attempts) {
      // Nem um corpo inválido ou grande demais muda a resposta de quem não tem token.
      for (const payload of [body(), "{", "x".repeat(20 * 1024)]) {
        const response = await send(site, payload, { authorization });
        expect(response.statusCode).toBe(401);
        expect(response.headers["www-authenticate"]).toBe('Bearer realm="vitrine"');
        expect(response.json()).toEqual({ error: "invalid_token" });
      }
    }
    expect(await notices(site.id)).toEqual([]);
  });

  const invalid: [string, unknown][] = [
    ["vazio", ""],
    ["não é JSON", "{"],
    ["null", "null"],
    ["lista", [body()]],
    ["sem version", body("catalog.reset", { version: undefined })],
    ["outra versão", body("catalog.reset", { version: "2" })],
    ["sem eventId", body("catalog.reset", { eventId: undefined })],
    ["eventId fora do formato", body("catalog.reset", { eventId: "abc" })],
    ["tipo desconhecido", body("offers.deleted")],
    ["sem occurredAt", body("catalog.reset", { occurredAt: undefined })],
    ["occurredAt sem fuso", body("catalog.reset", { occurredAt: "2026-12-11T15:00:00" })],
    ["ano 0000", body("catalog.reset", { occurredAt: "0000-01-01T00:00:00Z" })],
    ["antes do ano 1 em UTC", body("catalog.reset", { occurredAt: "0001-01-01T00:00:00+14:00" })],
    ["offers.changed sem ids", body("offers.changed", { offerIds: undefined })],
    ["ids vazios", body("offers.changed", { offerIds: [] })],
    ["id fora do formato", body("offers.changed", { offerIds: ["1"] })],
    ["id repetido", body("offers.changed", { offerIds: [SALE, SALE] })],
    ["101 ids", body("offers.changed", { offerIds: Array.from({ length: 101 }, randomUUID) })],
  ];

  it.each(invalid)("corpo inválido (%s) responde 400 sem gravar", async (_name, payload) => {
    const site = await connectSite(ctx);
    const response = await send(site, payload);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: "invalid_notice" });
    expect(await notices(site.id)).toEqual([]);
  });

  it("corpo acima de 16 KiB responde 413 sem gravar", async () => {
    const site = await connectSite(ctx);
    const response = await send(site, body("offers.changed", { extra: "x".repeat(16 * 1024) }));
    expect(response.statusCode).toBe(413);
    expect(await notices(site.id)).toEqual([]);
  });

  it("o Content-Type não decide: vale o corpo", async () => {
    const site = await connectSite(ctx);
    expect((await send(site, body(), { contentType: "text/plain" })).statusCode).toBe(202);
    expect((await send(site, "a=1", { contentType: "application/xml" })).statusCode).toBe(400);
  });
});

describe("limites", () => {
  it("mais de 30 avisos por minuto de uma conexão respondem 429 e não entram na fila", async () => {
    const site = await connectSite(ctx);
    const other = await connectSite(ctx);
    for (let i = 0; i < 30; i++) {
      expect((await send(site, body())).statusCode).toBe(202);
    }
    const blocked = await send(site, body());
    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers["retry-after"]).toBe("60");
    expect(blocked.json()).toEqual({ error: "too_many_requests" });
    expect(await notices(site.id)).toHaveLength(30);

    // O limite é de cada conexão e volta depois da janela.
    expect((await send(other, body())).statusCode).toBe(202);
    ctx.clock.advance(MINUTE);
    expect((await send(site, body())).statusCode).toBe(202);
  });

  it("mais de 120 pedidos por minuto de um IP respondem 429", async () => {
    const site = await connectSite(ctx);
    const ip = "203.0.113.7";
    for (let i = 0; i < 120; i++) {
      expect((await send(site, "{}", { ip, authorization: null })).statusCode).toBe(401);
    }
    const blocked = await send(site, body(), { ip });
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
    expect(await notices(site.id)).toEqual([]);
    expect((await send(site, body(), { ip: "203.0.113.8" })).statusCode).toBe(202);
  });
});

describe("log", () => {
  it("registra o eventId, o tipo e a contagem, nunca o token nem o corpo", async () => {
    const site = await connectSite(ctx);
    const notice = body("offers.changed", { segredo: "marcador-do-corpo" });
    await send(site, notice);
    await send(site, "marcador-do-corpo");
    await send(site, notice, { authorization: `Bearer ${"B".repeat(43)}` });
    const log = ctx.logs.join("");
    expect(log).toContain(notice.eventId);
    expect(log).toContain('"offers":1');
    for (const secret of [site.connectionToken, "B".repeat(43), "marcador-do-corpo", SALE]) {
      expect(log).not.toContain(secret);
    }
  });
});

describe("esquema change-notice-v1", () => {
  const parse = (document: unknown) =>
    parseChangeNotice(Buffer.from(JSON.stringify(document), "utf8"));

  it.each([
    body("offers.changed"),
    body("advertiser.changed"),
    body("catalog.reset"),
    body("connection.revoked", { occurredAt: "2026-12-11t15:00:00.123456-03:00" }),
  ])("o aviso $type passa no schema e na vitrine", (notice) => {
    expect(schemaErrors("change-notice-v1", notice)).toEqual([]);
    expect(parse(notice)).toMatchObject({ eventId: notice.eventId, type: notice.type });
  });

  it.each([
    body("offers.changed", { offerIds: [] }),
    body("offers.changed", { offerIds: [SALE, SALE] }),
    body("offers.deleted"),
    body("catalog.reset", { version: "2" }),
    body("catalog.reset", { eventId: undefined }),
  ])("o que o schema recusa, a vitrine também recusa (%#)", (notice) => {
    expect(schemaErrors("change-notice-v1", notice)).not.toEqual([]);
    expect(parse(notice)).toBeNull();
  });
});

describe("avisos no painel", () => {
  it("mostra os últimos avisos, com o resultado ou o motivo do descarte", async () => {
    const operator = await activeAccount(ctx, "oper1", "operator");
    const site = await quietSite();
    const show = async () => (await operator.browser.get(`/painel/sites/${site.id}`)).body;
    expect(await show()).toContain("Nenhum aviso recebido");

    const notice = body("offers.changed", { offerIds: [SALE, RENT] });
    await send(site, notice);
    await send(site, notice);
    expect(await show()).toContain("Ofertas mudaram: 2 ofertas");
    expect(await show()).toContain("Na fila");
    expect(await show()).toContain("recebido de novo 1 vez");

    mockLookup(ctx.agent, site.origin, {
      body: feedLookup(site.origin, fixtureOffers(site).slice(0, 2)),
    });
    await runQueue();
    expect(await show()).toContain("Atendido");

    await setStatus(site, "ended");
    await send(site, body("catalog.reset"));
    const html = await show();
    expect(html).toContain("Catálogo mudou muito");
    expect(html).toContain("Descartado: conexão recusada ou encerrada");
    expect(html).not.toContain("Nenhum aviso recebido");
    expect(html).not.toContain(site.connectionToken);
  });

  it("mostra só os 20 mais recentes", async () => {
    const operator = await activeAccount(ctx, "oper1", "operator");
    const site = await connectSite(ctx);
    for (let i = 0; i < 21; i++) {
      await send(site, body(i === 0 ? "connection.revoked" : "advertiser.changed"));
      ctx.clock.advance(1000);
    }
    const html = (await operator.browser.get(`/painel/sites/${site.id}`)).body;
    expect(html.match(/Anunciante mudou/g)).toHaveLength(20);
    expect(html).not.toContain("Conexão desligada no site");
  });

  it("diz o resultado de cada caso", () => {
    const view = (over: Partial<Parameters<typeof noticeEntryView>[0]>) =>
      noticeEntryView({
        type: "offers.changed",
        offerCount: 1,
        receivedAt: ctx.clock.now(),
        repeats: 0,
        attempts: 0,
        processedAt: null,
        result: null,
        ...over,
      });
    expect(view({})).toMatchObject({ offers: "1 oferta", resultLabel: "Na fila", repeats: null });
    expect(view({ attempts: 2 }).resultLabel).toBe("Aguardando nova tentativa (falhou 2 vezes)");
    expect(view({ result: "gave_up" })).toMatchObject({ failed: true });
    expect(view({ result: "covered" }).resultLabel).toBe("Coberto pela leitura completa");
    expect(view({ result: "not_confirmed" }).resultLabel).toContain("Descartado");
    expect(view({ result: "reconnected" }).resultLabel).toContain("Descartado");
  });
});
