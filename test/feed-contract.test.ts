import { describe, expect, it } from "vitest";
import { parseDuration, parseSize } from "../src/config.js";
import {
  checkFeedOffer,
  checkFeedOffers,
  checkOfferUrl,
  FeedError,
  type FeedPage,
  parseFeedPage,
  parseFeedRequestError,
} from "../src/feed/contract.js";
import { PassTally } from "../src/feed/tally.js";
import { offerSlug, shortId, shortIdFromSlug, titleSlug } from "../src/offers/slug.js";
import { FIXTURE_ORIGIN, feedFixture, OPENAPI_EXAMPLES, openapiErrors } from "./helpers/feed.js";

const OPTIONS = { siteBaseUrl: FIXTURE_ORIGIN, maxOfferBytes: 256 * 1024, version: "2.0" };

function parse(feed: unknown) {
  return parseFeedPage(Buffer.from(JSON.stringify(feed)));
}

function check(offer: unknown) {
  return checkFeedOffer(offer, OPTIONS);
}

function rejection(offer: unknown) {
  const result = check(offer);
  return result.ok ? "ok" : result.reason;
}

describe("fixture e OpenAPI do feed v2", () => {
  it("o fixture segue o schema da resposta 200 do OpenAPI e passa na validação da vitrine", () => {
    const feed = feedFixture();
    expect(openapiErrors(feed)).toEqual([]);
    const checked = checkFeedOffers(parse(feed), OPTIONS);
    expect(checked.rejected).toEqual([]);
    expect(checked.valid).toHaveLength(3);
  });

  it("os exemplos do próprio OpenAPI passam na validação da vitrine", () => {
    expect(OPENAPI_EXAMPLES.map(([name]) => name)).toEqual(["firstPage", "lastPage"]);
    const [first, last] = OPENAPI_EXAMPLES.map(([, page]) => parse(page));
    expect(first?.nextCursor).toEqual(expect.any(String));
    expect(last?.nextCursor).toBeNull();
  });

  it.each(OPENAPI_EXAMPLES)("exemplo %s: as ofertas passam no contrato", (_name, page) => {
    expect(openapiErrors(page)).toEqual([]);
    const envelope = parse(page);
    const origin = new URL(String(envelope.advertiser.url)).origin;
    const checked = checkFeedOffers(envelope, { ...OPTIONS, siteBaseUrl: origin });
    expect(checked.rejected).toEqual([]);
    expect(checked.valid.length).toBeGreaterThan(0);
  });

  it("os valores de consulta saem do payload: centavos, datas UTC, município e texto", () => {
    const [sale, , land] = checkFeedOffers(parse(feedFixture()), OPTIONS).valid;
    expect(sale).toMatchObject({
      offerId: "6f1c2a7e-0000-4000-8000-000000000101",
      propertyId: "6f1c2a7e-0000-4000-8000-000000000001",
      purpose: "sale",
      type: "apartment",
      priceCents: 68000000,
      cityCode: 2925303,
      state: "BA",
      neighborhood: "Centro",
      availabilityCheckedAt: new Date("2026-12-01T12:00:00.000Z"),
      sourceUpdatedAt: new Date("2026-12-01T12:00:00.000Z"),
      attributesText: "Distância da praia 400 m",
    });
    expect(sale?.payloadHash).toMatch(/^[0-9a-f]{64}$/);
    expect(land?.description).toBe("");
  });
});

