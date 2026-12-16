import { readFileSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Catalog, decodeXml, nextRefreshMs } from "../adapters/vrsync/src/catalog.ts";
import { ConfigError, loadConfig } from "../adapters/vrsync/src/config.ts";
import {
  type ConvertOptions,
  convert,
  plainText,
  propertyTypeOf,
  stableUuid,
  toUtc,
} from "../adapters/vrsync/src/convert.ts";
import { DownloadError, download, isPublicAddress } from "../adapters/vrsync/src/download.ts";
import { createFeedServer, FEED_PATH } from "../adapters/vrsync/src/server.ts";
import { parseVrsync } from "../adapters/vrsync/src/vrsync.ts";
import { checkFeedOffers, parseFeedPage } from "../src/feed/contract.js";
import { jpegSize } from "../src/photos/jpeg.js";
import { planPhotos } from "../src/photos/plan.js";
import { openapiErrors } from "./helpers/feed.js";

/**
 * Adaptador de referência do VRSync (adapters/vrsync, ADR-017): a conversão, a carga, as fotos
 * e o feed servido, conferido contra o OpenAPI da Imobiliária Aberta e contra a validação da
 * própria vitrine. Nenhum dado é real.
 */

const XML = readFileSync(new URL("./fixtures/vrsync/catalogo.xml", import.meta.url), "utf8");
const SITE = "https://imobiliaria-vrsync.test";
const ADAPTER = "http://adaptador-vrsync:8080";
const KEY = "chave-ficticia-do-adaptador-0001";
const OPTIONS: ConvertOptions = { siteUrl: SITE, listingUrlTemplate: null, maxPhotos: 20 };

// O sharp é dependência do adaptador, não da vitrine.
const sharp = createRequire(new URL("../adapters/vrsync/package.json", import.meta.url))(
  "sharp",
) as typeof import("../adapters/vrsync/node_modules/sharp/dist/index.cjs");

const image = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: "#336699" } })
    .jpeg()
    .toBuffer();

const listing = (inner: string, location = "<City>Porto Seguro</City>") =>
  parseVrsync(
    `<ListingDataFeed><Listings><Listing><ListingID>X</ListingID>${inner}<Location>${location}</Location></Listing></Listings></ListingDataFeed>`,
  );

const SALE = `<TransactionType>For Sale</TransactionType><DetailViewUrl>${SITE}/x</DetailViewUrl>`;
const HOUSE =
  "<Details><PropertyType>Residential / Home</PropertyType><ListPrice>100</ListPrice></Details>";

