import { readFileSync } from "node:fs";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FeedLimits } from "../src/config.js";
import { auditLog, offerPhotos, offers, siteConnections } from "../src/db/schema.js";
import { readSite } from "../src/feed/read.js";
import { visibleOffers } from "../src/offers/visibility.js";
import {
  decodeCursor,
  encodeCursor,
  parseSearchRequest,
  searchQuery,
} from "../src/search/params.js";
import { countSearchOffers, HomeOfferList, listRecentOffers } from "../src/search/query.js";
import { changeStatus } from "../src/sites/moderation.js";
import { loadTheme } from "../src/theme/identity.js";
import { buildPresentation } from "../src/theme/presentation.js";
import { buildHomeView } from "../src/views/home.js";
import { buildOfferCards } from "../src/views/search.js";
import { resetTestDatabase } from "./helpers/db.js";
import { type FixtureFeed, type FixtureOffer, feedFixture, mockFeed } from "./helpers/feed.js";
import { activeAccount } from "./helpers/panel-app.js";
import { feedPhoto, markPhotosCopied } from "./helpers/photos.js";
import {
  connectSite,
  type SitesTestContext,
  sitesApp,
  type TestSite,
} from "./helpers/sites-app.js";

const LIMITS: FeedLimits = {
  timeoutMs: 5000,
  maxResponseBytes: 20 * 1024 * 1024,
  maxOfferBytes: 256 * 1024,
};
const DAY = 24 * 3_600_000;
const PORTO_SEGURO = 2925303;
const SALVADOR = 2927408;
const CAMPINAS = 3509502;

let databaseUrl: string;
let ctx: SitesTestContext;

beforeAll(async () => {
  databaseUrl = await resetTestDatabase();
});

async function open(options: Parameters<typeof sitesApp>[1] = {}) {
  ctx = await sitesApp(databaseUrl, options);
  await ctx.database.db.delete(auditLog);
  await ctx.database.db.delete(siteConnections);
}

afterEach(async () => {
  // Os testes de unidade não abrem a aplicação; um teste pode ter fechado a sua.
  await ctx?.close();
  ctx = undefined as never;
});

interface Spec {
  n: number;
  title: string;
  description?: string;
  type?: "house" | "apartment" | "land" | "commercial" | "rural";
  purpose?: "sale" | "rent";
  reais: number;
  cityCode?: number;
  city?: string;
  state?: string;
  neighborhood?: string | null;
  precision?: string;
  bedrooms?: number | null;
  /** Dias antes de "agora" (2026-12-10) em que o corretor atualizou a oferta. */
  updatedDaysAgo?: number;
  /** Dias antes de agora da confirmação de disponibilidade; null = não informada. */
  checkedDaysAgo?: number | null;
  /** Dias antes de agora da publicação. */
  publishedDaysAgo?: number;
  /** Quantas fotos (https) a oferta traz; padrão nenhuma. */
  photos?: number;
}

const NOW = new Date("2026-12-10T12:00:00Z").getTime();
const ago = (days: number) => new Date(NOW - days * DAY).toISOString();
const uuid = (n: number) => `6f1c2a7e-0000-4000-8000-${String(n).padStart(12, "0")}`;

function makeOffer(origin: string, spec: Spec): FixtureOffer {
  const base = structuredClone(feedFixture(origin).offers[0]) as FixtureOffer;
  const updated = ago(spec.updatedDaysAgo ?? 1);
  const checked = spec.checkedDaysAgo === undefined ? updated : spec.checkedDaysAgo;
  return {
    ...base,
    id: uuid(spec.n),
    propertyId: uuid(spec.n + 100_000),
    url: `${origin}/imoveis/${spec.n}`,
    purpose: spec.purpose ?? "sale",
    priceCents: spec.reais * 100,
    property: {
      ...base.property,
      type: spec.type ?? "apartment",
      title: spec.title,
      description: spec.description ?? null,
      bedrooms: spec.bedrooms === undefined ? 2 : spec.bedrooms,
    },
    location: {
      ...base.location,
      precision: spec.precision ?? "neighborhood",
      cityCode: spec.cityCode ?? PORTO_SEGURO,
      city: spec.city ?? "Porto Seguro",
      state: spec.state ?? "BA",
      neighborhood: spec.neighborhood === undefined ? "Centro" : spec.neighborhood,
    },
    attributes: [],
    photos: Array.from({ length: spec.photos ?? 0 }, (_, i) =>
      feedPhoto(origin, `${spec.n}-${i + 1}`, i + 1),
    ),
    publishedAt: ago(spec.publishedDaysAgo ?? 40),
    availabilityCheckedAt:
      checked === null ? null : typeof checked === "string" ? checked : ago(checked),
    updatedAt: updated,
  } as FixtureOffer;
}

