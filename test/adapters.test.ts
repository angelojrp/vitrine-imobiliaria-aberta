import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { listAudit } from "../src/audit/log.js";
import {
  accounts,
  auditLog,
  offerPhotos,
  offers,
  sessions,
  siteConnections,
} from "../src/db/schema.js";
import { type FeedReadDependencies, readSite } from "../src/feed/read.js";
import { createSafeFetch, type SafeFetch, SafeFetchError } from "../src/net/safe-fetch.js";
import { agentOfferCondition, countVisibleOffers } from "../src/offers/visibility.js";
import { claimPhotoSites, copySitePhotos } from "../src/photos/copy.js";
import { createPhotoSpace } from "../src/photos/space.js";
import { createDiskStorage } from "../src/photos/storage.js";
import { addAdapter } from "../src/sites/adapters.js";
import { pendingRevocations } from "../src/sites/moderation.js";
import { agentSearchView } from "../src/views/panel-sites.js";
import { resetTestDatabase } from "./helpers/db.js";
import { feedFixture } from "./helpers/feed.js";
import { type ActiveAccount, activeAccount, csrfFrom } from "./helpers/panel-app.js";
import { feedPhoto, mockPhotos } from "./helpers/photos.js";
import { connectSite, type SitesTestContext, sitesApp } from "./helpers/sites-app.js";

/**
 * Conexões por adaptador (ADR-017): o cadastro no painel, a exceção de rede restrita a
 * ADAPTER_ORIGINS, a leitura, as fotos, o encerramento e a passagem para o OAuth.
 */

const ADAPTER = "http://adaptador.interno:8080";
const ENDPOINT = `${ADAPTER}/feed/v2/offers`;
const SITE = "https://corretor-adaptado.test";
const KEY = "chave-ficticia-do-adaptador-0001";
const TERMS = "2026-12-10";
const FORM = {
  site: SITE,
  endpoint: ENDPOINT,
  key: KEY,
  authorization: "Contrato fictício de 10/12/2026",
  terms: TERMS,
};

let databaseUrl: string;
let ctx: SitesTestContext;
let adapterFetch: SafeFetch;

beforeAll(async () => {
  databaseUrl = await resetTestDatabase();
});

beforeEach(async () => {
  ctx = await sitesApp(databaseUrl, { adapterOrigins: [ADAPTER] });
  adapterFetch = createSafeFetch({ dispatcher: ctx.agent, onlyOrigins: [ADAPTER] });
  const { db } = ctx.database;
  await db.delete(auditLog);
  await db.delete(sessions);
  await db.delete(accounts);
  await db.delete(siteConnections);
  await db.delete(offerPhotos);
});

afterEach(async () => {
  await ctx.close();
});

const row = async (id: string) => {
  const [found] = await ctx.database.db
    .select()
    .from(siteConnections)
    .where(eq(siteConnections.id, id));
  if (!found) throw new Error("conexão ausente");
  return found;
};

async function submit(account: ActiveAccount, url: string, fields: Record<string, string>) {
  const page = await account.browser.get(url);
  return account.browser.post(url, { _csrf: csrfFrom(page.body, url), ...fields });
}

const idFrom = (location: unknown) => String(location).split("/").at(-1)?.split("?")[0] as string;

/** Cadastra direto, sem passar pela tela. */
async function register(approval: "auto" | "manual" = "auto") {
  return addAdapter(
    { db: ctx.database.db, keyring: ctx.keyring, approval, origins: [ADAPTER] },
    { kind: "cli" },
    FORM,
    TERMS,
    ctx.clock.now(),
  );
}

const deps = (overrides: Partial<FeedReadDependencies> = {}): FeedReadDependencies => ({
  db: ctx.database.db,
  keyring: ctx.keyring,
  safeFetch: ctx.safeFetch,
  adapterFetch,
  limits: { timeoutMs: 5000, maxResponseBytes: 1_000_000, maxOfferBytes: 100_000 },
  readIntervalMs: 4 * 3_600_000,
  maxPhotosPerOffer: 20,
  log: { info: () => {}, warn: () => {} },
  now: ctx.clock.now,
  sleep: async () => {},
  ...overrides,
});

/** O adaptador responde ao próximo pedido do feed e guarda o Authorization recebido. */
function serveFeed(status: number, body: unknown): string[] {
  const keys: string[] = [];
  ctx.agent
    .get(ADAPTER)
    .intercept({ path: (url) => url.startsWith("/feed/v2/offers"), method: "GET" })
    .reply((request) => {
      keys.push((request.headers as Record<string, string>).authorization ?? "");
      return { statusCode: status, data: JSON.stringify(body) };
    });
  return keys;
}