describe("envelope", () => {
  it("recusa JSON inválido, envelope fora do contrato e MAJOR diferente de 2", () => {
    const code = (body: string) => {
      try {
        parseFeedPage(body);
        return "ok";
      } catch (err) {
        return err instanceof FeedError ? err.code : "other";
      }
    };
    expect(code("<html>")).toBe("invalid_json");
    expect(code("[]")).toBe("invalid_envelope");
    expect(code("null")).toBe("invalid_envelope");
    const feed = feedFixture();
    for (const version of ["1.1", "3.0"]) {
      expect(code(JSON.stringify({ ...feed, version }))).toBe("unsupported_version");
    }
    expect(code(JSON.stringify({ ...feed, version: "1" }))).toBe("invalid_envelope");
    expect(code(JSON.stringify({ ...feed, offers: undefined }))).toBe("invalid_envelope");
    expect(code(JSON.stringify({ ...feed, advertiser: null }))).toBe("invalid_envelope");
    expect(code(JSON.stringify({ ...feed, advertiser: { name: "Sem url" } }))).toBe(
      "invalid_envelope",
    );
    expect(
      code(JSON.stringify({ ...feed, advertiser: { ...feed.advertiser, name: "Nul\u0000" } })),
    ).toBe("invalid_envelope");
    // MINOR novo, campos novos e null como ausência no envelope.
    expect(
      code(
        JSON.stringify({
          ...feed,
          version: "2.7",
          generatedAt: null,
          installationVersion: undefined,
          novidade: { qualquer: true },
        }),
      ),
    ).toBe("ok");
  });

  it("a página precisa trazer o nextCursor: sem ele não dá para saber se é a última", () => {
    const feed = feedFixture();
    const { nextCursor: _n, ...without } = feed;
    expect(parse(feed).nextCursor).toBeNull();
    expect(parse({ ...feed, nextCursor: "cursor-opaco_1" }).nextCursor).toBe("cursor-opaco_1");
    expect(parse({ ...feed, nextCursor: "c".repeat(512) }).nextCursor).toHaveLength(512);
    for (const page of [
      without,
      { ...feed, nextCursor: "" },
      { ...feed, nextCursor: 10 },
      { ...feed, nextCursor: "c".repeat(513) },
    ]) {
      expect(() => parse(page)).toThrow(new FeedError("invalid_envelope"));
    }
  });

  it("lê o erro do 400 só quando é um dos que mudam a leitura", () => {
    expect(parseFeedRequestError('{"error":"invalid_cursor","error_description":"x"}')).toBe(
      "invalid_cursor",
    );
    expect(parseFeedRequestError('{"error":"invalid_request"}')).toBe("invalid_request");
    for (const body of ['{"error":"outro"}', "null", "[]", "<html>", ""]) {
      expect(parseFeedRequestError(body)).toBeNull();
    }
  });

  it("mantém os campos desconhecidos do anunciante", () => {
    const feed = feedFixture();
    feed.advertiser = { ...feed.advertiser, instagram: "@exemplo", creci: null, email: undefined };
    expect(parse(feed).advertiser).toMatchObject({ instagram: "@exemplo", creci: null });
  });
});

