import { randomUUID } from "node:crypto";
import rateLimit from "@fastify/rate-limit";
import { eq, sql } from "drizzle-orm";
import Fastify from "fastify";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type ApiKeyRequester, createApiKey, listApiKeys, revokeApiKey } from "../src/api/keys.js";
import { API_VERSION, encodeCursor } from "../src/api/page.js";
import { listAudit } from "../src/audit/log.js";
import { API_KEY_RATE_LIMIT, registerApiGuard } from "../src/authz/api-guard.js";
import { countByCity } from "../src/cities/counts.js";
import {
  API_SCOPES,
  type ApiScope,
  accounts,
  apiKeys,
  auditLog,
  type ConnectionStatus,
  offerPublication,
  offers,
  releasedCities,
  sessions,
  siteConnections,
} from "../src/db/schema.js";
import { resetTestDatabase } from "./helpers/db.js";
import { feedFixture } from "./helpers/feed.js";
import { type ActiveAccount, activeAccount, Browser, csrfFrom } from "./helpers/panel-app.js";
import { CONTRACT, CONTRACT_EXAMPLES, contractErrors } from "./helpers/read-api-schemas.js";
import {
  connectSite,
  type SitesTestContext,
  sitesApp,
  type TestSite,
} from "./helpers/sites-app.js";

/** API de leitura (ADR-014, #128): contrato, chaves, escopos, limites e o que nunca sai. */

const CAMPINAS = 3509502;
const SALVADOR = 2927408;
const RECIFE = 2611606;
const CITIES = "/api/v1/municipios";
const CONNECTIONS = "/api/v1/conexoes";
const PANEL = "/painel/chaves-da-api";

let databaseUrl: string;
let ctx: SitesTestContext;
let admin: ApiKeyRequester;

beforeAll(async () => {
  databaseUrl = await resetTestDatabase();
});

beforeEach(async () => {
  ctx = await sitesApp(databaseUrl);
  const { db } = ctx.database;
  await db.delete(apiKeys);
  await db.delete(auditLog);
  await db.delete(sessions);
  await db.delete(accounts);
  await db.delete(siteConnections);
  await db.delete(releasedCities);
  await db
    .update(offerPublication)
    .set({ mode: "all", thresholdAdvertisers: 3, thresholdOffers: 20 });
  const accountId = randomUUID();
  await db.insert(accounts).values({
    id: accountId,
    username: "dona",
    displayName: "Dona Fictícia",
    role: "admin",
    status: "pending",
    createdAt: ctx.clock.now(),
    updatedAt: ctx.clock.now(),
  });
  admin = { kind: "account", accountId, ip: "198.51.100.7" };
});

afterEach(async () => {
  await ctx.close();
});

const hoursAgo = (hours: number) => new Date(ctx.clock.now().getTime() - hours * 3_600_000);

let names = 0;
const newKey = (scopes: readonly ApiScope[] = API_SCOPES) =>
  createApiKey(ctx.database.db, admin, { name: `sistema ${++names}`, scopes }, ctx.clock.now());

function call(url: string, key: string | null, headers: Record<string, string> = {}, ip?: string) {
  return ctx.app.inject({
    method: "GET",
    url,
    headers: { ...(key === null ? {} : { authorization: `Bearer ${key}` }), ...headers },
    ...(ip ? { remoteAddress: ip } : {}),
  });
}

const pathOf = (url: string) => url.replace("/api/v1", "").split("?")[0] as string;

/** Chama, confere o contrato e devolve o documento. */
async function read(url: string, key: string) {
  const response = await call(url, key);
  expect(response.statusCode, response.body).toBe(200);
  const document = response.json();
  expect(contractErrors(pathOf(url), 200, document)).toEqual([]);
  return document;
}

