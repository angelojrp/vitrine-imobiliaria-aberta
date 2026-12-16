import { eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FeedLimits } from "../src/config.js";
import { auditLog, offers, siteConnections } from "../src/db/schema.js";
import { readSite } from "../src/feed/read.js";
import { jsonLdScript } from "../src/seo/head.js";
import { renderRobots } from "../src/seo/robots.js";
import { Sitemap } from "../src/seo/sitemap.js";
import { changeStatus } from "../src/sites/moderation.js";
import { resetTestDatabase } from "./helpers/db.js";
import { feedFixture, mockFeed } from "./helpers/feed.js";
import { PUBLIC_URL } from "./helpers/panel-app.js";
import { markPhotosCopied } from "./helpers/photos.js";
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
const SALE = "6f1c2a7e-0000-4000-8000-000000000101";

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

async function readFeed(site: TestSite, body: unknown) {
  mockFeed(ctx.agent, site.origin, { body });
  await readSite(
    {
      db: ctx.database.db,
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
  await markPhotosCopied(ctx.database.db);
}

async function approvedSite() {
  const site = await connectSite(ctx);
  await changeStatus(
    ctx.database.db,
    { kind: "cli" },
    site.id,
    "approve",
    undefined,
    ctx.clock.now(),
  );
  return site;
}

const get = (url: string) => ctx.app.inject({ method: "GET", url });
const canonicalOf = (html: string) => /<link rel="canonical" href="([^"]*)">/.exec(html)?.[1];
const descriptionOf = (html: string) =>
  /<meta name="description" content="([^"]*)">/.exec(html)?.[1];

describe("metadados das páginas", () => {
  it("a oferta traz canônica no site do corretor, Open Graph e JSON-LD válido", async () => {
    const site = await approvedSite();
    await readFeed(site, feedFixture(site.origin));
    const [row] = await ctx.database.db.select().from(offers).where(eq(offers.offerId, SALE));
    const html = (await get(`/imovel/${row?.slug}`)).body;

    expect(canonicalOf(html)).toBe(
      `${site.origin}/imoveis/6f1c2a7e-0000-4000-8000-000000000001?finalidade=sale`,
    );
    expect(html).toContain(
      '<meta property="og:title" content="Apartamento de 3 quartos perto da praia">',
    );
    expect(html).toContain('<meta property="og:type" content="article">');
    expect(html).toContain('<meta property="og:image" content="https://');
    expect(html).not.toContain('content="noindex');

    const json = /<script type="application\/ld\+json">(.*?)<\/script>/s.exec(html)?.[1];
    const data = JSON.parse(json ?? "null");
    expect(data["@context"]).toBe("https://schema.org");
    expect(data["@type"]).toBe("RealEstateListing");
    expect(data.name).toBe("Apartamento de 3 quartos perto da praia");
    expect(data.url).toBe(canonicalOf(html));
    expect(data.offers).toMatchObject({
      "@type": "Offer",
      price: "680000.00",
      priceCurrency: "BRL",
    });
    expect(data.about.address.addressLocality).toBe("Porto Seguro");
  });

  it("o JSON-LD não deixa o conteúdo fechar a tag <script>", () => {
    const script = jsonLdScript({ name: "</script><img src=x onerror=alert(1)> & \u2028" });
    expect(script.slice(0, -"</script>".length)).not.toContain("</script>");
    const inner = script.slice(
      script.indexOf("}") > 0 ? script.indexOf("{") : 0,
      -"</script>".length,
    );
    expect(inner).not.toMatch(/[<>]/);
    expect(script).toContain("\\u003c/script\\u003e");
  });

  it("início e município têm canônica própria e são indexáveis", async () => {
    const site = await approvedSite();
    await readFeed(site, feedFixture(site.origin));
    const home = (await get("/")).body;
    expect(canonicalOf(home)).toBe(`${PUBLIC_URL}/`);
    expect(home).not.toContain("noindex");
    const city = (await get("/ba/porto-seguro")).body;
    expect(canonicalOf(city)).toBe(`${PUBLIC_URL}/ba/porto-seguro`);
    expect(city).toContain('<meta property="og:url"');
    expect(city).not.toContain("noindex");
    const type = (await get("/ba/porto-seguro/apartamentos")).body;
    expect(canonicalOf(type)).toBe(`${PUBLIC_URL}/ba/porto-seguro/apartamentos`);
    expect(type).not.toContain("noindex");
  });

  it("busca, filtros, texto livre e paginação levam noindex e canônica na página limpa", async () => {
    const site = await approvedSite();
    await readFeed(site, feedFixture(site.origin));
    const busca = (await get("/busca")).body;
    expect(busca).toContain('<meta name="robots" content="noindex, follow">');
    for (const url of [
      "/busca?q=praia",
      "/ba/porto-seguro?q=praia",
      "/ba/porto-seguro?finalidade=venda",
      "/ba/porto-seguro?apos=abc",
      "/ba/porto-seguro/apartamentos?preco_max=900000",
    ]) {
      const html = (await get(url)).body;
      expect(html, url).toContain('<meta name="robots" content="noindex, follow">');
    }
    const filtered = (await get("/ba/porto-seguro?finalidade=venda")).body;
    expect(canonicalOf(filtered)).toBe(`${PUBLIC_URL}/ba/porto-seguro`);
  });

  it("páginas públicas têm título, descrição e canônica únicos", async () => {
    const site = await approvedSite();
    await readFeed(site, feedFixture(site.origin));
    const [row] = await ctx.database.db.select().from(offers).where(eq(offers.offerId, SALE));
    const urls = [
      "/",
      "/ba/porto-seguro",
      "/ba/porto-seguro/apartamentos",
      "/ba/porto-seguro/terrenos",
      `/imovel/${row?.slug}`,
    ];
    const seen = {
      title: new Set<string>(),
      description: new Set<string>(),
      canonical: new Set<string>(),
    };
    for (const url of urls) {
      const html = (await get(url)).body;
      const title = /<title>(.*?)<\/title>/.exec(html)?.[1];
      expect(title, url).toBeTruthy();
      expect(descriptionOf(html), url).toBeTruthy();
      expect(canonicalOf(html), url).toBeTruthy();
      seen.title.add(title ?? "");
      seen.description.add(descriptionOf(html) ?? "");
      seen.canonical.add(canonicalOf(html) ?? "");
    }
    for (const set of Object.values(seen)) expect(set.size).toBe(urls.length);
  });

  it("404 e 410 não são indexados nem têm canônica", async () => {
    const site = await approvedSite();
    const feed = feedFixture(site.origin);
    await readFeed(site, feed);
    const [row] = await ctx.database.db.select().from(offers).where(eq(offers.offerId, SALE));
    feed.offers = feed.offers.filter((o) => o.id !== SALE);
    ctx.clock.advance(1000);
    await readFeed(site, feed);
    for (const [url, status] of [
      [`/imovel/${row?.slug}`, 410],
      ["/nao-existe", 404],
    ] as const) {
      const response = await get(url);
      expect(response.statusCode).toBe(status);
      expect(response.body).toContain('<meta name="robots" content="noindex, follow">');
      expect(response.body).not.toContain('rel="canonical"');
    }
  });
});

