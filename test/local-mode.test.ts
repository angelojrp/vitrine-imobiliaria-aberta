import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { MockAgent } from "undici";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { checkInstallationMetadata } from "../src/connections/installation.js";
import { RevocationError, revokeKeyAtOrigin } from "../src/connections/oauth.js";
import { normalizeSiteOrigin } from "../src/connections/site-origin.js";
import { Keyring } from "../src/crypto/keyring.js";
import { createDatabase, type Database } from "../src/db/client.js";
import { accounts, auditLog, offers, sessions, siteConnections } from "../src/db/schema.js";
import { checkFeedOffer, checkOfferUrl } from "../src/feed/contract.js";
import { readSite } from "../src/feed/read.js";
import { createSafeFetch, type SafeFetchErrorCode } from "../src/net/safe-fetch.js";
import {
  acceptsSiteScheme,
  isLocalPublicHost,
  isLocalSiteHost,
  LOCAL_IMAGE_SOURCES,
  parseSiteUrl,
} from "../src/net/site-url.js";
import type { CardRow } from "../src/search/query.js";
import { LOCAL_PUBLIC_CSP, PANEL_CSP, PUBLIC_CSP } from "../src/security/headers.js";
import { buildOfferView, safeSiteUrl } from "../src/views/offer.js";
import { buildOfferCard } from "../src/views/search.js";
import { refreshTarget, TERMS_VERSION, themeWithLegal } from "./helpers/connection-app.js";
import { resetTestDatabase } from "./helpers/db.js";
import { FEED_PATH, feedFixture } from "./helpers/feed.js";
import { MockInstallation } from "./helpers/mock-installation.js";
import { activeAccount, Clock } from "./helpers/panel-app.js";
import { markPhotosCopied } from "./helpers/photos.js";

/**
 * Modo local (ADR-010): sites locais por http:, só com FEED_ALLOW_PRIVATE=true. Cada ponto
 * que confere um endereço de site tem aqui o teste da recusa fora do modo e, no modo, da
 * recusa de um host que não é local. A recusa da PUBLIC_URL pública está em config.test.ts.
 */

const LOCAL = "http://localhost:3001";

/** Endereços http: recusados mesmo com o modo local ligado. */
const NOT_LOCAL = [
  "http://imobiliaria.example.com",
  "http://localhost.example.com",
  "http://meulocalhost",
  "http://test",
  "http://imobiliaria.test.example.com",
  "http://192.168.0.10:3001",
  "http://10.0.0.5",
  "http://169.254.169.254",
  "http://127.0.0.2",
  "http://0.0.0.0:3001",
  "http://[::1]:3001",
  "http://[::ffff:127.0.0.1]:3001",
];

const LOCAL_ORIGINS = [
  LOCAL,
  "http://localhost",
  "http://127.0.0.1:3001",
  "http://casa.localhost:3001",
  "http://imobiliaria.test",
];

describe("regra do esquema (src/net/site-url.ts)", () => {
  it.each(LOCAL_ORIGINS)("%s só é aceito no modo local", (origin) => {
    expect(acceptsSiteScheme(new URL(origin), true)).toBe(true);
    expect(acceptsSiteScheme(new URL(origin), false)).toBe(false);
  });

  it.each(NOT_LOCAL)("%s é recusado com e sem o modo local", (origin) => {
    expect(acceptsSiteScheme(new URL(origin), true)).toBe(false);
    expect(acceptsSiteScheme(new URL(origin), false)).toBe(false);
  });

  it("https vale sempre; outros esquemas e credenciais, nunca", () => {
    for (const localMode of [true, false]) {
      expect(parseSiteUrl("https://imobiliaria.example.com/a", localMode)?.href).toBe(
        "https://imobiliaria.example.com/a",
      );
      for (const raw of [
        "ftp://localhost/a",
        "javascript:alert(1)",
        "data:text/html,a",
        "file://localhost/etc/hosts",
        "http://usuario:senha@localhost:3001/",
        "https://usuario@imobiliaria.example.com/",
        "nao e url",
      ]) {
        expect(parseSiteUrl(raw, localMode), raw).toBeNull();
      }
    }
  });

  it("PUBLIC_URL aceita os mesmos hosts e mais o [::1]", () => {
    expect(isLocalPublicHost("localhost")).toBe(true);
    expect(isLocalPublicHost("vitrine.test")).toBe(true);
    expect(isLocalPublicHost("[::1]")).toBe(true);
    expect(isLocalSiteHost("[::1]")).toBe(false);
    expect(isLocalPublicHost("vitrine.example.com")).toBe(false);
  });
});