async function load(site: TestSite, specs: Spec[]) {
  const feed: FixtureFeed = {
    ...feedFixture(site.origin),
    offers: specs.map((s) => makeOffer(site.origin, s)),
  };
  mockFeed(ctx.agent, site.origin, { body: feed });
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

async function approvedSite(specs: Spec[]) {
  const site = await connectSite(ctx);
  await changeStatus(
    ctx.database.db,
    { kind: "cli" },
    site.id,
    "approve",
    undefined,
    ctx.clock.now(),
  );
  await load(site, specs);
  return site;
}

const decodeEntities = (text: string) =>
  text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");

/** Títulos dos cartões da lista principal, na ordem da página. */
function titles(html: string): string[] {
  const main = html.split("Resultados próximos")[0] ?? html;
  return [...main.matchAll(/class="offer-card-title">([^<]*)</g)].map((m) =>
    decodeEntities(m[1] ?? ""),
  );
}

function suggested(html: string): string[] {
  const part = html.split("Resultados próximos")[1];
  if (!part) return [];
  return [...part.matchAll(/class="offer-card-title">([^<]*)</g)].map((m) =>
    decodeEntities(m[1] ?? ""),
  );
}

async function get(url: string) {
  return ctx.app.inject({ method: "GET", url });
}

/** href do link com o rel dado (prev ou next), ou null. */
function relLink(html: string, rel: "prev" | "next"): string | null {
  const match = new RegExp(`rel="${rel}" href="([^"]+)"`).exec(html);
  return match ? decodeEntities(match[1] as string) : null;
}

const CATALOG: Spec[] = [
  {
    n: 1,
    title: "Apartamento de 3 quartos perto da praia",
    description: "Apartamento ventilado, com varanda e duas vagas.",
    type: "apartment",
    reais: 680_000,
    neighborhood: "Centro",
    updatedDaysAgo: 3,
    bedrooms: 3,
  },
  {
    n: 2,
    title: "Casa com piscina",
    description: "Casa ampla com churrasqueira e quintal.",
    type: "house",
    purpose: "rent",
    reais: 2_500,
    neighborhood: "Village",
    updatedDaysAgo: 5,
  },
  {
    n: 3,
    title: "Terreno plano",
    description: "Lote de esquina, documentação em dia.",
    type: "land",
    reais: 120_000,
    cityCode: SALVADOR,
    city: "Salvador",
    neighborhood: "Pituba",
    updatedDaysAgo: 2,
  },
  {
    n: 4,
    title: "Apartamento mobiliado",
    description: "Pronto para morar, perto do mercado.",
    type: "apartment",
    purpose: "rent",
    reais: 1_800,
    cityCode: SALVADOR,
    city: "Salvador",
    neighborhood: "Itapuã",
    updatedDaysAgo: 1,
  },
  {
    n: 5,
    title: "Casa térrea próxima ao mercado",
    description: "Três quartos e garagem.",
    type: "house",
    reais: 900_000,
    cityCode: CAMPINAS,
    city: "Campinas",
    state: "SP",
    neighborhood: "Cambuí",
    updatedDaysAgo: 4,
  },
  {
    // Disponibilidade confirmada há 60 dias e publicada há 90: fora do limite de 30 dias.
    n: 6,
    title: "Casa antiga sem confirmação",
    type: "house",
    reais: 300_000,
    updatedDaysAgo: 60,
    checkedDaysAgo: 60,
    publishedDaysAgo: 90,
  },
];

describe.each([true, false])("busca com a busca textual %s", (textOn) => {
  beforeEach(async () => {
    await open({ searchText: textOn });
  });

  it("sem filtros lista as ofertas visíveis, da mais recente para a mais antiga", async () => {
    await approvedSite(CATALOG);
    const response = await get("/busca");
    expect(response.statusCode).toBe(200);
    expect(titles(response.body)).toEqual([
      "Apartamento mobiliado",
      "Terreno plano",
      "Apartamento de 3 quartos perto da praia",
      "Casa térrea próxima ao mercado",
      "Casa com piscina",
    ]);
    expect(response.body).toContain('<meta name="robots" content="noindex, follow">');
    expect(response.body).not.toContain("<script");
    expect(response.body.includes('name="q"')).toBe(textOn);
  });

  it("combina município, tipo, finalidade e faixa de preço (todos os filtros valem)", async () => {
    await approvedSite(CATALOG);
    const by = async (query: string) => titles((await get(`/busca?${query}`)).body);

    expect(await by(`municipio=${SALVADOR}`)).toEqual(["Apartamento mobiliado", "Terreno plano"]);
    expect(await by("tipo=casas")).toEqual(["Casa térrea próxima ao mercado", "Casa com piscina"]);
    expect(await by("finalidade=aluguel")).toEqual(["Apartamento mobiliado", "Casa com piscina"]);
    expect(await by("preco_min=100000&preco_max=700000")).toEqual([
      "Terreno plano",
      "Apartamento de 3 quartos perto da praia",
    ]);
    // todos juntos
    expect(
      await by(`municipio=${SALVADOR}&tipo=apartamentos&finalidade=aluguel&preco_max=2000`),
    ).toEqual(["Apartamento mobiliado"]);
    expect(await by(`municipio=${PORTO_SEGURO}&tipo=apartamentos&finalidade=aluguel`)).toEqual([]);
    // os limites da faixa são inclusivos
    expect(await by("preco_min=120000&preco_max=120000")).toEqual(["Terreno plano"]);
  });

  it("mostra o estado vazio com saída quando nada atende", async () => {
    await approvedSite(CATALOG);
    const response = await get("/busca?tipo=rurais");
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain("Nenhum imóvel encontrado");
    expect(response.body).toContain('href="/busca"');
  });

  it("ordena por preço e por atualização", async () => {
    await approvedSite(CATALOG);
    expect(titles((await get("/busca?ordem=menor-preco")).body)).toEqual([
      "Apartamento mobiliado",
      "Casa com piscina",
      "Terreno plano",
      "Apartamento de 3 quartos perto da praia",
      "Casa térrea próxima ao mercado",
    ]);
    expect(titles((await get("/busca?ordem=maior-preco")).body)).toEqual([
      "Casa térrea próxima ao mercado",
      "Apartamento de 3 quartos perto da praia",
      "Terreno plano",
      "Casa com piscina",
      "Apartamento mobiliado",
    ]);
    expect(titles((await get("/busca?ordem=recentes")).body)[0]).toBe("Apartamento mobiliado");
  });

  it("descarta parâmetros inválidos sem erro", async () => {
    await approvedSite(CATALOG);
    const response = await get(
      "/busca?tipo=constructor&finalidade=__proto__&municipio=abc&preco_min=-5&preco_max=1e9&ordem=x&apos=@@@",
    );
    expect(response.statusCode).toBe(200);
    expect(titles(response.body)).toHaveLength(5);
    // repetido (array) também é descartado
    expect((await get("/busca?tipo=casas&tipo=terrenos")).statusCode).toBe(200);
  });

  it("escapa o texto digitado", async () => {
    await approvedSite(CATALOG);
    const response = await get(
      `/busca?q=${encodeURIComponent("<script>alert(1)</script>")}&tipo=casas`,
    );
    expect(response.statusCode).toBe(textOn ? 200 : 301);
    expect(response.body).not.toContain("<script>alert(1)</script>");
  });
});

describe("busca textual ligada", () => {
  beforeEach(async () => {
    await open({ searchText: true });
  });

  const search = async (q: string, extra = "") => get(`/busca?q=${encodeURIComponent(q)}${extra}`);

  it("encontra pelo título, pelo bairro e pela descrição, com ou sem acentos", async () => {
    await approvedSite(CATALOG);
    // título
    expect(titles((await search("piscina")).body)).toEqual(["Casa com piscina"]);
    // bairro, com e sem acento
    expect(titles((await search("Itapuã")).body)).toEqual(["Apartamento mobiliado"]);
    expect(titles((await search("itapua")).body)).toEqual(["Apartamento mobiliado"]);
    expect(titles((await search("CAMBUI")).body)).toEqual(["Casa térrea próxima ao mercado"]);
    // descrição
    expect(titles((await search("churrasqueira")).body)).toEqual(["Casa com piscina"]);
    expect(titles((await search("documentacao")).body)).toEqual(["Terreno plano"]);
    // acento no texto do anúncio, sem acento na busca (e o contrário)
    expect(titles((await search("terrea")).body)).toEqual(["Casa térrea próxima ao mercado"]);
    expect(titles((await search("térrea")).body)).toEqual(["Casa térrea próxima ao mercado"]);
    // plural entende singular
    expect(titles((await search("casas")).body).sort()).toEqual(
      ["Casa com piscina", "Casa térrea próxima ao mercado"].sort(),
    );
    // o tipo em português entra na busca (peso B)
    expect(titles((await search("terreno")).body)).toEqual(["Terreno plano"]);
  });

  it("aceita a sintaxe de busca na web (aspas e exclusão)", async () => {
    await approvedSite(CATALOG);
    expect(titles((await search("mercado -apartamento")).body)).toEqual([
      "Casa térrea próxima ao mercado",
    ]);
    expect(titles((await search('"casa com piscina"')).body)).toEqual(["Casa com piscina"]);
  });

  it("combina o texto com os outros filtros", async () => {
    await approvedSite(CATALOG);
    expect(titles((await search("mercado", `&municipio=${SALVADOR}`)).body)).toEqual([
      "Apartamento mobiliado",
    ]);
    expect(titles((await search("mercado", "&tipo=casas")).body)).toEqual([
      "Casa térrea próxima ao mercado",
    ]);
    expect(titles((await search("mercado", "&preco_max=1000")).body)).toEqual([]);
  });

  it("ordena por relevância: o título pesa mais que a descrição", async () => {
    await approvedSite([
      {
        n: 1,
        title: "Casa simples",
        description: "Perto da praia.",
        reais: 100_000,
        updatedDaysAgo: 1,
      },
      { n: 2, title: "Casa na praia", description: "Ampla.", reais: 100_000, updatedDaysAgo: 5 },
    ]);
    // por padrão, com texto, relevância
    expect(titles((await search("praia")).body)).toEqual(["Casa na praia", "Casa simples"]);
    // pedindo recentes, a ordem muda
    expect(titles((await search("praia", "&ordem=recentes")).body)).toEqual([
      "Casa simples",
      "Casa na praia",
    ]);
    // relevância sem texto cai nos recentes
    expect(titles((await get("/busca?ordem=relevancia")).body)).toEqual([
      "Casa simples",
      "Casa na praia",
    ]);
  });

  it("o formulário envia a ordem padrão vazia: um texto novo ordena por relevância", async () => {
    await approvedSite([
      {
        n: 1,
        title: "Casa simples",
        description: "Perto da praia.",
        reais: 100_000,
        updatedDaysAgo: 1,
      },
      { n: 2, title: "Casa na praia", description: "Ampla.", reais: 100_000, updatedDaysAgo: 5 },
    ]);
    // Sem texto, "Mais recentes" é a padrão e vai sem valor.
    const page = (await get("/busca")).body;
    expect(page).toMatch(/<option value="" selected>Mais recentes<\/option>/);
    expect(page).not.toContain('value="recentes"');
    // O que o navegador envia ao digitar um texto nessa página.
    const submitted = await get(
      "/busca?q=praia&municipio=&tipo=&finalidade=&preco_min=&preco_max=&ordem=",
    );
    expect(titles(submitted.body)).toEqual(["Casa na praia", "Casa simples"]);
    // Com texto, a padrão é a relevância, e "Mais recentes" tem valor próprio.
    expect(submitted.body).toMatch(/<option value="" selected>Mais relevantes<\/option>/);
    expect(submitted.body).toContain('<option value="recentes">Mais recentes</option>');
  });

  it("sugere resultados próximos por trigramas quando nada é encontrado", async () => {
    await approvedSite(CATALOG);
    const response = await search("apartameto");
    expect(response.statusCode).toBe(200);
    expect(titles(response.body)).toEqual([]);
    expect(response.body).toContain("Nenhum imóvel encontrado");
    expect(suggested(response.body)).toEqual(
      expect.arrayContaining(["Apartamento mobiliado", "Apartamento de 3 quartos perto da praia"]),
    );
    // as sugestões respeitam os outros filtros e a visibilidade
    const filtered = await search("apartameto", `&municipio=${SALVADOR}`);
    expect(suggested(filtered.body)).toEqual(["Apartamento mobiliado"]);
    // texto sem nenhuma semelhança: sem sugestões
    expect(suggested((await search("zzzzqqqq")).body)).toEqual([]);
  });

  it("não quebra com só palavras vazias nem com texto sem letras", async () => {
    await approvedSite(CATALOG);
    expect((await search("de a o")).statusCode).toBe(200);
    expect((await search("!!! ---")).statusCode).toBe(200);
  });

  it("mostra os filtros ativos como chips que mantêm os outros e a busca vazia mantém o caminho de volta", async () => {
    await approvedSite(CATALOG);
    const response = await search("casa", "&tipo=casas&finalidade=aluguel&ordem=menor-preco");
    const chips = [...response.body.matchAll(/class="chip" href="([^"]+)"/g)].map((m) =>
      decodeEntities(m[1] ?? ""),
    );
    expect(chips).toEqual([
      "/busca?tipo=casas&finalidade=aluguel&ordem=menor-preco",
      "/busca?q=casa&finalidade=aluguel&ordem=menor-preco",
      "/busca?q=casa&tipo=casas&ordem=menor-preco",
    ]);
    expect(response.body).toContain('class="active-filters-clear" href="/busca"');
    // Cada chip leva a uma busca que funciona.
    for (const chip of chips) expect((await get(chip)).statusCode).toBe(200);

    // Sem resultado, a mensagem e o caminho de volta continuam, com os chips acima.
    const empty = await get("/busca?preco_min=999999999");
    expect(empty.body).toContain("Nenhum imóvel encontrado");
    expect(empty.body).toContain("Ver todos os imóveis");
    expect(empty.body).toContain('class="chip"');
  });

  it("mantém o texto na URL das páginas e no campo", async () => {
    await approvedSite(CATALOG);
    const response = await search("casa", "&ordem=menor-preco");
    expect(response.body).toContain('value="casa"');
    expect(response.body).toContain("Imóveis com “casa”");
  });
});