describe("sitemap.xml e robots.txt", () => {
  it("lista início, municípios e município + tipo, nunca ofertas nem busca", async () => {
    const site = await approvedSite();
    await readFeed(site, feedFixture(site.origin));
    const response = await get("/sitemap.xml");
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("application/xml");
    const locs = [...response.body.matchAll(/<loc>(.*?)<\/loc>/g)].map((m) => m[1]);
    expect(locs).toEqual([
      `${PUBLIC_URL}/`,
      `${PUBLIC_URL}/ba/porto-seguro`,
      `${PUBLIC_URL}/ba/porto-seguro/apartamentos`,
      `${PUBLIC_URL}/ba/porto-seguro/terrenos`,
    ]);
    expect(response.body).toMatch(/<lastmod>\d{4}-\d{2}-\d{2}T[\d:.]+Z<\/lastmod>/);
    expect(response.body).not.toContain("/imovel/");
    expect(response.body).not.toContain("/busca");
  });

  it("some do sitemap quando o site é suspenso, e a página responde 404", async () => {
    const site = await approvedSite();
    await readFeed(site, feedFixture(site.origin));
    await changeStatus(
      ctx.database.db,
      { kind: "cli" },
      site.id,
      "suspend",
      undefined,
      ctx.clock.now(),
    );
    const body = (await get("/sitemap.xml")).body;
    expect(body).not.toContain("/ba/porto-seguro");
    expect((await get("/ba/porto-seguro")).statusCode).toBe(404);
  });

  it("vira índice de sitemaps acima do limite de URLs", async () => {
    const site = await approvedSite();
    await readFeed(site, feedFixture(site.origin));
    const small = new Sitemap(ctx.database.db, () => ({ now: ctx.clock.now() }), 0, 2);
    const index = await small.root(PUBLIC_URL);
    expect(index).toContain("<sitemapindex");
    expect(index).toContain(`<loc>${PUBLIC_URL}/sitemap-1.xml</loc>`);
    expect(index).toContain(`<loc>${PUBLIC_URL}/sitemap-2.xml</loc>`);
    const first = await small.part(PUBLIC_URL, 1);
    expect(first?.match(/<url>/g)).toHaveLength(2);
    expect(await small.part(PUBLIC_URL, 3)).toBeNull();
  });

  it("robots.txt aponta o sitemap e bloqueia o painel, sem bloquear a busca", async () => {
    const response = await get("/robots.txt");
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/plain");
    expect(response.body).toContain("Disallow: /painel");
    expect(response.body).toContain(`Sitemap: ${PUBLIC_URL}/sitemap.xml`);
    expect(response.body).not.toContain("/busca");
  });

  it("ROBOTS_DISALLOW_ALL bloqueia tudo", () => {
    const text = renderRobots(PUBLIC_URL, true);
    expect(text).toContain("Disallow: /\n");
    expect(text).not.toContain("Sitemap");
  });
});
