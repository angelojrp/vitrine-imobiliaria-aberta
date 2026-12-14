import { eq } from "drizzle-orm";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { hasPermission } from "../src/authz/permissions.js";
import {
  changePublicationMode,
  changePublicationThreshold,
  closeCity,
  loadPublication,
  type PublicationRequester,
  releaseCity,
} from "../src/cities/publication.js";
import type { FeedLimits } from "../src/config.js";
import {
  accounts,
  auditLog,
  offerPublication,
  offers,
  releasedCities,
  siteConnections,
} from "../src/db/schema.js";
import { readSite } from "../src/feed/read.js";
import { OfferCache } from "../src/offers/cache.js";
import { countVisibleOffers } from "../src/offers/visibility.js";
import { changeStatus } from "../src/sites/moderation.js";
import {
  AGENT_AUTHORIZATION_HINT,
  approvedMessage,
  DEFAULT_STATUS_MESSAGES,
  MAX_STATUS_MESSAGE,
} from "../src/sites/states.js";
import { resetTestDatabase } from "./helpers/db.js";
import { type FixtureOffer, feedFixture, mockFeed } from "./helpers/feed.js";
import { schemaErrors } from "./helpers/marketplace-schemas.js";
import { activeAccount } from "./helpers/panel-app.js";
import { feedPhoto, markPhotosCopied } from "./helpers/photos.js";
import {
  connectSite,
  getStatus,
  type SitesTestContext,
  sitesApp,
  type TestSite,
} from "./helpers/sites-app.js";

/** Publicação por município (ADR-013, #131): regra, caches, auditoria e aviso ao corretor. */

const LIMITS: FeedLimits = {
  timeoutMs: 5000,
  maxResponseBytes: 5 * 1024 * 1024,
  maxOfferBytes: 256 * 1024,
};
const CAMPINAS = 3509502;
const SALVADOR = 2927408;
const CLI: PublicationRequester = { kind: "cli" };

const IN_CAMPINAS = "Casa térrea no Cambuí";
const IN_SALVADOR = "Apartamento na Pituba";
const NO_CITY = "Terreno sem município";

let databaseUrl: string;
let ctx: SitesTestContext;

beforeAll(async () => {
  databaseUrl = await resetTestDatabase();
});

async function open(options: Parameters<typeof sitesApp>[1] = {}) {
  ctx = await sitesApp(databaseUrl, options);
  const { db } = ctx.database;
  await db.delete(auditLog);
  await db.delete(siteConnections);
  await db.delete(releasedCities);
  await db
    .update(offerPublication)
    .set({ mode: "all", thresholdAdvertisers: 3, thresholdOffers: 20 });
}

afterEach(async () => {
  await ctx?.close();
  ctx = undefined as never;
});

const uuid = (n: number) => `6f1c2a7e-0000-4000-8000-${String(n).padStart(12, "0")}`;

function makeOffer(
  origin: string,
  n: number,
  title: string,
  type: string,
  city: { cityCode: number | null; city: string; state: string | null },
): FixtureOffer {
  const base = structuredClone(feedFixture(origin).offers[0]) as FixtureOffer;
  return {
    ...base,
    id: uuid(n),
    propertyId: uuid(n + 100_000),
    url: `${origin}/imoveis/${n}`,
    property: { ...base.property, type, title },
    location: { ...base.location, precision: "neighborhood", neighborhood: "Centro", ...city },
    photos: [feedPhoto(origin, `${n}-1`, 1)],
  } as FixtureOffer;
}