describe("conversão do VRSync", () => {
  it("faz duas ofertas do mesmo imóvel para venda e aluguel", () => {
    const { drafts, skipped } = convert(parseVrsync(XML), OPTIONS);
    expect(drafts.map(({ offer }) => [offer.purpose, offer.priceCents])).toEqual([
      ["sale", 68_000_000],
      ["rent", 320_000],
      ["sale", 25_000_000],
    ]);
    const [sale, rent] = drafts;
    expect(sale?.offer.propertyId).toBe(rent?.offer.propertyId);
    expect(sale?.offer.id).not.toBe(rent?.offer.id);
    expect(sale?.offer).toMatchObject({
      url: "https://www.imobiliaria-vrsync.test/imovel/AP-1",
      condoFeeCents: 65_000,
      iptu: { amountCents: 180_000, period: "year" },
      property: {
        type: "apartment",
        title: "Apartamento de 3 quartos & varanda",
        description: "Ventilado.\nPerto da praia.",
        bedrooms: 3,
        bathrooms: 2,
        parkingSpaces: 2,
        builtArea: 92,
        landArea: null,
      },
      attributes: [
        { label: "Suítes", value: 1 },
        { label: "Ano de construção", value: "2015" },
      ],
    });
    expect(sale?.images[0]).toBe("https://fotos.example.com/ap1-fachada.jpg");
    expect(sale?.images).toHaveLength(2);
    // O aluguel por dia não é o aluguel mensal do feed v2.
    expect(skipped).toEqual([{ listingId: "TEMP-3", reason: "no_price" }]);
  });

  it("respeita o displayAddress e nunca leva o número nem o contato pessoal", () => {
    const { drafts } = convert(parseVrsync(XML), OPTIONS);
    expect(drafts[0]?.offer.location).toEqual({
      precision: "neighborhood",
      cityCode: null,
      city: "Porto Seguro",
      state: "BA",
      neighborhood: "Centro",
      reference: null,
      latitude: null,
      longitude: null,
    });
    expect(drafts[2]?.offer.location).toMatchObject({
      precision: "point",
      reference: "Estrada Inventada",
      latitude: -16.5901,
    });
    const text = JSON.stringify(drafts);
    for (const hidden of ["Rua Inventada", "123", "Pessoa Fictícia", "71900000001", "pessoa.f"]) {
      expect(text).not.toContain(hidden);
    }
  });

  it("no DF, a região administrativa vira bairro de Brasília", () => {
    const location =
      '<State abbreviation="DF">Brasília</State><City>Águas Claras</City><Neighborhood>Norte</Neighborhood>';
    const { drafts } = convert(listing(SALE + HOUSE, location), OPTIONS);
    expect(drafts[0]?.offer.location).toMatchObject({
      city: "Brasília",
      state: "DF",
      neighborhood: "Norte, Águas Claras",
    });
  });

  it("sem DetailViewUrl, usa o modelo de endereço, e recusa outro site", () => {
    const document = listing(`<TransactionType>For Sale</TransactionType>${HOUSE}`);
    expect(convert(document, OPTIONS).skipped[0]?.reason).toBe("no_listing_url");
    const withTemplate = { ...OPTIONS, listingUrlTemplate: `${SITE}/imovel/{id}` };
    expect(convert(document, withTemplate).drafts[0]?.offer.url).toBe(`${SITE}/imovel/X`);
    const other = { ...OPTIONS, listingUrlTemplate: "https://outro.test/{id}" };
    expect(convert(document, other).skipped[0]?.reason).toBe("listing_url_other_site");
  });

  it("deixa de fora o anúncio sem o mínimo, com o motivo", () => {
    const reason = (document: Parameters<typeof convert>[0]) =>
      convert(document, OPTIONS).skipped[0]?.reason;
    expect(reason(listing(SALE + HOUSE.replace("Home", "Castelo")))).toBe("unknown_property_type");
    expect(reason(listing(SALE + HOUSE, ""))).toBe("no_city");
    // Milhar com ponto é ambíguo: 560.000 não pode virar R$ 560.
    expect(reason(listing(SALE + HOUSE.replace("100", "560.000")))).toBe("no_price");
    const good = listing(SALE + HOUSE);
    const [only] = good.listings;
    if (!only) throw new Error("anúncio ausente");
    expect(reason({ ...good, listings: [{ ...only, id: "" }] })).toBe("no_id");
    const twice = convert({ ...good, listings: [only, only] }, OPTIONS);
    expect([twice.drafts.length, twice.skipped[0]?.reason]).toEqual([1, "duplicate_id"]);
  });

  it("lê tipos, datas e textos", () => {
    expect(propertyTypeOf("Residential / Penthouse")).toBe("apartment");
    expect(propertyTypeOf("Residential / Farm Ranch")).toBe("rural");
    expect(propertyTypeOf("Commercial / Land Lot")).toBe("land");
    expect(propertyTypeOf("Commercial / Office")).toBe("commercial");
    expect(propertyTypeOf("Apartment")).toBeNull();
    expect(toUtc("2026-12-09T22:30:00")).toBe("2026-12-10T01:30:00.000Z");
    expect(toUtc("2026-12-09")).toBe("2026-12-09T03:00:00.000Z");
    expect(toUtc("09/12/2026")).toBeNull();
    expect(plainText("a<script>b</script> &amp; c < d")).toBe("ab & c < d");
    expect(stableUuid("a")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-/);
    expect(stableUuid("a")).toBe(stableUuid("a"));
  });

  it("recusa XML cortado, outro formato e entidade desconhecida", () => {
    expect(() => parseVrsync(XML.slice(0, XML.length / 2))).toThrow(/malformado/);
    expect(() => parseVrsync("<outro/>")).toThrow(/não é um VRSync/);
    const bomb = `<!DOCTYPE a [<!ENTITY x "y">]><ListingDataFeed>&x;</ListingDataFeed>`;
    expect(() => parseVrsync(bomb)).toThrow(/malformado/);
  });

  it("decodifica pela codificação declarada", () => {
    const latin = Buffer.from('<?xml version="1.0" encoding="ISO-8859-1"?><a>São</a>', "latin1");
    expect(decodeXml(latin)).toContain("São");
    expect(() => decodeXml(Buffer.from("<a>São</a>", "latin1"))).toThrow(DownloadError);
    expect(() => decodeXml(Buffer.from('<?xml version="1.0" encoding="nada"?>'))).toThrow(
      DownloadError,
    );
  });
});

