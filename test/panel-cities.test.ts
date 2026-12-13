import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { panelRouteTable, routeAccess } from "../src/authz/guard.js";
import { type Permission, ROLE_PERMISSIONS } from "../src/authz/permissions.js";
import { countByCity, nearThreshold, thresholdLevel } from "../src/cities/counts.js";
import { loadPublication } from "../src/cities/publication.js";
import {
  accounts,
  auditLog,
  offerPublication,
  offers,
  releasedCities,
  sessions,
  siteConnections,
} from "../src/db/schema.js";
import { countVisibleOffers } from "../src/offers/visibility.js";
import { resetTestDatabase } from "./helpers/db.js";
import { feedFixture } from "./helpers/feed.js";
import { activeAccount, Browser, csrfFrom } from "./helpers/panel-app.js";
import {
  connectSite,
  type SitesTestContext,
  sitesApp,
  type TestSite,
} from "./helpers/sites-app.js";

/** Tela de municípios do painel (ADR-013, #132): contagens, destaque, permissão e confirmação. */

const CAMPINAS = 3509502;
const SALVADOR = 2927408;
const RECIFE = 2611606;
const PATH = "/painel/municipios";

let databaseUrl: string;
let ctx: SitesTestContext;

beforeAll(async () => {
  databaseUrl = await resetTestDatabase();
});

beforeEach(async () => {
  // Com o cache das listas ligado: a mudança precisa valer na requisição seguinte.
  ctx = await sitesApp(databaseUrl, { cityListCacheMs: 3_600_000 });
  const { db } = ctx.database;
  await db.delete(auditLog);
  await db.delete(sessions);
  await db.delete(accounts);
  await db.delete(siteConnections);
  await db.delete(releasedCities);
  await db
    .update(offerPublication)
    .set({ mode: "all", thresholdAdvertisers: 3, thresholdOffers: 20 });
});

afterEach(async () => {
  await ctx.close();
});

const hoursAgo = (hours: number) => new Date(ctx.clock.now().getTime() - hours * 3_600_000);

/** Site com a leitura em dia; pendente, se não for aprovado. */
async function site(approval: "auto" | "manual" = "auto"): Promise<TestSite> {
  const created = await connectSite(ctx, { approval });
  await ctx.database.db
    .update(siteConnections)
    .set({ lastSuccessAt: hoursAgo(1) })
    .where(eq(siteConnections.id, created.id));
  return created;
}

interface OfferOptions {
  confirmed?: boolean;
  photos?: boolean;
}

/** Ofertas gravadas direto, com o mínimo que as contagens e as páginas leem. */
async function addOffers(
  target: TestSite,
  cityCode: number | null,
  total = 1,
  { confirmed = true, photos = true }: OfferOptions = {},
): Promise<void> {
  const base = feedFixture(target.origin).offers[0] as Record<string, unknown>;
  for (let n = 0; n < total; n++) {
    const id = randomUUID();
    const publishedAt = hoursAgo(confirmed ? 24 : 40 * 24);
    await ctx.database.db.insert(offers).values({
      id,
      siteId: target.id,
      offerId: id,
      propertyId: id,
      slug: `imovel-ficticio-${id.slice(0, 8)}`,
      status: "active",
      firstSeenAt: publishedAt,
      updatedAt: publishedAt,
      cityCode,
      type: "house",
      purpose: "sale",
      priceCents: 50_000_00,
      publishedAt,
      payload: base,
      payloadHash: "0".repeat(64),
      searchVector: sql`''::tsvector`,
      searchTerms: "casa",
      photosReadyAt: photos ? publishedAt : null,
    });
  }
}

const count = () => countByCity(ctx.database.db, { now: ctx.clock.now() });

/** A linha do município na tabela. */
function row(html: string, city: string): string {
  return html.split("<tr").find((part) => part.includes(`${city} (`)) ?? "";
}

const audit = async () =>
  (await ctx.database.db.select().from(auditLog))
    .filter((entry) => /^(city|publication)\./.test(entry.action))
    .sort((a, b) => a.id - b.id);

/** Entra como operador, abre a confirmação e envia. */
async function confirm(browser: Browser, path: string, fields: Record<string, string> = {}) {
  const [url, query] = path.split("?");
  const page = await browser.get(path);
  expect(page.statusCode, path).toBe(200);
  const hidden = query ? { mode: new URLSearchParams(query).get("modo") ?? "" } : {};
  return browser.post(url as string, { _csrf: csrfFrom(page.body, url), ...hidden, ...fields });
}