describe("busca textual desligada", () => {
  beforeEach(async () => {
    await open({ searchText: false });
  });

  it("redireciona q com 301 para a mesma busca sem ele", async () => {
    await approvedSite(CATALOG);
    const response = await get("/busca?q=piscina&tipo=casas&ordem=menor-preco");
    expect(response.statusCode).toBe(301);
    expect(response.headers.location).toBe("/busca?tipo=casas&ordem=menor-preco");
    expect((await get("/busca?q=piscina")).headers.location).toBe("/busca");
    expect((await get("/ba/porto-seguro?q=x")).headers.location).toBe("/ba/porto-seguro");
  });

  it("sem o campo de texto, a busca continua pelos filtros", async () => {
    await approvedSite(CATALOG);
    const response = await get("/busca?tipo=casas");
    expect(response.body).not.toContain('name="q"');
    expect(titles(response.body)).toHaveLength(2);
    const home = await get("/");
    expect(home.body).not.toContain('name="q"');
    expect(home.body).toContain("Ver todos os imóveis");
  });
});

describe("filtro de mínimo de quartos (#86)", () => {
  beforeEach(async () => {
    await open();
  });

  const spec = (n: number, bedrooms: number | null, extra: Partial<Spec> = {}): Spec => ({
    n,
    title: `Imóvel ${n}`,
    bedrooms,
    reais: n * 1_000,
    // mais novas primeiro, sem passar do limite de disponibilidade (30 dias)
    updatedDaysAgo: 1 + n / 4,
    ...extra,
  });
  const BEDROOMS = [
    spec(1, 1),
    spec(2, 2),
    spec(3, 3, { type: "house" }),
    spec(4, 7),
    spec(5, null),
    spec(6, 0),
    spec(7, 4, { purpose: "rent" }),
  ];

  it("traz o mínimo pedido ou mais, sem as ofertas sem a informação", async () => {
    await approvedSite(BEDROOMS);
    const response = await get("/busca?quartos_min=2");
    expect(titles(response.body)).toEqual(["Imóvel 2", "Imóvel 3", "Imóvel 4", "Imóvel 7"]);
    expect(response.body).toContain('<p class="search-total">4 imóveis encontrados</p>');
    expect(response.body).toContain('<option value="2" selected>2 ou mais quartos</option>');
    expect(response.body).toContain("Filtros (1)");
    // sem o filtro, todas voltam
    expect(titles((await get("/busca")).body)).toHaveLength(7);
  });

  it("combina com os outros filtros, com a ordenação e nas páginas por município", async () => {
    await approvedSite(BEDROOMS);
    expect(
      titles((await get("/busca?quartos_min=2&finalidade=venda&ordem=maior-preco")).body),
    ).toEqual(["Imóvel 4", "Imóvel 3", "Imóvel 2"]);
    expect(titles((await get("/busca?quartos_min=2&tipo=casas")).body)).toEqual(["Imóvel 3"]);
    expect(titles((await get("/busca?quartos_min=3&preco_max=4000")).body)).toEqual([
      "Imóvel 3",
      "Imóvel 4",
    ]);
    expect(titles((await get("/busca?q=imovel&quartos_min=4&ordem=menor-preco")).body)).toEqual([
      "Imóvel 4",
      "Imóvel 7",
    ]);
    const city = await get("/ba/porto-seguro?quartos_min=4");
    expect(titles(city.body)).toEqual(["Imóvel 4", "Imóvel 7"]);
  });

  it("o chip remove só o mínimo de quartos, e um valor fora da lista continua no formulário", async () => {
    await approvedSite(BEDROOMS);
    const body = (await get("/busca?finalidade=venda&quartos_min=7")).body;
    expect(titles(body)).toEqual(["Imóvel 4"]);
    expect(body).toContain('<option value="7" selected>7 ou mais quartos</option>');
    expect(decodeEntities(body)).toContain(
      'href="/busca?finalidade=venda">7 ou mais quartos<span class="chip-remove"',
    );
    expect((await get("/busca?quartos_min=1")).body).toContain(">1 quarto ou mais<span");
  });

  it.each(["0", "-1", "101", "2.5", "dois", "", "2&quartos_min=3"])(
    "descarta o valor inválido %j, sem erro",
    async (value) => {
      await approvedSite(BEDROOMS);
      const response = await get(`/busca?quartos_min=${value}`);
      expect(response.statusCode).toBe(200);
      expect(titles(response.body)).toHaveLength(7);
      expect(response.body).not.toContain("Filtros ativos");
    },
  );

  it("mantém o filtro entre as páginas, sem repetir nem pular", async () => {
    await approvedSite(Array.from({ length: 40 }, (_, i) => spec(i + 1, i % 4 === 0 ? null : 3)));
    const first = await get("/busca?quartos_min=3&ordem=menor-preco");
    const next = relLink(first.body, "next") as string;
    expect(next).toContain("quartos_min=3");
    const second = await get(next);
    const all = [...titles(first.body), ...titles(second.body)];
    expect([titles(first.body).length, titles(second.body).length]).toEqual([24, 6]);
    expect(new Set(all).size).toBe(30);
    expect(relLink(second.body, "next")).toBeNull();
  });

  it("a migração preenche os quartos das ofertas já gravadas", async () => {
    await approvedSite([...BEDROOMS, spec(8, 40_000)]);
    const read = () =>
      ctx.database.db
        .select({ offerId: offers.offerId, bedrooms: offers.bedrooms })
        .from(offers)
        .orderBy(offers.offerId);
    const stored = await read();
    // acima do limite da coluna, vale o limite
    expect(stored.map((o) => o.bedrooms)).toEqual([1, 2, 3, 7, null, 0, 4, 32_767]);
    await ctx.database.db.update(offers).set({ bedrooms: null });
    const migration = readFileSync("drizzle/0018_quartos_da_oferta.sql", "utf8");
    await ctx.database.db.execute(sql.raw(migration.split("--> statement-breakpoint")[1] ?? ""));
    expect(await read()).toEqual(stored);
  });

  it("com o hash igual e a coluna diferente, a leitura corrige os quartos", async () => {
    const site = await approvedSite(BEDROOMS);
    // Como ficaria se o worker de uma versão sem a coluna gravasse a oferta depois da migração.
    await ctx.database.db.update(offers).set({ bedrooms: null });
    expect(titles((await get("/busca?quartos_min=1")).body)).toEqual([]);
    await load(site, BEDROOMS);
    expect(titles((await get("/busca?quartos_min=1")).body)).toHaveLength(5);
  });
});

