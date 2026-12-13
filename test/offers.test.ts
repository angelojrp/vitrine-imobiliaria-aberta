import { randomUUID } from "node:crypto";
import { asc, eq, sql } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { listAudit } from "../src/audit/log.js";
import type { FeedLimits } from "../src/config.js";
import { auditLog, offerPhotos, offers, siteConnections } from "../src/db/schema.js";
import { checkFeedOffers, parseFeedPage } from "../src/feed/contract.js";
import { type FeedReadDependencies, findSiteId, readSite } from "../src/feed/read.js";
import { finishPass, storeOffers } from "../src/offers/store.js";
import { visibleOffers } from "../src/offers/visibility.js";
import { changeStatus, deleteSite } from "../src/sites/moderation.js";
import { resetTestDatabase } from "./helpers/db.js";
import { anyFeedPage, type FixtureFeed, feedFixture, mockFeed } from "./helpers/feed.js";
import {
  connectSite,
  type SitesTestContext,
  sitesApp,
  type TestSite,
} from "./helpers/sites-app.js";

const LIMITS: FeedLimits = {
  timeoutMs: 5000,
  maxResponseBytes: 5 * 1024 * 1024,
  maxOfferBytes: 256 * 1024,
};

let databaseUrl: string;
let ctx: SitesTestContext;
let logs: { level: string; data: Record<string, unknown>; msg: string }[];

beforeAll(async () => {
  databaseUrl = await resetTestDatabase();
});

beforeEach(async () => {
  ctx = await sitesApp(databaseUrl);
  logs = [];
  await ctx.database.db.delete(auditLog);
  await ctx.database.db.delete(siteConnections);
});

afterEach(async () => {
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
    readIntervalMs: 30 * 60_000,
    log: { info: push("info"), warn: push("warn") } as FeedReadDependencies["log"],
    now: ctx.clock.now,
    ...overrides,
  };
}