describe("oferta", () => {
  it("mantém campos desconhecidos no payload, na oferta e nos objetos internos", () => {
    const [offer] = feedFixture().offers;
    const extended = {
      ...offer,
      virtualTour: "https://imobiliaria.example.com/tour/1",
      property: { ...offer?.property, suites: 1 },
    };
    const result = check(extended);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.offer.payload).toMatchObject({
      virtualTour: "https://imobiliaria.example.com/tour/1",
      property: { suites: 1 },
    });
  });

  it("null é ausência: campos anuláveis podem faltar; obrigatório com null é recusado", () => {
    const [offer] = feedFixture().offers as unknown as [
      Record<string, unknown> & { property: object },
    ];
    const {
      condoFeeCents: _c,
      iptu: _i,
      responsible: _r,
      availabilityCheckedAt: _a,
      photos: _p,
      attributes: _t,
      conditions: _d,
      ...minimal
    } = offer;
    const result = check(minimal);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.offer.availabilityCheckedAt).toBeNull();
      expect(result.offer.attributesText).toBe("");
    }
    expect(rejection({ ...offer, photos: null, attributes: null, conditions: null })).toBe("ok");
    expect(rejection({ ...offer, location: { precision: "city", city: "Porto Seguro" } })).toBe(
      "ok",
    );
    expect(rejection({ ...offer, property: { ...offer.property, title: null } })).toBe("invalid");
    expect(rejection({ ...offer, priceCents: null })).toBe("invalid");
    expect(rejection({ ...offer, purpose: null })).toBe("invalid");
    const { publishedAt: _x, ...withoutPublished } = offer;
    expect(rejection(withoutPublished)).toBe("invalid");
  });

  it("valores em centavos inteiros e datas ISO 8601 em UTC", () => {
    const [offer] = feedFixture().offers;
    expect(rejection({ ...offer, priceCents: 680000.5 })).toBe("invalid");
    expect(rejection({ ...offer, priceCents: "68000000" })).toBe("invalid");
    expect(rejection({ ...offer, priceCents: -1 })).toBe("invalid");
    expect(rejection({ ...offer, condoFeeCents: 1.5 })).toBe("invalid");
    expect(rejection({ ...offer, currency: "USD" })).toBe("invalid");
    expect(rejection({ ...offer, publishedAt: "2026-11-20T10:00:00-03:00" })).toBe("invalid");
    expect(rejection({ ...offer, publishedAt: "2026-11-20" })).toBe("invalid");
    expect(rejection({ ...offer, updatedAt: "2026-13-45T99:00:00Z" })).toBe("invalid");
    expect(rejection({ ...offer, updatedAt: "2026-12-01T12:00:00+00:00" })).toBe("ok");
    expect(rejection({ ...offer, updatedAt: "2026-12-01T12:00:00Z" })).toBe("ok");
    expect(rejection({ ...offer, id: "nao-e-uuid" })).toBe("invalid");
    expect(rejection({ ...offer, property: { ...offer?.property, type: "castle" } })).toBe(
      "invalid",
    );
  });

  it("ano 0000 é recusado: o PostgreSQL não grava essa data", () => {
    const [offer] = feedFixture().offers;
    expect(rejection({ ...offer, publishedAt: "0000-01-01T00:00:00Z" })).toBe("invalid");
    expect(rejection({ ...offer, availabilityCheckedAt: "0000-06-01T00:00:00Z" })).toBe("invalid");
    expect(rejection({ ...offer, updatedAt: "0001-01-01T00:00:00Z" })).toBe("ok");
  });

  it("cityCode fora da faixa do IBGE é ignorado, sem recusar a oferta", () => {
    const [offer] = feedFixture().offers;
    const withCode = (cityCode: unknown) => {
      const result = check({ ...offer, location: { ...offer?.location, cityCode } });
      return result.ok ? result.offer.cityCode : result.reason;
    };
    expect(withCode(2925303)).toBe(2925303);
    expect(withCode(99_999_999_999)).toBeNull();
    expect(withCode(-2925303)).toBeNull();
    expect(withCode(0)).toBeNull();
  });

  it("datas no futuro valem o momento da leitura nas colunas; o payload fica como veio", () => {
    const [offer] = feedFixture().offers;
    const now = new Date("2026-12-10T00:00:00Z");
    const future = "2099-01-01T00:00:00Z";
    const result = checkFeedOffer(
      { ...offer, publishedAt: future, availabilityCheckedAt: future, updatedAt: future },
      { ...OPTIONS, now },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.offer.publishedAt).toEqual(now);
    expect(result.offer.availabilityCheckedAt).toEqual(now);
    expect(result.offer.sourceUpdatedAt).toEqual(now);
    expect(result.offer.payload.updatedAt).toBe(future);
    // Datas passadas ficam como vieram.
    const past = checkFeedOffer(offer, { ...OPTIONS, now });
    expect(past.ok && past.offer.sourceUpdatedAt).toEqual(new Date("2026-12-01T12:00:00.000Z"));
  });

  it("recusa a oferta acima do limite de tamanho", () => {
    const [offer] = feedFixture().offers;
    const big = { ...offer, property: { ...offer?.property, description: "a".repeat(300_000) } };
    expect(check(big)).toEqual({
      ok: false,
      reason: "too_large",
      offerId: "6f1c2a7e-0000-4000-8000-000000000101",
    });
    // O limite é configurável (FEED_MAX_OFFER_BYTES).
    expect(checkFeedOffer(offer, { ...OPTIONS, maxOfferBytes: 1024 }).ok).toBe(false);
    expect(checkFeedOffer(big, { ...OPTIONS, maxOfferBytes: 1024 * 1024 }).ok).toBe(true);
  });

  it("url da oferta: https e no domínio do site", () => {
    const [offer] = feedFixture().offers;
    const path = "/imoveis/1";
    expect(rejection({ ...offer, url: `http://imobiliaria.example.com${path}` })).toBe(
      "url_not_https",
    );
    expect(rejection({ ...offer, url: "javascript:alert(1)" })).toBe("url_not_https");
    expect(rejection({ ...offer, url: "nao e url" })).toBe("url_not_https");
    expect(rejection({ ...offer, url: `https://user:pw@imobiliaria.example.com${path}` })).toBe(
      "url_not_https",
    );
    expect(rejection({ ...offer, url: `https://outro.example.com${path}` })).toBe(
      "url_other_domain",
    );
    expect(rejection({ ...offer, url: `https://imobiliaria.example.com.evil.test${path}` })).toBe(
      "url_other_domain",
    );
    expect(rejection({ ...offer, url: `https://imobiliaria.example.com:8443${path}` })).toBe(
      "url_other_domain",
    );
    expect(rejection({ ...offer, url: `https://www.imobiliaria.example.com${path}` })).toBe("ok");
    expect(rejection({ ...offer, url: `https://IMOBILIARIA.example.com${path}` })).toBe("ok");
    expect(
      checkOfferUrl(
        `https://imobiliaria.example.com${path}`,
        "https://www.imobiliaria.example.com",
      ),
    ).toBe("ok");
  });

  it("descarta a foto sem https ou fora do contrato, sem recusar a oferta", () => {
    const [offer] = feedFixture().offers;
    const photo = (offer?.photos ?? [])[0] as Record<string, unknown>;
    const result = check({
      ...offer,
      photos: [
        photo,
        { ...photo, url: "http://imobiliaria.example.com/foto.jpg", position: 2 },
        { ...photo, url: "data:image/png;base64,AAAA", position: 3 },
        { url: "https://imobiliaria.example.com/sem-dimensoes.jpg" },
      ],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.offer.discardedPhotos).toBe(3);
    expect(result.offer.payload.photos).toEqual([photo]);
  });

  it("versões reduzidas (2.1): a inválida sai sozinha, sem recusar a foto nem a oferta", () => {
    const [offer] = feedFixture().offers;
    const photo = (offer?.photos ?? [])[0] as Record<string, unknown>;
    const variants = photo.variants as Record<string, unknown>[];
    const [small, medium] = variants as [Record<string, unknown>, Record<string, unknown>];
    const invalid = [
      { ...small, url: "http://imobiliaria.example.com/foto-160.jpg" },
      { ...small, url: "data:image/jpeg;base64,AAAA" },
      { ...small, url: "https://user:pw@imobiliaria.example.com/foto-160.jpg" },
      { ...small, url: `https://imobiliaria.example.com/${"a".repeat(2048)}` },
      { ...small, width: 0 },
      { ...small, height: "107" },
      { url: small.url, width: 160 },
      { ...small, label: "a\u0000b" },
      "não é objeto",
      null,
    ];
    const result = check({
      ...offer,
      photos: [{ ...photo, variants: [small, ...invalid, medium] }],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.offer.discardedPhotos).toBe(0);
    expect(result.offer.payload.photos).toEqual([{ ...photo, variants: [small, medium] }]);

    // Só inválidas: a foto fica, com a lista vazia, que vale o mesmo que ausente.
    const none = check({ ...offer, photos: [{ ...photo, variants: invalid }] });
    expect(none.ok && none.offer.payload.photos).toEqual([{ ...photo, variants: [] }]);
  });

  it("variants ausente, null ou vazia fica como veio; o que não é lista sai", () => {
    const [offer] = feedFixture().offers;
    const { variants: _v, ...photo } = (offer?.photos ?? [])[0] as Record<string, unknown>;
    const stored = (value: unknown) => {
      const result = check({ ...offer, photos: [value] });
      return result.ok ? (result.offer.payload.photos as unknown[])[0] : null;
    };
    for (const value of [photo, { ...photo, variants: null }, { ...photo, variants: [] }]) {
      expect(stored(value)).toEqual(value);
    }
    for (const variants of ["x", 7, { url: photo.url }]) {
      expect(stored({ ...photo, variants })).toEqual(photo);
    }
  });

  it("sem nada a descartar, o payload é o que veio e o hash não muda", () => {
    const [offer] = feedFixture().offers;
    const result = check(offer);
    expect(result.ok && result.offer.payload).toBe(offer);
  });

  it("o feed 2.0, sem variants, continua sendo lido", () => {
    const feed = feedFixture();
    feed.version = "2.0";
    for (const offer of feed.offers) {
      for (const photo of offer.photos ?? []) delete photo.variants;
    }
    const checked = checkFeedOffers(parse(feed), OPTIONS);
    expect(checked.rejected).toEqual([]);
    expect(checked.discardedPhotos).toBe(0);
    expect(checked.valid).toHaveLength(3);
    expect(checked.valid[0]?.payload.photos).toHaveLength(1);
  });

  it("o exemplo do OpenAPI 2.2 traz variants, e nenhuma é descartada", () => {
    const [first] = OPENAPI_EXAMPLES.map(([, page]) => parse(page));
    expect(first?.version).toBe("2.2");
    const origin = new URL(String(first?.advertiser.url)).origin;
    const raw = first?.offers as { photos?: { variants?: unknown[] }[] }[];
    const stored = checkFeedOffers(first as FeedPage, { ...OPTIONS, siteBaseUrl: origin }).valid;
    expect(raw.flatMap((o) => o.photos ?? []).some((p) => (p.variants?.length ?? 0) > 0)).toBe(
      true,
    );
    expect(stored.map((o) => o.payload.photos)).toEqual(raw.map((o) => o.photos));
  });

  it("marca para agentes (2.2): só true libera, e o campo continua no payload", () => {
    const [offer] = feedFixture().offers;
    for (const [value, shared] of [
      [true, true],
      [false, false],
      [null, false],
      ["true", false],
      [1, false],
    ] as const) {
      const result = check({ ...offer, shareWithAgents: value });
      expect(result).toMatchObject({ ok: true, offer: { shareWithAgents: shared } });
      expect(result.ok && result.offer.payload.shareWithAgents).toBe(value);
    }
    expect(check(offer)).toMatchObject({ ok: true, offer: { shareWithAgents: false } });
  });

  it("a resposta diz se o site autorizou agentes: pelo campo, não pelo valor dele", () => {
    const authorized = (marks: unknown[]) => {
      const feed = feedFixture();
      feed.offers = feed.offers
        .slice(0, marks.length)
        .map((offer, i) =>
          marks[i] === undefined ? offer : { ...offer, shareWithAgents: marks[i] },
        );
      return checkFeedOffers(parse(feed), OPTIONS).agentsAuthorized;
    };
    expect(authorized([true, false])).toBe(true);
    expect(authorized([false, false])).toBe(true);
    expect(authorized([undefined, undefined])).toBe(false);
    expect(authorized([null, "true"])).toBe(false);
    expect(authorized([])).toBeNull();
    // A oferta recusada também conta: o campo veio.
    const feed = feedFixture();
    feed.offers = [
      { ...feed.offers[0], shareWithAgents: true, priceCents: -1 } as never,
      7 as never,
    ];
    expect(checkFeedOffers(parse(feed), OPTIONS)).toMatchObject({
      valid: [],
      agentsAuthorized: true,
    });
  });

  it("os exemplos do OpenAPI 2.2 trazem a marca em todas as ofertas, true e false", () => {
    const pages = OPENAPI_EXAMPLES.map(([, page]) => parse(page));
    const marks = pages.flatMap((page) => {
      const siteBaseUrl = new URL(String(page.advertiser.url)).origin;
      return checkFeedOffers(page, { ...OPTIONS, siteBaseUrl }).valid.map((o) => o.shareWithAgents);
    });
    expect(marks).toContain(true);
    expect(marks).toContain(false);
  });

  it("recusa texto que o PostgreSQL não guarda (NUL e Unicode malformado)", () => {
    const [offer] = feedFixture().offers;
    expect(rejection({ ...offer, property: { ...offer?.property, description: "a\u0000b" } })).toBe(
      "invalid_text",
    );
    expect(rejection({ ...offer, extra: { "\u0000": 1 } })).toBe("invalid_text");
    expect(rejection({ ...offer, extra: "\ud800" })).toBe("invalid_text");
  });

  it("id repetido no feed: fica a primeira, a outra é recusada", () => {
    const feed = feedFixture();
    const [first] = feed.offers;
    feed.offers.push({ ...(first as (typeof feed.offers)[number]), priceCents: 1 });
    feed.offers.push("não é objeto" as never);
    const checked = checkFeedOffers(parse(feed), OPTIONS);
    expect(checked.valid).toHaveLength(3);
    expect(checked.valid[0]?.priceCents).toBe(68000000);
    expect(checked.rejected).toEqual([
      { offerId: "6f1c2a7e-0000-4000-8000-000000000101", reason: "duplicate_id" },
      { offerId: null, reason: "invalid" },
    ]);
  });

  it("o hash muda com o payload e com a versão do contrato", () => {
    const [offer] = feedFixture().offers;
    const hash = (o: unknown, version = "2.0") => {
      const result = checkFeedOffer(o, { ...OPTIONS, version });
      return result.ok ? result.offer.payloadHash : null;
    };
    expect(hash(offer)).toBe(hash(structuredClone(offer)));
    expect(hash({ ...offer, priceCents: 1 })).not.toBe(hash(offer));
    expect(hash(offer, "2.1")).not.toBe(hash(offer));
  });
});