async function site(status: ConnectionStatus = "approved"): Promise<TestSite> {
  const created = await connectSite(ctx, { approval: "auto" });
  await ctx.database.db
    .update(siteConnections)
    .set({
      status,
      lastReadAt: hoursAgo(1),
      lastSuccessAt: hoursAgo(1),
      advertiser: feedFixture(created.origin).advertiser,
    })
    .where(eq(siteConnections.id, created.id));
  return created;
}

async function addOffers(
  target: TestSite,
  cityCode: number | null,
  total = 1,
  { confirmed = true, photos = true } = {},
): Promise<void> {
  const payload = feedFixture(target.origin).offers[0] as Record<string, unknown>;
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
      priceCents: 987_654_00,
      publishedAt,
      payload,
      payloadHash: "0".repeat(64),
      searchVector: sql`''::tsvector`,
      searchTerms: "casa",
      photosReadyAt: photos ? publishedAt : null,
    });
  }
}

/** Dois sites aprovados e um pendente, com ofertas visíveis, escondidas e sem município. */
async function scenario() {
  const [first, second, pending] = [await site(), await site(), await site("pending")];
  await addOffers(first, CAMPINAS, 3);
  await addOffers(first, CAMPINAS, 1, { confirmed: false });
  await addOffers(first, SALVADOR, 2);
  await addOffers(first, null, 2);
  await addOffers(second, CAMPINAS, 1, { photos: false });
  await addOffers(second, RECIFE, 1);
  await addOffers(pending, RECIFE, 4);
  const { db } = ctx.database;
  await db.insert(releasedCities).values({ cityCode: CAMPINAS, releasedAt: ctx.clock.now() });
  await db.update(offerPublication).set({ mode: "released", thresholdOffers: 7 });
  return { first, second, pending };
}

describe("contrato publicado", () => {
  it("tem exemplos que passam nele e a versão que a API informa", () => {
    expect(CONTRACT_EXAMPLES.map(([path, name]) => `${path} ${name}`)).toEqual([
      "/municipios page",
      "/conexoes firstPage",
      "/conexoes lastPage",
    ]);
    for (const [path, name, value] of CONTRACT_EXAMPLES) {
      expect(contractErrors(path, 200, value), name).toEqual([]);
    }
    expect(CONTRACT.info.version).toBe(`${API_VERSION}.0`);
  });

  it("um campo fora do contrato reprova a conferência", () => {
    const [path, , value] = CONTRACT_EXAMPLES[1] as (typeof CONTRACT_EXAMPLES)[number];
    const page = structuredClone(value) as { connections: Record<string, unknown>[] };
    (page.connections[0] as Record<string, unknown>).keyLast4 = "abcd";
    expect(contractErrors(path, 200, page)).not.toEqual([]);
  });
});