const operator = async () => (await activeAccount(ctx, "oper1", "operator")).browser;

describe("contagem por município", () => {
  it("separa o guardado, o pronto, o visível e o escondido", async () => {
    const approved = await site();
    const pending = await site("manual");
    await addOffers(approved, CAMPINAS, 2);
    await addOffers(approved, CAMPINAS, 1, { confirmed: false });
    await addOffers(approved, CAMPINAS, 1, { photos: false });
    await addOffers(pending, CAMPINAS, 3);
    await addOffers(approved, null, 2);
    await addOffers(pending, null, 1);
    await ctx.database.db
      .insert(releasedCities)
      .values({ cityCode: RECIFE, releasedAt: ctx.clock.now() });

    const counts = await count();
    expect(counts.cities.map((city) => city.name)).toEqual(["Campinas", "Recife"]);
    expect(counts.cities[0]).toMatchObject({
      code: CAMPINAS,
      state: "SP",
      released: false,
      stored: { advertisers: 2, offers: 7, confirmed: 6 },
      ready: { advertisers: 1, offers: 2 },
      visible: { advertisers: 1, offers: 2 },
      hidden: { advertisers: 2, offers: 5 },
    });
    // Liberado sem ofertas: aparece, para poder ser fechado.
    expect(counts.cities[1]).toMatchObject({
      released: true,
      stored: { advertisers: 0, offers: 0, confirmed: 0 },
    });
    expect(counts.unresolved).toMatchObject({
      stored: { offers: 3 },
      ready: { offers: 2 },
      visible: { offers: 2 },
      hidden: { offers: 1 },
    });

    // No modo só os liberados, o pronto continua o mesmo e nada de Campinas aparece.
    await ctx.database.db.update(offerPublication).set({ mode: "released" });
    const released = await count();
    expect(released.cities[0]).toMatchObject({
      ready: { offers: 2 },
      visible: { advertisers: 0, offers: 0 },
      hidden: { offers: 7 },
    });
    expect(released.unresolved).toMatchObject({ visible: { offers: 0 }, hidden: { offers: 3 } });
    const total =
      released.cities.reduce((sum, city) => sum + city.visible.offers, 0) +
      released.unresolved.visible.offers;
    expect(total).toBe(await countVisibleOffers(ctx.database.db, { now: ctx.clock.now() }));
  });

  it("não conta marcador, e o site parado não deixa a oferta pronta", async () => {
    const stale = await site();
    await addOffers(stale, CAMPINAS, 2);
    await addOffers(stale, SALVADOR, 1);
    await ctx.database.db
      .update(offers)
      .set({
        status: "removed",
        removedAt: ctx.clock.now(),
        payload: null,
        payloadHash: null,
        priceCents: null,
        searchVector: null,
        searchTerms: null,
      })
      .where(eq(offers.cityCode, SALVADOR));
    await ctx.database.db.update(siteConnections).set({ lastSuccessAt: hoursAgo(80) });

    const counts = await count();
    expect(counts.cities.map((city) => city.name)).toEqual(["Campinas"]);
    expect(counts.cities[0]).toMatchObject({ stored: { offers: 2 }, ready: { offers: 0 } });
  });
});

