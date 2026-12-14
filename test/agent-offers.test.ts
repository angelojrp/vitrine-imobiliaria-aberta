import { randomUUID } from "node:crypto";
import { asc, eq, sql } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FeedLimits } from "../src/config.js";
import { auditLog, offers, siteConnections } from "../src/db/schema.js";
import {
  claimDueSites,
  type FeedReadDependencies,
  readSite,
  serveClaimed,
} from "../src/feed/read.js";
import {
  AGENT_OFFER_MAX_AGE_MS,
  agentOfferCondition,
  type VisibilityRule,
  visibleOffers,
} from "../src/offers/visibility.js";
import { changeStatus } from "../src/sites/moderation.js";
import { enqueueNotice } from "../src/sites/notices.js";
import { resetTestDatabase } from "./helpers/db.js";
import {
  type FixtureOffer,
  feedFixture,
  feedLookup,
  feedPage,
  mockFeed,
  mockLookup,
} from "./helpers/feed.js";
import { markPhotosCopied } from "./helpers/photos.js";
import {
  connectSite,
  type SitesTestContext,
  sitesApp,
  type TestSite,
} from "./helpers/sites-app.js";

/**
 * Ofertas que podem ir a agentes de IA (ADR-015, itens 4 e 5; #133): a marca do feed, a
 * situação do site e a regra única de visibilidade. A oferta que sai da seleção para agentes
 * continua na página pública, a não ser que a regra das páginas também a esconda.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const LIMITS: FeedLimits = {
  timeoutMs: 5000,
  maxResponseBytes: 5 * 1024 * 1024,
  maxOfferBytes: 256 * 1024,
};

const SALE = "6f1c2a7e-0000-4000-8000-000000000101";
const RENT = "6f1c2a7e-0000-4000-8000-000000000102";
const LAND = "6f1c2a7e-0000-4000-8000-000000000201";
const ALL = [SALE, RENT, LAND];

let databaseUrl: string;
let ctx: SitesTestContext;

beforeAll(async () => {
  databaseUrl = await resetTestDatabase();
});

beforeEach(async () => {
  ctx = await sitesApp(databaseUrl);
  await ctx.database.db.delete(auditLog);
  await ctx.database.db.delete(siteConnections);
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
    log: { info: () => {}, warn: () => {} } as unknown as FeedReadDependencies["log"],
    now: ctx.clock.now,
    sleep: async (ms) => ctx.clock.advance(ms),
  };
}

/** Marca de cada oferta do fixture, na ordem; undefined deixa o campo de fora. */
type Marks = readonly [unknown, unknown, unknown];

function marked(site: TestSite, marks: Marks): FixtureOffer[] {
  return feedFixture(site.origin).offers.map((offer, i) =>
    marks[i] === undefined ? offer : { ...offer, shareWithAgents: marks[i] },
  );
}

/** Uma passada completa com estas ofertas, e as fotos dadas por copiadas. */
async function readOffers(site: TestSite, list: FixtureOffer[]) {
  mockFeed(ctx.agent, site.origin, { body: feedPage(site.origin, list, null) });
  const result = await readSite(deps(), site.id);
  await markPhotosCopied(ctx.database.db);
  return result;
}

const read = (site: TestSite, marks: Marks) => readOffers(site, marked(site, marks));

/** Site aprovado, lido com as três ofertas liberadas para agentes. */
async function sharedSite(): Promise<TestSite> {
  const site = await connectSite(ctx, { approval: "auto" });
  expect((await read(site, [true, true, true])).ok).toBe(true);
  return site;
}

/** Recebe um aviso offers.changed e atende a fila, com esta resposta para a busca por ids. */
async function notifyChange(site: TestSite, ids: string[], list: FixtureOffer[]) {
  const { status, keyVersion } = await siteRow(site.id);
  await enqueueNotice(
    ctx.database.db,
    { id: site.id, status, keyVersion },
    { eventId: randomUUID(), type: "offers.changed", offerIds: ids, occurredAt: ctx.clock.now() },
    ctx.clock.now(),
  );
  mockLookup(ctx.agent, site.origin, { body: feedLookup(site.origin, list) });
  const [claim] = await claimDueSites(deps(), 1);
  if (!claim) throw new Error("nenhum site reivindicado");
  expect(await serveClaimed(deps(), claim)).toMatchObject({ ok: true, kind: "notices" });
}

async function siteRow(id: string) {
  const [row] = await ctx.database.db
    .select()
    .from(siteConnections)
    .where(eq(siteConnections.id, id));
  if (!row) throw new Error("site não encontrado");
  return row;
}