/** Um site aprovado com uma oferta em Campinas, uma em Salvador e uma sem município. */
async function storefront(): Promise<TestSite> {
  const { db } = ctx.database;
  const site = await connectSite(ctx);
  await changeStatus(db, CLI, site.id, "approve", undefined, ctx.clock.now());
  mockFeed(ctx.agent, site.origin, {
    body: {
      ...feedFixture(site.origin),
      offers: [
        makeOffer(site.origin, 1, IN_CAMPINAS, "house", {
          cityCode: CAMPINAS,
          city: "Campinas",
          state: "SP",
        }),
        makeOffer(site.origin, 2, IN_SALVADOR, "apartment", {
          cityCode: SALVADOR,
          city: "Salvador",
          state: "BA",
        }),
        makeOffer(site.origin, 3, NO_CITY, "land", {
          cityCode: null,
          city: "Vila Inventada",
          state: null,
        }),
      ],
    },
  });
  await readSite(
    {
      db,
      keyring: ctx.keyring,
      safeFetch: ctx.safeFetch,
      limits: LIMITS,
      readIntervalMs: 30 * 60_000,
      maxPhotosPerOffer: 20,
      log: { info: () => {}, warn: () => {} } as never,
      now: ctx.clock.now,
    },
    site.id,
  );
  await markPhotosCopied(db);
  return site;
}

const get = (url: string) => ctx.app.inject({ method: "GET", url });
const body = async (url: string) => (await get(url)).body;

/** Quais das três ofertas a página cita. */
async function listed(url: string): Promise<string[]> {
  const html = await body(url);
  return [IN_CAMPINAS, IN_SALVADOR, NO_CITY].filter((title) => html.includes(title));
}

async function offerStatus(title: string): Promise<number> {
  const rows = await ctx.database.db.select().from(offers);
  const row = rows.find(
    (r) => (r.payload as { property: { title: string } } | null)?.property.title === title,
  );
  return (await get(`/imovel/${row?.slug}`)).statusCode;
}

const release = (code: number) => releaseCity(ctx.database.db, CLI, code, ctx.clock.now());
const close = (code: number) => closeCity(ctx.database.db, CLI, code, ctx.clock.now());
const mode = (value: "all" | "released") =>
  changePublicationMode(ctx.database.db, CLI, value, ctx.clock.now());

describe("modo padrão (todos os municípios)", () => {
  it("mostra tudo, com ou sem municípios na lista", async () => {
    await open();
    await storefront();
    const { db } = ctx.database;
    expect(await loadPublication(db)).toEqual({
      mode: "all",
      threshold: { advertisers: 3, offers: 20 },
    });
    for (const prepare of [async () => false, () => release(CAMPINAS)]) {
      await prepare();
      expect(await listed("/busca")).toEqual([IN_CAMPINAS, IN_SALVADOR, NO_CITY]);
      expect((await get("/ba/salvador")).statusCode).toBe(200);
      expect(await offerStatus(IN_SALVADOR)).toBe(200);
      expect(await offerStatus(NO_CITY)).toBe(200);
      expect(await body("/sitemap.xml")).toContain("/ba/salvador/apartamentos");
      // O que os testes do outro modo conferem que some.
      expect(await listed("/busca?q=Pituba")).toEqual([IN_SALVADOR]);
      expect(await listed("/busca?q=apartameto")).toEqual([IN_SALVADOR]);
      expect(await body("/busca")).toContain(`value="${SALVADOR}"`);
      const home = await body("/");
      expect(home).toContain("/ba/salvador");
      expect(home).toContain("tipo=apartamentos");
    }
  });
});