describe("slug e resumo", () => {
  it("slug = título normalizado + id curto do id interno", () => {
    const id = "0f9e8d7c-6b5a-4f3e-8d1c-0b9a8f7e6d5c";
    expect(shortId(id)).toBe("0f9e8d7c6b5a");
    expect(offerSlug("Apartamento de 3 quartos perto da praia", id)).toBe(
      "apartamento-de-3-quartos-perto-da-praia-0f9e8d7c6b5a",
    );
    expect(offerSlug("Terreno plano com 450 m²", id)).toBe("terreno-plano-com-450-m-0f9e8d7c6b5a");
    expect(offerSlug("!!!", id)).toBe("imovel-0f9e8d7c6b5a");
    expect(titleSlug("palavra ".repeat(30)).length).toBeLessThanOrEqual(60);
    expect(titleSlug("x".repeat(80))).toHaveLength(60);
    expect(shortIdFromSlug("casa-na-praia-0f9e8d7c6b5a")).toBe("0f9e8d7c6b5a");
    expect(shortIdFromSlug("casa-na-praia")).toBeNull();
  });

  it("resumo das recusas e avisos somado entre as páginas, sem dados das ofertas", () => {
    const tally = new PassTally();
    const stored = { stored: true, inserted: 1, updated: 0, unchanged: 0 } as const;
    tally.add(
      { valid: [], rejected: [], discardedPhotos: 0, agentsAuthorized: null },
      { ...stored, unresolvedOfferIds: [] },
    );
    expect(tally.summary()).toBeNull();
    tally.add(
      {
        valid: [],
        rejected: [
          { offerId: "a", reason: "too_large" },
          { offerId: "b", reason: "url_other_domain" },
        ],
        discardedPhotos: 1,
        agentsAuthorized: false,
      },
      { ...stored, unresolvedOfferIds: ["c"] },
    );
    tally.add(
      {
        valid: [],
        rejected: [{ offerId: null, reason: "url_other_domain" }],
        discardedPhotos: 1,
        agentsAuthorized: false,
      },
      { ...stored, unresolvedOfferIds: [] },
    );
    expect(tally.summary()).toBe(
      "3 ofertas recusadas: 1 acima do limite de tamanho; 2 com url fora do domínio do site. " +
        "Município não encontrado na tabela do IBGE em 1 oferta. " +
        "2 fotos descartadas (url que não é https ou fora do contrato).",
    );
    // O recomeço zera o que foi visto, não o que foi gravado nem as páginas pedidas.
    tally.restart();
    expect(tally.summary()).toBeNull();
    expect(tally.counts()).toMatchObject({ pages: 3, inserted: 3, seen: 0, rejected: 0 });
  });

  it("FEED_TIMEOUT e os tamanhos aceitam unidade", () => {
    expect(parseDuration("30s")).toBe(30_000);
    expect(parseDuration("500ms")).toBe(500);
    expect(parseDuration("2m")).toBe(120_000);
    expect(parseDuration("1h")).toBe(3_600_000);
    expect(parseDuration("30")).toBeNull();
    expect(parseSize("256KB")).toBe(262_144);
    expect(parseSize("20mb")).toBe(20 * 1024 * 1024);
    expect(parseSize("1000B")).toBe(1000);
    expect(parseSize("20GB")).toBe(20 * 1024 ** 3);
    expect(parseSize("1TB")).toBeNull();
  });
});