describe("paginação por chave", () => {
  beforeEach(async () => {
    await open();
  });

  /** 55 ofertas, com preços repetidos e datas repetidas para exercitar o desempate. */
  const many: Spec[] = Array.from({ length: 55 }, (_, i) => ({
    n: i + 1,
    title: `Casa número ${String(i + 1).padStart(2, "0")} com quintal`,
    description: i % 2 === 0 ? "quintal grande" : "quintal pequeno",
    type: "house" as const,
    reais: 100_000 + (i % 7) * 10_000,
    updatedDaysAgo: 1 + (i % 11),
  }));

  async function walk(first: string): Promise<string[][]> {
    const pages: string[][] = [];
    let next: string | null = first;
    while (next) {
      const response = await get(next);
      expect(response.statusCode).toBe(200);
      pages.push(titles(response.body));
      next = relLink(response.body, "next");
    }
    return pages;
  }

  it.each([
    ["recentes", "/busca"],
    ["menor preço", "/busca?ordem=menor-preco"],
    ["maior preço", "/busca?ordem=maior-preco"],
    ["relevância", "/busca?q=quintal"],
  ])("percorre tudo, sem repetir nem pular, ordenado por %s", async (_name, url) => {
    await approvedSite(many);
    const pages = await walk(url);
    expect(pages.map((p) => p.length)).toEqual([24, 24, 7]);
    // O total conta todas as páginas, não só a atual (1.4, #61).
    expect((await get(url)).body).toContain('<p class="search-total">55 imóveis encontrados</p>');
    const all = pages.flat();
    expect(new Set(all).size).toBe(55);

    // ida e volta: a anterior de cada página é a página de antes, igual
    let current = url;
    const forward: string[][] = [];
    const prevLinks: (string | null)[] = [];
    for (let i = 0; i < pages.length; i++) {
      const response = await get(current);
      forward.push(titles(response.body));
      prevLinks.push(relLink(response.body, "prev"));
      current = relLink(response.body, "next") ?? "";
    }
    expect(prevLinks[0]).toBeNull();
    const back = prevLinks[2];
    expect(back).not.toBeNull();
    const second = await get(back as string);
    expect(titles(second.body)).toEqual(forward[1]);
    const firstAgain = await get(relLink(second.body, "prev") as string);
    expect(titles(firstAgain.body)).toEqual(forward[0]);
    // voltando para a primeira página, não há mais anterior
    expect(relLink(firstAgain.body, "prev")).toBeNull();
    // e a próxima da página anterior leva de novo à seguinte
    expect(titles((await get(relLink(second.body, "next") as string)).body)).toEqual(forward[2]);
  });

  it("cursor com data fora do calendário é ignorado, sem erro 500", async () => {
    await approvedSite(many);
    const first = titles((await get("/busca")).body);
    const bad = encodeCursor({
      dir: "n",
      id: "6f1c2a7e-0000-4000-8000-000000000001",
      keys: ["2026-99-99T99:99:99Z"],
    });
    const response = await get(`/busca?apos=${bad}`);
    expect(response.statusCode).toBe(200);
    expect(titles(response.body)).toEqual(first);
  });

  it("ordenação por preço respeita a direção (menor primeiro)", async () => {
    await approvedSite(many);
    const pages = await walk("/busca?ordem=menor-preco");
    const prices = pages.flat().map((title) => {
      const n = Number(/número (\d+)/.exec(title)?.[1]);
      return 100_000 + ((n - 1) % 7) * 10_000;
    });
    expect([...prices].sort((a, b) => a - b)).toEqual(prices);
  });

  it("ignora cursor inválido, adulterado ou de outra ordenação", async () => {
    await approvedSite(many);
    const first = await get("/busca");
    const next = relLink(first.body, "next") as string;
    expect(titles((await get("/busca?apos=lixo")).body)).toHaveLength(24);
    // o cursor de recentes não vale na ordenação por preço: volta à primeira página
    const cursor = new URL(next, "https://x.test").searchParams.get("apos");
    const wrong = await get(`/busca?ordem=menor-preco&apos=${cursor}`);
    expect(titles(wrong.body)).toHaveLength(24);
    expect(relLink(wrong.body, "prev")).toBeNull();
  });

  it("mantém os filtros nos links de anterior e próxima", async () => {
    await approvedSite(many);
    const response = await get(
      `/busca?tipo=casas&finalidade=venda&preco_min=1&municipio=${PORTO_SEGURO}`,
    );
    const next = relLink(response.body, "next") as string;
    expect(next).toContain("tipo=casas");
    expect(next).toContain("finalidade=venda");
    expect(next).toContain("preco_min=1");
    expect(next).toContain(`municipio=${PORTO_SEGURO}`);
    expect(next).toContain("apos=");
  });
});