describe("carga e feed servido", () => {
  let dir: string;
  let server: Server;
  let catalog: Catalog;
  let base: string;
  let source: () => Promise<Buffer>;
  let photoFails: boolean;
  let photoRequests: string[];
  let logs: string[];
  let clock: Date;

  const open = () => {
    const options = {
      ...OPTIONS,
      sourceUrl: "https://crm.example.com/vrsync.xml?chave=segredo-do-crm",
      adapterUrl: ADAPTER,
      dataDir: dir,
      maxAgeMs: 48 * 3_600_000,
      log: (message: string) => void logs.push(message),
      now: () => clock,
      fetchSource: () => source(),
      fetchPhoto: async (url: string) => {
        photoRequests.push(url);
        if (photoFails) throw new DownloadError("HTTP 404");
        return image(1600, 1066);
      },
    };
    return new Catalog(options);
  };

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "adaptador-"));
    source = async () => Buffer.from(XML);
    photoFails = false;
    photoRequests = [];
    logs = [];
    clock = new Date("2026-12-10T12:00:00Z");
    catalog = open();
    server = createFeedServer({
      feedKey: KEY,
      advertiser: {
        name: "Imobiliária Exemplo",
        url: SITE,
        creci: null,
        whatsapp: "5571900000000",
        email: null,
      },
      photosDir: catalog.photosDir,
      offers: () => catalog.current(),
      now: () => clock,
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
    await rm(dir, { recursive: true, force: true });
  });

  const get = (query = "", key = KEY) =>
    fetch(`${base}${FEED_PATH}${query}`, { headers: { authorization: `Bearer ${key}` } });

  it("serve páginas que passam no OpenAPI e na validação da vitrine, com as fotos", async () => {
    expect(await catalog.refresh()).toBe(true);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const response = await get(`?limit=2${cursor ? `&cursor=${cursor}` : ""}`);
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(openapiErrors(JSON.parse(body))).toEqual([]);
      const page = parseFeedPage(body);
      const checked = checkFeedOffers(page, {
        siteBaseUrl: SITE,
        maxOfferBytes: 256 * 1024,
        now: clock,
        adapterOrigin: ADAPTER,
      });
      expect(checked.rejected).toEqual([]);
      expect(checked.discardedPhotos).toBe(0);
      for (const offer of checked.valid) {
        seen.push(offer.offerId);
        expect(offer.availabilityCheckedAt).toEqual(new Date("2026-12-10T00:00:00Z"));
        for (const photo of planPhotos(offer.payload.photos, 20)) {
          for (const version of photo.versions) {
            const file = await fetch(version.url.replace(ADAPTER, base));
            expect(file.headers.get("content-type")).toBe("image/jpeg");
            const size = jpegSize(Buffer.from(await file.arrayBuffer()));
            expect(size).toEqual({ width: version.width, height: version.height });
          }
        }
      }
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toHaveLength(3);
    expect(seen).toEqual([...seen].sort());
    expect(new Set(seen).size).toBe(3);
  });

  it("baixa cada foto uma vez e guarda o estado entre reinícios", async () => {
    await catalog.refresh();
    const before = structuredClone(catalog.current());
    expect(photoRequests).toHaveLength(2);
    clock = new Date("2026-12-10T13:00:00Z");
    const restarted = open();
    await restarted.refresh();
    expect(photoRequests).toHaveLength(2);
    expect(restarted.current()).toEqual(before);

    // Só a oferta que mudou ganha outro updatedAt.
    source = async () => Buffer.from(XML.replace("250000", "240000"));
    await restarted.refresh();
    const changed = (restarted.current() ?? []).filter(
      (offer) => offer.updatedAt === clock.toISOString(),
    );
    expect(changed.map((offer) => offer.priceCents)).toEqual([24_000_000]);
    expect(changed[0]?.publishedAt).toBe("2026-12-10T12:00:00.000Z");
  });

  it("a carga que falha mantém o catálogo, até ele ficar velho demais", async () => {
    await catalog.refresh();
    for (const bad of [XML.slice(0, 900), "<ListingDataFeed/>"]) {
      source = async () => Buffer.from(bad);
      expect(await catalog.refresh()).toBe(false);
      expect(catalog.current()).toHaveLength(3);
    }
    source = async () => {
      throw new TypeError("falha em https://crm.example.com/vrsync.xml?chave=segredo-do-crm");
    };
    expect(await catalog.refresh()).toBe(false);
    expect(logs.join("\n")).not.toContain("segredo-do-crm");
    clock = new Date("2026-12-13T12:00:00Z");
    const response = await get();
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("300");
  });

  it("depois de uma falha, tenta de novo antes do intervalo", () => {
    expect(nextRefreshMs(true, true, 3_600_000)).toBe(3_600_000);
    expect(nextRefreshMs(false, true, 3_600_000)).toBe(300_000);
    expect(nextRefreshMs(false, false, 3_600_000)).toBe(60_000);
  });

  it("a foto que falha fica de fora e é tentada na próxima carga", async () => {
    photoFails = true;
    await catalog.refresh();
    expect(catalog.current()?.flatMap((offer) => offer.photos)).toEqual([]);
    photoFails = false;
    await catalog.refresh();
    expect(catalog.current()?.filter((offer) => offer.photos.length === 2)).toHaveLength(2);
  });

  it("apaga a foto que saiu do arquivo, alguns dias depois", async () => {
    await catalog.refresh();
    expect(await readdir(catalog.photosDir)).toHaveLength(6);
    source = async () => Buffer.from(XML.replace(/<Media>[\s\S]*?<\/Media>/, ""));
    await catalog.refresh();
    expect(await readdir(catalog.photosDir)).toHaveLength(6);
    clock = new Date("2026-12-18T12:00:00Z");
    await catalog.refresh();
    expect(await readdir(catalog.photosDir)).toEqual([]);
  });

  it("responde 401 só à chave errada, e 400 ao pedido inválido", async () => {
    expect((await get("", "outra-chave-ficticia-0002")).status).toBe(401);
    expect((await fetch(`${base}${FEED_PATH}`)).status).toBe(401);
    // Sem catálogo ainda: 503, que não encerra a conexão.
    expect((await get()).status).toBe(503);
    await catalog.refresh();
    expect((await get("?limit=0")).status).toBe(400);
    expect((await get("?limit=501")).status).toBe(400);
    const cursor = await get("?cursor=abc");
    expect([cursor.status, await cursor.json()]).toEqual([400, { error: "invalid_cursor" }]);
    expect((await fetch(`${base}${FEED_PATH}`, { method: "POST" })).status).toBe(405);
    expect((await fetch(`${base}/photos/..%2Fstate.json`)).status).toBe(404);
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
  });
});