describe("cada ponto recusa http fora do modo local e de host que não é local", () => {
  /** Modo desligado com host local, e modo ligado com cada host que não é local. */
  const REFUSED: [string, boolean][] = [
    [LOCAL, false],
    ["http://imobiliaria.test", false],
    ...NOT_LOCAL.map((origin): [string, boolean] => [origin, true]),
  ];
  const title = "%s (modo local: %s)";

  it.each(REFUSED)(`conexão: ${title}`, (origin, localMode) => {
    expect(normalizeSiteOrigin(origin, localMode)).toBe("site_not_https");
  });

  it.each(REFUSED)(`metadados: ${title}`, (origin, localMode) => {
    const site = new URL(origin).origin;
    const doc = new MockInstallation(site).metadata();
    expect(() => checkInstallationMetadata(doc, site, localMode)).toThrow("invalid_metadata");
  });

  it.each(REFUSED)(`cliente seguro: ${title}`, async (origin, localMode) => {
    const agent = new MockAgent();
    agent.disableNetConnect();
    const safeFetch = createSafeFetch({ dispatcher: agent, allowPrivate: localMode });
    const code = await safeFetch({ url: `${origin}/`, timeoutMs: 1000, maxBytes: 1024 }).then(
      () => "ok",
      (err: { code: SafeFetchErrorCode }) => err.code,
    );
    expect(code).toBe("not_https");
    await agent.close();
  });

  it.each(REFUSED)(`revogação: ${title}`, async (origin, localMode) => {
    const agent = new MockAgent();
    agent.disableNetConnect();
    const installation = new MockInstallation(new URL(origin).origin);
    installation.install(agent);
    const safeFetch = createSafeFetch({ dispatcher: agent, allowPrivate: localMode });
    await expect(
      revokeKeyAtOrigin(installation.origin, "https://v.test/c", "chave", safeFetch, localMode),
    ).rejects.toBeInstanceOf(RevocationError);
    expect(installation.metadataRequests).toBe(0);
    expect(installation.revocations).toEqual([]);
    await agent.close();
  });

  it.each(REFUSED)(`url e fotos do feed: ${title}`, (origin, localMode) => {
    expect(checkOfferUrl(`${origin}/imoveis/1`, origin, localMode)).toBe("url_not_https");
    // Oferta válida por https, com uma foto por http.
    const [offer] = feedFixture().offers;
    const photo = (offer?.photos ?? [])[0] as Record<string, unknown>;
    const result = checkFeedOffer(
      { ...offer, photos: [photo, { ...photo, url: `${origin}/foto.jpg` }] },
      {
        siteBaseUrl: "https://imobiliaria.example.com",
        maxOfferBytes: 256 * 1024,
        version: "2.0",
        localMode,
      },
    );
    expect(result).toMatchObject({ ok: true, offer: { discardedPhotos: 1 } });
  });

  it.each(REFUSED)(`versões reduzidas das fotos: ${title}`, (origin, localMode) => {
    const [offer] = feedFixture().offers;
    const photo = (offer?.photos ?? [])[0] as Record<string, unknown>;
    const [variant] = photo.variants as Record<string, unknown>[];
    const result = checkFeedOffer(
      {
        ...offer,
        photos: [{ ...photo, variants: [variant, { ...variant, url: `${origin}/foto.jpg` }] }],
      },
      {
        siteBaseUrl: "https://imobiliaria.example.com",
        maxOfferBytes: 256 * 1024,
        version: "2.1",
        localMode,
      },
    );
    expect(result.ok && result.offer.payload.photos).toEqual([{ ...photo, variants: [variant] }]);
  });

  it.each(REFUSED)(`página da oferta e cartão: ${title}`, (origin, localMode) => {
    const payload = {
      url: `${origin}/imoveis/1`,
      priceCents: 100000,
      property: { type: "house", title: "Casa" },
      photos: [{ url: `${origin}/foto.jpg`, width: 800, height: 600, position: 1 }],
    };
    expect(safeSiteUrl(payload.url, localMode)).toBeNull();
    const view = (siteBaseUrl: string) =>
      buildOfferView({
        payload,
        advertiser: { name: "Imobiliária Exemplo", url: origin },
        siteBaseUrl,
        sourceUpdatedAt: null,
        localMode,
      });
    const offer = view("https://imobiliaria.example.com");
    expect(offer?.contact.listingUrl).toBe("https://imobiliaria.example.com/");
    expect(offer?.photos).toEqual([]);
    // Nem o endereço gravado do site escapa: sem link aceito, a oferta não aparece.
    expect(view(origin)).toBeNull();
    const card = buildOfferCard(
      {
        slug: "casa-1",
        type: "house",
        purpose: "sale",
        priceCents: 100000,
        property: payload.property,
        photos: payload.photos,
        sourceUpdatedAt: null,
      } as unknown as CardRow,
      localMode,
    );
    expect(card).toMatchObject({ title: "Casa", photo: null, photoCount: 0 });
  });
});