describe("regra de disponibilidade e visibilidade", () => {
  beforeEach(async () => {
    await open();
  });

  it("oculta a oferta com disponibilidade vencida na busca, no município e na página da oferta", async () => {
    await approvedSite(CATALOG);
    expect(titles((await get("/busca")).body)).not.toContain("Casa antiga sem confirmação");
    expect(titles((await get("/ba/porto-seguro/casas")).body)).toEqual(["Casa com piscina"]);
    const [stale] = await ctx.database.db
      .select()
      .from(offers)
      .where(eq(offers.offerId, uuid(6)));
    expect((await get(`/imovel/${stale?.slug}`)).statusCode).toBe(404);
  });

  it("sem confirmação, vale a data de publicação", async () => {
    await approvedSite([
      {
        n: 1,
        title: "Publicada há 10 dias",
        reais: 100_000,
        checkedDaysAgo: null,
        publishedDaysAgo: 10,
      },
      {
        n: 2,
        title: "Publicada há 40 dias",
        reais: 100_000,
        checkedDaysAgo: null,
        publishedDaysAgo: 40,
        updatedDaysAgo: 2,
      },
      {
        n: 3,
        title: "Confirmada ontem",
        reais: 100_000,
        checkedDaysAgo: 1,
        publishedDaysAgo: 400,
        updatedDaysAgo: 3,
      },
    ]);
    expect(titles((await get("/busca")).body).sort()).toEqual(
      ["Confirmada ontem", "Publicada há 10 dias"].sort(),
    );
  });

  it("a oferta some quando o relógio passa do limite e o site ainda é lido", async () => {
    const site = await approvedSite([
      { n: 1, title: "Confirmada há 20 dias", reais: 100_000, checkedDaysAgo: 20 },
    ]);
    expect(titles((await get("/busca")).body)).toEqual(["Confirmada há 20 dias"]);
    // passam 11 dias: a confirmação (31 dias) vence; o site continua lido, mas o feed é o mesmo
    ctx.clock.advance(11 * DAY);
    await ctx.database.db
      .update(siteConnections)
      .set({ lastSuccessAt: ctx.clock.now() })
      .where(eq(siteConnections.id, site.id));
    expect(titles((await get("/busca")).body)).toEqual([]);
  });

  it("sem relógio informado (como no web), a regra usa o now() do banco", async () => {
    const site = await approvedSite([
      { n: 1, title: "Confirmada ontem", reais: 1 },
      { n: 2, title: "Confirmada há 60 dias", reais: 1 },
      { n: 3, title: "Só publicada há 60 dias", reais: 1 },
    ]);
    const db = ctx.database.db;
    await db
      .update(siteConnections)
      .set({ lastSuccessAt: sql`now()` })
      .where(eq(siteConnections.id, site.id));
    const set = (n: number, checked: string, published: string) =>
      db
        .update(offers)
        .set({
          availabilityCheckedAt: sql.raw(checked),
          publishedAt: sql.raw(published),
        })
        .where(eq(offers.offerId, uuid(n)));
    await set(1, "now() - interval '1 day'", "now() - interval '90 days'");
    await set(2, "now() - interval '60 days'", "now() - interval '90 days'");
    await set(3, "null", "now() - interval '60 days'");
    const visible = async (rule: Parameters<typeof visibleOffers>[2]) =>
      (await visibleOffers(db, undefined, rule)).map((row) => row.offerId).sort();
    expect(await visible({})).toEqual([uuid(1)]);
    expect(await visible({ availabilityMaxAgeMs: 90 * DAY })).toEqual([uuid(1), uuid(2), uuid(3)]);
  });

  it("o limite vem da configuração", async () => {
    await ctx.close();
    ctx = undefined as never;
    await open({ availabilityMaxAgeMs: 5 * DAY });
    await approvedSite([
      { n: 1, title: "Confirmada há 3 dias", reais: 100_000, checkedDaysAgo: 3 },
      { n: 2, title: "Confirmada há 8 dias", reais: 100_000, checkedDaysAgo: 8, updatedDaysAgo: 2 },
    ]);
    expect(titles((await get("/busca")).body)).toEqual(["Confirmada há 3 dias"]);
    // O contador do início do painel usa a mesma regra, com o mesmo limite.
    const operator = await activeAccount(ctx, `oper-${Date.now()}`, "operator");
    const home = await operator.browser.get("/painel");
    expect(home.body).toMatch(
      /counter-value">1<\/span><span class="counter-label">Ofertas na vitrine/,
    );
  });

  it("só conexão aprovada aparece (pending e suspended ficam guardadas e ocultas)", async () => {
    const site = await approvedSite(CATALOG);
    expect(titles((await get("/busca")).body)).toHaveLength(5);
    await changeStatus(
      ctx.database.db,
      { kind: "cli" },
      site.id,
      "suspend",
      undefined,
      ctx.clock.now(),
    );
    expect(titles((await get("/busca")).body)).toEqual([]);
    expect((await get("/ba/porto-seguro")).statusCode).toBe(404);
    expect((await get("/")).body).toContain("Ainda não há ofertas publicadas.");
  });

  it("não mostra ofertas retiradas do feed", async () => {
    const site = await approvedSite(CATALOG);
    await load(site, CATALOG.slice(0, 2));
    expect(titles((await get("/busca")).body)).toHaveLength(2);
  });
});

