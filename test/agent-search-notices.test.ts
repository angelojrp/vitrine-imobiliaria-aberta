import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { FeedLimits } from "../src/config.js";
import { countUnpublished } from "../src/connections/status.js";
import {
  accounts,
  auditLog,
  offerPublication,
  offers,
  sessions,
  siteConnections,
} from "../src/db/schema.js";
import { type FeedReadDependencies, readSite } from "../src/feed/read.js";
import { changeStatus } from "../src/sites/moderation.js";
import {
  AGENT_AUTHORIZATION_HINT,
  approvedMessage,
  DEFAULT_STATUS_MESSAGES,
  MAX_STATUS_MESSAGE,
} from "../src/sites/states.js";
import { resetTestDatabase } from "./helpers/db.js";
import { feedFixture, feedPage, mockFeed } from "./helpers/feed.js";
import { schemaErrors } from "./helpers/marketplace-schemas.js";
import { activeAccount } from "./helpers/panel-app.js";
import { markPhotosCopied } from "./helpers/photos.js";
import {
  connectSite,
  getStatus,
  type SitesTestContext,
  sitesApp,
  type TestSite,
} from "./helpers/sites-app.js";

/**
 * O que corretores e operador veem sobre a busca por agentes de IA (ADR-015; #134): a
 * orientação no status, o aviso em /conectar, a situação no painel e os modelos legais.
 */

const HOUR = 3_600_000;

const LIMITS: FeedLimits = {
  timeoutMs: 5000,
  maxResponseBytes: 5 * 1024 * 1024,
  maxOfferBytes: 256 * 1024,
};

let databaseUrl: string;
let ctx: SitesTestContext;
let opened = false;

beforeAll(async () => {
  databaseUrl = await resetTestDatabase();
});

async function open(options: Parameters<typeof sitesApp>[1] = {}) {
  ctx = await sitesApp(databaseUrl, options);
  opened = true;
}

async function close() {
  if (!opened) return;
  opened = false;
  await ctx.close();
}

afterEach(close);

async function start(agentSearch: boolean) {
  await open({ agentSearch });
  const db = ctx.database.db;
  await db.delete(auditLog);
  await db.delete(sessions);
  await db.delete(accounts);
  await db.delete(siteConnections);
}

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

/** Uma passada completa; `mark` undefined deixa o campo shareWithAgents de fora. */
async function read(site: TestSite, mark?: boolean) {
  const list = feedFixture(site.origin).offers.map((offer) =>
    mark === undefined ? offer : { ...offer, shareWithAgents: mark },
  );
  mockFeed(ctx.agent, site.origin, { body: feedPage(site.origin, list, null) });
  expect((await readSite(deps(), site.id)).ok).toBe(true);
  await markPhotosCopied(ctx.database.db);
}

async function update(site: TestSite, values: Partial<typeof siteConnections.$inferInsert>) {
  await ctx.database.db.update(siteConnections).set(values).where(eq(siteConnections.id, site.id));
}

async function statusMessage(site: TestSite): Promise<string> {
  const response = await getStatus(ctx, `Bearer ${site.connectionToken}`);
  expect(response.statusCode).toBe(200);
  expect(schemaErrors("connection-status-v1", response.json())).toEqual([]);
  return response.json().message;
}

const hinted = (status: "pending" | "approved") =>
  `${DEFAULT_STATUS_MESSAGES[status]} ${AGENT_AUTHORIZATION_HINT}`;

describe("status da conexão", () => {
  it("orienta o site conectado antes da capacidade, até a marca chegar", async () => {
    await start(true);
    const site = await connectSite(ctx, { approval: "auto" });
    // Ainda não se sabe: nenhuma orientação.
    expect(await statusMessage(site)).toBe(DEFAULT_STATUS_MESSAGES.approved);

    await read(site);
    expect(await statusMessage(site)).toBe(hinted("approved"));
    expect(hinted("approved").length).toBeLessThanOrEqual(MAX_STATUS_MESSAGE);

    ctx.clock.advance(HOUR);
    await read(site, false);
    expect(await statusMessage(site)).toBe(DEFAULT_STATUS_MESSAGES.approved);
  });

  it("vale para aprovada e em análise; a mensagem do operador continua valendo", async () => {
    await start(true);
    const site = await connectSite(ctx);
    await update(site, { agentsAuthorized: false });
    expect(await statusMessage(site)).toBe(hinted("pending"));
    expect(hinted("pending").length).toBeLessThanOrEqual(MAX_STATUS_MESSAGE);

    await update(site, { statusMessage: "Fale com a associação." });
    expect(await statusMessage(site)).toBe("Fale com a associação.");

    await update(site, { status: "suspended", statusMessage: null });
    expect(await statusMessage(site)).toBe(DEFAULT_STATUS_MESSAGES.suspended);
  });

  it("soma a orientação às ofertas escondidas pelo município", async () => {
    await start(true);
    const site = await connectSite(ctx, { approval: "auto" });
    await read(site);
    const { db } = ctx.database;
    await db.update(offerPublication).set({ mode: "released" });
    try {
      const { closedCity, unknownCity } = await countUnpublished(db, site.id);
      expect(closedCity + unknownCity).toBeGreaterThan(0);
      expect(await statusMessage(site)).toBe(
        `${approvedMessage({ closedCity, unknownCity })} ${AGENT_AUTHORIZATION_HINT}`,
      );
    } finally {
      await db.update(offerPublication).set({ mode: "all" });
    }
  });

  it("não muda com a busca desligada", async () => {
    await start(false);
    const site = await connectSite(ctx, { approval: "auto" });
    await read(site);
    expect(await statusMessage(site)).toBe(DEFAULT_STATUS_MESSAGES.approved);
  });
});