describe("CSP e aviso do painel", () => {
  const config = {
    logLevel: "silent" as const,
    themeDir: null,
    searchTextEnabled: true,
    publicUrlIsHttps: false,
  };
  const cspOf = async (feedAllowPrivate: boolean | undefined, url = "/") => {
    const app = await buildApp({
      config: feedAllowPrivate === undefined ? config : { ...config, feedAllowPrivate },
      checkDatabase: async () => true,
    });
    const response = await app.inject({ method: "GET", url });
    await app.close();
    return response.headers["content-security-policy"];
  };

  it("fora do modo local, a CSP das páginas públicas não libera http", async () => {
    expect(await cspOf(undefined)).toBe(PUBLIC_CSP);
    expect(await cspOf(false)).toBe(PUBLIC_CSP);
    expect(PUBLIC_CSP).not.toContain("http:");
    expect(PANEL_CSP).not.toContain("http");
  });

  it("no modo local, acrescenta só as fotos dos hosts locais", async () => {
    expect(await cspOf(true)).toBe(LOCAL_PUBLIC_CSP);
    expect(LOCAL_IMAGE_SOURCES).toEqual([
      "http://localhost:*",
      "http://127.0.0.1:*",
      "http://*.localhost:*",
      "http://*.test:*",
    ]);
    const directives = (csp: string) => csp.split("; ").filter((d) => !d.startsWith("img-src"));
    expect(directives(LOCAL_PUBLIC_CSP)).toEqual(directives(PUBLIC_CSP));
    expect(LOCAL_PUBLIC_CSP).toContain(
      `img-src 'self' https: data: ${LOCAL_IMAGE_SOURCES.join(" ")};`,
    );
  });

  it("os estáticos mantêm a CSP isolada no modo local", async () => {
    expect(await cspOf(true, "/assets/base.css")).toBe(await cspOf(false, "/assets/base.css"));
  });
});

/** Site local de verdade: um servidor http: em 127.0.0.1, com o protocolo e o feed. */
interface LocalSite {
  installation: MockInstallation;
  origin: string;
  feedKeys: (string | undefined)[];
  close: () => Promise<void>;
}

async function localSite(): Promise<LocalSite> {
  let installation: MockInstallation | null = null;
  const feedKeys: (string | undefined)[] = [];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const path = (request.url ?? "/").split("?")[0] as string;
      const site = installation as MockInstallation;
      let reply = site.handle(
        request.method ?? "GET",
        path,
        request.headers,
        Buffer.concat(chunks).toString(),
      );
      if (path === FEED_PATH) {
        feedKeys.push(request.headers.authorization);
        const feed = JSON.stringify(feedFixture(site.origin)).replaceAll(
          site.origin.replace("http:", "https:"),
          site.origin,
        );
        reply = { statusCode: 200, data: feed };
      }
      const { statusCode, data } = reply ?? { statusCode: 404, data: "" };
      response.writeHead(statusCode, { "content-type": "application/json" });
      response.end(typeof data === "string" ? data : JSON.stringify(data));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://localhost:${(server.address() as AddressInfo).port}`;
  installation = new MockInstallation(origin);
  return {
    installation,
    origin,
    feedKeys,
    close: () =>
      new Promise((done) => {
        server.close(() => done());
        server.closeAllConnections();
      }),
  };
}