describe("páginas por município e tipo", () => {
  beforeEach(async () => {
    await open();
  });

  it("lista só as ofertas do município, e do tipo quando ele está no caminho", async () => {
    await approvedSite(CATALOG);
    const city = await get("/ba/salvador");
    expect(city.statusCode).toBe(200);
    expect(titles(city.body)).toEqual(["Apartamento mobiliado", "Terreno plano"]);
    expect(city.body).toContain("<h1>Imóveis em Salvador - BA</h1>");
    // página limpa: indexável
    expect(city.body).not.toContain('name="robots"');

    const typed = await get("/ba/salvador/apartamentos");
    expect(typed.statusCode).toBe(200);
    expect(titles(typed.body)).toEqual(["Apartamento mobiliado"]);
    expect(typed.body).toContain("<h1>Apartamentos em Salvador - BA</h1>");
    expect(typed.body).not.toContain('name="robots"');

    expect(titles((await get("/sp/campinas/casas")).body)).toEqual([
      "Casa térrea próxima ao mercado",
    ]);
  });

  it("aplica os outros filtros dentro da página e marca noindex quando há parâmetros", async () => {
    await approvedSite(CATALOG);
    const response = await get("/ba/salvador?finalidade=aluguel");
    expect(titles(response.body)).toEqual(["Apartamento mobiliado"]);
    expect(response.body).toContain('<meta name="robots" content="noindex, follow">');
    // o município do caminho vale mais que o da query
    expect(titles((await get(`/ba/salvador?municipio=${CAMPINAS}`)).body)).toHaveLength(2);
  });

  it("responde 404 sem oferta visível, para UF, município ou tipo inexistentes", async () => {
    await approvedSite(CATALOG);
    expect((await get("/sp/sao-paulo")).statusCode).toBe(404); // existe no IBGE, sem oferta
    expect((await get("/ba/salvador/rurais")).statusCode).toBe(404); // tipo sem oferta
    expect((await get("/ba/salvador/castelos")).statusCode).toBe(404); // tipo fora da lista
    expect((await get("/ba/constructor")).statusCode).toBe(404);
    expect((await get("/xx/salvador")).statusCode).toBe(404); // UF inexistente
    expect((await get("/bahia/salvador")).statusCode).toBe(404); // só duas letras
    expect((await get("/ba/salvador/constructor")).statusCode).toBe(404);
    // a oferta com disponibilidade vencida não sustenta a página
    expect((await get("/ba/porto-seguro/rurais")).statusCode).toBe(404);
  });

  it("não atrapalha as rotas fixas", async () => {
    await approvedSite(CATALOG);
    expect((await get("/healthz")).statusCode).toBe(200);
    expect((await get("/busca")).statusCode).toBe(200);
    expect((await get("/painel/login")).statusCode).not.toBe(500);
  });

  it("a página inicial lista só os municípios com oferta, com a contagem", async () => {
    await approvedSite(CATALOG);
    const home = await get("/");
    const card = (url: string, name: string, count: string) =>
      `<a class="card city-card" href="${url}">\n        <span class="city-card-name">${name}</span>\n        <span class="city-card-count">${count}</span>`;
    expect(home.body).toContain(card("/ba/salvador", "Salvador - BA", "2 imóveis"));
    expect(home.body).toContain(card("/ba/porto-seguro", "Porto Seguro - BA", "2 imóveis"));
    expect(home.body).toContain(card("/sp/campinas", "Campinas - SP", "1 imóvel"));
    // O filtro de município do destaque leva o código IBGE, que /busca entende.
    const options = [...home.body.matchAll(/<option value="(\d{7})"/g)].map((m) => m[1]);
    expect(options).toHaveLength(3);
    expect(home.body).not.toContain("São Paulo");
  });

  it("o filtro de município traz só municípios com ofertas visíveis", async () => {
    await approvedSite(CATALOG);
    const body = (await get("/busca")).body;
    const options = [...body.matchAll(/<option value="(\d{7})"/g)].map((m) => Number(m[1]));
    expect(options.sort()).toEqual([PORTO_SEGURO, SALVADOR, CAMPINAS].sort());
  });

  it("a página da oferta retirada aponta para a busca do mesmo município e tipo", async () => {
    const site = await approvedSite(CATALOG);
    const [gone] = await ctx.database.db
      .select()
      .from(offers)
      .where(eq(offers.offerId, uuid(2)));
    await load(
      site,
      CATALOG.filter((s) => s.n !== 2),
    );
    const response = await get(`/imovel/${gone?.slug}`);
    expect(response.statusCode).toBe(410);
    expect(response.body).toContain(`href="/busca?municipio=${PORTO_SEGURO}"`);
    expect(response.body).toContain(`href="/busca?municipio=${PORTO_SEGURO}&amp;tipo=casas"`);
  });

  it("o cartão respeita a precisão da localização do feed", async () => {
    await approvedSite([
      { n: 1, title: "Só a cidade", reais: 1, precision: "city", neighborhood: "Bairro Secreto" },
      {
        n: 2,
        title: "Com o bairro",
        reais: 1,
        precision: "neighborhood",
        neighborhood: "Bairro Aberto",
        updatedDaysAgo: 2,
      },
    ]);
    const body = (await get("/busca")).body;
    expect(body).not.toContain("Bairro Secreto");
    expect(body).toContain("Bairro Aberto, Porto Seguro - BA");
  });
});