/** Responde o feed uma vez e lê o site. */
async function read(site: TestSite, body: unknown) {
  const requests = mockFeed(ctx.agent, site.origin, { body });
  const result = await readSite(deps(), site.id);
  return { result, requests };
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

async function visibleIds(): Promise<string[]> {
  const rows = await visibleOffers(ctx.database.db, undefined, { now: ctx.clock.now() });
  return rows.map((row) => row.offerId).sort();
}

const SALE = "6f1c2a7e-0000-4000-8000-000000000101";
const RENT = "6f1c2a7e-0000-4000-8000-000000000102";
const LAND = "6f1c2a7e-0000-4000-8000-000000000201";

function feedFor(site: TestSite): FixtureFeed {
  return feedFixture(site.origin);
}

function admin() {
  return { kind: "cli" } as const;
}

describe("gravação das ofertas", () => {
  it("grava as ofertas com as colunas de consulta, a busca e o anunciante", async () => {
    const site = await connectSite(ctx);
    const { result, requests } = await read(site, feedFor(site));
    expect(result).toMatchObject({
      ok: true,
      result: "ok",
      counts: {
        seen: 3,
        inserted: 3,
        updated: 0,
        unchanged: 0,
        removed: 0,
        rejected: 0,
        active: 3,
      },
    });
    // A chave vai só no Authorization, e nunca em log.
    expect(requests).toEqual([{ authorization: `Bearer ${site.key}`, limit: "200", cursor: null }]);
    expect(JSON.stringify(logs)).not.toContain(site.key);

    const rows = await offerRows(site.id);
    expect(rows.map((r) => r.offerId)).toEqual([SALE, RENT, LAND]);
    const sale = rows[0];
    expect(sale).toMatchObject({
      status: "active",
      removedAt: null,
      propertyId: "6f1c2a7e-0000-4000-8000-000000000001",
      cityCode: 2925303,
      state: "BA",
      type: "apartment",
      purpose: "sale",
      priceCents: 68000000,
      feedVersion: "2.1",
      publishedAt: new Date("2026-11-20T13:00:00.000Z"),
      availabilityCheckedAt: new Date("2026-12-01T12:00:00.000Z"),
      sourceUpdatedAt: new Date("2026-12-01T12:00:00.000Z"),
      searchTerms: "apartamento de 3 quartos perto da praia centro",
    });
    expect(sale?.slug).toBe(
      `apartamento-de-3-quartos-perto-da-praia-${sale?.id.replace(/-/g, "").slice(0, 12)}`,
    );
    expect(sale?.payload).toEqual(feedFor(site).offers[0]);
    expect(sale?.payloadHash).toMatch(/^[0-9a-f]{64}$/);

    const row = await siteRow(site.id);
    expect(row).toMatchObject({
      offerCount: 3,
      lastResult: "ok",
      lastError: null,
      consecutiveFailures: 0,
      leaseUntil: null,
      lastReadAt: ctx.clock.now(),
      lastSuccessAt: ctx.clock.now(),
    });
    expect(row?.advertiser).toMatchObject({ name: "Imobiliária Exemplo", creci: "J-00000" });
  });

  it("busca textual com vitrine_pt: plurais, acentos e pesos", async () => {
    const site = await connectSite(ctx);
    await read(site, feedFor(site));
    const search = async (q: string) => {
      const rows = await ctx.database.db
        .select({ offerId: offers.offerId })
        .from(offers)
        .where(sql`${offers.searchVector} @@ websearch_to_tsquery('vitrine_pt', ${q})`)
        .orderBy(asc(offers.offerId));
      return rows.map((r) => r.offerId);
    };
    expect(await search("apartamentos")).toEqual([SALE, RENT]);
    expect(await search("PRAIA")).toEqual([SALE, RENT]);
    expect(await search("distância")).toEqual([SALE]);
    expect(await search("distancia")).toEqual([SALE]);
    expect(await search("terreno")).toEqual([LAND]);
    expect(await search("vila")).toEqual([]);
    expect(await search("village")).toEqual([LAND]);
    const [weights] = await ctx.database.db
      .select({ vector: sql<string>`${offers.searchVector}::text` })
      .from(offers)
      .where(eq(offers.offerId, LAND));
    expect(weights?.vector).toMatch(/'terren':\d+A/);
    expect(weights?.vector).toMatch(/'villag':\d+B/);
  });

  it("gravar o mesmo feed de novo só confirma as ofertas (payload_hash)", async () => {
    const site = await connectSite(ctx);
    await read(site, feedFor(site));
    const before = await offerRows(site.id);
    expect(before.every((r) => r.confirmedAt?.getTime() === ctx.clock.now().getTime())).toBe(true);
    ctx.clock.advance(60_000);
    const { result } = await read(site, feedFor(site));
    expect(result).toMatchObject({
      ok: true,
      counts: { inserted: 0, updated: 0, unchanged: 3, removed: 0, active: 3 },
    });
    expect(await offerRows(site.id)).toEqual(
      before.map((row) => ({ ...row, confirmedAt: ctx.clock.now() })),
    );
    expect((await siteRow(site.id))?.lastSuccessAt).toEqual(ctx.clock.now());
  });

  it("oferta alterada muda; a que sai vira marcador; a que volta mantém id e slug", async () => {
    const site = await connectSite(ctx);
    await read(site, feedFor(site));
    const [sale, , land] = await offerRows(site.id);

    ctx.clock.advance(60_000);
    const changed = feedFor(site);
    (changed.offers[0] as { priceCents: number }).priceCents = 65000000;
    changed.offers = changed.offers.filter((o) => o.id !== LAND);
    const { result } = await read(site, changed);
    expect(result).toMatchObject({ ok: true, counts: { updated: 1, unchanged: 1, removed: 1 } });

    const rows = await offerRows(site.id);
    expect(rows[0]).toMatchObject({ id: sale?.id, priceCents: 65000000, status: "active" });
    expect(rows[0]?.updatedAt).toEqual(ctx.clock.now());
    expect(rows[0]?.firstSeenAt).toEqual(sale?.firstSeenAt);
    // Marcador (ADR-003, item 1): sem payload, preço, hash nem busca.
    expect(rows[2]).toMatchObject({
      id: land?.id,
      slug: land?.slug,
      status: "removed",
      removedAt: ctx.clock.now(),
      payload: null,
      payloadHash: null,
      priceCents: null,
      searchVector: null,
      searchTerms: null,
      feedVersion: null,
      confirmedAt: null,
      state: null,
      publishedAt: null,
      cityCode: 2925303,
      type: "land",
      purpose: "sale",
    });
    expect((await siteRow(site.id))?.offerCount).toBe(2);

    ctx.clock.advance(60_000);
    const back = await read(site, feedFor(site));
    expect(back.result).toMatchObject({ ok: true, counts: { inserted: 0, updated: 2 } });
    const returned = (await offerRows(site.id))[2];
    expect(returned).toMatchObject({
      id: land?.id,
      slug: land?.slug,
      status: "active",
      removedAt: null,
      priceCents: 11990050,
      firstSeenAt: land?.firstSeenAt,
    });
  });

  it("o slug acompanha o título, com o mesmo id curto", async () => {
    const site = await connectSite(ctx);
    await read(site, feedFor(site));
    const [before] = await offerRows(site.id);
    const feed = feedFor(site);
    (feed.offers[0] as { property: { title: string } }).property.title = "Cobertura à beira-mar";
    await read(site, feed);
    const [after] = await offerRows(site.id);
    expect(after?.id).toBe(before?.id);
    expect(after?.slug).toBe(`cobertura-a-beira-mar-${before?.id.replace(/-/g, "").slice(0, 12)}`);
  });

  it("guarda o campo desconhecido no payload", async () => {
    const site = await connectSite(ctx);
    const feed = feedFor(site);
    Object.assign(feed.offers[0] as object, { virtualTour: { provider: "exemplo", id: 7 } });
    Object.assign(feed.advertiser, { instagram: "@exemplo" });
    await read(site, feed);
    const [sale] = await offerRows(site.id);
    expect(sale?.payload).toMatchObject({ virtualTour: { provider: "exemplo", id: 7 } });
    expect((await siteRow(site.id))?.advertiser).toMatchObject({ instagram: "@exemplo" });
  });

  it("campos null: grava sem condomínio, IPTU, responsável, fotos e confirmação", async () => {
    const site = await connectSite(ctx);
    const feed = feedFor(site);
    const offer = feed.offers[2] as Record<string, unknown>;
    for (const field of ["condoFeeCents", "iptu", "responsible", "availabilityCheckedAt"]) {
      offer[field] = null;
    }
    offer.photos = null;
    delete offer.attributes;
    await read(site, feed);
    const land = (await offerRows(site.id))[2];
    expect(land).toMatchObject({ status: "active", availabilityCheckedAt: null });
    expect(land?.payload).toMatchObject({ photos: null, responsible: null });
  });

  it("oferta acima do limite ou com url fora do domínio é recusada e registrada, sem impedir as demais", async () => {
    const site = await connectSite(ctx);
    await read(site, feedFor(site));
    const feed = feedFor(site);
    const [sale, rent] = feed.offers as unknown as [
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    (sale.property as { description: string }).description = "x".repeat(300 * 1024);
    rent.url = "https://golpe.example.net/imovel";
    feed.offers.push({
      ...structuredClone(feed.offers[2]),
      id: "6f1c2a7e-0000-4000-8000-0000000003a1",
      url: "http://x",
    } as never);
    const { result } = await read(site, feed);
    expect(result).toMatchObject({
      ok: true,
      result: "partial",
      counts: { seen: 4, rejected: 3, unchanged: 1, removed: 2, active: 1 },
    });
    if (!result.ok) return;
    expect(result.warning).toBe(
      "3 ofertas recusadas: 1 acima do limite de tamanho; 1 com url fora do domínio do site; 1 com url que não é https.",
    );
    const row = await siteRow(site.id);
    expect(row).toMatchObject({ lastResult: "partial", lastError: result.warning, offerCount: 1 });
    // As recusadas que estavam gravadas viram marcador: a vitrine não mostra versão velha.
    const rows = await offerRows(site.id);
    expect(rows.map((r) => [r.offerId, r.status])).toEqual([
      [SALE, "removed"],
      [RENT, "removed"],
      [LAND, "active"],
    ]);
    // O log diz qual oferta e por quê, sem dados dela.
    const rejected = logs.filter((l) => l.msg === "oferta do feed recusada").map((l) => l.data);
    expect(rejected).toEqual([
      { siteId: site.id, offerId: SALE, reason: "too_large" },
      { siteId: site.id, offerId: RENT, reason: "url_other_domain" },
      { siteId: site.id, offerId: "6f1c2a7e-0000-4000-8000-0000000003a1", reason: "url_not_https" },
    ]);
  });

  it("resolve o município pela tabela do IBGE e avisa quando não encontra", async () => {
    const site = await connectSite(ctx);
    const feed = feedFor(site);
    const [sale, rent, land] = feed.offers as Record<string, Record<string, unknown>>[];
    Object.assign(sale?.location ?? {}, { cityCode: null, city: "porto seguro", state: "BA" });
    Object.assign(rent?.location ?? {}, {
      cityCode: 9999999,
      city: "Cidade Inventada",
      state: "BA",
    });
    Object.assign(land?.location ?? {}, { cityCode: null, city: "Itabuna", state: null });
    const { result } = await read(site, feed);
    expect(result).toMatchObject({ ok: true, result: "ok", counts: { unresolvedCities: 1 } });
    if (result.ok) {
      expect(result.warning).toBe("Município não encontrado na tabela do IBGE em 1 oferta.");
    }
    const rows = await offerRows(site.id);
    expect(rows.map((r) => [r.cityCode, r.state])).toEqual([
      [2925303, "BA"],
      [null, "BA"],
      [2914802, "BA"],
    ]);
  });
});

describe("estado da cópia das fotos (ADR-011)", () => {
  const readyAt = new Date("2026-12-10T12:00:00.000Z");

  async function markReady(siteId: string) {
    await ctx.database.db
      .update(offers)
      .set({ photosReadyAt: readyAt })
      .where(eq(offers.siteId, siteId));
  }

  function photoRow(siteId: string, offerId: string | null) {
    return {
      id: randomUUID(),
      siteId,
      offerId,
      sourceHash: "a".repeat(64),
      position: 1,
      status: "pending" as const,
    };
  }

  it("a gravação do feed não muda photos_ready_at, e o marcador o limpa", async () => {
    const site = await connectSite(ctx);
    await read(site, feedFor(site));
    expect((await offerRows(site.id)).map((r) => r.photosReadyAt)).toEqual([null, null, null]);
    await markReady(site.id);

    ctx.clock.advance(60_000);
    const changed = feedFor(site);
    (changed.offers[0] as { priceCents: number }).priceCents = 1;
    changed.offers = changed.offers.filter((o) => o.id !== LAND);
    const { result } = await read(site, changed);
    expect(result).toMatchObject({ ok: true, counts: { updated: 1, unchanged: 1, removed: 1 } });
    expect((await offerRows(site.id)).map((r) => r.photosReadyAt)).toEqual([
      readyAt,
      readyAt,
      null,
    ]);
  });

  it("remover o site solta as fotos da oferta, sem apagar a linha", async () => {
    const site = await connectSite(ctx);
    await read(site, feedFor(site));
    const [sale] = await offerRows(site.id);
    const row = photoRow(site.id, sale?.id ?? null);
    await ctx.database.db.insert(offerPhotos).values(row);

    await ctx.database.db.delete(siteConnections).where(eq(siteConnections.id, site.id));
    expect(await ctx.database.db.select().from(offerPhotos)).toEqual([
      {
        ...row,
        offerId: null,
        attempts: 0,
        files: [],
        nextAttemptAt: null,
        lastError: null,
        copiedAt: null,
      },
    ]);
    await ctx.database.db.delete(offerPhotos);
  });

  it("uma foto por endereço em cada oferta; situação e hash fora do formato são recusados", async () => {
    const site = await connectSite(ctx);
    await read(site, feedFor(site));
    const [sale] = await offerRows(site.id);
    const db = ctx.database.db;
    const offerId = sale?.id ?? null;
    await db.insert(offerPhotos).values(photoRow(site.id, offerId));
    await expect(db.insert(offerPhotos).values(photoRow(site.id, offerId))).rejects.toThrow();
    // As soltas, à espera de o worker apagar os arquivos, podem repetir o endereço.
    await db.insert(offerPhotos).values([photoRow(site.id, null), photoRow(site.id, null)]);
    for (const invalid of [{ status: "outra" }, { sourceHash: "https://a.test/f.jpg" }]) {
      await expect(
        db.insert(offerPhotos).values({ ...photoRow(site.id, null), ...invalid } as never),
      ).rejects.toThrow();
    }
    await db.delete(offerPhotos);
  });
});

describe("valores que o PostgreSQL não grava", () => {
  it("cityCode fora da faixa, datas no futuro e descrição enorme não travam a gravação", async () => {
    const site = await connectSite(ctx);
    const feed = feedFor(site);
    const [sale, rent, land] = feed.offers as Record<string, Record<string, unknown>>[];
    Object.assign(sale?.location ?? {}, { cityCode: 99_999_999_999 });
    Object.assign(rent ?? {}, {
      updatedAt: "2099-01-01T00:00:00Z",
      availabilityCheckedAt: "2099-01-01T00:00:00Z",
    });
    // Mais de 1 MB de lexemas diferentes: o tsvector inteiro passaria do limite.
    const words = Array.from({ length: 250_000 }, (_, i) => `palavra${i}`).join(" ");
    Object.assign(land?.property ?? {}, { description: words });
    const big = { ...LIMITS, maxOfferBytes: 8 * 1024 * 1024, maxResponseBytes: 16 * 1024 * 1024 };
    mockFeed(ctx.agent, site.origin, { body: feed });
    const result = await readSite(deps({ limits: big }), site.id);
    expect(result).toMatchObject({ ok: true, result: "ok", counts: { inserted: 3, active: 3 } });

    const rows = await offerRows(site.id);
    // O código inválido é ignorado e o município sai do nome e da UF.
    expect(rows[0]?.cityCode).toBe(2925303);
    // A data no futuro vale o momento da leitura; o payload guarda a do feed.
    expect(rows[1]?.sourceUpdatedAt).toEqual(ctx.clock.now());
    expect(rows[1]?.availabilityCheckedAt).toEqual(ctx.clock.now());
    expect(rows[1]?.payload?.updatedAt).toBe("2099-01-01T00:00:00Z");
    // A descrição entra na busca só até o corte.
    const [vector] = await ctx.database.db
      .select({ first: sql<boolean>`${offers.searchVector} @@ 'palavra1'::tsquery` })
      .from(offers)
      .where(eq(offers.offerId, LAND));
    expect(vector?.first).toBe(true);
  });
});

describe("estado da conexão", () => {
  it("pending e suspended gravam e escondem; approved mostra; rejected retira tudo", async () => {
    const pending = await connectSite(ctx);
    await read(pending, feedFor(pending));
    expect((await offerRows(pending.id)).every((r) => r.status === "active")).toBe(true);
    expect(await visibleIds()).toEqual([]);

    await changeStatus(ctx.database.db, admin(), pending.id, "approve", undefined, ctx.clock.now());
    expect(await visibleIds()).toEqual([SALE, RENT, LAND]);

    await changeStatus(ctx.database.db, admin(), pending.id, "suspend", "Pausa", ctx.clock.now());
    expect(await visibleIds()).toEqual([]);
    // Suspensa continua sendo lida e gravando.
    const feed = feedFor(pending);
    feed.offers.pop();
    const { result } = await read(pending, feed);
    expect(result).toMatchObject({ ok: true, counts: { removed: 1, active: 2 } });
    expect(await visibleIds()).toEqual([]);

    await changeStatus(
      ctx.database.db,
      admin(),
      pending.id,
      "reactivate",
      undefined,
      ctx.clock.now(),
    );
    expect(await visibleIds()).toEqual([SALE, RENT]);

    const other = await connectSite(ctx);
    await read(other, feedFor(other));
    ctx.clock.advance(1000);
    const change = await changeStatus(
      ctx.database.db,
      admin(),
      other.id,
      "reject",
      undefined,
      ctx.clock.now(),
    );
    expect(change.status).toBe("rejected");
    const rows = await offerRows(other.id);
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.status === "removed" && r.payload === null)).toBe(true);
    expect(rows.every((r) => r.removedAt?.getTime() === ctx.clock.now().getTime())).toBe(true);
    expect((await siteRow(other.id))?.offerCount).toBe(0);
    const [audit] = (await listAudit(ctx.database.db, { action: "site.rejected" })).rows;
    expect(audit?.details).toMatchObject({ offersRemoved: 3 });
  });

  it("ended retira todas as ofertas na mesma transação; remover o site apaga os marcadores", async () => {
    const site = await connectSite(ctx, { approval: "auto" });
    await read(site, feedFor(site));
    expect(await visibleIds()).toEqual([SALE, RENT, LAND]);
    await changeStatus(ctx.database.db, admin(), site.id, "end", undefined, ctx.clock.now());
    expect(await visibleIds()).toEqual([]);
    expect((await offerRows(site.id)).map((r) => r.status)).toEqual([
      "removed",
      "removed",
      "removed",
    ]);
    // Encerrada não é lida.
    expect(await readSite(deps(), site.id)).toEqual({ ok: false, code: "invalid_state" });

    await ctx.database.db
      .update(siteConnections)
      .set({ revocationPending: false })
      .where(eq(siteConnections.id, site.id));
    await deleteSite(ctx.database.db, admin(), site.id, ctx.clock.now());
    expect(await offerRows(site.id)).toEqual([]);
  });

  it("conexão encerrada ou reconectada durante a leitura: nem a página nem o fim são gravados", async () => {
    const site = await connectSite(ctx, { approval: "auto" });
    await read(site, feedFor(site));
    const before = await offerRows(site.id);
    const envelope = parseFeedPage(JSON.stringify(feedFixture(site.origin)));
    const checked = checkFeedOffers(envelope, {
      siteBaseUrl: site.origin,
      maxOfferBytes: LIMITS.maxOfferBytes,
    });
    checked.valid.pop();
    const leaseUntil = new Date(ctx.clock.now().getTime() + 60_000);
    await ctx.database.db
      .update(siteConnections)
      .set({ leaseUntil })
      .where(eq(siteConnections.id, site.id));
    /** Grava a página e fecha a passada, como a leitura faz, com a concessão dada. */
    const attempt = async (lease: { siteId?: string; keyVersion?: number }) => {
      const held = { siteId: site.id, keyVersion: 1, leaseUntil, ...lease };
      const now = ctx.clock.now();
      const page = await storeOffers(ctx.database.db, {
        lease: held,
        version: envelope.version,
        advertiser: { name: "Outro nome", url: site.origin },
        checked,
        now,
      });
      const end = await finishPass(ctx.database.db, {
        lease: held,
        passStart: new Date(now.getTime() + 1),
        now,
        nextReadAt: now,
        result: "ok",
        warning: null,
      });
      expect(end).toEqual(page);
      return page;
    };

    // Reconexão no meio: a key_version subiu e a chave nova fica intacta.
    await ctx.database.db
      .update(siteConnections)
      .set({ keyVersion: 2, keyCiphertext: "v1.k1.nova", keyLast4: "nova" })
      .where(eq(siteConnections.id, site.id));
    expect(await attempt({})).toEqual({ stored: false, reason: "reconnected" });
    expect(await offerRows(site.id)).toEqual(before);
    expect(await siteRow(site.id)).toMatchObject({
      keyVersion: 2,
      keyCiphertext: "v1.k1.nova",
      advertiser: expect.objectContaining({ name: "Imobiliária Exemplo" }),
    });

    // Encerrada no meio: as ofertas já retiradas não voltam.
    await changeStatus(ctx.database.db, admin(), site.id, "end", undefined, ctx.clock.now());
    expect(await attempt({ keyVersion: 2 })).toEqual({ stored: false, reason: "closed" });
    expect((await offerRows(site.id)).every((r) => r.status === "removed")).toBe(true);
    expect(await attempt({ siteId: "00000000-0000-4000-8000-000000000000" })).toEqual({
      stored: false,
      reason: "not_found",
    });
  });

  it("concessão vencida e assumida por outra leitura: a gravação mais antiga é descartada", async () => {
    const site = await connectSite(ctx);
    await read(site, feedFor(site));
    const before = await offerRows(site.id);
    const envelope = parseFeedPage(JSON.stringify(feedFor(site)));
    const checked = checkFeedOffers(envelope, {
      siteBaseUrl: site.origin,
      maxOfferBytes: LIMITS.maxOfferBytes,
    });
    checked.valid.pop();
    const mine = new Date(ctx.clock.now().getTime() + 60_000);
    const other = new Date(ctx.clock.now().getTime() + 120_000);
    await ctx.database.db
      .update(siteConnections)
      .set({ leaseUntil: other })
      .where(eq(siteConnections.id, site.id));
    const now = ctx.clock.now();
    const start = new Date(now.getTime() + 1);
    const page = {
      version: envelope.version,
      advertiser: { name: "Outro nome", url: site.origin },
      checked,
      now,
      passStart: start,
    };
    const end = { passStart: start, now, nextReadAt: now, result: "ok", warning: null } as const;
    const stale = { siteId: site.id, keyVersion: 1, leaseUntil: mine };
    const lost = { stored: false, reason: "lease_lost" };
    expect(await storeOffers(ctx.database.db, { ...page, lease: stale })).toEqual(lost);
    expect(await finishPass(ctx.database.db, { ...end, lease: stale })).toEqual(lost);
    expect(await offerRows(site.id)).toEqual(before);
    expect((await siteRow(site.id))?.leaseUntil).toEqual(other);
    // Com a própria concessão, grava. A página não retira nada; o fim da passada, sim.
    const held = { ...stale, leaseUntil: other };
    expect(await storeOffers(ctx.database.db, { ...page, lease: held })).toMatchObject({
      stored: true,
      unchanged: 2,
    });
    expect((await offerRows(site.id)).every((r) => r.status === "active")).toBe(true);
    expect(await finishPass(ctx.database.db, { ...end, lease: held })).toEqual({
      stored: true,
      removed: 1,
      active: 2,
    });
  });

  it("reconexão entre a reivindicação e a gravação: readSite descarta e libera a concessão", async () => {
    const site = await connectSite(ctx);
    ctx.agent
      .get(site.origin)
      .intercept({ path: anyFeedPage, method: "GET" })
      .reply(async () => {
        await ctx.database.db
          .update(siteConnections)
          .set({ keyVersion: sql`${siteConnections.keyVersion} + 1` })
          .where(eq(siteConnections.id, site.id));
        return { statusCode: 200, data: JSON.stringify(feedFor(site)) };
      });
    expect(await readSite(deps(), site.id)).toEqual({
      ok: false,
      code: "discarded",
      reason: "reconnected",
    });
    expect(await offerRows(site.id)).toEqual([]);
    expect((await siteRow(site.id))?.leaseUntil).toBeNull();
  });
});

