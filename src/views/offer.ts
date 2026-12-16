import type { PropertyType } from "../db/schema.js";
import { parseSiteUrl } from "../net/site-url.js";
import type { CopiedPhoto } from "../photos/gallery.js";
import { typeSlug } from "../search/params.js";
import { shortText } from "../seo/head.js";
import { money } from "../theme/filters.js";
import { type BreadcrumbView, buildPageView, type PageContext, type PageView } from "./page.js";
import { buildCopiedPhotos, type CopiedPhotoView } from "./photos.js";

/**
 * Modelos de visão da oferta (offer.liquid) e da oferta retirada (gone.liquid), API do
 * tema 1.2 (ADR-006); na 1.5 as fotos passam a ser as cópias da vitrine (ADR-011). O
 * template nunca recebe o payload cru: tudo o que ele vê passa
 * por aqui, já conferido, formatado e com `null` para o que faltou.
 */

export interface OfferPhotoView extends CopiedPhotoView {
  alt: string;
}

export type LocationPrecision = "city" | "neighborhood" | "reference" | "point";

export interface OfferLocationView {
  precision: LocationPrecision;
  cityName: string;
  state: string | null;
  neighborhood: string | null;
  reference: string | null;
  latitude: number | null;
  longitude: number | null;
}

export interface OfferView {
  title: string;
  description: string | null;
  typeLabel: string;
  /** Finalidade do feed ("sale" ou "rent"); vazia se desconhecida. Decide o "/mês" do aluguel. */
  purpose: string;
  purposeLabel: string;
  priceLabel: string;
  priceCents: number;
  condoFeeLabel: string | null;
  /** Condomínio em centavos por mês, para o template somar o custo mensal. */
  condoFeeCents: number | null;
  iptuLabel: string | null;
  /** IPTU em centavos por mês (o valor anual vem dividido por 12, arredondado). */
  iptuMonthlyCents: number | null;
  /** Período em que o anunciante informou o IPTU; null sem IPTU. */
  iptuPeriod: "month" | "year" | null;
  conditions: { label: string }[];
  features: {
    bedrooms: number | null;
    bathrooms: number | null;
    parkingSpaces: number | null;
    builtArea: number | null;
    landArea: number | null;
  };
  attributes: { label: string; value: string; unit: string | null }[];
  location: OfferLocationView;
  photos: OfferPhotoView[];
  responsible: { name: string; creci: string | null } | null;
  advertiser: { name: string; creci: string | null; url: string };
  contact: { whatsappUrl: string | null; listingUrl: string };
  updatedAtLabel: string;
  availabilityCheckedAtLabel: string | null;
  /** Trilha Início › município › tipo › título (1.4, #61); o título (url null) é a página atual. */
  breadcrumbs: BreadcrumbView[];
}

export interface GoneView {
  searchUrl: string;
  /** Busca no mesmo município da oferta retirada; null se o município não foi resolvido. */
  cityUrl: string | null;
  /** Busca do mesmo tipo (e município, quando há). */
  typeUrl: string | null;
}

export interface OfferTemplateData {
  page: PageView;
  offer: OfferView;
}

export interface GoneTemplateData {
  page: PageView;
  gone: GoneView;
}

/** O que a rota entrega ao montador: o payload gravado e o `advertiser` do site. */
export interface OfferSource {
  payload: Record<string, unknown>;
  advertiser: unknown;
  /** Endereço cadastrado do site (reserva se o `advertiser.url` não servir). */
  siteBaseUrl: string;
  sourceUpdatedAt: Date | null;
  /** Fotos copiadas da oferta (src/photos/gallery.ts); sem elas, a página sai sem fotos. */
  photos?: readonly CopiedPhoto[] | null;
  /** Tipo da oferta (coluna `type`), para a trilha; sem ele, a trilha pula o tipo. */
  type?: PropertyType | null;
  /** Município resolvido (tabela do IBGE), para a trilha; null quando não foi resolvido. */
  city?: { name: string; state: string; slug: string } | null;
  /** Modo local (FEED_ALLOW_PRIVATE): aceita links `http:` de hosts locais. */
  localMode?: boolean;
}

export const TYPE_LABELS: Readonly<Record<string, string>> = {
  house: "Casa",
  apartment: "Apartamento",
  land: "Terreno",
  commercial: "Imóvel comercial",
  rural: "Imóvel rural",
};

