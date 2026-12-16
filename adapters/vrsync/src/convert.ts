import { createHash } from "node:crypto";
import type { VrsyncDocument, VrsyncListing, VrsyncPrice } from "./vrsync.ts";

/**
 * Do VRSync para a oferta do feed v2. Função pura: não faz rede nem lê o disco. O que o VRSync
 * não diz fica `null`; nada é deduzido do texto do anúncio.
 */

export interface Photo {
  url: string;
  position: number;
  width: number;
  height: number;
  variants: { url: string; width: number; height: number }[];
}

export interface Offer {
  id: string;
  propertyId: string;
  url: string;
  purpose: "sale" | "rent";
  priceCents: number;
  currency: "BRL";
  condoFeeCents: number | null;
  iptu: { amountCents: number; period: "month" | "year" } | null;
  conditions: string[];
  property: {
    type: PropertyType;
    title: string;
    description: string;
    bedrooms: number | null;
    bathrooms: number | null;
    parkingSpaces: number | null;
    builtArea: number | null;
    landArea: number | null;
  };
  location: {
    precision: "city" | "neighborhood" | "reference" | "point";
    cityCode: null;
    city: string;
    state: string | null;
    neighborhood: string | null;
    reference: string | null;
    latitude: number | null;
    longitude: number | null;
  };
  photos: Photo[];
  attributes: { label: string; value: string | number; unit: string | null }[];
  responsible: null;
  publishedAt: string;
  availabilityCheckedAt: string | null;
  updatedAt: string;
}

/** Oferta ainda sem as fotos e sem as datas que dependem do que já foi visto antes. */
export interface Draft {
  offer: Omit<Offer, "photos" | "publishedAt" | "updatedAt">;
  /** Endereços das fotos no CRM, na ordem da galeria. */
  images: string[];
  listDate: string | null;
  lastUpdateDate: string | null;
}

type PropertyType = "house" | "apartment" | "land" | "commercial" | "rural";

export type SkipReason =
  | "no_id"
  | "duplicate_id"
  | "unknown_property_type"
  | "no_city"
  | "no_price"
  | "no_listing_url"
  | "listing_url_other_site";

export const SKIP_LABELS: Readonly<Record<SkipReason, string>> = {
  no_id: "sem ListingID",
  duplicate_id: "ListingID repetido",
  unknown_property_type: "PropertyType desconhecido",
  no_city: "sem cidade",
  no_price: "sem preço de venda nem de aluguel mensal",
  no_listing_url: "sem o endereço do anúncio (DetailViewUrl ou LISTING_URL_TEMPLATE)",
  listing_url_other_site: "endereço do anúncio fora do site do corretor",
};

export interface ConvertOptions {
  /** Origem do site do corretor: a mesma do cadastro na vitrine. */
  siteUrl: string;
  /** Endereço do anúncio quando o arquivo não o traz, com `{id}` no lugar do ListingID. */
  listingUrlTemplate: string | null;
  maxPhotos: number;
  /** Momento da carga: vale como data do arquivo quando o `PublishDate` não dá para ler. */
  now: Date;
}

export interface Converted {
  /** O `PublishDate` falta ou está num formato desconhecido. */
  publishDateUnreadable: boolean;
  drafts: Draft[];
  skipped: { listingId: string; reason: SkipReason }[];
}

const RESIDENTIAL_TYPES: Readonly<Record<string, PropertyType>> = {
  apartment: "apartment",
  penthouse: "apartment",
  flat: "apartment",
  kitnet: "apartment",
  loft: "apartment",
  studio: "apartment",
  home: "house",
  condo: "house",
  "village house": "house",
  sobrado: "house",
  "farm ranch": "rural",
  agricultural: "rural",
  "land lot": "land",
};

/** "Residential / Village House" → "house"; null para um tipo que a tabela não tem. */
export function propertyTypeOf(raw: string): PropertyType | null {
  const [usage = "", kind = ""] = raw.split("/").map((part) => part.trim().toLowerCase());
  if (kind === "") return null;
  if (usage === "residential") return RESIDENTIAL_TYPES[kind] ?? null;
  if (usage === "commercial") return kind === "land lot" ? "land" : "commercial";
  return null;
}