describe("destaque pelo limite", () => {
  const threshold = { advertisers: 3, offers: 20 };

  it("atingiu, perto ou abaixo, sempre pelos dois números", () => {
    expect(nearThreshold(threshold)).toEqual({ advertisers: 2, offers: 15 });
    expect(nearThreshold({ advertisers: 1, offers: 1 })).toEqual({ advertisers: 1, offers: 1 });
    const level = (advertisers: number, total: number) =>
      thresholdLevel({ advertisers, offers: total }, threshold);
    expect(level(3, 20)).toBe("reached");
    expect(level(5, 40)).toBe("reached");
    expect(level(3, 19)).toBe("near");
    expect(level(2, 15)).toBe("near");
    expect(level(2, 14)).toBe("below");
    expect(level(1, 100)).toBe("below");
    expect(level(10, 2)).toBe("below");
    expect(thresholdLevel({ advertisers: 0, offers: 0 }, { advertisers: 1, offers: 1 })).toBe(
      "below",
    );
  });

  it("a tela destaca com texto, e mudar o limite muda o resultado na hora", async () => {
    const browser = await operator();
    const first = await site();
    const second = await site();
    await addOffers(first, CAMPINAS, 2);
    await addOffers(second, CAMPINAS, 2);
    await addOffers(first, SALVADOR, 1);

    const before = await browser.get(PATH);
    expect(before.statusCode).toBe(200);
    expect(before.body).not.toContain(">Atingiu o limite<");
    expect(before.body).not.toContain(">Perto do limite<");

    const save = (advertisers: string, total: string) =>
      browser.post(`${PATH}/limite`, {
        _csrf: csrfFrom(before.body, `${PATH}/limite`),
        advertisers,
        offers: total,
      });
    const saved = await save("2", "4");
    expect(saved.statusCode).toBe(303);
    expect(saved.headers.location).toBe(`${PATH}?feito=limite`);

    const after = await browser.get(`${PATH}?feito=limite`);
    expect(after.body).toContain("Limite de referência salvo.");
    expect(row(after.body, "Campinas")).toContain(">Atingiu o limite<");
    expect(row(after.body, "Campinas")).toContain('class="city-reached"');
    expect(row(after.body, "Salvador")).not.toContain("do limite<");

    await save("2", "5");
    expect(row((await browser.get(PATH)).body, "Campinas")).toContain(">Perto do limite<");

    expect((await save("2", "5")).headers.location).toBe(`${PATH}?feito=igual`);
    const entries = await audit();
    expect(entries.map((entry) => entry.action)).toEqual([
      "publication.threshold_changed",
      "publication.threshold_changed",
    ]);
    expect(entries[0]?.details).toMatchObject({ advertisers: 2, offers: 4, previousOffers: 20 });
  });

  it("recusa um limite inválido, guardando o que foi digitado", async () => {
    const browser = await operator();
    const page = await browser.get(PATH);
    for (const [advertisers, total] of [
      ["0", "20"],
      ["3", "1e3"],
      ["3", "100001"],
      ["", "20"],
    ]) {
      const response = await browser.post(`${PATH}/limite`, {
        _csrf: csrfFrom(page.body, `${PATH}/limite`),
        advertisers: advertisers as string,
        offers: total as string,
      });
      expect(response.statusCode, `${advertisers}/${total}`).toBe(400);
      expect(response.body).toContain("O limite não mudou.");
      expect(response.body).toContain(`value="${total}"`);
    }
    expect((await loadPublication(ctx.database.db)).threshold).toEqual({
      advertisers: 3,
      offers: 20,
    });
    expect(await audit()).toEqual([]);
  });
});