describe("modo só os liberados", () => {
  async function onlyCampinas(options: Parameters<typeof sitesApp>[1] = {}) {
    await open(options);
    const site = await storefront();
    await release(CAMPINAS);
    await mode("released");
    return site;
  }

  it("a busca, o total, o filtro de municípios e as sugestões só trazem o liberado", async () => {
    await onlyCampinas();
    expect(await listed("/busca")).toEqual([IN_CAMPINAS]);
    const html = await body("/busca");
    expect(html).toContain(`value="${CAMPINAS}"`);
    expect(html).not.toContain(`value="${SALVADOR}"`);
    expect(html).toContain("1 imóvel");
    expect(await listed(`/busca?municipio=${SALVADOR}`)).toEqual([]);
    expect(await listed("/busca?q=Pituba")).toEqual([]);
    // Erro de digitação: cai na sugestão por similaridade.
    expect(await listed("/busca?q=apartameto")).toEqual([]);
  });

  it("a página do município e a do tipo respondem 404", async () => {
    await onlyCampinas();
    expect((await get("/sp/campinas")).statusCode).toBe(200);
    expect((await get("/sp/campinas/casas")).statusCode).toBe(200);
    expect((await get("/ba/salvador")).statusCode).toBe(404);
    expect((await get("/ba/salvador/apartamentos")).statusCode).toBe(404);
  });

  it("a página da oferta responde 404, não 410", async () => {
    await onlyCampinas();
    expect(await offerStatus(IN_CAMPINAS)).toBe(200);
    expect(await offerStatus(IN_SALVADOR)).toBe(404);
  });

  it("o sitemap só lista o liberado", async () => {
    await onlyCampinas();
    const xml = await body("/sitemap.xml");
    expect(xml).toContain("/sp/campinas/casas");
    expect(xml).not.toContain("/ba/salvador");
  });

  it("o início não traz oferta, município nem tipo do fechado", async () => {
    await onlyCampinas();
    expect(await listed("/")).toEqual([IN_CAMPINAS]);
    const html = await body("/");
    expect(html).toContain("/sp/campinas");
    expect(html).not.toContain("/ba/salvador");
    expect(html).not.toContain("tipo=apartamentos");
  });

  it("o contador de ofertas na vitrine usa a mesma regra", async () => {
    await onlyCampinas();
    const count = () => countVisibleOffers(ctx.database.db, { now: ctx.clock.now() });
    expect(await count()).toBe(1);
    await mode("all");
    expect(await count()).toBe(3);
  });

  it("a oferta sem município resolvido não aparece em lugar nenhum", async () => {
    await onlyCampinas();
    await release(SALVADOR);
    const [row] = await ctx.database.db
      .select()
      .from(offers)
      .where(eq(offers.offerId, uuid(3)));
    expect(row?.cityCode).toBeNull();
    expect(await offerStatus(NO_CITY)).toBe(404);
    expect(await listed("/busca")).toEqual([IN_CAMPINAS, IN_SALVADOR]);
    expect(await listed("/")).toEqual([IN_CAMPINAS, IN_SALVADOR]);
  });

  it("sem nenhum liberado, a vitrine fica vazia e responde", async () => {
    await open();
    await storefront();
    await mode("released");
    expect(await listed("/busca")).toEqual([]);
    expect((await get("/")).statusCode).toBe(200);
    expect(await body("/sitemap.xml")).not.toContain("campinas");
  });

  it("fechar só esconde: as ofertas ficam guardadas e voltam ao liberar", async () => {
    await onlyCampinas();
    await close(CAMPINAS);
    expect(await offerStatus(IN_CAMPINAS)).toBe(404);
    const rows = await ctx.database.db.select().from(offers);
    expect(rows.map((r) => r.status)).toEqual(["active", "active", "active"]);
    expect(rows.every((r) => r.payload !== null && r.photosReadyAt !== null)).toBe(true);
    await release(CAMPINAS);
    expect(await offerStatus(IN_CAMPINAS)).toBe(200);
  });

  it("com o cache ligado, liberar, fechar e mudar o modo valem na requisição seguinte", async () => {
    await open({ cityListCacheMs: 3_600_000 });
    await storefront();
    /** Os três caches: municípios (filtro da busca), início e sitemap. */
    const cached = async () => {
      const filter = await body("/busca?tipo=rurais");
      const home = await listed("/");
      const sitemap = await body("/sitemap.xml");
      return {
        filter: [CAMPINAS, SALVADOR].filter((code) => filter.includes(`value="${code}"`)),
        home,
        sitemap: ["/sp/campinas", "/ba/salvador"].filter((path) => sitemap.includes(`${path}<`)),
      };
    };
    const everything = {
      filter: [CAMPINAS, SALVADOR],
      home: [IN_CAMPINAS, IN_SALVADOR, NO_CITY],
      sitemap: ["/sp/campinas", "/ba/salvador"],
    };
    const nothing = { filter: [], home: [], sitemap: [] };
    const campinas = { filter: [CAMPINAS], home: [IN_CAMPINAS], sitemap: ["/sp/campinas"] };

    expect(await cached()).toEqual(everything);
    // O cache está mesmo ligado: uma mudança que não passa pela publicação não aparece.
    await ctx.database.db.update(offers).set({ photosReadyAt: null });
    expect(await cached()).toEqual(everything);
    await ctx.database.db.update(offers).set({ photosReadyAt: ctx.clock.now() });

    await mode("released");
    expect(await cached()).toEqual(nothing);
    await release(CAMPINAS);
    expect(await cached()).toEqual(campinas);
    await close(CAMPINAS);
    expect(await cached()).toEqual(nothing);
    await mode("all");
    expect(await cached()).toEqual(everything);
  });

  it("uma mudança durante a montagem da lista não fica presa no cache", async () => {
    await open();
    let reads = 0;
    const cache = new OfferCache(
      ctx.database.db,
      async () => {
        reads++;
        // A lista saiu do banco antes do commit da mudança.
        if (reads === 1) await release(CAMPINAS);
        return reads;
      },
      3_600_000,
    );
    expect(await cache.get()).toBe(1);
    expect(await cache.get()).toBe(2);
    expect(await cache.get()).toBe(2);
  });
});

