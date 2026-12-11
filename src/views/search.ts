import type { PropertyType, Purpose } from "../db/schema.js";
import {
  PURPOSE_SLUGS,
  purposeSlug,
  type SearchCriteria,
  type SortKey,
  sortSlug,
  TYPE_SLUGS,
  typeSlug,
} from "../search/params.js";
import type { CardRow, CityCount } from "../search/query.js";
import { money } from "../theme/filters.js";
import {
  buildLocation,
  buildPhotos,
  count,
  formatDate,
  obj,
  PURPOSE_LABELS,
  TYPE_LABELS,
  text,
} from "./offer.js";
import { buildPageView, type PageContext, type PageSeo, type PageView } from "./page.js";

/**
 * Modelos de visão da busca (search.liquid) e do cartão de oferta (OfferCard), API do
 * tema 1.3 (ADR-006). O template nunca recebe linha do banco nem payload: o cartão traz
 * só o que a lista mostra, e a localização respeita a precisão informada no feed.
 */

export interface OfferCard {
  url: string;
  title: string;
  typeLabel: string;
  purposeLabel: string;
  priceLabel: string;
  priceCents: number;
  cityName: string;
  state: string | null;
  neighborhood: string | null;
  bedrooms: number | null;
  builtArea: number | null;
  photo: { url: string; width: number | null; height: number | null; alt: string } | null;
  advertiserName: string;
  updatedAtLabel: string;
}

export interface SearchOption {
  value: string;
  label: string;
  selected: boolean;
}

export interface SearchView {
  filters: {
    city: { code: number; name: string; state: string } | null;
    /** Tipo na URL (`casas`, `apartamentos`...), ou null. */
    type: string | null;
    /** Finalidade na URL (`venda` ou `aluguel`), ou null. */
    purpose: string | null;
    /** Preço mínimo e máximo em reais inteiros, ou null. */
    priceMin: number | null;
    priceMax: number | null;
    q: string | null;
    /** Ordenação na URL (`recentes`, `menor-preco`, `maior-preco` ou `relevancia`). */
    sort: string;
  };
  options: {
    cities: { code: number; name: string; state: string; selected: boolean }[];
    types: SearchOption[];
    purposes: SearchOption[];
    sorts: SearchOption[];
  };
  heading: string;
  results: OfferCard[];
  suggestions: OfferCard[];
  pagination: { prevUrl: string | null; nextUrl: string | null };
  isEmpty: boolean;
}

export interface SearchTemplateData {
  page: PageView;
  search: SearchView;
}

/** Tipo no plural, para o título da página (`Apartamentos em Campinas - SP`). */
const TYPE_PLURALS: Readonly<Record<PropertyType, string>> = {
  house: "Casas",
  apartment: "Apartamentos",
  land: "Terrenos",
  commercial: "Imóveis comerciais",
  rural: "Imóveis rurais",
};

const PURPOSE_PHRASES: Readonly<Record<Purpose, string>> = {
  sale: "à venda",
  rent: "para alugar",
};

const SORT_LABELS: Readonly<Record<SortKey, string>> = {
  relevance: "Mais relevantes",
  recent: "Mais recentes",
  price_asc: "Menor preço",
  price_desc: "Maior preço",
};

/** Título da página: `Apartamentos à venda em Campinas - SP` e, com texto, `com “casa”`. */
export function searchHeading(
  criteria: SearchCriteria,
  city: { name: string; state: string } | null,
): string {
  const what = criteria.type ? TYPE_PLURALS[criteria.type] : "Imóveis";
  const purpose = criteria.purpose ? ` ${PURPOSE_PHRASES[criteria.purpose]}` : "";
  const where = city ? ` em ${city.name} - ${city.state}` : "";
  const query = criteria.q ? ` com “${criteria.q}”` : "";
  return `${what}${purpose}${where}${query}`;
}