const authorized = async (site: TestSite) => (await siteRow(site.id)).agentsAuthorized;

async function offerRow(offerId: string) {
  const [row] = await ctx.database.db.select().from(offers).where(eq(offers.offerId, offerId));
  if (!row) throw new Error("oferta não encontrada");
  return row;
}

/** Ids das ofertas que podem ir a agentes. */
async function agentIds(rule: VisibilityRule = { now: ctx.clock.now() }): Promise<string[]> {
  const rows = await ctx.database.db
    .select({ offerId: offers.offerId })
    .from(offers)
    .innerJoin(siteConnections, eq(siteConnections.id, offers.siteId))
    .where(agentOfferCondition(rule))
    .orderBy(asc(offers.offerId));
  return rows.map((row) => row.offerId);
}

/** Ids das ofertas nas páginas públicas. */
async function pageIds(rule: VisibilityRule = { now: ctx.clock.now() }): Promise<string[]> {
  const rows = await visibleOffers(ctx.database.db, undefined, rule);
  return rows.map((row) => row.offerId).sort();
}

describe("marca da oferta", () => {
  it("só true libera: false, null, outro tipo ou ausente ficam na página e fora dos agentes", async () => {
    const site = await connectSite(ctx, { approval: "auto" });
    await read(site, [true, false, undefined]);
    expect(await pageIds()).toEqual(ALL);
    expect(await agentIds()).toEqual([SALE]);

    await read(site, [null, "true", true]);
    expect(await pageIds()).toEqual(ALL);
    expect(await agentIds()).toEqual([LAND]);
  });

  it("é gravada com a busca desligada, que é o padrão", async () => {
    await sharedSite();
    const document = await ctx.app.inject({ method: "GET", url: "/oauth/client.json" });
    expect(document.json().imobiliaria_aberta.capabilities).not.toContain("agents.search");
    expect((await offerRow(SALE)).shareWithAgents).toBe(true);
  });

  it("a passada seguinte vale: muda só a marca, com o mesmo updatedAt do feed", async () => {
    const site = await sharedSite();
    const before = await offerRow(SALE);
    ctx.clock.advance(HOUR);
    const result = await read(site, [false, true, true]);
    expect(result).toMatchObject({ ok: true, counts: { updated: 1, unchanged: 2 } });
    expect((await offerRow(SALE)).sourceUpdatedAt).toEqual(before.sourceUpdatedAt);
    expect(await agentIds()).toEqual([RENT, LAND]);
    expect(await pageIds()).toEqual(ALL);

    await read(site, [true, true, true]);
    expect(await agentIds()).toEqual(ALL);
  });

  it("a marca que deixa de vir vale false: nada é deduzido da leitura anterior", async () => {
    const site = await sharedSite();
    await read(site, [undefined, undefined, undefined]);
    expect(await agentIds()).toEqual([]);
    expect(await pageIds()).toEqual(ALL);
  });

  it("o aviso de mudança troca a marca só da oferta avisada", async () => {
    const site = await sharedSite();
    ctx.clock.advance(10 * MINUTE);
    const [hidden] = marked(site, [false, true, true]) as [FixtureOffer];
    await notifyChange(site, [SALE], [hidden]);
    expect(await agentIds()).toEqual([RENT, LAND]);
    expect(await pageIds()).toEqual(ALL);

    const [shown] = marked(site, [true, true, true]) as [FixtureOffer];
    await notifyChange(site, [SALE], [shown]);
    expect(await agentIds()).toEqual(ALL);
  });

  it("com o hash igual e a coluna diferente, a leitura corrige a coluna", async () => {
    const site = await connectSite(ctx, { approval: "auto" });
    await read(site, [false, false, false]);
    // Como ficaria depois de rodar uma versão da vitrine que não conhece a coluna.
    await ctx.database.db.update(offers).set({ shareWithAgents: true });
    expect(await agentIds()).toEqual(ALL);
    await read(site, [false, false, false]);
    expect(await agentIds()).toEqual([]);
  });

  it("reconectar tira as ofertas dos agentes até a leitura com a chave nova; a página não muda", async () => {
    const site = await sharedSite();
    ctx.clock.advance(HOUR);
    const again = await connectSite(ctx, { approval: "auto", origin: site.origin });
    expect(again.id).toBe(site.id);
    expect(await agentIds()).toEqual([]);
    expect(await pageIds()).toEqual(ALL);
    await read(again, [true, true, true]);
    expect(await agentIds()).toEqual(ALL);
  });

  it("a oferta retirada perde a marca", async () => {
    const site = await sharedSite();
    await readOffers(site, marked(site, [true, true, true]).slice(1));
    expect(await offerRow(SALE)).toMatchObject({ status: "removed", shareWithAgents: false });
    expect(await agentIds()).toEqual([RENT, LAND]);
  });
});