describe("tela de municípios", () => {
  it("mostra uma linha por município, os fechados primeiro, e as ofertas sem município", async () => {
    const browser = await operator();
    const first = await site();
    await addOffers(first, SALVADOR, 1);
    await addOffers(first, CAMPINAS, 2);
    await addOffers(first, null, 4);
    await ctx.database.db
      .insert(releasedCities)
      .values({ cityCode: RECIFE, releasedAt: ctx.clock.now() });

    const page = await browser.get(PATH);
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('<a href="/painel/municipios" aria-current="page">Municípios</a>');
    expect(page.body).toContain("Ofertas sem município resolvido: 4");
    const names = [...page.body.matchAll(/<th scope="row">([^(<]+) \(/g)].map((m) => m[1]);
    expect(names).toEqual(["Campinas", "Salvador", "Recife"]);
    expect(row(page.body, "Campinas")).toContain(">Não liberado<");
    expect(row(page.body, "Campinas")).toContain(`href="${PATH}/${CAMPINAS}/liberar"`);
    expect(row(page.body, "Recife")).toContain(">Liberado<");
    expect(row(page.body, "Recife")).toContain(`href="${PATH}/${RECIFE}/fechar"`);
    expect(page.body).not.toContain("<script");
    expect(page.body).not.toMatch(/\sstyle=/);
  });

  it("libera e fecha com confirmação, a vitrine muda na requisição seguinte e fica na auditoria", async () => {
    const account = await activeAccount(ctx, "oper1", "operator");
    const { browser } = account;
    await addOffers(await site(), CAMPINAS, 2);
    await ctx.database.db.update(offerPublication).set({ mode: "released" });

    const sitemap = async () => (await ctx.app.inject({ method: "GET", url: "/sitemap.xml" })).body;
    const cityPage = async () =>
      (await ctx.app.inject({ method: "GET", url: "/sp/campinas" })).statusCode;
    expect(await cityPage()).toBe(404);
    expect(await sitemap()).not.toContain("/sp/campinas");

    const release = `${PATH}/${CAMPINAS}/liberar`;
    const asked = await browser.get(release);
    expect(asked.body).toContain("Liberar Campinas (SP)?");
    expect(asked.body).toContain("2 ofertas passam a aparecer");
    // Abrir a confirmação não muda nada.
    expect(await ctx.database.db.select().from(releasedCities)).toEqual([]);

    const released = await confirm(browser, release);
    expect(released.statusCode).toBe(303);
    expect(released.headers.location).toBe(`${PATH}?feito=liberado&municipio=${CAMPINAS}`);
    expect(await cityPage()).toBe(200);
    expect(await sitemap()).toContain("/sp/campinas");
    expect((await browser.get(released.headers.location as string)).body).toContain(
      "Campinas (SP) liberado.",
    );
    // Confirmação repetida de um município já liberado: avisa, sem página de confirmar.
    const again = await browser.get(release);
    expect(again.statusCode).toBe(409);
    expect(again.body).toContain("Campinas (SP) já está liberado.");

    const close = `${PATH}/${CAMPINAS}/fechar`;
    const closing = await browser.get(close);
    expect(closing.body).toContain("2 ofertas deixam de aparecer");
    expect(closing.body).toContain('class="danger"');
    const closed = await confirm(browser, close);
    expect(closed.headers.location).toBe(`${PATH}?feito=fechado&municipio=${CAMPINAS}`);
    expect(await cityPage()).toBe(404);
    expect(await sitemap()).not.toContain("/sp/campinas");

    const entries = await audit();
    expect(entries.map((entry) => entry.action)).toEqual(["city.released", "city.closed"]);
    for (const entry of entries) {
      expect(entry.actorAccountId).toBe(account.id);
      expect(entry.ip).toBe(browser.ip);
      expect(entry.targetId).toBe(String(CAMPINAS));
    }
  });

  it("muda o modo com confirmação e avisa antes de esvaziar a vitrine", async () => {
    const browser = await operator();
    const first = await site();
    await addOffers(first, CAMPINAS, 2);
    await addOffers(first, null, 1);

    const path = `${PATH}/modo?modo=liberados`;
    const asked = await browser.get(path);
    expect(asked.body).toContain("Mudar o modo para só os liberados?");
    expect(asked.body).toContain("a vitrine ficará sem nenhuma oferta");
    expect(asked.body).toContain("<dt>Ofertas na vitrine hoje</dt><dd>3 ofertas</dd>");
    expect(asked.body).toContain("<dt>Depois da mudança</dt><dd>0 ofertas</dd>");
    expect((await loadPublication(ctx.database.db)).mode).toBe("all");

    const changed = await confirm(browser, path);
    expect(changed.headers.location).toBe(`${PATH}?feito=modo`);
    expect((await loadPublication(ctx.database.db)).mode).toBe("released");
    const list = await browser.get(PATH);
    expect(list.body).toContain("Nenhum município está liberado.");
    expect(row(list.body, "Campinas")).toContain("2 sem aparecer");

    // Já no modo pedido: não há o que confirmar.
    expect((await browser.get(path)).headers.location).toBe(PATH);

    await confirm(browser, `${PATH}/${CAMPINAS}/liberar`);
    const back = await browser.get(`${PATH}/modo?modo=todos`);
    expect(back.body).toContain("<dt>Ofertas na vitrine hoje</dt><dd>2 ofertas</dd>");
    expect(back.body).toContain("<dt>Depois da mudança</dt><dd>3 ofertas</dd>");
    expect(back.body).not.toContain("ficará sem");
    await confirm(browser, `${PATH}/modo?modo=todos`);
    expect((await audit()).map((entry) => entry.action)).toEqual([
      "publication.mode_changed",
      "city.released",
      "publication.mode_changed",
    ]);
  });

  it("município que não existe e modo inválido são recusados", async () => {
    const browser = await operator();
    const page = await browser.get(PATH);
    const token = csrfFrom(page.body, `${PATH}/limite`);
    for (const code of ["1", "abc", "99999999999999999999"]) {
      expect((await browser.get(`${PATH}/${code}/liberar`)).statusCode, code).toBe(404);
      const posted = await browser.post(`${PATH}/${code}/fechar`, { _csrf: token });
      expect(posted.statusCode, code).toBe(404);
      expect(posted.body).toContain("Município não encontrado.");
    }
    expect((await browser.post(`${PATH}/modo`, { _csrf: token, mode: "nenhum" })).statusCode).toBe(
      400,
    );
    expect((await browser.get(`${PATH}/modo`)).headers.location).toBe(PATH);
    expect(await audit()).toEqual([]);
  });
});

describe("detalhe do site", () => {
  it("diz quantas ofertas o município esconde, e só promete as dos liberados", async () => {
    const browser = await operator();
    const target = await site();
    const path = `/painel/sites/${target.id}`;
    await addOffers(target, CAMPINAS, 2);
    const page = async (url = path) => (await browser.get(url)).body;
    expect(await page()).toContain("<dd>Exibidas</dd>");

    const { db } = ctx.database;
    await db.update(offerPublication).set({ mode: "released" });
    expect(await page()).toContain(
      "<dd>Guardadas, sem aparecer na vitrine: 2 em município não liberado</dd>",
    );
    await addOffers(target, SALVADOR);
    await addOffers(target, null);
    await db.insert(releasedCities).values({ cityCode: SALVADOR, releasedAt: ctx.clock.now() });
    expect(await page()).toContain(
      "<dd>Exibidas, menos 2 em município não liberado e 1 sem município reconhecido</dd>",
    );
    expect(await page(`${path}?feito=aprovada`)).toContain(
      "só aparecem as ofertas dos municípios liberados",
    );

    const pending = await site("manual");
    expect(await page(`/painel/sites/${pending.id}`)).toContain(
      "As ofertas passam a aparecer na vitrine, só as dos municípios liberados.",
    );
  });
});

describe("quem pode", () => {
  const writes = (token: string): [string, Record<string, string>][] => [
    [`${PATH}/${CAMPINAS}/liberar`, { _csrf: token }],
    [`${PATH}/${CAMPINAS}/fechar`, { _csrf: token }],
    [`${PATH}/modo`, { _csrf: token, mode: "liberados" }],
    [`${PATH}/limite`, { _csrf: token, advertisers: "1", offers: "1" }],
  ];

  const unchanged = async () => {
    expect(await loadPublication(ctx.database.db)).toEqual({
      mode: "all",
      threshold: { advertisers: 3, offers: 20 },
    });
    expect(await ctx.database.db.select().from(releasedCities)).toEqual([]);
    expect(await audit()).toEqual([]);
  };

  it("toda rota da tela declara cities:manage", () => {
    const routes = panelRouteTable(ctx.app).filter((route) => route.url.startsWith(PATH));
    expect(routes.length).toBeGreaterThanOrEqual(8);
    for (const route of routes) {
      expect(routeAccess(route.config), route.url).toEqual({
        kind: "permission",
        permission: "cities:manage",
      });
    }
  });

  it("o papel sem a permissão não vê, não libera, não fecha, nem muda o modo ou o limite", async () => {
    const browser = await operator();
    const token = csrfFrom((await browser.get(PATH)).body, `${PATH}/limite`);
    const permissions = ROLE_PERMISSIONS.operator as Set<Permission>;
    permissions.delete("cities:manage");
    try {
      expect((await browser.get(PATH)).statusCode).toBe(403);
      expect((await browser.get(`${PATH}/${CAMPINAS}/liberar`)).statusCode).toBe(403);
      for (const [url, fields] of writes(token)) {
        expect((await browser.post(url, fields)).statusCode, url).toBe(403);
      }
      expect((await browser.get("/painel")).body).not.toContain('href="/painel/municipios"');
    } finally {
      permissions.add("cities:manage");
    }
    await unchanged();
  });

  it("sem sessão, sem CSRF ou de outra origem, nada muda", async () => {
    const stranger = new Browser(ctx.app);
    for (const [url, fields] of writes("qualquer")) {
      const response = await stranger.post(url, fields);
      expect(response.headers.location, url).toBe("/painel/entrar");
    }
    const browser = await operator();
    const token = csrfFrom((await browser.get(PATH)).body, `${PATH}/limite`);
    for (const [url, fields] of writes("errado")) {
      expect((await browser.post(url, fields)).statusCode, url).toBe(403);
    }
    for (const [url, fields] of writes(token)) {
      const response = await browser.post(url, fields, { origin: "https://outra.test" });
      expect(response.statusCode, url).toBe(403);
    }
    await unchanged();
  });
});