describe("municípios", () => {
  it.each(["all", "released"] as const)("os números são os do painel no modo %s", async (mode) => {
    await scenario();
    await ctx.database.db.update(offerPublication).set({ mode });
    const { key } = await newKey(["cities:read"]);
    const document = await read(CITIES, key);
    const panel = await countByCity(ctx.database.db, { now: ctx.clock.now() });

    expect(document).toMatchObject({
      publicationMode: mode,
      threshold: { advertisers: 3, offers: 7 },
      unresolved: panel.unresolved,
      nextCursor: null,
    });
    expect(document.cities).toEqual([...panel.cities].sort((a, b) => a.code - b.code));
    const campinas = document.cities.find((city: { code: number }) => city.code === CAMPINAS);
    expect(campinas).toMatchObject({
      name: "Campinas",
      state: "SP",
      released: true,
      stored: { advertisers: 2, offers: 5, confirmed: 4 },
      visible: { advertisers: 1, offers: 3 },
      hidden: { advertisers: 2, offers: 2 },
    });
  });

  it("a tela do painel mostra os mesmos números", async () => {
    await scenario();
    const { browser } = await activeAccount(ctx, "oper1", "operator");
    // O relógio andou com a entrada: os dois leem depois dela.
    const document = await read(CITIES, (await newKey()).key);
    const page = (await browser.get("/painel/municipios")).body;
    expect(document.cities).toHaveLength(3);
    for (const city of document.cities) {
      const row = page.split("<tr").find((part) => part.includes(`${city.name} (`)) ?? "";
      const cells = [...row.matchAll(/<td class="num">\s*(\d+)/g)].map((match) => Number(match[1]));
      expect(cells.slice(0, 3), city.name).toEqual([
        city.stored.advertisers,
        city.stored.offers,
        city.stored.confirmed,
      ]);
      expect(row).toContain(city.released ? "badge-released" : "badge-closed");
    }
  });

  it("pagina por código, sem repetir nem pular", async () => {
    await scenario();
    const { key } = await newKey();
    const seen: number[] = [];
    let cursor: string | null = null;
    do {
      const query: string = cursor ? `&cursor=${cursor}` : "";
      const page = await read(`${CITIES}?limit=1${query}`, key);
      expect(page.cities).toHaveLength(1);
      seen.push(page.cities[0].code);
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual([RECIFE, SALVADOR, CAMPINAS]);
  });
});

describe("conexões", () => {
  it("traz o site, o anunciante e as ofertas por município, que somam a contagem do painel", async () => {
    const { first, pending } = await scenario();
    const { key } = await newKey(["connections:read"]);
    const document = await read(CONNECTIONS, key);
    expect(document.connections).toHaveLength(3);
    const found = document.connections.find((c: { id: string }) => c.id === first.id);
    const advertiser = feedFixture(first.origin).advertiser;
    expect(found).toMatchObject({
      url: first.origin,
      status: "approved",
      reconnectedAt: null,
      lastReadAt: hoursAgo(1).toISOString(),
      lastSuccessAt: hoursAgo(1).toISOString(),
      advertiser: { name: advertiser.name, email: advertiser.email ?? null },
      cities: [
        { code: SALVADOR, name: "Salvador", state: "BA", offers: { stored: 2, visible: 0 } },
        { code: CAMPINAS, name: "Campinas", state: "SP", offers: { stored: 4, visible: 3 } },
      ],
      unresolvedOffers: { stored: 2, visible: 0 },
    });
    expect(
      document.connections.find((c: { id: string }) => c.id === pending.id).cities,
    ).toMatchObject([{ code: RECIFE, offers: { stored: 4, visible: 0 } }]);

    const panel = await countByCity(ctx.database.db, { now: ctx.clock.now() });
    for (const city of panel.cities) {
      const parts = document.connections.flatMap(
        (c: { cities: { code: number; offers: { stored: number; visible: number } }[] }) =>
          c.cities.filter((entry) => entry.code === city.code).map((entry) => entry.offers),
      );
      const sum = (field: "stored" | "visible") =>
        parts.reduce(
          (total: number, part: Record<string, number>) => total + (part[field] ?? 0),
          0,
        );
      expect([sum("stored"), sum("visible")]).toEqual([city.stored.offers, city.visible.offers]);
    }
  });

  it.each(["rejected", "ended"] as const)(
    "a conexão %s aparece sem os dados do anunciante",
    async (status) => {
      const closed = await site(status);
      const document = await read(CONNECTIONS, (await newKey()).key);
      expect(document.connections).toMatchObject([{ id: closed.id, status, advertiser: null }]);
    },
  );

  it("anunciante ainda não lido, sem nome ou com endereço perigoso", async () => {
    const target = await site();
    const { key } = await newKey();
    const advertiserWith = async (advertiser: unknown) => {
      await ctx.database.db
        .update(siteConnections)
        .set({ advertiser })
        .where(eq(siteConnections.id, target.id));
      return (await read(CONNECTIONS, key)).connections[0].advertiser;
    };
    expect(await advertiserWith(null)).toBeNull();
    expect(await advertiserWith({ name: " ", url: target.origin })).toBeNull();
    expect(
      await advertiserWith({
        name: "Fictícia",
        url: "javascript:alert(1)",
        creci: "",
        segredo: "x",
      }),
    ).toEqual({ name: "Fictícia", url: null, creci: null, whatsapp: null, email: null });
  });

  it("pagina por id, sem repetir nem pular", async () => {
    const sites = [await site(), await site(), await site()];
    const { key } = await newKey();
    const first = await read(`${CONNECTIONS}?limit=2`, key);
    const last = await read(`${CONNECTIONS}?limit=2&cursor=${first.nextCursor}`, key);
    expect(last.nextCursor).toBeNull();
    expect([...first.connections, ...last.connections].map((c: { id: string }) => c.id)).toEqual(
      sites.map((s) => s.id).sort(),
    );
  });
});

describe("o que nunca sai pela API", () => {
  it("credenciais, anotações, contas, auditoria e conteúdo das ofertas não aparecem", async () => {
    const { first } = await scenario();
    const { db } = ctx.database;
    const [row] = await db
      .update(siteConnections)
      .set({
        notes: "anotação interna fictícia",
        statusMessage: "mensagem do operador fictícia",
        lastError: "erro de leitura fictício",
        advertiser: {
          ...feedFixture(first.origin).advertiser,
          internalNote: "campo desconhecido do feed",
        },
      })
      .where(eq(siteConnections.id, first.id))
      .returning();
    if (!row) throw new Error("site sem linha");
    const created = await newKey();
    const bodies = [
      (await call(CITIES, created.key)).body,
      (await call(CONNECTIONS, created.key)).body,
    ].join("\n");

    const [stored] = await db.select().from(apiKeys);
    const [offer] = await db.select().from(offers).where(eq(offers.siteId, first.id));
    if (!offer) throw new Error("site sem oferta");
    const property = (offer.payload as { property: { title: string; description: string } })
      .property;
    const forbidden: Record<string, string | null | undefined> = {
      "chave do feed": first.key,
      "chave cifrada": row.keyCiphertext,
      "final da chave": row.keyLast4,
      connection_token: first.connectionToken,
      "hash do connection_token": row.connectionTokenHash,
      "endereço do feed": row.feedEndpoint,
      anotação: row.notes,
      "mensagem do operador": row.statusMessage,
      "erro de leitura": row.lastError,
      "campo desconhecido": "campo desconhecido do feed",
      "chave da API": created.key,
      "hash da chave da API": stored?.keyHash,
      "nome da chave da API": created.name,
      "conta do painel": "dona",
      "nome da conta": "Dona Fictícia",
      "id da conta": admin.accountId,
      "IP da auditoria": admin.ip,
      "ação da auditoria": "api_key.created",
      "id da oferta": offer.id,
      "slug da oferta": offer.slug,
      "título da oferta": property.title,
      "descrição da oferta": property.description,
      "preço da oferta": "98765400",
    };
    for (const [what, value] of Object.entries(forbidden)) {
      expect(value, what).toBeTruthy();
      expect(bodies.includes(value as string), what).toBe(false);
    }
  });
});

describe("chave e escopo", () => {
  it("sem chave válida responde 401 antes de consultar os dados", async () => {
    const { key, id } = await newKey();
    // Sem a tabela dos dados, uma consulta daria 500.
    await ctx.database.db.execute(sql`alter table offer_publication rename to guardada`);
    await ctx.database.db.execute(sql`alter table site_connections rename to guardadas`);
    try {
      const attempts: (string | null)[] = [
        null,
        "",
        "curta",
        `vitrine_api_${"A".repeat(43)}`,
        key.slice(0, -1),
        key.slice("vitrine_api_".length),
      ];
      for (const url of [CITIES, CONNECTIONS]) {
        for (const attempt of attempts) {
          const response = await call(url, attempt);
          expect(response.statusCode, `${url} ${attempt}`).toBe(401);
          expect(response.headers["www-authenticate"]).toContain("Bearer");
          expect(response.headers["cache-control"]).toBe("no-store");
          expect(contractErrors(pathOf(url), 401, response.json())).toEqual([]);
        }
        expect((await call(url, key)).statusCode).toBe(500);
      }
      expect((await call(CITIES, null, { authorization: `Basic ${key}` })).statusCode).toBe(401);
    } finally {
      await ctx.database.db.execute(sql`alter table guardada rename to offer_publication`);
      await ctx.database.db.execute(sql`alter table guardadas rename to site_connections`);
    }
    expect(await revokeApiKey(ctx.database.db, admin, id)).not.toBeNull();
  });

  it("a chave na URL não vale e não vai para o log", async () => {
    const { key } = await newKey();
    expect((await call(`${CITIES}?access_token=${key}&key=${key}`, null)).statusCode).toBe(401);
    expect((await call(CITIES, key)).statusCode).toBe(200);
    expect((await call(`${CITIES}?cursor=invalido`, key)).statusCode).toBe(400);
    expect(ctx.logs.join("\n")).toContain("/api/v1/municipios");
    expect(ctx.logs.join("\n")).not.toContain(key);
  });

  it("uma chave sem o escopo recebe 403, e com ele, 200", async () => {
    const cities = await newKey(["cities:read"]);
    const connections = await newKey(["connections:read"]);
    for (const [url, denied, allowed, scope] of [
      [CITIES, connections, cities, "cities:read"],
      [CONNECTIONS, cities, connections, "connections:read"],
    ] as const) {
      const response = await call(url, denied.key);
      expect(response.statusCode).toBe(403);
      expect(response.headers["www-authenticate"]).toContain(`scope="${scope}"`);
      expect(contractErrors(pathOf(url), 403, response.json())).toEqual([]);
      expect((await call(url, allowed.key)).statusCode).toBe(200);
    }
  });

  it("a chave revogada deixa de valer na requisição seguinte", async () => {
    const { key, id } = await newKey();
    const other = await newKey();
    expect((await call(CITIES, key)).statusCode).toBe(200);
    await revokeApiKey(ctx.database.db, admin, id, ctx.clock.now());
    expect((await call(CITIES, key)).statusCode).toBe(401);
    expect((await call(CITIES, other.key)).statusCode).toBe(200);
  });

  it("registra o último uso, no máximo uma vez por minuto", async () => {
    const { key } = await newKey();
    const lastUsed = async () => (await listApiKeys(ctx.database.db))[0]?.lastUsedAt;
    expect(await lastUsed()).toBeNull();
    const start = ctx.clock.now();
    await call(CITIES, key);
    ctx.clock.advance(30_000);
    await call(CITIES, key);
    expect(await lastUsed()).toEqual(start);
    ctx.clock.advance(31_000);
    await call(CITIES, key);
    expect(await lastUsed()).toEqual(ctx.clock.now());
  });

  it("limita os pedidos por chave, sem afetar as outras", async () => {
    const [busy, other] = [await newKey(), await newKey()];
    for (let n = 0; n < API_KEY_RATE_LIMIT.max; n++) {
      // IPs diferentes: o limite é da chave.
      const response = await call(CITIES, busy.key, {}, `198.51.100.${n + 1}`);
      expect(response.statusCode).toBe(200);
    }
    const refused = await call(CITIES, busy.key, {}, "198.51.100.250");
    expect(refused.statusCode).toBe(429);
    expect(refused.headers["retry-after"]).toBe("60");
    expect(contractErrors("/municipios", 429, refused.json())).toEqual([]);
    expect((await call(CITIES, other.key)).statusCode).toBe(200);
    ctx.clock.advance(60_000);
    expect((await call(CITIES, busy.key)).statusCode).toBe(200);
  });

  it("limita por IP também quem não tem chave, nas duas rotas juntas", async () => {
    const ip = "203.0.113.9";
    const statuses: number[] = [];
    for (let n = 0; n < 121; n++) {
      statuses.push((await call(n % 2 ? CITIES : CONNECTIONS, null, {}, ip)).statusCode);
    }
    expect(statuses.slice(0, 120).every((status) => status === 401)).toBe(true);
    const refused = await call(CITIES, null, {}, ip);
    expect(statuses[120]).toBe(429);
    expect(refused.headers["retry-after"]).toBeDefined();
    expect(refused.headers["cache-control"]).toBe("no-store");
    expect(contractErrors("/municipios", 429, refused.json())).toEqual([]);
  });
});

describe("pedidos inválidos", () => {
  it("limit e cursor fora do formato respondem 400", async () => {
    const { key } = await newKey();
    for (const url of [CITIES, CONNECTIONS]) {
      const otherCollection =
        url === CITIES ? encodeCursor(randomUUID()) : encodeCursor(String(CAMPINAS));
      for (const query of [
        "limit=0",
        "limit=201",
        "limit=dez",
        "limit=1&limit=2",
        "cursor=",
        "cursor=a&cursor=b",
        `cursor=${"A".repeat(200)}`,
        `cursor=${otherCollection}`,
      ]) {
        const response = await call(`${url}?${query}`, key);
        expect(response.statusCode, `${url}?${query}`).toBe(400);
        expect(contractErrors(pathOf(url), 400, response.json())).toEqual([]);
      }
      expect((await call(`${url}?limit=200&desconhecido=1`, key)).statusCode).toBe(200);
    }
  });

  it("caminho ou método que não existe responde em JSON, e só depois da chave", async () => {
    const { key } = await newKey();
    expect((await call("/api/v1/ofertas", null)).statusCode).toBe(401);
    const missing = await call("/api/v1/ofertas", key);
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: "not_found" });
    const post = await ctx.app.inject({
      method: "POST",
      url: CITIES,
      headers: { authorization: `Bearer ${key}` },
    });
    expect(post.statusCode).toBe(404);
  });

  it("a rota sem escopo declarado é negada por padrão", async () => {
    const { key } = await newKey();
    const app = Fastify();
    await app.register(rateLimit, { global: false });
    registerApiGuard(app, { db: ctx.database.db, now: ctx.clock.now });
    app.get("/esquecida", async () => "conteúdo secreto");
    const response = await app.inject({
      url: "/esquecida",
      headers: { authorization: `Bearer ${key}` },
    });
    await app.close();
    expect(response.statusCode).toBe(403);
    expect(response.body).not.toContain("conteúdo secreto");
  });
});