function adapterFeed() {
  const feed = feedFixture(SITE);
  const [first] = feed.offers;
  if (!first) throw new Error("fixture vazio");
  first.photos = [feedPhoto(ADAPTER, "sala", 1, [480, 800, 1200])];
  first.shareWithAgents = true;
  for (const offer of feed.offers.slice(1)) offer.photos = [];
  return feed;
}

describe("cadastro no painel", () => {
  it("só o admin cadastra, e a chave não volta à tela, ao log nem à auditoria", async () => {
    const operator = await activeAccount(ctx, "oper1", "operator");
    expect((await operator.browser.get("/painel/sites/adaptador")).statusCode).toBe(403);
    expect((await operator.browser.get("/painel/sites")).body).not.toContain("Cadastrar um adap");

    const admin = await activeAccount(ctx, "admin1", "admin");
    expect((await admin.browser.get("/painel/sites")).body).toContain("Cadastrar um adaptador");
    const response = await submit(admin, "/painel/sites/adaptador", FORM);
    expect(response.statusCode).toBe(303);
    const id = idFrom(response.headers.location);
    const saved = await row(id);
    expect(saved).toMatchObject({
      kind: "adapter",
      baseUrl: SITE,
      status: "pending",
      feedEndpoint: ENDPOINT,
      connectionTokenHash: null,
      revocationEndpoint: null,
      authorizationNote: FORM.authorization,
      termsVersion: TERMS,
    });
    const detail = await admin.browser.get(String(response.headers.location));
    expect(detail.body).toContain("Por um adaptador cadastrado no painel");
    expect(detail.body).toContain(FORM.authorization);
    expect(detail.body).toContain("Alterar o adaptador");
    expect(detail.body).not.toContain("Avisos de mudança");
    const { rows } = await listAudit(ctx.database.db, { targetId: id });
    expect(rows[0]).toMatchObject({ action: "site.adapter_added", actorUsername: "admin1" });
    expect(rows[0]?.details).toMatchObject({ origin: SITE, adapter: ADAPTER });
    const everywhere = JSON.stringify([saved, rows, ctx.logs, detail.body]);
    expect(everywhere).not.toContain(KEY);
  });

  it("recusa cada campo errado, sem gravar e sem devolver a chave", async () => {
    const admin = await activeAccount(ctx, "admin1", "admin");
    const cases: [Partial<typeof FORM>, RegExp][] = [
      [{ site: "" }, /Informe o endereço/],
      [{ site: "http://corretor.example.com" }, /precisa usar https/],
      [{ endpoint: "nada" }, /endereço do feed não é válido/],
      [{ endpoint: `${ENDPOINT}?x=1` }, /endereço do feed não é válido/],
      [{ endpoint: "http://db:5432/" }, /não está em ADAPTER_ORIGINS/],
      [{ endpoint: "http://adaptador.interno:9090/feed" }, /não está em ADAPTER_ORIGINS/],
      [{ key: "curta" }, /de 16 a 255/],
      [{ authorization: " " }, /Descreva como/],
      [{ authorization: "a".repeat(501) }, /até 500/],
      [{ terms: "" }, /Confirme que o corretor/],
      [{ terms: "outra" }, /Confirme que o corretor/],
    ];
    for (const [change, message] of cases) {
      const response = await submit(admin, "/painel/sites/adaptador", { ...FORM, ...change });
      expect(response.statusCode).toBe(400);
      expect(response.body).toMatch(message);
      expect(response.body).not.toContain(KEY);
    }
    expect(await ctx.database.db.select().from(siteConnections)).toEqual([]);
  });

  it("não duplica o corretor que já conectou o próprio site", async () => {
    const admin = await activeAccount(ctx, "admin1", "admin");
    const site = await connectSite(ctx, { origin: SITE });
    const response = await submit(admin, "/painel/sites/adaptador", FORM);
    expect(response.statusCode).toBe(409);
    expect(response.body).toContain("já tem uma conexão");
    expect((await row(site.id)).kind).toBe("oauth");
    // Nem altera a conexão do corretor como se fosse um adaptador.
    const edit = await admin.browser.get(`/painel/sites/${site.id}/adaptador`);
    expect(edit.headers.location).toBe(`/painel/sites/${site.id}`);
  });

  it("sem ADAPTER_ORIGINS, a tela diz o que fazer e nada é aceito", async () => {
    await ctx.close();
    ctx = await sitesApp(databaseUrl);
    const admin = await activeAccount(ctx, "admin1", "admin");
    const page = await admin.browser.get("/painel/sites/adaptador");
    expect(page.body).toContain("ADAPTER_ORIGINS");
    expect(page.body).not.toContain('name="endpoint"');
    expect((await admin.browser.get("/painel/sites")).body).not.toContain("Cadastrar um adap");
    const list = await admin.browser.get("/painel/contas");
    const forced = await admin.browser.post("/painel/sites/adaptador", {
      _csrf: csrfFrom(list.body),
      ...FORM,
    });
    expect(forced.body).toContain("ADAPTER_ORIGINS");
    expect(forced.statusCode).toBe(400);
  });

  it("a alteração mantém a chave vazia, invalida a leitura em andamento e reabre a encerrada", async () => {
    const admin = await activeAccount(ctx, "admin1", "admin");
    const { id } = await register("manual");
    const before = await row(id);
    const url = `/painel/sites/${id}/adaptador`;
    const kept = await submit(admin, url, { ...FORM, key: "", endpoint: `${ADAPTER}/outro` });
    expect(kept.statusCode).toBe(303);
    const after = await row(id);
    expect(after.keyCiphertext).toBe(before.keyCiphertext);
    expect(after).toMatchObject({
      feedEndpoint: `${ADAPTER}/outro`,
      keyVersion: before.keyVersion + 1,
      status: "pending",
    });

    const detail = await admin.browser.get(`/painel/sites/${id}`);
    await admin.browser.post(`/painel/sites/${id}/recusar`, { _csrf: csrfFrom(detail.body) });
    // Sem chave guardada, ela volta a ser obrigatória; e a recusa não se desfaz sozinha.
    const missing = await submit(admin, url, { ...FORM, key: "" });
    expect(missing.statusCode).toBe(400);
    expect((await submit(admin, url, FORM)).statusCode).toBe(303);
    expect((await row(id)).status).toBe("pending");
  });
});