/** Tipo no plural, para o título da busca (`Apartamentos em Campinas - SP`), a trilha e os tipos do início. */
export const TYPE_PLURALS: Readonly<Record<PropertyType, string>> = {
  house: "Casas",
  apartment: "Apartamentos",
  land: "Terrenos",
  commercial: "Imóveis comerciais",
  rural: "Imóveis rurais",
};

export const PURPOSE_LABELS: Readonly<Record<string, string>> = {
  sale: "Venda",
  rent: "Aluguel",
};

/** Condições do feed; uma condição de MINOR novo que não está aqui não aparece. */
const CONDITION_LABELS: Readonly<Record<string, string>> = {
  acceptsFinancing: "Aceita financiamento",
  acceptsFgts: "Aceita FGTS",
  acceptsExchange: "Aceita permuta",
  acceptsPets: "Aceita animais",
  furnished: "Mobiliado",
  suretyInsurance: "Seguro fiança",
  securityDeposit: "Caução",
  documentsOk: "Documentação em dia",
};

const dateFormat = new Intl.DateTimeFormat("pt-BR", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  timeZone: "America/Sao_Paulo",
});

// ── Leitura defensiva do payload ─────────────────────────────────────────────────

type Obj = Record<string, unknown>;

export function obj(value: unknown): Obj | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Obj)
    : null;
}