/** UUID estável a partir de um texto (RFC 9562, versão 8): o mesmo anúncio, o mesmo id. */
export function stableUuid(text: string): string {
  const bytes = createHash("sha256").update(text).digest().subarray(0, 16);
  bytes.writeUInt8((bytes.readUInt8(6) & 0x0f) | 0x80, 6);
  bytes.writeUInt8((bytes.readUInt8(8) & 0x3f) | 0x80, 8);
  const hex = bytes.toString("hex");
  return [8, 12, 16, 20, 32]
    .map((end, i, ends) => hex.slice(i === 0 ? 0 : ends[i - 1], end))
    .join("-");
}

/**
 * Data do VRSync em UTC. Sem fuso, vale o horário de Brasília (a especificação não diz, e os
 * exemplos vêm sem). Inválida vira null.
 */
export function toUtc(raw: string): string | null {
  const match =
    /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2})(:\d{2})?(?:\.\d+)?)?\s*(?:(Z)|([+-]\d{2}):?(\d{2}))?$/i.exec(
      raw.trim(),
    );
  if (!match) return null;
  const [, day, time = "00:00", seconds = ":00", utc, hours, minutes] = match;
  const zone = utc ? "Z" : hours ? `${hours}:${minutes}` : "-03:00";
  const date = new Date(`${day}T${time}${seconds}${zone}`);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** As entidades de HTML de U+00A0 a U+00FF, em ordem: todas as letras do português. */
const LATIN1 =
  "nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml".split(
    " ",
  );

const ENTITIES: ReadonlyMap<string, string> = new Map([
  ...LATIN1.map((name, i): [string, string] => [name, String.fromCharCode(0xa0 + i)]),
  ["nbsp", " "],
  ["shy", ""],
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["bull", "•"],
  ["ndash", "–"],
  ["mdash", "—"],
  ["hellip", "…"],
  ["lsquo", "‘"],
  ["rsquo", "’"],
  ["ldquo", "“"],
  ["rdquo", "”"],
  ["euro", "€"],
  ["trade", "™"],
]);

/** Caractere de uma entidade numérica; vazio para controle, substituto ou fora do Unicode. */
function fromCodePoint(code: number): string {
  if (code === 9 || code === 10 || code === 13) return String.fromCodePoint(code);
  const valid = code >= 32 && code <= 0x10ffff && !(code >= 0x7f && code <= 0x9f);
  return valid && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "";
}

const decodeEntities = (text: string) =>
  text.replace(
    /&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z][a-z0-9]{1,9}));/gi,
    (whole, decimal?: string, hex?: string, name?: string) => {
      if (decimal) return fromCodePoint(Number(decimal));
      if (hex) return fromCodePoint(Number.parseInt(hex, 16));
      return ENTITIES.get(name ?? "") ?? whole;
    },
  );