describe("leitura da oferta há no máximo 24 horas", () => {
  it("vale até 24 horas exatas; depois, sai dos agentes e continua na página", async () => {
    await sharedSite();
    ctx.clock.advance(AGENT_OFFER_MAX_AGE_MS);
    expect(await agentIds()).toEqual(ALL);
    ctx.clock.advance(1);
    expect(await agentIds()).toEqual([]);
    expect(await pageIds()).toEqual(ALL);
  });

  it("conta por oferta: a busca por ids renova só a que trouxe", async () => {
    const site = await sharedSite();
    // A passada seguinte não vence no teste: só o aviso é atendido.
    await ctx.database.db
      .update(siteConnections)
      .set({ nextReadAt: new Date(ctx.clock.now().getTime() + 72 * HOUR) });
    ctx.clock.advance(23 * HOUR);
    await notifyChange(site, [SALE], marked(site, [true, true, true]).slice(0, 1));
    ctx.clock.advance(2 * HOUR);
    expect(await agentIds()).toEqual([SALE]);
    expect(await pageIds()).toEqual(ALL);
  });

  it("sem o relógio do teste, conta pelo now() do banco", async () => {
    await sharedSite();
    const db = ctx.database.db;
    await db.update(siteConnections).set({ lastSuccessAt: sql`now()` });
    await db.update(offers).set({ availabilityCheckedAt: sql`now()`, confirmedAt: sql`now()` });
    expect(await agentIds({})).toEqual(ALL);
    await db
      .update(offers)
      .set({ confirmedAt: sql`now() - interval '24 hours 1 minute'` })
      .where(eq(offers.offerId, RENT));
    expect(await agentIds({})).toEqual([SALE, LAND]);
    expect(await pageIds({})).toEqual(ALL);
  });
});