describe("funções de domínio", () => {
  const audit = async () =>
    (await ctx.database.db.select().from(auditLog).orderBy(auditLog.id)).map((row) => ({
      action: row.action,
      target: `${row.targetType} ${row.targetId}`,
      details: row.details,
    }));
  const revision = async () =>
    (await ctx.database.db.select().from(offerPublication))[0]?.revision ?? -1;

  it("cada mudança fica na auditoria, e repetir não grava nada", async () => {
    await open();
    const threshold = { advertisers: 5, offers: 40 };
    const changeThreshold = () =>
      changePublicationThreshold(ctx.database.db, CLI, threshold, ctx.clock.now());
    const before = await revision();

    expect(await release(CAMPINAS)).toBe(true);
    expect(await release(CAMPINAS)).toBe(false);
    expect(await mode("released")).toBe(true);
    expect(await mode("released")).toBe(false);
    expect(await close(CAMPINAS)).toBe(true);
    expect(await close(CAMPINAS)).toBe(false);
    expect(await revision()).toBe(before + 3);
    expect(await changeThreshold()).toBe(true);
    expect(await changeThreshold()).toBe(false);
    // O limite só orienta: não muda o que aparece nem descarta as listas em memória.
    expect(await revision()).toBe(before + 3);

    expect(await loadPublication(ctx.database.db)).toEqual({ mode: "released", threshold });
    expect(await audit()).toEqual([
      {
        action: "city.released",
        target: `city ${CAMPINAS}`,
        details: { city: "Campinas", state: "SP", mode: "all" },
      },
      {
        action: "publication.mode_changed",
        target: "publication mode",
        details: { previousMode: "all", mode: "released", releasedCities: 1 },
      },
      {
        action: "city.closed",
        target: `city ${CAMPINAS}`,
        details: { city: "Campinas", state: "SP", mode: "released" },
      },
      {
        action: "publication.threshold_changed",
        target: "publication threshold",
        details: { previousAdvertisers: 3, previousOffers: 20, advertisers: 5, offers: 40 },
      },
    ]);
  });

  it("a auditoria guarda a conta, e a mudança some se a auditoria falhar", async () => {
    await open();
    const { db } = ctx.database;
    const account = await activeAccount(ctx, "oper1", "operator");
    await db.delete(auditLog);
    const ip = "198.51.100.7";
    await releaseCity(db, { kind: "account", accountId: account.id, ip }, SALVADOR);
    const [row] = await db.select().from(auditLog);
    expect(row).toMatchObject({ actorAccountId: account.id, ip, action: "city.released" });

    const missing: PublicationRequester = { kind: "account", accountId: uuid(999), ip };
    const before = await revision();
    await expect(releaseCity(db, missing, CAMPINAS)).rejects.toThrow();
    await expect(changePublicationMode(db, missing, "released")).rejects.toThrow();
    expect((await db.select().from(releasedCities)).map((r) => r.cityCode)).toEqual([SALVADOR]);
    expect((await loadPublication(db)).mode).toBe("all");
    expect(await revision()).toBe(before);
    await db.delete(auditLog);
    await db.delete(accounts);
  });

  it("recusa município inexistente, modo e limite inválidos, sem gravar", async () => {
    await open();
    const { db } = ctx.database;
    for (const code of [1, 9_999_999, 10 ** 12, Number.NaN, 35.5]) {
      await expect(releaseCity(db, CLI, code)).rejects.toMatchObject({ code: "unknown_city" });
      await expect(closeCity(db, CLI, code)).rejects.toMatchObject({ code: "unknown_city" });
    }
    await expect(changePublicationMode(db, CLI, "none" as never)).rejects.toMatchObject({
      code: "invalid_mode",
    });
    for (const [advertisers, count] of [
      [0, 20],
      [3, 0],
      [1.5, 20],
      [1_001, 20],
      [3, 100_001],
      [Number.NaN, 20],
    ] as const) {
      await expect(
        changePublicationThreshold(db, CLI, { advertisers, offers: count }),
      ).rejects.toMatchObject({ code: "invalid_threshold" });
    }
    expect(await audit()).toEqual([]);
  });

  it("duas liberações simultâneas do mesmo município gravam e auditam uma vez", async () => {
    await open();
    const results = await Promise.all([release(CAMPINAS), release(CAMPINAS), release(CAMPINAS)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await audit()).toHaveLength(1);
  });

  it("os dois papéis do painel têm a permissão", () => {
    expect(hasPermission("operator", "cities:manage")).toBe(true);
    expect(hasPermission("admin", "cities:manage")).toBe(true);
  });
});

describe("aviso ao corretor no status da conexão", () => {
  async function message(site: TestSite): Promise<string> {
    const response = await getStatus(ctx, `Bearer ${site.connectionToken}`);
    expect(response.statusCode).toBe(200);
    expect(schemaErrors("connection-status-v1", response.json())).toEqual([]);
    return response.json().message;
  }

  it("explica as ofertas em município fechado e as sem município, só enquanto vale", async () => {
    await open();
    const site = await storefront();
    expect(await message(site)).toBe(DEFAULT_STATUS_MESSAGES.approved);

    await mode("released");
    expect(await message(site)).toBe(approvedMessage({ closedCity: 2, unknownCity: 1 }));
    expect(await message(site)).toContain("2 ofertas suas estão guardadas");

    await release(CAMPINAS);
    expect(await message(site)).toContain("1 oferta sua está guardada");
    await release(SALVADOR);
    expect(await message(site)).toBe(approvedMessage({ closedCity: 0, unknownCity: 1 }));
    await mode("all");
    expect(await message(site)).toBe(DEFAULT_STATUS_MESSAGES.approved);
  });

  it("a mensagem do operador vale inteira, e os outros estados não mudam", async () => {
    await open();
    const site = await storefront();
    const { db } = ctx.database;
    await mode("released");
    await db
      .update(siteConnections)
      .set({ statusMessage: "Fale com a vitrine." })
      .where(eq(siteConnections.id, site.id));
    expect(await message(site)).toBe("Fale com a vitrine.");
    await changeStatus(db, CLI, site.id, "suspend", undefined, ctx.clock.now());
    expect(await message(site)).toBe(DEFAULT_STATUS_MESSAGES.suspended);
  });

  it("o texto cabe no limite do protocolo com qualquer quantidade", () => {
    const longest = approvedMessage({ closedCity: 9_999_999, unknownCity: 9_999_999 });
    // A orientação da busca por agentes (ADR-015) entra depois dele.
    expect(`${longest} ${AGENT_AUTHORIZATION_HINT}`.length).toBeLessThanOrEqual(MAX_STATUS_MESSAGE);
  });
});