describe("leitura, fotos e fim da conexão", () => {
  it("lê com a chave, mostra as ofertas e copia as fotos da rede interna", async () => {
    const { db } = ctx.database;
    const { id } = await register();
    const keys = serveFeed(200, adapterFeed());
    expect(await readSite(deps(), id)).toMatchObject({ ok: true, result: "ok" });
    expect(keys).toEqual([`Bearer ${KEY}`]);
    const requests = mockPhotos(ctx.agent, ADAPTER);
    const dir = await mkdtemp(path.join(tmpdir(), "vitrine-adaptador-"));
    try {
      const [claim] = await claimPhotoSites(db, 1, ctx.clock.now());
      if (!claim) throw new Error("nenhum site com fotos");
      const copied = await copySitePhotos(
        {
          db,
          safeFetch: ctx.safeFetch,
          adapterFetch,
          storage: createDiskStorage(dir),
          space: createPhotoSpace({ db, dir, maxBytes: 1e9 }),
          log: { info: () => {}, warn: () => {}, error: () => {} },
          now: ctx.clock.now,
        },
        claim,
      );
      expect(copied).toMatchObject({ copied: 1, failed: 0 });
      expect(requests.every(({ headers }) => headers.authorization === undefined)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    const rule = { now: ctx.clock.now() };
    expect(await countVisibleOffers(db, rule)).toBeGreaterThan(0);
    // O adaptador mandou shareWithAgents: true, e mesmo assim nada vai a agentes.
    const toAgents = await db
      .select({ id: offers.id })
      .from(offers)
      .innerJoin(siteConnections, eq(siteConnections.id, offers.siteId))
      .where(agentOfferCondition(rule));
    expect(toAgents).toEqual([]);
    const view = agentSearchView(await row(id), 0, ctx.clock.now(), 72 * 3_600_000);
    expect(view.label).toBe("Fora: adaptador");
  });

  it("sem a origem na lista, a leitura falha sem retirar ofertas e o painel diz por quê", async () => {
    const { id } = await register();
    serveFeed(200, adapterFeed());
    await readSite(deps(), id);
    const closed = createSafeFetch({ dispatcher: ctx.agent, onlyOrigins: [] });
    const { adapterFetch: _none, ...without } = deps();
    for (const reading of [deps({ adapterFetch: closed }), without]) {
      expect(await readSite(reading, id)).toMatchObject({ ok: false, code: "not_listed" });
    }
    expect(await row(id)).toMatchObject({
      status: "approved",
      offerCount: 3,
      lastError: "a origem do adaptador não está em ADAPTER_ORIGINS",
    });
  });

  it("as mensagens de falha falam do adaptador, e o 401 encerra", async () => {
    const { id } = await register();
    serveFeed(404, {});
    await readSite(deps(), id);
    expect((await row(id)).lastError).toBe("o adaptador respondeu HTTP 404");
    serveFeed(200, { ...adapterFeed(), version: "1.0" });
    await readSite(deps(), id);
    expect((await row(id)).lastError).toContain("o adaptador precisa servir a v2");
    serveFeed(401, {});
    await readSite(deps(), id);
    const ended = await row(id);
    expect(ended).toMatchObject({ status: "ended", keyCiphertext: null });
    expect(ended.lastError).toContain("o adaptador recusou a chave");
  });

  it("encerrar apaga a chave e as ofertas, sem revogação", async () => {
    const admin = await activeAccount(ctx, "admin1", "admin");
    const { id } = await register();
    serveFeed(200, adapterFeed());
    await readSite(deps(), id);
    const detail = await admin.browser.get(`/painel/sites/${id}`);
    const response = await admin.browser.post(`/painel/sites/${id}/encerrar`, {
      _csrf: csrfFrom(detail.body),
    });
    expect(response.headers.location).toBe(`/painel/sites/${id}?feito=encerrada`);
    expect(await row(id)).toMatchObject({
      status: "ended",
      keyCiphertext: null,
      keyLast4: null,
      revocationPending: false,
      offerCount: 0,
    });
    expect(await pendingRevocations(ctx.database.db)).toEqual([]);
  });

  it("quando o corretor conecta o próprio site, a conexão passa a ser dele", async () => {
    const { id } = await register();
    serveFeed(200, adapterFeed());
    await readSite(deps(), id);
    const site = await connectSite(ctx, { origin: SITE });
    expect(site.id).toBe(id);
    expect(await row(id)).toMatchObject({
      kind: "oauth",
      authorizationNote: null,
      status: "approved",
      feedEndpoint: `${SITE}/api/marketplace/v2/offers`,
    });
    const { rows } = await listAudit(ctx.database.db, { targetId: id });
    expect(rows[0]).toMatchObject({
      action: "site.reconnected",
      details: { replacedAdapter: true },
    });
  });

  it("com e sem www. é o mesmo corretor, nos dois sentidos", async () => {
    const www = SITE.replace("https://", "https://www.");
    const { id } = await register();
    const site = await connectSite(ctx, { origin: www });
    expect(site.id).toBe(id);
    expect(await row(id)).toMatchObject({ kind: "oauth", baseUrl: www });
    await expect(register()).rejects.toMatchObject({ code: "site_exists" });
  });

  it("um site conectado por OAuth não aponta fotos para o adaptador", async () => {
    const site = await connectSite(ctx, { origin: SITE, approval: "auto" });
    ctx.agent
      .get(SITE)
      .intercept({ path: (url) => url.startsWith("/api/marketplace"), method: "GET" })
      .reply(200, adapterFeed());
    await readSite(deps(), site.id);
    const photos = await ctx.database.db.select().from(offerPhotos);
    expect(photos).toEqual([]);
  });
});

describe("cliente dos adaptadores", () => {
  it("só fala com as origens listadas, sem credenciais e sem redirecionamento", async () => {
    const request = (url: string) => adapterFetch({ url, timeoutMs: 1000, maxBytes: 100 });
    for (const url of [
      "http://adaptador.interno/feed",
      "http://adaptador.interno:8081/feed",
      "https://adaptador.interno:8080/feed",
      "http://169.254.169.254/",
      "https://corretor-adaptado.test/",
    ]) {
      await expect(request(url)).rejects.toEqual(new SafeFetchError("not_listed"));
    }
    await expect(request("http://u:p@adaptador.interno:8080/")).rejects.toEqual(
      new SafeFetchError("invalid_url"),
    );
    await expect(request("nada")).rejects.toEqual(new SafeFetchError("invalid_url"));
    ctx.agent
      .get(ADAPTER)
      .intercept({ path: "/volta", method: "GET" })
      .reply(302, "", { headers: { location: "http://169.254.169.254/" } });
    await expect(request(`${ADAPTER}/volta`)).rejects.toEqual(new SafeFetchError("redirect"));
  });
});