describe("início, total e trilha (API do tema 1.4)", () => {
  beforeEach(async () => {
    await open();
  });

  /** O que vem dentro da seção com o id dado, até a próxima seção de mesmo nível. */
  function section(html: string, id: string): string {
    const start = html.indexOf(`aria-labelledby="${id}"`);
    if (start < 0) return "";
    const end = html.indexOf("</section>", start);
    return html.slice(start, end);
  }

  it("o início traz as recentes, o destaque com foto e os tipos, só de conexões aprovadas", async () => {
    await approvedSite(
      CATALOG.map((spec) => (spec.n === 1 || spec.n === 5 ? { ...spec, photos: 3 } : spec)),
    );
    // Um site pendente: as ofertas ficam guardadas e fora do início.
    const pending = await connectSite(ctx);
    await load(pending, [{ n: 50, title: "Sítio do site pendente", type: "rural", reais: 1 }]);

    const body = (await get("/")).body;
    expect(body).not.toContain("Sítio do site pendente");
    // Destaque: a mais recente com foto (a n.º 1, de 3 dias; a n.º 5 é de 4 dias).
    const featured = section(body, "inicio-destaque");
    expect(titles(featured)).toEqual(["Apartamento de 3 quartos perto da praia"]);
    expect(featured).toContain('<span class="badge offer-card-photos">3 fotos</span>');
    // Recentes: da mais recente para a mais antiga, sem repetir o destaque e sem a vencida.
    expect(titles(section(body, "inicio-recentes"))).toEqual([
      "Apartamento mobiliado",
      "Terreno plano",
      "Casa térrea próxima ao mercado",
      "Casa com piscina",
    ]);
    expect(section(body, "inicio-recentes")).toContain('href="/busca">Ver todos os imóveis</a>');
    // Tipos com a contagem e o link da busca, do que tem mais para o que tem menos.
    const types = [
      ...section(body, "inicio-tipos").matchAll(
        /href="([^"]+)">\s*<span class="type-card-name">([^<]+)<\/span>\s*<span class="type-card-count">([^<]+)</g,
      ),
    ].map((m) => [m[1], m[2], m[3]]);
    expect(types).toEqual([
      ["/busca?tipo=apartamentos", "Apartamentos", "2 imóveis"],
      ["/busca?tipo=casas", "Casas", "2 imóveis"],
      ["/busca?tipo=terrenos", "Terrenos", "1 imóvel"],
    ]);
  });

  it("sem foto nenhuma, o início não tem destaque e mostra todas as recentes", async () => {
    await approvedSite(CATALOG);
    const body = (await get("/")).body;
    expect(body).not.toContain("inicio-destaque");
    expect(titles(section(body, "inicio-recentes"))).toHaveLength(5);
  });

  it("as recentes respeitam o limite e o destaque só considera foto copiada", async () => {
    await approvedSite(CATALOG.map((spec) => (spec.n === 4 ? { ...spec, photos: 2 } : spec)));
    const rule = { now: ctx.clock.now() };
    const recent = await listRecentOffers(ctx.database.db, rule, 2);
    expect(buildOfferCards(recent).map((card) => card.title)).toEqual([
      "Apartamento mobiliado",
      "Terreno plano",
    ]);
    expect(await listRecentOffers(ctx.database.db, rule, 0)).toEqual([]);
    const list = () => new HomeOfferList(ctx.database.db, () => rule, 6, 0).list();
    expect((await list()).featured).toHaveLength(1);
    // A foto que ainda não foi copiada não conta: a oferta não vira destaque.
    await ctx.database.db.update(offerPhotos).set({ status: "pending", files: [] });
    const offersOfHome = await list();
    expect(offersOfHome.featured).toEqual([]);
    const home = buildHomeView({
      currentPath: "/",
      searchTextEnabled: true,
      site: buildPresentation(loadTheme(null)).site,
      home: { title: "Início", intro: null },
      offers: offersOfHome,
    }).home;
    expect(home.featured).toBeNull();
    expect(home.recentOffers.every((c) => c.photo === null && c.photoCount === 0)).toBe(true);
  });

  it("o total conta as ofertas que atendem aos filtros e ao texto, só as visíveis", async () => {
    await approvedSite(CATALOG);
    const rule = { now: ctx.clock.now() };
    const criteria = {
      cityCode: null,
      type: null,
      purpose: null,
      priceMinCents: null,
      priceMaxCents: null,
      bedroomsMin: null,
      q: null,
    };
    expect(await countSearchOffers(ctx.database.db, criteria, rule)).toBe(5);
    expect(await countSearchOffers(ctx.database.db, { ...criteria, purpose: "rent" }, rule)).toBe(
      2,
    );
    expect(await countSearchOffers(ctx.database.db, { ...criteria, q: "mercado" }, rule)).toBe(2);
    const body = (await get("/busca?finalidade=aluguel")).body;
    expect(body).toContain('<p class="search-total">2 imóveis encontrados</p>');
    expect((await get("/sp/campinas")).body).toContain(
      '<p class="search-total">1 imóvel encontrado</p>',
    );
  });

  it("a trilha da busca e da oferta leva ao início, ao município e ao tipo", async () => {
    await approvedSite(CATALOG);
    const crumbs = (html: string) =>
      [
        ...(/<nav class="breadcrumbs"[\s\S]*?<\/nav>/.exec(html)?.[0] ?? "").matchAll(
          /<li>(?:<a href="([^"]+)">|<span aria-current="page">)([^<]+)</g,
        ),
      ].map((m) => [m[1] ?? null, decodeEntities(m[2] ?? "")]);

    expect(crumbs((await get("/ba/salvador/apartamentos")).body)).toEqual([
      ["/", "Início"],
      ["/ba/salvador", "Salvador - BA"],
      [null, "Apartamentos"],
    ]);
    expect(crumbs((await get("/ba/salvador")).body)).toEqual([
      ["/", "Início"],
      [null, "Salvador - BA"],
    ]);
    // Município da query: o link vai à busca, porque a página dele pode não existir.
    expect(crumbs((await get(`/busca?municipio=${SALVADOR}&tipo=terrenos`)).body)).toEqual([
      ["/", "Início"],
      [`/busca?municipio=${SALVADOR}`, "Salvador - BA"],
      [null, "Terrenos"],
    ]);
    expect(crumbs((await get("/busca")).body)).toEqual([
      ["/", "Início"],
      [null, "Buscar imóveis"],
    ]);

    const [row] = await ctx.database.db
      .select({ slug: offers.slug })
      .from(offers)
      .where(eq(offers.offerId, uuid(4)));
    const offerPage = await get(`/imovel/${row?.slug}`);
    expect(offerPage.statusCode).toBe(200);
    expect(crumbs(offerPage.body)).toEqual([
      ["/", "Início"],
      ["/ba/salvador", "Salvador - BA"],
      ["/ba/salvador/apartamentos", "Apartamentos"],
      [null, "Apartamento mobiliado"],
    ]);
    // Cada link da trilha da oferta abre uma página que existe.
    for (const [url] of crumbs(offerPage.body)) {
      if (url) expect((await get(url)).statusCode).toBe(200);
    }
  });
});