describe("site e regra das páginas", () => {
  it("suspenso sai dos agentes e da página; reativado, volta", async () => {
    const site = await sharedSite();
    const change = (action: "suspend" | "reactivate") =>
      changeStatus(ctx.database.db, { kind: "cli" }, site.id, action, undefined, ctx.clock.now());
    await change("suspend");
    expect(await agentIds()).toEqual([]);
    expect(await pageIds()).toEqual([]);
    await change("reactivate");
    expect(await agentIds()).toEqual(ALL);
  });

  it("em análise fica fora, mesmo com a marca", async () => {
    const site = await connectSite(ctx);
    await read(site, [true, true, true]);
    expect(await authorized(site)).toBe(true);
    expect(await agentIds()).toEqual([]);
  });

  it("revogado (401 do feed) sai na hora, e nenhuma marca sobra", async () => {
    const site = await sharedSite();
    mockFeed(ctx.agent, site.origin, { status: 401, body: {} });
    expect((await readSite(deps(), site.id)).ok).toBe(false);
    expect((await siteRow(site.id)).status).toBe("ended");
    expect(await agentIds()).toEqual([]);
    const rows = await ctx.database.db.select({ shared: offers.shareWithAgents }).from(offers);
    expect(rows).toEqual([{ shared: false }, { shared: false }, { shared: false }]);
  });

  it("site parado, disponibilidade vencida e fotos pendentes valem também para agentes", async () => {
    await sharedSite();
    const now = ctx.clock.now();
    expect(await agentIds({ now, staleAfterMs: 0 })).toEqual([]);
    expect(await agentIds({ now, availabilityMaxAgeMs: 0 })).toEqual([]);
    await ctx.database.db
      .update(offers)
      .set({ photosReadyAt: null })
      .where(eq(offers.offerId, SALE));
    expect(await agentIds()).toEqual([RENT, LAND]);
  });

  it("o anúncio precisa estar na mesma origem do site", async () => {
    const site = await connectSite(ctx, { approval: "auto" });
    const { host } = new URL(site.origin);
    const list = marked(site, [true, true, true]) as [FixtureOffer, FixtureOffer, FixtureOffer];
    // O www. passa na página, mas é outra origem; maiúsculas e a porta padrão são a mesma.
    list[0].url = `https://www.${host}/imoveis/1`;
    list[1].url = `https://${host.toUpperCase()}:443/imoveis/2`;
    expect(await readOffers(site, list)).toMatchObject({ ok: true, counts: { rejected: 0 } });
    expect(await pageIds()).toEqual(ALL);
    expect(await agentIds()).toEqual([RENT, LAND]);
  });

  it("o endereço que o schema da resposta recusa fica fora, e a oferta continua na página", async () => {
    const site = await connectSite(ctx, { approval: "auto" });
    const list = marked(site, [true, true, true]) as [FixtureOffer, FixtureOffer, FixtureOffer];
    // O feed aceita os três endereços; o contrato da busca, não.
    list[0].url = `HTTPS://${new URL(site.origin).host}/imoveis/1`;
    list[1].url = `${site.origin}/imoveis/dois\u00a0quartos`;
    list[2].url = `${site.origin}/${"a".repeat(2000)}`;
    expect(await readOffers(site, list)).toMatchObject({ ok: true, counts: { rejected: 0 } });
    expect(await pageIds()).toEqual(ALL);
    expect(await agentIds()).toEqual([]);

    list[2].url = `${site.origin}/${"á".repeat(2000 - site.origin.length - 1)}`;
    await readOffers(site, list);
    expect(await agentIds()).toEqual([LAND]);
  });

  it.each([
    ["outro host com o do site no começo", (host: string) => `https://${host}.golpe.example.net/1`],
    ["o host do site como usuário", (host: string) => `https://${host}@golpe.example.net/1`],
    ["outra porta", (host: string) => `https://${host}:8443/1`],
    ["http", (host: string) => `http://${host}/1`],
    ["sem endereço", () => null],
  ])("endereço fora da origem gravado no payload não passa: %s", async (_name, urlFor) => {
    const site = await sharedSite();
    const url = JSON.stringify(urlFor(new URL(site.origin).host));
    await ctx.database.db
      .update(offers)
      .set({ payload: sql`jsonb_set(${offers.payload}, '{url}', ${url}::jsonb)` })
      .where(eq(offers.offerId, SALE));
    expect(await agentIds()).toEqual([RENT, LAND]);
  });

  it("o site local por http (ADR-010) fica fora, mesmo com tudo na mesma origem", async () => {
    const site = await sharedSite();
    const local = site.origin.replace("https://", "http://");
    const db = ctx.database.db;
    await db.update(siteConnections).set({ baseUrl: local });
    await db.update(offers).set({
      payload: sql`jsonb_set(${offers.payload}, '{url}', to_jsonb(${`${local}/imoveis/1`}::text))`,
    });
    expect(await pageIds()).toEqual(ALL);
    expect(await agentIds()).toEqual([]);
  });
});

describe("situação do site para agentes", () => {
  it("não se sabe até a primeira oferta; depois, conforme o campo veio", async () => {
    const site = await connectSite(ctx, { approval: "auto" });
    expect(await authorized(site)).toBeNull();
    await readOffers(site, []);
    expect(await authorized(site)).toBeNull();
    await read(site, [undefined, undefined, undefined]);
    expect(await authorized(site)).toBe(false);
    expect(await agentIds()).toEqual([]);
    expect(await pageIds()).toEqual(ALL);
    // Autorizou e escondeu tudo: continua autorizado.
    await read(site, [false, false, false]);
    expect(await authorized(site)).toBe(true);
    expect(await agentIds()).toEqual([]);
  });

  it("uma resposta sem ofertas não muda o que se sabia", async () => {
    const site = await sharedSite();
    ctx.clock.advance(10 * MINUTE);
    await notifyChange(site, [SALE], []);
    expect(await authorized(site)).toBe(true);
    await readOffers(site, []);
    expect(await authorized(site)).toBe(true);
  });

  it("a busca por ids também atualiza a situação", async () => {
    const site = await connectSite(ctx, { approval: "auto" });
    await read(site, [undefined, undefined, undefined]);
    ctx.clock.advance(10 * MINUTE);
    await notifyChange(site, [SALE], marked(site, [true, true, true]).slice(0, 1));
    expect(await authorized(site)).toBe(true);
    expect(await agentIds()).toEqual([SALE]);
  });

  it("reconectar volta a não se sabe, até a leitura com a chave nova", async () => {
    const site = await sharedSite();
    const again = await connectSite(ctx, { approval: "auto", origin: site.origin });
    expect(again.id).toBe(site.id);
    expect(await authorized(again)).toBeNull();
    await read(again, [undefined, undefined, undefined]);
    expect(await authorized(again)).toBe(false);
    expect(await agentIds()).toEqual([]);
  });
});