describe("falhas da leitura", () => {
  it("HTTP de erro, JSON inválido e envelope fora do contrato mantêm as ofertas", async () => {
    const site = await connectSite(ctx);
    await read(site, feedFor(site));
    const before = await offerRows(site.id);
    const cases = [
      {
        reply: { status: 500, raw: "erro" },
        code: "http_status",
        error: "o feed respondeu HTTP 500",
      },
      {
        reply: { status: 200, raw: "<html>" },
        code: "invalid_json",
        error: "a resposta do feed não é JSON",
      },
      {
        reply: { status: 200, body: { version: "2.0", offers: [], nextCursor: null } },
        code: "invalid_envelope",
        error: "a resposta do feed está fora do contrato v2",
      },
      {
        reply: { status: 200, body: { ...feedFor(site), version: "1.1" } },
        code: "unsupported_version",
        error:
          "versão do feed não suportada (a vitrine lê a v2). O corretor precisa atualizar o site para a Imobiliária Aberta 0.11.0 ou superior, se for o caso, e conectá-lo de novo",
      },
    ] as const;
    let failures = 0;
    for (const item of cases) {
      ctx.clock.advance(60_000);
      mockFeed(ctx.agent, site.origin, item.reply);
      const result = await readSite(deps(), site.id);
      failures++;
      expect(result).toMatchObject({ ok: false, code: item.code });
      expect(await siteRow(site.id)).toMatchObject({
        lastResult: item.code,
        lastError: item.error,
        lastReadAt: ctx.clock.now(),
        consecutiveFailures: failures,
        leaseUntil: null,
        offerCount: 3,
      });
      expect(await offerRows(site.id)).toEqual(before);
    }
    // A próxima leitura bem-sucedida zera as falhas.
    await read(site, feedFor(site));
    expect(await siteRow(site.id)).toMatchObject({ consecutiveFailures: 0, lastError: null });
  });

  it("resposta acima de FEED_MAX_RESPONSE_BYTES é falha, sem retirar ofertas", async () => {
    const site = await connectSite(ctx);
    mockFeed(ctx.agent, site.origin, { body: feedFor(site) });
    const result = await readSite(deps({ limits: { ...LIMITS, maxResponseBytes: 1024 } }), site.id);
    expect(result).toMatchObject({ ok: false, code: "too_large" });
    expect((await siteRow(site.id))?.lastError).toBe(
      "a resposta do feed passou do limite de tamanho",
    );
  });

  it("respeita a concessão: não lê um site que já está sendo lido", async () => {
    const site = await connectSite(ctx);
    await ctx.database.db
      .update(siteConnections)
      .set({ leaseUntil: new Date(ctx.clock.now().getTime() + 60_000) })
      .where(eq(siteConnections.id, site.id));
    expect(await readSite(deps(), site.id)).toEqual({ ok: false, code: "leased" });
    ctx.clock.advance(120_000);
    mockFeed(ctx.agent, site.origin, { body: feedFor(site) });
    expect((await readSite(deps(), site.id)).ok).toBe(true);
  });

  it("chave que não decifra, site sem chave e id desconhecido", async () => {
    const site = await connectSite(ctx);
    await ctx.database.db
      .update(siteConnections)
      .set({ keyCiphertext: "v1.k9.a.b.c" })
      .where(eq(siteConnections.id, site.id));
    expect(await readSite(deps(), site.id)).toMatchObject({ ok: false, code: "undecryptable" });
    expect((await siteRow(site.id))?.leaseUntil).toBeNull();
    await ctx.database.db
      .update(siteConnections)
      .set({ keyCiphertext: null, keyLast4: null })
      .where(eq(siteConnections.id, site.id));
    expect(await readSite(deps(), site.id)).toEqual({ ok: false, code: "no_key" });
    expect(await readSite(deps(), "nao-e-uuid")).toEqual({ ok: false, code: "not_found" });
    expect(await readSite(deps(), "00000000-0000-4000-8000-000000000000")).toEqual({
      ok: false,
      code: "not_found",
    });
  });

  it("pedido do CLI entra na auditoria; o site é encontrado pelo id ou pela origem", async () => {
    const site = await connectSite(ctx);
    expect(await findSiteId(ctx.database.db, site.id.toUpperCase())).toBe(site.id);
    expect(await findSiteId(ctx.database.db, `${site.origin}/qualquer/caminho`)).toBe(site.id);
    expect(await findSiteId(ctx.database.db, "https://desconhecido.test")).toBeNull();
    expect(await findSiteId(ctx.database.db, "não é url")).toBeNull();
    mockFeed(ctx.agent, site.origin, { body: feedFor(site) });
    await readSite(deps(), site.id, { requester: { kind: "cli" } });
    const [entry] = (await listAudit(ctx.database.db, { action: "site.read_requested" })).rows;
    expect(entry).toMatchObject({ actorKind: "cli", targetId: site.id });
  });
});