/** Texto simples: a descrição pode trazer HTML, que a vitrine mostraria como está. */
export function plainText(raw: string): string {
  return decodeEntities(raw)
    .replace(/<\s*(br|\/p|\/li|\/div)\b[^>]*>/gi, "\n")
    .replace(/<\/?[a-z][^>]*>/gi, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Corta por caractere inteiro, para não deixar meio emoji no fim. */
const cut = (text: string, max: number) =>
  text.length <= max ? text : text.slice(0, max).toWellFormed().replace(/�$/, "").trim();

const cents = (value: number) => Math.round(value * 100);

const wholeNumber = (raw: string) => (/^\d{1,6}$/.test(raw) ? Number(raw) : null);

/**
 * Área em m², com até uma casa decimal; zero quer dizer "não informado". "1.200" pode ser mil e
 * duzentos ou um e dois décimos: ambíguo, fica sem a área.
 */
function area(raw: string): number | null {
  const value = /^\d{1,9}([.,]\d{1,2})?$/.test(raw) ? Number(raw.replace(",", ".")) : 0;
  return value > 0 ? Math.round(value * 10) / 10 : null;
}

function coordinate(raw: string, limit: number): number | null {
  if (!/^-?\d{1,3}(\.\d+)?$/.test(raw)) return null;
  const value = Number(raw);
  return Math.abs(value) <= limit && value !== 0 ? value : null;
}

/** Primeira palavra depois da qual um número é nome: "Rua 15", "Av. 7 de Setembro". */
const STREET_TYPE =
  /^(r|rua|av|avenida|tv|travessa|al|alameda|pc|pça|praça|praca|est|estrada|rod|rodovia|via|viela|largo|quadra|sq[ns]|sh[ics][ns])\.?$/i;

/**
 * Só o nome da rua. O `Address` deveria vir sem o número, mas muitos sistemas mandam o endereço
 * inteiro nele. Na dúvida, corta: um número só fica logo depois do tipo da rua ("Rua 15", "Rua 7
 * de Setembro") ou na sigla de uma rodovia ("BR-367"). Qualquer outro sai, com tudo o que vier
 * depois. Vazio quando não sobra um nome.
 */
export function streetName(raw: string): string {
  const words = (raw.split(/[,;(\n]/)[0] ?? "").trim().split(/\s+/);
  const kept: string[] = [];
  for (const [index, word] of words.entries()) {
    if (!/\d/.test(word)) {
      kept.push(word);
      continue;
    }
    if (index === 0 && /^[a-z]{2}-\d{3}$/i.test(word)) {
      kept.push(word);
      continue;
    }
    if (index !== 1 || !/^\d{1,3}$/.test(word) || !STREET_TYPE.test(words[0] ?? "")) break;
    kept.push(word);
    if (words[2]?.toLowerCase() !== "de") break;
  }
  return kept.join(" ").replace(/(\s+(n|nº|n°|no|num|número|numero|s\/n|[-–])\.?)+$/i, "");
}

/**
 * O lugar, na precisão que o corretor escolheu em `displayAddress`. Sem o atributo, vale o
 * bairro. Número e complemento nunca saem, nem com `All`: o feed v2 não os aceita.
 */
function locationOf(listing: VrsyncListing): Offer["location"] {
  // No DF, o VRSync traz a região administrativa como cidade; o município é um só.
  const region =
    listing.stateAbbreviation === "DF" && !/^bras[ií]lia$/i.test(listing.city) ? listing.city : "";
  const neighborhood =
    [listing.neighborhood, region]
      .filter((part, i, parts) => part !== "" && parts.indexOf(part) === i)
      .join(", ") || null;
  const display = listing.displayAddress.toLowerCase();
  const shows = display === "all" ? 2 : display === "street" ? 1 : 0;
  const reference = (shows >= 1 && cut(streetName(listing.address), 500)) || null;
  const latitude = shows === 2 ? coordinate(listing.latitude, 90) : null;
  const longitude = shows === 2 ? coordinate(listing.longitude, 180) : null;
  const hasPoint = latitude !== null && longitude !== null;
  return {
    precision: hasPoint
      ? "point"
      : reference
        ? "reference"
        : neighborhood
          ? "neighborhood"
          : "city",
    cityCode: null,
    city: cut(region ? "Brasília" : listing.city, 200),
    state: /^[A-Z]{2}$/.test(listing.stateAbbreviation) ? listing.stateAbbreviation : null,
    neighborhood: neighborhood && cut(neighborhood, 200),
    reference,
    latitude: hasPoint ? latitude : null,
    longitude: hasPoint ? longitude : null,
  };
}

/** As ofertas do anúncio: "Sale/Rent" são duas, com o mesmo `propertyId`. */
function pricesOf(listing: VrsyncListing): { purpose: "sale" | "rent"; value: number }[] {
  const type = listing.transactionType.toLowerCase().replace(/\s+/g, " ");
  const prices: { purpose: "sale" | "rent"; value: number }[] = [];
  const positive = (price: VrsyncPrice | null) =>
    price?.value && price.value > 0 ? price.value : null;
  const sale = positive(listing.listPrice);
  if ((type === "for sale" || type === "sale/rent") && sale) {
    prices.push({ purpose: "sale", value: sale });
  }
  // O aluguel do feed v2 é mensal: temporada, semana e ano ficam de fora.
  const monthly = (listing.rentalPrice?.period ?? "Monthly").toLowerCase() === "monthly";
  const rent = positive(listing.rentalPrice);
  if ((type === "for rent" || type === "sale/rent") && monthly && rent) {
    prices.push({ purpose: "rent", value: rent });
  }
  return prices;
}

const bareHost = (host: string) => host.replace(/^www\./, "");

function listingUrl(
  listing: VrsyncListing,
  options: ConvertOptions,
): { url: string } | { reason: SkipReason } {
  const raw =
    listing.detailViewUrl ||
    options.listingUrlTemplate?.replaceAll("{id}", encodeURIComponent(listing.id)) ||
    "";
  if (!URL.canParse(raw)) return { reason: "no_listing_url" };
  const url = new URL(raw);
  const site = new URL(options.siteUrl);
  // Muitos CRMs ainda escrevem http: o site cadastrado é https, e o link sai como ele.
  if (url.protocol === "http:" && site.protocol === "https:") url.protocol = "https:";
  const sameSite =
    url.protocol === site.protocol &&
    url.port === site.port &&
    bareHost(url.hostname) === bareHost(site.hostname);
  return sameSite && !url.username && !url.password
    ? { url: url.href }
    : { reason: "listing_url_other_site" };
}

const TYPE_LABELS: Readonly<Record<PropertyType, string>> = {
  apartment: "Apartamento",
  house: "Casa",
  land: "Terreno",
  commercial: "Imóvel comercial",
  rural: "Imóvel rural",
};

function attributesOf(listing: VrsyncListing): Offer["attributes"] {
  const suites = wholeNumber(listing.suites);
  const year = wholeNumber(listing.yearBuilt);
  return [
    ...(suites ? [{ label: "Suítes", value: suites, unit: null }] : []),
    ...(year ? [{ label: "Ano de construção", value: String(year), unit: null }] : []),
  ];
}

function imagesOf(listing: VrsyncListing, max: number): string[] {
  const ordered = [...listing.images].sort((a, b) => Number(b.primary) - Number(a.primary));
  return [...new Set(ordered.map(({ url }) => url))].filter((url) => url !== "").slice(0, max);
}

/**
 * Quando o arquivo foi gerado, só com o dia: é o CRM dizendo que o anúncio continua valendo. A
 * hora faria toda oferta parecer alterada a cada geração do arquivo.
 */
export function availabilityFrom(publishDate: string): string | null {
  const date = toUtc(publishDate);
  return date && `${date.slice(0, 10)}T00:00:00.000Z`;
}

export function convert(document: VrsyncDocument, options: ConvertOptions): Converted {
  const drafts: Draft[] = [];
  const skipped: Converted["skipped"] = [];
  const seen = new Set<string>();
  const published = availabilityFrom(document.publishDate);
  // Sem a data, o arquivo entregue agora é a confirmação: com null, as ofertas sumiriam da
  // vitrine 30 dias depois da publicação.
  const availabilityCheckedAt = published ?? availabilityFrom(options.now.toISOString());
  const { origin } = new URL(options.siteUrl);

  for (const listing of document.listings) {
    const skip = (reason: SkipReason) => skipped.push({ listingId: listing.id, reason });
    if (listing.id === "") {
      skip("no_id");
      continue;
    }
    if (seen.has(listing.id)) {
      skip("duplicate_id");
      continue;
    }
    seen.add(listing.id);
    const type = propertyTypeOf(listing.propertyType);
    if (!type) {
      skip("unknown_property_type");
      continue;
    }
    if (listing.city === "") {
      skip("no_city");
      continue;
    }
    const prices = pricesOf(listing);
    if (prices.length === 0) {
      skip("no_price");
      continue;
    }
    const link = listingUrl(listing, options);
    if ("reason" in link) {
      skip(link.reason);
      continue;
    }

    const location = locationOf(listing);
    const title =
      cut(plainText(listing.title).replace(/\s+/g, " "), 120) ||
      cut(`${TYPE_LABELS[type]} em ${location.city}`, 120);
    const key = `${origin}\n${listing.id}`;
    for (const { purpose, value } of prices) {
      drafts.push({
        offer: {
          id: stableUuid(`${key}\n${purpose}`),
          propertyId: stableUuid(key),
          url: link.url,
          purpose,
          priceCents: cents(value),
          currency: "BRL",
          condoFeeCents: listing.condoFee?.value == null ? null : cents(listing.condoFee.value),
          iptu: listing.iptu?.value
            ? {
                amountCents: cents(listing.iptu.value),
                period: listing.iptu.period?.toLowerCase() === "monthly" ? "month" : "year",
              }
            : null,
          conditions: [],
          property: {
            type,
            title,
            description: cut(plainText(listing.description), 5000),
            bedrooms: wholeNumber(listing.bedrooms),
            bathrooms: wholeNumber(listing.bathrooms),
            parkingSpaces: wholeNumber(listing.garage),
            builtArea: area(listing.livingArea),
            landArea: area(listing.lotArea),
          },
          location,
          attributes: attributesOf(listing),
          // O telefone do anúncio pode não ser WhatsApp: o contato é o do anunciante.
          responsible: null,
          availabilityCheckedAt,
        },
        images: imagesOf(listing, options.maxPhotos),
        listDate: toUtc(listing.listDate),
        lastUpdateDate: toUtc(listing.lastUpdateDate),
      });
    }
  }
  return { drafts, skipped, publishDateUnreadable: published === null };
}