describe("download do adaptador", () => {
  it("não vai a endereço privado para o que vem do arquivo, nem por redirecionamento", async () => {
    const local = createServer((request, response) => {
      if (request.url === "/volta") response.writeHead(302, { location: "/ok" }).end();
      else if (request.url === "/laco") response.writeHead(302, { location: "/laco" }).end();
      else if (request.url === "/404") response.writeHead(404).end();
      else response.end("x".repeat(100));
    });
    await new Promise<void>((resolve) => local.listen(0, "127.0.0.1", resolve));
    const { port } = local.address() as AddressInfo;
    const limits = { maxBytes: 1000, timeoutMs: 5000 };
    const trusted = { ...limits, publicOnly: false };
    const untrusted = { ...limits, publicOnly: true };
    try {
      for (const host of ["127.0.0.1", "localhost"]) {
        await expect(download(`http://${host}:${port}/ok`, untrusted)).rejects.toThrow(/privado/);
      }
      expect((await download(`http://127.0.0.1:${port}/volta`, trusted)).length).toBe(100);
      await expect(download(`http://127.0.0.1:${port}/laco`, trusted)).rejects.toThrow(/demais/);
      await expect(download(`http://127.0.0.1:${port}/404`, trusted)).rejects.toThrow(/404/);
      await expect(
        download(`http://127.0.0.1:${port}/ok`, { ...trusted, maxBytes: 50 }),
      ).rejects.toThrow(/limite/);
      await expect(download("file:///etc/hostname", trusted)).rejects.toThrow(/http/);
    } finally {
      local.close();
    }
  });

  it("classifica os endereços", () => {
    for (const address of ["10.0.0.1", "169.254.169.254", "::1", "::ffff:10.0.0.1", "fd00::1"]) {
      expect(isPublicAddress(address)).toBe(false);
    }
    expect(isPublicAddress("8.8.8.8")).toBe(true);
    expect(isPublicAddress("2606:4700::1111")).toBe(true);
  });
});

describe("configuração do adaptador", () => {
  const env = {
    VRSYNC_URL: "https://crm.example.com/vrsync.xml",
    FEED_KEY: KEY,
    ADAPTER_URL: `${ADAPTER}/`,
    SITE_URL: SITE,
    ADVERTISER_NAME: "Imobiliária Exemplo",
  };

  it("lê o mínimo e aplica os padrões", () => {
    expect(loadConfig(env)).toMatchObject({
      adapterUrl: ADAPTER,
      refreshMs: 3_600_000,
      maxPhotos: 20,
      port: 8080,
      advertiser: { url: SITE, whatsapp: null },
    });
  });

  it("diz o que está errado sem ecoar o valor", () => {
    const bad = { ...env, FEED_KEY: "curta", SITE_URL: "http://x.test/a", MAX_PHOTOS: "99" };
    let message = "";
    try {
      loadConfig({ ...bad, LISTING_URL_TEMPLATE: "https://x.test", ADVERTISER_WHATSAPP: "1" });
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      message = (err as Error).message;
    }
    for (const name of ["FEED_KEY", "SITE_URL", "MAX_PHOTOS", "LISTING_URL", "WHATSAPP"]) {
      expect(message).toContain(name);
    }
    expect(message).not.toContain("curta");
    expect(() => loadConfig({})).toThrow(/VRSYNC_URL: obrigatória/);
    expect(() => loadConfig({ ...env, FEED_KEY_FILE: "/nao/existe" })).toThrow(/FEED_KEY_FILE/);
  });
});