/** Cartão da oferta; null se a linha não tem o mínimo (título e preço). */
export function buildOfferCard(row: CardRow): OfferCard | null {
  const property = obj(row.property) ?? {};
  const title = text(property.title);
  if (title === null || row.priceCents === null) return null;
  const location = buildLocation(row.location, row.cityName);
  const photo = buildPhotos(row.photos, title)[0] ?? null;
  const advertiser = obj(row.advertiser) ?? {};
  return {
    url: `/imovel/${encodeURIComponent(row.slug)}`,
    title,
    typeLabel: TYPE_LABELS[row.type] ?? "Imóvel",
    purposeLabel: PURPOSE_LABELS[row.purpose] ?? "",
    priceLabel: money(row.priceCents),
    priceCents: row.priceCents,
    // O nome vem da tabela do IBGE; o `city` do feed só quando o município não foi resolvido.
    cityName: row.cityName ?? location.cityName,
    state: row.cityState ?? row.offerState ?? text(obj(row.location)?.state),
    neighborhood: location.neighborhood,
    bedrooms: count(property.bedrooms),
    builtArea: count(property.builtArea),
    photo: photo
      ? { url: photo.url, width: photo.width, height: photo.height, alt: `${title}` }
      : null,
    advertiserName: text(advertiser.name) ?? "Anunciante",
    updatedAtLabel: formatDate(row.sourceUpdatedAt) ?? "data não informada",
  };
}

export function buildOfferCards(rows: CardRow[]): OfferCard[] {
  return rows.flatMap((row) => buildOfferCard(row) ?? []);
}

export interface SearchInput {
  criteria: SearchCriteria;
  sort: SortKey;
  /** Município do filtro, com nome e UF, ou null. */
  city: { code: number; name: string; state: string } | null;
  cities: CityCount[];
  results: CardRow[];
  suggestions: CardRow[];
  prevUrl: string | null;
  nextUrl: string | null;
  /** Descrição da meta description e título da página. */
  heading: string;
  /** Metadados da página: canônica na página sem parâmetros e `noindex` (ADR-004, item 2). */
  seo?: PageSeo;
}

export function buildSearchView(input: SearchInput): SearchView {
  const { criteria } = input;
  const results = buildOfferCards(input.results);
  const sorts: SortKey[] = criteria.q
    ? ["relevance", "recent", "price_asc", "price_desc"]
    : ["recent", "price_asc", "price_desc"];
  const option = (value: string, label: string, selected: boolean): SearchOption => ({
    value,
    label,
    selected,
  });
  return {
    filters: {
      city: input.city,
      type: criteria.type ? typeSlug(criteria.type) : null,
      purpose: criteria.purpose ? purposeSlug(criteria.purpose) : null,
      priceMin: criteria.priceMinCents === null ? null : Math.floor(criteria.priceMinCents / 100),
      priceMax: criteria.priceMaxCents === null ? null : Math.floor(criteria.priceMaxCents / 100),
      q: criteria.q,
      sort: sortSlug(input.sort),
    },
    options: {
      cities: input.cities.map((c) => ({
        code: c.code,
        name: c.name,
        state: c.state,
        selected: c.code === criteria.cityCode,
      })),
      types: Object.entries(TYPE_SLUGS).map(([slug, type]) =>
        option(slug, TYPE_PLURALS[type], criteria.type === type),
      ),
      purposes: Object.entries(PURPOSE_SLUGS).map(([slug, purpose]) =>
        option(slug, purpose === "sale" ? "Venda" : "Aluguel", criteria.purpose === purpose),
      ),
      // A ordem padrão (relevância com texto, recentes sem) vai com valor vazio: o
      // formulário sempre envia o select, e quem digita um texto numa página sem
      // texto precisa receber a relevância, não "recentes".
      sorts: sorts.map((sort, index) =>
        option(index === 0 ? "" : sortSlug(sort), SORT_LABELS[sort], input.sort === sort),
      ),
    },
    heading: input.heading,
    results,
    suggestions: buildOfferCards(input.suggestions),
    pagination: { prevUrl: input.prevUrl, nextUrl: input.nextUrl },
    isEmpty: results.length === 0,
  };
}

export function buildSearchPage(context: PageContext, input: SearchInput): SearchTemplateData {
  const search = buildSearchView(input);
  const description = `${input.heading}. Ofertas de imóveis direto dos sites dos corretores.`;
  return { page: buildPageView(context, input.heading, description, input.seo ?? {}), search };
}