describe("parâmetros e cursor (unidade)", () => {
  it("lê e valida os parâmetros", () => {
    const parsed = parseSearchRequest(
      {
        q: "  casa   com\u0000 piscina ",
        municipio: "2925303",
        tipo: "casas",
        finalidade: "venda",
        preco_min: "100",
        preco_max: "200",
        quartos_min: "100",
        ordem: "menor-preco",
      },
      true,
    );
    expect(parsed.criteria).toEqual({
      cityCode: 2925303,
      type: "house",
      purpose: "sale",
      priceMinCents: 10_000,
      priceMaxCents: 20_000,
      bedroomsMin: 100,
      q: "casa com piscina",
    });
    expect(parsed.sort).toBe("price_asc");
    expect(parseSearchRequest({ q: "x".repeat(201) }, true).criteria.q).toBeNull();
    expect(parseSearchRequest({ q: "casa" }, false).criteria.q).toBeNull();
    expect(
      parseSearchRequest({ municipio: "0000001", preco_min: "1.5" }, true).criteria,
    ).toMatchObject({
      cityCode: null,
      priceMinCents: null,
    });
  });

  it("monta a query na ordem fixa e deixa de fora o que o caminho já fixa", () => {
    const criteria = parseSearchRequest(
      { q: "casa", municipio: "2925303", tipo: "casas", preco_max: "9", quartos_min: "2" },
      true,
    ).criteria;
    expect(searchQuery(criteria, { sort: "price_asc", cursor: "abc" })).toBe(
      "q=casa&municipio=2925303&tipo=casas&preco_max=9&quartos_min=2&ordem=menor-preco&apos=abc",
    );
    expect(searchQuery(criteria, { omit: ["city", "type"] })).toBe(
      "q=casa&preco_max=9&quartos_min=2",
    );
  });

  it("o cursor vai e volta e recusa o que não bate com a ordenação", () => {
    const id = "6f1c2a7e-0000-4000-8000-000000000001";
    const recent = encodeCursor({ dir: "n", id, keys: ["2026-12-01T12:00:00.000Z"] });
    expect(decodeCursor(recent, "recent")).toEqual({
      dir: "n",
      id,
      keys: ["2026-12-01T12:00:00.000Z"],
    });
    expect(decodeCursor(recent, "price_asc")).toBeNull();
    expect(decodeCursor(recent, "relevance")).toBeNull();
    const relevance = encodeCursor({ dir: "p", id, keys: [0.6079, "2026-12-01T12:00:00.000Z"] });
    expect(decodeCursor(relevance, "relevance")?.dir).toBe("p");
    expect(decodeCursor(null, "recent")).toBeNull();
    for (const raw of [
      "",
      "###",
      Buffer.from("{}").toString("base64url"),
      Buffer.from(JSON.stringify(["x", id, 1])).toString("base64url"),
      Buffer.from(JSON.stringify(["n", "nao-uuid", 1])).toString("base64url"),
      Buffer.from(JSON.stringify(["n", id, "1; drop table offers"])).toString("base64url"),
      Buffer.from(JSON.stringify(["n", id, 1.5])).toString("base64url"),
    ]) {
      expect(decodeCursor(raw, "price_asc")).toBeNull();
    }
    // Datas que o PostgreSQL não converte para timestamptz.
    for (const date of [
      "2026-99-99T99:99:99Z",
      "2026-02-30T12:00:00.000Z",
      "2026-12-01T24:00:00.000Z",
      "0000-01-01T00:00:00.000Z",
    ]) {
      expect(decodeCursor(encodeCursor({ dir: "n", id, keys: [date] }), "recent")).toBeNull();
      expect(
        decodeCursor(encodeCursor({ dir: "n", id, keys: [0.5, date] }), "relevance"),
      ).toBeNull();
    }
  });
});
