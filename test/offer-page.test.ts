import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import type { FeedLimits } from "../src/config.js";
import { auditLog, offers, siteConnections } from "../src/db/schema.js";
import { readSite } from "../src/feed/read.js";
import { shortId } from "../src/offers/slug.js";
import type { CopiedPhoto } from "../src/photos/gallery.js";
import { changeStatus } from "../src/sites/moderation.js";
import { createPublicEngine } from "../src/theme/engine.js";
import { loadTheme } from "../src/theme/identity.js";
import { buildPresentation } from "../src/theme/presentation.js";
import {
  buildGonePage,
  buildLocation,
  buildOfferPage,
  buildOfferView,
  whatsappUrl,
} from "../src/views/offer.js";
import { resetTestDatabase } from "./helpers/db.js";
import { feedFixture, mockFeed } from "./helpers/feed.js";
import { copiedPhoto, markPhotosCopied } from "./helpers/photos.js";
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
const RENT = "6f1c2a7e-0000-4000-8000-000000000102";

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

async function slugOf(offerId: string) {
  const [row] = await ctx.database.db.select().from(offers).where(eq(offers.offerId, offerId));
  return row?.slug as string;
}

describe("GET /imovel/:slug", () => {
  it("renderiza a oferta com contato direto ao corretor", async () => {
    const site = await approvedSite();
    await readFeed(site, feedFixture(site.origin));
    const slug = await slugOf(SALE);

    const response = await ctx.app.inject({ method: "GET", url: `/imovel/${slug}` });
    expect(response.statusCode).toBe(200);
    const html = response.body.replaceAll("\u00a0", " ");
    expect(html).toContain("<h1>Apartamento de 3 quartos perto da praia</h1>");
    expect(html).toContain("R$ 680.000,00");
    expect(html).toContain("Distância da praia: 400 m");
    expect(html).toContain("Centro, Porto Seguro - BA");
    expect(html).toContain("Imobiliária Exemplo");
    expect(html).toContain("CRECI J-00000");
    // canônica e link ao site do corretor
    const listing = `${site.origin}/imoveis/6f1c2a7e-0000-4000-8000-000000000001?finalidade=sale`;
    expect(html).toContain(`<link rel="canonical" href="${listing}">`);
    expect(html).toContain(`href="${listing}"`);
    // WhatsApp do anunciante (a oferta de venda não tem responsável)
    expect(html).toContain('href="https://wa.me/5573999990000?text=');
    // sem formulário de proposta
    expect(html).not.toContain("<form");
    // foto servida pela vitrine, preguiçosa, com dimensões e as versões (ADR-011)
    expect(html).toMatch(/src="\/fotos\/[0-9a-f-]{36}-800\.jpg" srcset="\/fotos\//);
    expect(html).not.toContain(`${site.origin}/fotos/`);
    expect(html).toContain('loading="lazy"');
    expect(html).toContain('width="800" height="533"');
  });

  it("usa o WhatsApp e mostra o nome e o CRECI do responsável quando ele existe", async () => {
    const site = await approvedSite();
    await readFeed(site, feedFixture(site.origin));
    const response = await ctx.app.inject({
      method: "GET",
      url: `/imovel/${await slugOf(RENT)}`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain("Corretora Exemplo");
    expect(response.body).toContain("CRECI F-00000");
    expect(response.body).toContain('href="https://wa.me/5573988880000?text=');
    expect(response.body).not.toContain("5573999990000");
  });

  it("slug antigo responde 301 ao slug atual e id desconhecido responde 404", async () => {
    const site = await approvedSite();
    await readFeed(site, feedFixture(site.origin));
    const slug = await slugOf(SALE);
    const id = slug.slice(-12);
    const old = await ctx.app.inject({ method: "GET", url: `/imovel/titulo-antigo-${id}` });
    expect(old.statusCode).toBe(301);
    expect(old.headers.location).toBe(`/imovel/${slug}`);
    const unknown = await ctx.app.inject({
      method: "GET",
      url: "/imovel/qualquer-coisa-000000000000",
    });
    expect(unknown.statusCode).toBe(404);
    const malformed = await ctx.app.inject({ method: "GET", url: "/imovel/sem-id" });
    expect(malformed.statusCode).toBe(404);
  });

  it("oferta que saiu do feed responde 410 com link para a busca", async () => {
    const site = await approvedSite();
    const feed = feedFixture(site.origin);
    await readFeed(site, feed);
    const slug = await slugOf(SALE);
    feed.offers = feed.offers.filter((o) => o.id !== SALE);
    ctx.clock.advance(1000);
    await readFeed(site, feed);

    const response = await ctx.app.inject({ method: "GET", url: `/imovel/${slug}` });
    expect(response.statusCode).toBe(410);
    expect(response.body).toContain('href="/busca"');
    expect(response.body).not.toContain("Apartamento de 3 quartos");
  });

  it("oferta de site suspenso ou pendente responde 404, e volta a 200 ao reativar", async () => {
    const site = await approvedSite();
    await readFeed(site, feedFixture(site.origin));
    const slug = await slugOf(SALE);
    await changeStatus(
      ctx.database.db,
      { kind: "cli" },
      site.id,
      "suspend",
      "Pausa",
      ctx.clock.now(),
    );
    expect((await ctx.app.inject({ method: "GET", url: `/imovel/${slug}` })).statusCode).toBe(404);
    await changeStatus(
      ctx.database.db,
      { kind: "cli" },
      site.id,
      "reactivate",
      undefined,
      ctx.clock.now(),
    );
    expect((await ctx.app.inject({ method: "GET", url: `/imovel/${slug}` })).statusCode).toBe(200);

    const pending = await connectSite(ctx);
    const feed = feedFixture(pending.origin);
    feed.offers[0] = { ...feed.offers[0], id: "6f1c2a7e-0000-4000-8000-000000000301" } as never;
    feed.offers.length = 1;
    await readFeed(pending, feed);
    const hidden = await slugOf("6f1c2a7e-0000-4000-8000-000000000301");
    expect((await ctx.app.inject({ method: "GET", url: `/imovel/${hidden}` })).statusCode).toBe(
      404,
    );
  });

  it("oferta de site parado há mais que SITE_STALE_AFTER responde 404 e volta na leitura seguinte", async () => {
    const site = await approvedSite();
    await readFeed(site, feedFixture(site.origin));
    const slug = await slugOf(SALE);
    ctx.clock.advance(72 * 60 * 60_000 + 60_000);
    expect((await ctx.app.inject({ method: "GET", url: `/imovel/${slug}` })).statusCode).toBe(404);
    await readFeed(site, feedFixture(site.origin));
    expect((await ctx.app.inject({ method: "GET", url: `/imovel/${slug}` })).statusCode).toBe(200);
  });

  it("escapa o texto do anunciante e não aceita link que não seja https", async () => {
    const site = await approvedSite();
    const feed = feedFixture(site.origin);
    const offer = feed.offers[0];
    if (!offer) throw new Error("fixture sem oferta");
    offer.property.title = "<script>alert(1)</script> Casa";
    offer.property.description = '"><img src=x onerror=alert(1)>';
    await readFeed(site, feed);
    const response = await ctx.app.inject({
      method: "GET",
      url: `/imovel/${await slugOf(SALE)}`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain("<script>alert");
    expect(response.body).not.toContain("<img src=x");
    expect(response.body).toContain("&lt;script&gt;");
  });
});

describe("modelo de visão da oferta", () => {
  const advertiser = { name: "Imobiliária Exemplo", url: "https://imobiliaria.example.com/" };
  const base = {
    id: SALE,
    url: "https://imobiliaria.example.com/imoveis/1",
    purpose: "sale",
    priceCents: 100000,
    property: { type: "house", title: "Casa simples" },
    location: { precision: "city", city: "Porto Seguro", state: null },
  };
  const view = (
    payload: Record<string, unknown>,
    adv: unknown = advertiser,
    photos: CopiedPhoto[] = [],
  ) =>
    buildOfferView({
      photos,
      payload: { ...base, ...payload },
      advertiser: adv,
      siteBaseUrl: "https://imobiliaria.example.com",
      sourceUpdatedAt: null,
    });

  it("renderiza com todos os campos opcionais null ou ausentes", async () => {
    const offer = view({
      condoFeeCents: null,
      iptu: null,
      conditions: null,
      photos: null,
      attributes: null,
      responsible: null,
      availabilityCheckedAt: null,
      updatedAt: "2026-12-01T12:00:00.000Z",
      property: {
        type: "land",
        title: "Terreno",
        description: null,
        bedrooms: null,
        bathrooms: null,
        parkingSpaces: null,
        builtArea: null,
        landArea: null,
      },
      location: {
        precision: "point",
        city: "Porto Seguro",
        state: null,
        neighborhood: null,
        reference: null,
        latitude: null,
        longitude: null,
      },
    });
    expect(offer).not.toBeNull();
    if (!offer) return;
    expect(offer).toMatchObject({
      description: null,
      condoFeeLabel: null,
      iptuLabel: null,
      conditions: [],
      photos: [],
      attributes: [],
      responsible: null,
      availabilityCheckedAtLabel: null,
      location: { neighborhood: null, reference: null, latitude: null, longitude: null },
    });
    const presentation = buildPresentation(loadTheme(null));
    const context = { currentPath: "/imovel/x", searchTextEnabled: true, site: presentation.site };
    const engine = createPublicEngine({ themeDir: null });
    const html = await engine.renderFile("offer", buildOfferPage(context, offer));
    expect(html).toContain("<h1>Terreno</h1>");
    expect(html).not.toContain("Descrição");
    expect(html).not.toContain("Características");
    expect(html).not.toContain("Coordenadas");
    expect(html).not.toContain("<img");
    expect(html).toContain("Ver no site do anunciante");
    const gone = await engine.renderFile(
      "gone",
      buildGonePage(context, { searchUrl: "/busca", cityUrl: null, typeUrl: null }),
    );
    expect(gone).toContain('href="/busca"');
  });

  it("nunca mostra localização mais exata que a precisão informada", () => {
    const full = {
      city: "Porto Seguro",
      state: "BA",
      neighborhood: "Centro",
      reference: "Perto da praça",
      latitude: -16.45,
      longitude: -39.06,
    };
    expect(buildLocation({ ...full, precision: "city" }, null)).toMatchObject({
      neighborhood: null,
      reference: null,
      latitude: null,
      longitude: null,
    });
    expect(buildLocation({ ...full, precision: "neighborhood" }, null)).toMatchObject({
      neighborhood: "Centro",
      reference: null,
      latitude: null,
      longitude: null,
    });
    expect(buildLocation({ ...full, precision: "reference" }, null)).toMatchObject({
      neighborhood: "Centro",
      reference: "Perto da praça",
      latitude: null,
      longitude: null,
    });
    expect(buildLocation({ ...full, precision: "point" }, null)).toMatchObject({
      latitude: -16.45,
      longitude: -39.06,
    });
    // ponto sem uma das coordenadas, precisão desconhecida e localização ausente
    expect(
      buildLocation({ ...full, precision: "point", longitude: null }, null).latitude,
    ).toBeNull();
    expect(buildLocation({ ...full, precision: "exact" }, null).latitude).toBeNull();
    expect(buildLocation(null, "Campinas").cityName).toBe("Campinas");
  });

  it("monta o link do WhatsApp só com telefone válido, sempre do corretor", () => {
    expect(whatsappUrl("(73) 99888-8000", "Oi")).toBe("https://wa.me/5573998888000?text=Oi");
    expect(whatsappUrl("+55 73 3288-8000", "Oi")).toBe("https://wa.me/557332888000?text=Oi");
    expect(whatsappUrl("123", "Oi")).toBeNull();
    expect(whatsappUrl(null, "Oi")).toBeNull();
    expect(whatsappUrl("javascript:alert(1)", "Oi")).toBeNull();
    const offer = view(
      { responsible: { name: "R", creci: null, whatsapp: "abc" } },
      {
        ...advertiser,
        whatsapp: null,
      },
    );
    expect(offer?.contact.whatsappUrl).toBeNull();
    expect(offer?.contact.listingUrl).toBe("https://imobiliaria.example.com/imoveis/1");
  });

  it("recusa url que não é https e cai no site cadastrado", () => {
    const offer = view({ url: "javascript:alert(1)" }, { ...advertiser, url: "http://x.test" });
    expect(offer?.contact.listingUrl).toBe("https://imobiliaria.example.com/");
    expect(offer?.advertiser.url).toBe("https://imobiliaria.example.com/");
    expect(view({ priceCents: null })).toBeNull();
  });

  describe("página da oferta com mosaico, custo mensal e contato fixo (#59)", () => {
    /** HTML sem indentação entre tags e com o espaço do `money` comum, para conferir por texto. */
    const flat = (html: string) => html.replace(/>\s+</g, "><").replace(/\u00a0/g, " ");
    const render = async (payload: Record<string, unknown>, photos?: CopiedPhoto[]) => {
      const offer = view(payload, undefined, photos);
      if (!offer) throw new Error("oferta sem modelo de visão");
      const presentation = buildPresentation(loadTheme(null));
      const context = {
        currentPath: "/imovel/x",
        searchTextEnabled: true,
        site: presentation.site,
      };
      const engine = createPublicEngine({ themeDir: null });
      return flat(await engine.renderFile("offer", buildOfferPage(context, offer)));
    };

    it("mosaico com a principal e duas menores, e 'Ver N fotos' ancorado na galeria completa", async () => {
      const html = await render({}, [1, 2, 3, 4, 5].map(copiedPhoto));
      expect(html).toContain("gallery-mosaic gallery-mosaic-3");
      expect(html).toContain('gallery-tile gallery-tile-main"');
      expect(html).toContain(
        '<a class="button button-secondary gallery-more" href="#galeria-completa">Ver 5 fotos</a>',
      );
      expect(html).toContain('id="galeria-completa"');
      expect(html.match(/<img /g)).toHaveLength(3 + 5);
    });

    it("com até três fotos não há botão nem galeria completa", async () => {
      const html = await render({}, [1, 2].map(copiedPhoto));
      expect(html).toContain("gallery-mosaic-2");
      expect(html).not.toContain("galeria-completa");
      expect(html).not.toContain("Ver 2 fotos");
      // A faixa do celular (#60) é sempre renderizada; o CSS a esconde no computador.
      expect(html).toContain("gallery-full gallery-full-short");
      expect(html.match(/<img /g)).toHaveLength(2 + 2);
    });

    it("faixa de fotos alcançável pelo teclado e anunciada como lista (#129)", async () => {
      const several = await render({}, [1, 2].map(copiedPhoto));
      expect(several).toContain(
        '<ul class="gallery-list" role="list" tabindex="0" aria-label="Todas as fotos">',
      );
      // Uma foto só não rola: sem parada de tabulação.
      const single = await render({}, [copiedPhoto(1)]);
      expect(single).toContain('<ul class="gallery-list" role="list">');
    });

    it("barra fixa do celular com preço, responsável e WhatsApp (#60)", async () => {
      const html = await render({}, [1].map(copiedPhoto));
      const bar = /<div class="contact-bar"[\s\S]*?<\/div>/.exec(html)?.[0] ?? "";
      expect(bar).toContain('aria-label="Contato rápido"');
      expect(bar).toContain("contact-bar-price");
      expect(bar).toContain("contact-bar-person");
      expect(bar).toContain("contact-bar-action");
      expect(bar).not.toContain("<script");
    });

    it("contatos abrem numa nova aba, com aviso para leitores de tela (#53)", async () => {
      const html = await render({
        responsible: { name: "Pessoa Exemplo", whatsapp: "73999990000" },
      });
      const links = [...html.matchAll(/<a\s([^>]*)>([\s\S]*?)<\/a>/g)]
        .map(([, attributes = "", content = ""]) => ({ attributes, content }))
        .filter(({ attributes }) => /href="https?:/.test(attributes));
      // os três do cartão e o da barra fixa do celular
      expect(links.map(({ content }) => content.replace(/<span[\s\S]*$/, "").trim())).toEqual([
        advertiser.name,
        "Chamar no WhatsApp",
        "Ver no site do anunciante",
        "WhatsApp",
      ]);
      // sem WhatsApp, a barra fixa leva "Ver anúncio"
      expect(await render({})).toContain(
        'target="_blank" rel="noopener">Ver anúncio<span class="visually-hidden">',
      );
      for (const { attributes, content } of links) {
        expect(attributes).toContain('target="_blank"');
        expect(attributes).toContain('rel="noopener"');
        expect(attributes).not.toContain("noreferrer");
        expect(content).toContain('<span class="visually-hidden"> (abre numa nova aba)</span>');
      }
    });

    it("faixa de fatos-chave só com o que existe", async () => {
      const html = await render({
        property: {
          type: "house",
          title: "Casa",
          bedrooms: 3,
          bathrooms: 1,
          builtArea: 72,
          landArea: 200,
        },
      });
      expect(html).toContain('class="key-facts"');
      expect(html).toContain('<span class="key-fact-value">3</span>');
      expect(html).toContain('<span class="key-fact-label">banheiro</span>');
      expect(html).toContain("72,0 m²");
      expect(html).not.toContain("vaga");
      expect(html).toContain("Área do terreno: 200,0 m²");
      const empty = await render({});
      expect(empty).not.toContain("key-facts");
      expect(empty).not.toContain("Características");
    });

    it("custo mensal do aluguel soma aluguel, condomínio e IPTU anual dividido por 12", async () => {
      const html = await render({
        purpose: "rent",
        priceCents: 200000,
        condoFeeCents: 50000,
        iptu: { amountCents: 120000, period: "year" },
      });
      expect(html).toContain("Quanto custa por mês");
      expect(html).toContain('<th scope="row">Aluguel</th><td>R$ 2.000,00</td>');
      expect(html).toContain("<td>R$ 500,00</td>");
      expect(html).toContain("<td>R$ 100,00</td>");
      expect(html).toContain("Total estimado</th><td>R$ 2.600,00</td>");
      expect(html).toContain("R$ 1.200,00 por ano, dividido por 12");
      expect(html).toContain("Valores informados pelo anunciante");
      expect(html).toContain('<span class="contact-period">/mês</span>');
    });

    it("na venda o total não inclui o preço; sem condomínio e sem IPTU o bloco some", async () => {
      const sale = await render({
        priceCents: 90000000,
        condoFeeCents: 80000,
        iptu: { amountCents: 15000, period: "month" },
      });
      expect(sale).not.toContain('<th scope="row">Aluguel</th>');
      expect(sale).toContain("Total estimado</th><td>R$ 950,00</td>");
      expect(sale).not.toContain("/mês</span>");
      const none = await render({ condoFeeCents: null, iptu: null });
      expect(none).not.toContain("Quanto custa por mês");
      expect(none).not.toContain("cost-table");
      const onlyCondo = await render({ condoFeeCents: 30000 });
      expect(onlyCondo).toContain("Total estimado</th><td>R$ 300,00</td>");
      expect(onlyCondo).not.toContain("IPTU");
    });

    it("condições com ícone e localização com a frase da precisão", async () => {
      const html = await render({
        conditions: ["acceptsFinancing", "acceptsFgts"],
        location: {
          precision: "neighborhood",
          city: "Porto Seguro",
          state: "BA",
          neighborhood: "Centro",
          reference: "Perto da praça",
          latitude: -16.45,
          longitude: -39.06,
        },
      });
      expect(html).toContain('class="check-list"');
      expect(html).toContain("Aceita financiamento");
      expect(html).toContain("O anunciante informou só até o bairro");
      expect(html).not.toContain("Perto da praça");
      expect(html).not.toContain("-16.45");
      const city = await render({});
      expect(city).toContain("O anunciante informou só a cidade");
      expect(city).not.toContain("check-list");
    });

    it("cartão de contato: 'Disponível' só com disponibilidade confirmada, sempre do corretor", async () => {
      const confirmed = await render({
        availabilityCheckedAt: "2026-12-01T12:00:00.000Z",
        responsible: { name: "Marina Exemplo", creci: "12345-F", whatsapp: "(73) 99888-8000" },
      });
      expect(confirmed).toContain('<span class="badge badge-ok">Disponível</span>');
      expect(confirmed).toContain("Marina Exemplo");
      expect(confirmed).toContain("CRECI 12345-F");
      expect(confirmed).toContain('href="https://wa.me/5573998888000?');
      expect(confirmed).toContain('href="https://imobiliaria.example.com/imoveis/1"');
      expect(confirmed).toContain("A vitrine não intermedeia a negociação");
      const unconfirmed = await render({ availabilityCheckedAt: null });
      expect(unconfirmed).not.toContain("Disponível");
      expect(unconfirmed).not.toContain("wa.me");
    });

    it("gone segue o mesmo visual", async () => {
      const presentation = buildPresentation(loadTheme(null));
      const context = {
        currentPath: "/imovel/x",
        searchTextEnabled: true,
        site: presentation.site,
      };
      const engine = createPublicEngine({ themeDir: null });
      const html = await engine.renderFile(
        "gone",
        buildGonePage(context, { searchUrl: "/busca", cityUrl: "/ba/porto-seguro", typeUrl: null }),
      );
      expect(html).toContain('class="gone"');
      expect(html).toContain('<a class="button" href="/busca">Buscar imóveis</a>');
      expect(html).toContain('href="/ba/porto-seguro"');
      expect(html).not.toContain("mesmo tipo");
    });
  });

  it("o id curto do slug vem do id interno", () => {
    expect(shortId("6f1c2a7e-0000-4000-8000-000000000101")).toBe("6f1c2a7e0000");
  });
});

describe("catálogo do blueprint de tema", () => {
  it("offer e gone trazem só os campos do catálogo", () => {
    const blueprint = parseYaml(
      readFileSync(
        new URL("../architecture/blueprint/blueprint-tema.yaml", import.meta.url),
        "utf8",
      ),
    ) as { view_models: Record<string, { fields?: string }> };
    const names = (spec: string) => topLevel(spec);
    const offer = buildOfferView({
      payload: {
        url: "https://a.test/x",
        purpose: "sale",
        priceCents: 1,
        property: { type: "house", title: "T" },
        location: { precision: "city", city: "C" },
      },
      advertiser: { name: "A", url: "https://a.test/" },
      siteBaseUrl: "https://a.test",
      sourceUpdatedAt: new Date(),
    });
    expect(Object.keys(offer ?? {}).sort()).toEqual(
      names(blueprint.view_models.offer?.fields ?? "").sort(),
    );
    // Sem tipo e sem município, a trilha é só o início e o título (1.4).
    expect(offer?.breadcrumbs).toEqual([
      { name: "Início", url: "/" },
      { name: "T", url: null },
    ]);
    expect(["searchUrl", "cityUrl", "typeUrl"].sort()).toEqual(
      names(blueprint.view_models.gone?.fields ?? "").sort(),
    );
  });
});

/** Nomes do primeiro nível de "a, b{c, d}, e[{f}] | null (nota)". */
function topLevel(spec: string): string[] {
  const text = spec.replace(/\([^)]*\)/g, "");
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const char of text) {
    if (char === "{" || char === "[") depth++;
    if (char === "}" || char === "]") depth--;
    if (char === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else current += char;
  }
  parts.push(current);
  return parts.map((p) => /^\s*(\w+)/.exec(p)?.[1] ?? "").filter(Boolean);
}