describe("chaves no painel", () => {
  const create = async ({ browser }: ActiveAccount, fields: Record<string, string>) => {
    const page = await browser.get(PANEL);
    expect(page.statusCode).toBe(200);
    return browser.post(PANEL, { _csrf: csrfFrom(page.body, PANEL), ...fields });
  };
  const keyIn = (html: string) => /vitrine_api_[A-Za-z0-9_-]{43}/.exec(html)?.[0];

  it("o admin cria, usa, vê o último uso e revoga; a chave aparece uma vez só", async () => {
    const account = await activeAccount(ctx, "admin1", "admin");
    expect((await account.browser.get(PANEL)).body).toContain("Nenhuma chave em vigor");
    const created = await create(account, { name: "  CRM   próprio ", scope_cities: "1" });
    expect(created.statusCode).toBe(200);
    expect(created.headers["cache-control"]).toBe("no-store");
    const key = keyIn(created.body) as string;
    expect(key).toBeDefined();

    const [row] = await ctx.database.db.select().from(apiKeys);
    expect(row).toMatchObject({ name: "CRM próprio", scopes: ["cities:read"] });
    expect(JSON.stringify(row)).not.toContain(key);

    let list = (await account.browser.get(PANEL)).body;
    expect(keyIn(list)).toBeUndefined();
    expect(list).not.toContain(row?.keyHash);
    expect(list).toContain("Nunca usada");
    expect(list).toContain("<td>admin1</td>");
    expect((await call(CITIES, key)).statusCode).toBe(200);
    expect((await call(CONNECTIONS, key)).statusCode).toBe(403);
    list = (await account.browser.get(PANEL)).body;
    expect(list).toContain(">agora</time>");

    const path = `${PANEL}/${row?.id}/revogar`;
    const confirm = await account.browser.get(path);
    expect(confirm.body).toContain("Revogar a chave CRM próprio?");
    expect((await call(CITIES, key)).statusCode).toBe(200);
    const revoked = await account.browser.post(path, { _csrf: csrfFrom(confirm.body, path) });
    expect(revoked.statusCode).toBe(303);
    expect((await call(CITIES, key)).statusCode).toBe(401);
    expect((await account.browser.get(String(revoked.headers.location))).body).toContain(
      "Chave revogada",
    );
    expect((await account.browser.get(path)).statusCode).toBe(404);
    expect((await account.browser.get(`${PANEL}/invalida/revogar`)).statusCode).toBe(404);
    const again = await account.browser.post(path, { _csrf: csrfFrom(list, PANEL) });
    expect(again.statusCode).toBe(404);

    const { rows } = await listAudit(ctx.database.db, { targetType: "api_key" });
    expect(rows.map((entry) => entry.action)).toEqual(["api_key.revoked", "api_key.created"]);
    expect(rows[1]).toMatchObject({
      actorUsername: "admin1",
      targetId: row?.id,
      details: { name: "CRM próprio", scopes: ["cities:read"] },
    });
    expect(JSON.stringify(rows)).not.toContain(key);
    expect(JSON.stringify(rows)).not.toContain(row?.keyHash);
    expect(ctx.logs.join("\n")).not.toContain(key);
  });

  it("recusa nome e acesso inválidos, guardando o que foi digitado", async () => {
    const account = await activeAccount(ctx, "admin1", "admin");
    const noScope = await create(account, { name: "relatório" });
    expect(noScope.statusCode).toBe(400);
    expect(noScope.body).toContain("Escolha pelo menos um acesso");
    expect(noScope.body).toContain('value="relatório"');
    for (const name of ["", "   ", "x".repeat(81), "com\u0007controle"]) {
      const response = await create(account, { name, scope_connections: "1" });
      expect(response.statusCode, JSON.stringify(name)).toBe(400);
      expect(response.body).toMatch(/name="scope_connections"[^>]* checked/);
    }
    expect((await create(account, { name: "relatório", scope_cities: "1" })).statusCode).toBe(200);
    const taken = await create(account, { name: "relatório", scope_cities: "1" });
    expect(taken.statusCode).toBe(409);
    expect(taken.body).toContain("Já existe uma chave com esse nome");
    expect(await ctx.database.db.$count(apiKeys)).toBe(1);
    await expect(
      createApiKey(ctx.database.db, admin, { name: "x", scopes: ["offers:read"] }),
    ).rejects.toThrow("invalid_scopes");
  });

  it("o operador não vê, não cria nem revoga; sem sessão, vai para a entrada", async () => {
    const { id } = await newKey();
    const { browser } = await activeAccount(ctx, "oper1", "operator");
    const home = await browser.get("/painel");
    expect(home.body).not.toContain(PANEL);
    const csrf = csrfFrom(home.body);
    for (const path of [PANEL, `${PANEL}/${id}/revogar`]) {
      expect((await browser.get(path)).statusCode).toBe(403);
      expect((await browser.post(path, { _csrf: csrf })).statusCode).toBe(403);
      expect((await new Browser(ctx.app).get(path)).statusCode).toBe(303);
    }
    expect(await ctx.database.db.$count(apiKeys)).toBe(1);
  });
});