describe("site local por http, de ponta a ponta", () => {
  const PUBLIC_URL = "http://localhost:3000";
  let databaseUrl: string;
  let database: Database;
  let site: LocalSite;
  const keyring = new Keyring([{ id: "k1", key: randomBytes(32) }], "k1");
  const clock = new Clock();
  const apps: FastifyInstance[] = [];

  beforeAll(async () => {
    databaseUrl = await resetTestDatabase();
  });

  beforeEach(async () => {
    database = createDatabase(databaseUrl, { max: 4 });
    for (const table of [auditLog, sessions, accounts, siteConnections]) {
      await database.db.delete(table);
    }
    site = await localSite();
  });

  afterEach(async () => {
    for (const app of apps.splice(0)) await app.close();
    await site.close();
    await database.close();
  });

  async function appWith(localMode: boolean): Promise<FastifyInstance> {
    const safeFetch = createSafeFetch({ allowPrivate: localMode });
    const app = await buildApp({
      config: {
        logLevel: "silent",
        themeDir: null,
        searchTextEnabled: true,
        publicUrlIsHttps: false,
        feedAllowPrivate: localMode,
      },
      checkDatabase: async () => true,
      theme: themeWithLegal(),
      connections: {
        db: database.db,
        keyring,
        safeFetch,
        publicUrl: PUBLIC_URL,
        approval: "auto",
        marketplace: { name: null, regionStates: [], regionCities: [] },
        now: clock.now,
      },
      // O Origin dos POSTs do painel nos testes é o de helpers/panel-app.ts.
      panel: {
        db: database.db,
        keyring,
        publicUrl: "https://vitrine.test",
        safeFetch,
        now: clock.now,
      },
    });
    apps.push(app);
    return app;
  }

  const start = (app: FastifyInstance, origin: string) =>
    app.inject({
      method: "POST",
      url: "/conectar",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: PUBLIC_URL },
      payload: new URLSearchParams({ site: origin, terms: TERMS_VERSION }).toString(),
    });

  async function connect(app: FastifyInstance): Promise<string> {
    const started = await start(app, site.origin);
    expect(started.statusCode, started.body).toBe(200);
    const cookie = started.cookies.find((c) => c.name === "vitrine-conexao")?.value ?? "";
    const back = site.installation.authorize(refreshTarget(started));
    const done = await app.inject({
      method: "GET",
      url: `/conectar/retorno${back.search}`,
      headers: { cookie: `vitrine-conexao=${cookie}` },
    });
    expect(done.statusCode, done.body).toBe(200);
    const [row] = await database.db.select().from(siteConnections);
    expect(row).toMatchObject({ baseUrl: site.origin, status: "approved" });
    return row?.id as string;
  }

  const read = (siteId: string, localMode: boolean) =>
    readSite(
      {
        db: database.db,
        keyring,
        safeFetch: createSafeFetch({ allowPrivate: localMode }),
        limits: { timeoutMs: 5000, maxResponseBytes: 5 * 1024 * 1024, maxOfferBytes: 256 * 1024 },
        readIntervalMs: 3_600_000,
        maxPhotosPerOffer: 20,
        localMode,
        log: { info: () => {}, warn: () => {} } as never,
        now: clock.now,
      },
      siteId,
    );

  it("conecta, é lido, aparece com fotos e links, e a chave é revogada", async () => {
    const app = await appWith(true);
    const prefilled = await app.inject({
      method: "GET",
      url: `/conectar?site=${encodeURIComponent(site.origin)}`,
    });
    expect(prefilled.body).not.toContain("Endereço sem https");

    const siteId = await connect(app);
    expect(await read(siteId, true)).toMatchObject({
      ok: true,
      counts: { seen: 3, rejected: 0, active: 3 },
    });
    expect(site.feedKeys).toEqual([`Bearer ${site.installation.issuedKeys[0]}`]);
    await markPhotosCopied(database.db);

    const rows = await database.db.select().from(offers);
    const sale = rows.find((row) => (row.payload?.photos as unknown[] | undefined)?.length);
    const photos = (sale?.payload?.photos ?? []) as { url: string }[];
    const photo = photos[0]?.url as string;
    const listing = sale?.payload?.url as string;
    expect(photo.startsWith(`${site.origin}/`)).toBe(true);
    expect(listing.startsWith(`${site.origin}/`)).toBe(true);

    const page = await app.inject({ method: "GET", url: `/imovel/${sale?.slug}` });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain(`src="${photo}"`);
    expect(page.body).toContain(`href="${listing}"`);
    expect(page.headers["content-security-policy"]).toBe(LOCAL_PUBLIC_CSP);
    for (const url of ["/", "/busca"]) {
      expect((await app.inject({ method: "GET", url })).body, url).toContain(`src="${photo}"`);
    }

    const key = site.installation.issuedKeys[0] as string;
    const clientId = `${PUBLIC_URL}/oauth/client.json`;
    const safeFetch = createSafeFetch({ allowPrivate: true });
    await revokeKeyAtOrigin(site.origin, clientId, key, safeFetch, true);
    expect(site.installation.revocations[0]?.get("token")).toBe(key);
  });

  it("com o modo desligado, /conectar recusa, o feed não é lido e as páginas somem", async () => {
    const siteId = await connect(await appWith(true));
    await read(siteId, true);
    const requests = site.feedKeys.length;
    const metadata = site.installation.metadataRequests;

    const app = await appWith(false);
    const refused = await start(app, site.origin);
    expect(refused.statusCode).toBe(422);
    expect(refused.body).toContain("Endereço sem https");
    expect(await read(siteId, false)).toMatchObject({ ok: false, code: "not_https" });
    expect(site.feedKeys.length).toBe(requests);
    expect(site.installation.metadataRequests).toBe(metadata);

    const rows = await database.db.select().from(offers).where(eq(offers.siteId, siteId));
    for (const row of rows) {
      const page = await app.inject({ method: "GET", url: `/imovel/${row.slug}` });
      expect(page.statusCode).toBe(404);
    }
    const search = await app.inject({ method: "GET", url: "/busca" });
    expect(search.body).not.toContain(site.origin);
  });

  it("no modo local, /conectar recusa http de um host que não é local", async () => {
    const refused = await start(await appWith(true), "http://imobiliaria.example.com");
    expect(refused.statusCode).toBe(422);
    expect(refused.body).toContain("Endereço sem https");
  });

  it("o painel avisa em toda tela com sessão enquanto o modo estiver ligado", async () => {
    const notice = "Modo local ligado.";
    for (const localMode of [true, false]) {
      const app = await appWith(localMode);
      const ctx = { app, database, keyring, clock, logs: [], close: async () => {} };
      const { browser } = await activeAccount(ctx, localMode ? "admin1" : "admin2", "admin");
      for (const url of ["/painel", "/painel/sites", "/painel/contas", "/painel/auditoria"]) {
        const response = await browser.get(url);
        expect(response.statusCode, url).toBe(200);
        expect(response.body.includes(notice), url).toBe(localMode);
        expect(response.headers["content-security-policy"]).toBe(PANEL_CSP);
      }
    }
  });
});

describe("inicialização", () => {
  // O processo inteiro, e não só loadConfig: nenhuma entrada pode subir com o modo ligado.
  it.each(["src/web.ts", "src/worker.ts"])(
    "%s não inicia com PUBLIC_URL pública e o modo ligado",
    (entry) => {
      const result = spawnSync(process.execPath, ["--import", "tsx", entry], {
        encoding: "utf8",
        timeout: 30_000,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: process.env.HOME ?? "/tmp",
          DATABASE_URL: "postgres://localhost:1/vitrine",
          PUBLIC_URL: "https://vitrine.example.com",
          FEED_KEYS: `k1:${randomBytes(32).toString("base64")}`,
          FEED_KEY_ACTIVE: "k1",
          FEED_ALLOW_PRIVATE: "true",
        },
      });
      expect(result.status).toBe(1);
      expect(`${result.stdout}${result.stderr}`).toContain("FEED_ALLOW_PRIVATE: só em");
    },
    40_000,
  );
});