describe("/conectar", () => {
  const NOTICE = "também podem aparecer em agentes de IA";

  async function form(agentSearch: boolean | undefined, url = "/conectar") {
    await close();
    await open(agentSearch === undefined ? {} : { agentSearch });
    const response = await ctx.app.inject({ method: "GET", url });
    expect(response.statusCode).toBe(200);
    return response.body;
  }

  it("avisa só com a busca ligada", async () => {
    const off = await form(false);
    expect(off).not.toContain("agentes");
    expect(await form(undefined)).toBe(off);
    expect(await form(true)).toContain(NOTICE);
  });

  it("avisa também quando o endereço vem da instalação", async () => {
    const url = "/conectar?site=https%3A%2F%2Fimobiliaria.example.com";
    expect(await form(true, url)).toContain(NOTICE);
  });
});

describe("painel", () => {
  async function pages(site: TestSite, username = "oper1") {
    const operator = await activeAccount(ctx, username, "operator");
    return {
      list: async () => (await operator.browser.get("/painel/sites")).body,
      detail: async () => (await operator.browser.get(`/painel/sites/${site.id}`)).body,
    };
  }

  it("distingue na busca, sem autorização, sem leitura recente e suspenso", async () => {
    await start(true);
    const site = await connectSite(ctx, { approval: "auto" });
    const panel = await pages(site);
    const shows = async (label: string) => {
      expect(await panel.list()).toContain(label);
      expect(await panel.detail()).toContain(label);
    };

    await shows("Fora: sem leitura recente");

    await read(site);
    await shows("Fora: não autorizou");
    expect(await panel.detail()).toContain("0.12.0 ou superior");

    await read(site, true);
    await shows("Na busca");
    expect(await panel.list()).toContain("Agentes de IA");
    expect(await panel.detail()).toContain("3 ofertas podem ser entregues a agentes de IA.");

    ctx.clock.advance(25 * HOUR);
    const later = await pages(site, "oper2");
    expect(await later.list()).toContain("Fora: sem leitura recente");

    await read(site, false);
    expect(await later.detail()).toContain("Fora: sem oferta liberada");

    await changeStatus(
      ctx.database.db,
      { kind: "cli" },
      site.id,
      "suspend",
      undefined,
      ctx.clock.now(),
    );
    expect(await later.list()).toContain("Fora: suspensa");
    expect(await later.detail()).toContain("Fora: suspensa");
  });

  it("mostra quem ainda não se sabe e quem aguarda aprovação", async () => {
    await start(true);
    const site = await connectSite(ctx, { approval: "auto" });
    await update(site, { lastSuccessAt: ctx.clock.now() });
    const panel = await pages(site);
    expect(await panel.detail()).toContain("Fora: ainda não se sabe");

    await update(site, { status: "pending" });
    expect(await panel.detail()).toContain("Fora: aguarda aprovação");
  });

  it("não muda com a busca desligada", async () => {
    await start(false);
    const site = await connectSite(ctx, { approval: "auto" });
    await read(site, true);
    const panel = await pages(site);
    for (const body of [await panel.list(), await panel.detail()]) {
      expect(body).not.toContain("agentes de IA");
      expect(body).not.toContain("Agentes de IA");
      expect(body).not.toContain("Na busca");
    }
    expect(await ctx.database.db.select().from(offers)).not.toHaveLength(0);
  });
});

describe("modelos legais", () => {
  const model = (name: string) =>
    readFileSync(new URL(`../docs/modelos/${name}`, import.meta.url), "utf8").replace(/\s+/g, " ");

  it("dizem, em trecho opcional, que as ofertas podem ser entregues a agentes de IA", () => {
    for (const name of ["politica-de-privacidade.md", "termo-de-adesao.md"]) {
      expect(model(name), name).toContain("[Opcional:");
      expect(model(name), name).toContain("podem ser entregues a agentes de IA");
    }
  });
});