export function text(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

export function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Endereço de site aceito (src/net/site-url.ts), ou null: nunca `javascript:` nem `data:`, e
 * `http:` só de um host local, no modo local.
 */
export function safeSiteUrl(value: unknown, localMode = false): string | null {
  const raw = text(value);
  return raw ? (parseSiteUrl(raw, localMode)?.href ?? null) : null;
}

export function formatDate(value: Date | string | null): string | null {
  if (value === null) return null;
  const date = typeof value === "string" ? new Date(value) : value;
  return Number.isNaN(date.getTime()) ? null : dateFormat.format(date);
}

/**
 * Link do WhatsApp a partir do telefone do corretor: só dígitos, com o 55 na frente
 * quando vem sem o código do país. Telefone fora de 10 a 15 dígitos não vira link.
 */
export function whatsappUrl(phone: unknown, message: string): string | null {
  const raw = text(phone);
  if (!raw) return null;
  let digits = raw.replace(/\D/g, "");
  if (digits.length === 10 || digits.length === 11) digits = `55${digits}`;
  if (digits.length < 12 || digits.length > 15) return null;
  return `https://wa.me/${digits}?text=${encodeURIComponent(message)}`;
}

/**
 * Localização na precisão informada (blueprint de backend, offer_page): a cidade
 * sempre; o bairro desde `neighborhood`; a referência desde `reference`; as
 * coordenadas só com `point` e só se vierem as duas. Precisão desconhecida vale como
 * `city`.
 */
export function buildLocation(raw: unknown, cityFallback: string | null): OfferLocationView {
  const location = obj(raw) ?? {};
  const declared = location.precision;
  const precision: LocationPrecision =
    declared === "neighborhood" || declared === "reference" || declared === "point"
      ? declared
      : "city";
  const level = { city: 0, neighborhood: 1, reference: 2, point: 3 }[precision];
  const lat = typeof location.latitude === "number" ? location.latitude : null;
  const lon = typeof location.longitude === "number" ? location.longitude : null;
  const hasPoint = level >= 3 && lat !== null && lon !== null;
  return {
    precision,
    cityName: text(location.city) ?? cityFallback ?? "",
    state: text(location.state),
    neighborhood: level >= 1 ? text(location.neighborhood) : null,
    reference: level >= 2 ? text(location.reference) : null,
    latitude: hasPoint ? lat : null,
    longitude: hasPoint ? lon : null,
  };
}

export function buildPhotos(
  copied: readonly CopiedPhoto[] | null,
  title: string,
): OfferPhotoView[] {
  return buildCopiedPhotos(copied).map((photo) => ({
    ...photo,
    alt: `${title} (foto ${photo.position})`,
  }));
}

function buildAttributes(raw: unknown): OfferView["attributes"] {
  if (!Array.isArray(raw)) return [];
  const result: OfferView["attributes"] = [];
  for (const item of raw) {
    const attribute = obj(item);
    const label = attribute ? text(attribute.label) : null;
    const value = attribute ? attribute.value : null;
    if (!attribute || !label || (typeof value !== "string" && typeof value !== "number")) continue;
    result.push({ label, value: String(value), unit: text(attribute.unit) });
  }
  return result;
}

interface IptuView {
  label: string;
  monthlyCents: number;
  period: "month" | "year";
}

function buildIptu(raw: unknown): IptuView | null {
  const iptu = obj(raw);
  const amount = iptu ? count(iptu.amountCents) : null;
  if (!iptu || amount === null) return null;
  const period = iptu.period === "month" ? "month" : "year";
  return {
    label: `${money(amount)} por ${period === "month" ? "mês" : "ano"}`,
    monthlyCents: period === "month" ? amount : Math.round(amount / 12),
    period,
  };
}

/**
 * Trilha da oferta: Início, a página do município, a do tipo no município (ou a busca do
 * tipo, sem município resolvido) e o título. A oferta é visível, então as páginas do
 * município e do tipo existem (ADR-004, item 2).
 */
function buildOfferBreadcrumbs(source: OfferSource, title: string): BreadcrumbView[] {
  const crumbs: BreadcrumbView[] = [{ name: "Início", url: "/" }];
  const city = source.city ?? null;
  const cityPath = city ? `/${city.state.toLowerCase()}/${city.slug}` : null;
  if (city && cityPath) crumbs.push({ name: `${city.name} - ${city.state}`, url: cityPath });
  if (source.type) {
    const slug = typeSlug(source.type);
    crumbs.push({
      name: TYPE_PLURALS[source.type],
      url: cityPath ? `${cityPath}/${slug}` : `/busca?tipo=${slug}`,
    });
  }
  crumbs.push({ name: title, url: null });
  return crumbs;
}

/** Monta o modelo de visão da oferta; null se o payload não tem o mínimo para exibir. */
export function buildOfferView(source: OfferSource): OfferView | null {
  const payload = source.payload;
  const property = obj(payload.property);
  const title = property ? text(property.title) : null;
  const priceCents = count(payload.priceCents);
  const listingUrl = safeSiteUrl(payload.url, source.localMode);
  if (!property || !title || priceCents === null) return null;

  const advertiser = obj(source.advertiser) ?? {};
  const advertiserName = text(advertiser.name) ?? "Anunciante";
  const advertiserUrl =
    safeSiteUrl(advertiser.url, source.localMode) ??
    safeSiteUrl(source.siteBaseUrl, source.localMode);
  const link = listingUrl ?? advertiserUrl;
  if (!link || !advertiserUrl) return null;

  const responsibleRaw = obj(payload.responsible);
  const responsibleName = responsibleRaw ? text(responsibleRaw.name) : null;
  const message = `Olá! Tenho interesse neste imóvel: ${title}`;
  // O responsável é quem atende; sem ele (ou sem telefone válido), o anunciante.
  const whatsapp =
    whatsappUrl(responsibleRaw?.whatsapp, message) ?? whatsappUrl(advertiser.whatsapp, message);

  const conditions = Array.isArray(payload.conditions)
    ? payload.conditions.flatMap((c) => {
        const label = typeof c === "string" ? CONDITION_LABELS[c] : undefined;
        return label ? [{ label }] : [];
      })
    : [];
  const condoFee = count(payload.condoFeeCents);
  const type = typeof property.type === "string" ? property.type : "";
  const purpose = typeof payload.purpose === "string" ? payload.purpose : "";
  const iptu = buildIptu(payload.iptu);

  return {
    title,
    description: text(property.description),
    typeLabel: TYPE_LABELS[type] ?? "Imóvel",
    purpose: purpose in PURPOSE_LABELS ? purpose : "",
    purposeLabel: PURPOSE_LABELS[purpose] ?? "",
    priceLabel: money(priceCents),
    priceCents,
    condoFeeLabel: condoFee === null ? null : money(condoFee),
    condoFeeCents: condoFee,
    iptuLabel: iptu?.label ?? null,
    iptuMonthlyCents: iptu?.monthlyCents ?? null,
    iptuPeriod: iptu?.period ?? null,
    conditions,
    features: {
      bedrooms: count(property.bedrooms),
      bathrooms: count(property.bathrooms),
      parkingSpaces: count(property.parkingSpaces),
      builtArea: count(property.builtArea),
      landArea: count(property.landArea),
    },
    attributes: buildAttributes(payload.attributes),
    location: buildLocation(payload.location, null),
    photos: buildPhotos(source.photos ?? null, title),
    responsible: responsibleName
      ? { name: responsibleName, creci: text(responsibleRaw?.creci) }
      : null,
    advertiser: { name: advertiserName, creci: text(advertiser.creci), url: advertiserUrl },
    contact: { whatsappUrl: whatsapp, listingUrl: link },
    updatedAtLabel:
      formatDate(source.sourceUpdatedAt) ??
      formatDate(text(payload.updatedAt)) ??
      "data não informada",
    availabilityCheckedAtLabel: formatDate(text(payload.availabilityCheckedAt)),
    breadcrumbs: buildOfferBreadcrumbs(source, title),
  };
}

/** Texto curto da meta description: descrição, ou tipo, finalidade e preço. */
function describe(offer: OfferView): string {
  const base =
    offer.description ??
    `${offer.typeLabel} para ${offer.purposeLabel.toLowerCase()} em ${offer.location.cityName}`;
  return shortText(base);
}

const SCHEMA_TYPES: Readonly<Record<string, string>> = {
  Casa: "House",
  Apartamento: "Apartment",
};

/**
 * JSON-LD schema.org da oferta (ADR-004, item 1): RealEstateListing com o `url` do anúncio
 * original, o preço e o imóvel. Só entra o que o feed trouxe; localização na precisão
 * informada (o OfferView já a recorta).
 */
export function buildOfferJsonLd(
  offer: OfferView,
  isoDate: string | null,
  imageUrls: string[] = [],
): Record<string, unknown> {
  const { location, features } = offer;
  const address: Record<string, unknown> = { "@type": "PostalAddress", addressCountry: "BR" };
  if (location.cityName) address.addressLocality = location.cityName;
  if (location.state) address.addressRegion = location.state;
  const about: Record<string, unknown> = {
    "@type": SCHEMA_TYPES[offer.typeLabel] ?? "Accommodation",
    address,
  };
  if (features.bedrooms !== null) about.numberOfBedrooms = features.bedrooms;
  if (features.bathrooms !== null) about.numberOfBathroomsTotal = features.bathrooms;
  const area = features.builtArea ?? features.landArea;
  if (area !== null) {
    about.floorSize = { "@type": "QuantitativeValue", value: area, unitCode: "MTK" };
  }
  if (location.latitude !== null && location.longitude !== null) {
    about.geo = {
      "@type": "GeoCoordinates",
      latitude: location.latitude,
      longitude: location.longitude,
    };
  }
  const data: Record<string, unknown> = {
    "@context": "https://schema.org",
    "@type": "RealEstateListing",
    name: offer.title,
    url: offer.contact.listingUrl,
    about,
    offers: {
      "@type": "Offer",
      url: offer.contact.listingUrl,
      price: (offer.priceCents / 100).toFixed(2),
      priceCurrency: "BRL",
      availability: "https://schema.org/InStock",
      businessFunction:
        offer.purposeLabel === "Aluguel"
          ? "http://purl.org/goodrelations/v1#LeaseOut"
          : "http://purl.org/goodrelations/v1#Sell",
    },
  };
  if (offer.description) data.description = offer.description;
  if (imageUrls.length > 0) data.image = imageUrls;
  if (isoDate) data.datePosted = isoDate;
  return data;
}

export function buildOfferPage(
  context: PageContext,
  offer: OfferView,
  updatedAt: Date | null = null,
): OfferTemplateData {
  // A canônica fica no site do corretor (ADR-004, item 1); a página da vitrine segue
  // indexável por esse sinal, com Open Graph e JSON-LD próprios.
  const iso = updatedAt && !Number.isNaN(updatedAt.getTime()) ? updatedAt.toISOString() : null;
  // Open Graph e JSON-LD pedem endereço absoluto: a maior cópia de cada foto, na origem
  // pública da vitrine. Sem PUBLIC_URL, a página sai sem imagem nos metadados.
  const { publicUrl } = context;
  const images = publicUrl
    ? offer.photos.flatMap((photo) => {
        const largest = photo.variants.at(-1);
        return largest ? [`${publicUrl}${largest.url}`] : [];
      })
    : [];
  const page = buildPageView(context, offer.title, describe(offer), {
    canonicalUrl: offer.contact.listingUrl,
    imageUrl: images[0] ?? null,
    ogType: "article",
    jsonLd: buildOfferJsonLd(offer, iso, images),
  });
  return { page, offer };
}

export function buildGonePage(context: PageContext, gone: GoneView): GoneTemplateData {
  return {
    page: buildPageView(
      context,
      "Oferta indisponível",
      "Esta oferta saiu do ar. Veja outras ofertas de imóveis na região.",
      { noindex: true, noCanonical: true },
    ),
    gone,
  };
}
