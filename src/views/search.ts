import type { PropertyType, Purpose } from "../db/schema.js";
import {
  PURPOSE_SLUGS,
  purposeSlug,
  type SearchCriteria,
  type SortKey,
  searchQuery,
  sortSlug,
  TYPE_SLUGS,
  typeSlug,
} from "../search/params.js";
import type { CardRow, CityCount } from "../search/query.js";
import { money, pluralize } from "../theme/filters.js";
import {
  buildLocation,
  buildPhotos,
  count,
  formatDate,
  obj,
  PURPOSE_LABELS,
  TYPE_LABELS,
  TYPE_PLURALS,
  text,
} from "./offer.js";
import {
  type BreadcrumbView,
  buildPageView,
  type PageContext,
  type PageSeo,
  type PageView,
} from "./page.js";
import type { PhotoImageView } from "./photos.js";

/**
 * Modelos de visão da busca (search.liquid) e do cartão de oferta (OfferCard), API do
 * tema 1.3 (ADR-006); a 1.4 acrescentou `activeFilters` e, no cartão, `type` e `purpose`
 * (#58), e `total`, `breadcrumbs` e `OfferCard.photoCount` (#61); a 1.5 trouxe as versões
 * das fotos copiadas (#80); a 1.9, o filtro de mínimo de quartos (#86). O template nunca recebe linha do banco nem payload: o cartão traz
 * só o que a lista mostra, e a localização respeita a precisão informada no feed.
 */

export interface OfferCard {
  url: string;
  title: string;
  /** Tipo do imóvel (`house`, `apartment`, `land`, `commercial` ou `rural`): escolhe o ícone do estado sem foto. */
  type: PropertyType;
  typeLabel: string;
  /** Finalidade (`sale` ou `rent`): no aluguel o cartão acrescenta "/mês" ao preço. */
  purpose: Purpose;
  purposeLabel: string;
  priceLabel: string;
  priceCents: number;
  cityName: string;
  state: string | null;
  neighborhood: string | null;
  bedrooms: number | null;
  builtArea: number | null;
  photo: (PhotoImageView & { alt: string }) | null;
  /** Quantas fotos copiadas a oferta tem; 0 quando `photo` é null. */
  photoCount: number;
  advertiserName: string;
  updatedAtLabel: string;
}

export interface SearchOption {
  value: string;
  label: string;
  selected: boolean;
}

/** Filtro ativo, mostrado como chip; `removeUrl` é a mesma busca sem esse filtro. */
export interface ActiveFilter {
  /** `q`, `city`, `type`, `purpose`, `priceMin`, `priceMax` ou `bedroomsMin`. */
  key: string;
  label: string;
  removeUrl: string;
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
    /** Mínimo de quartos, ou null. */
    bedroomsMin: number | null;
    q: string | null;
    /** Ordenação na URL (`recentes`, `menor-preco`, `maior-preco` ou `relevancia`). */
    sort: string;
  };
  options: {
    cities: { code: number; name: string; state: string; selected: boolean }[];
    types: SearchOption[];
    purposes: SearchOption[];
    /** Mínimos de quartos (`1` a `5` e o da URL, se for outro). */
    bedrooms: SearchOption[];
    sorts: SearchOption[];
  };
  /** Filtros ativos, na ordem do formulário; vazio quando a busca não tem filtro. */
  activeFilters: ActiveFilter[];
  /** Trilha Início › município › tipo; o último item (url null) é a página atual. */
  breadcrumbs: BreadcrumbView[];
  heading: string;
  /** Quantas ofertas atendem aos filtros, em todas as páginas. */
  total: number;
  results: OfferCard[];
  suggestions: OfferCard[];
  /** `label` é o texto do centro da paginação (`12 imóveis nesta página`); o cursor é opaco, então não há número de página. */
  pagination: { prevUrl: string | null; nextUrl: string | null; label: string };
  isEmpty: boolean;
}

export interface SearchTemplateData {
  page: PageView;
  search: SearchView;
}

const PURPOSE_PHRASES: Readonly<Record<Purpose, string>> = {
  sale: "à venda",
  rent: "para alugar",
};

/** Mínimos de quartos oferecidos no formulário. */
const BEDROOM_CHOICES = [1, 2, 3, 4, 5];

const bedroomsLabel = (min: number) => (min === 1 ? "1 quarto ou mais" : `${min} ou mais quartos`);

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
  const photos = buildPhotos(row.photos, title);
  const [first] = photos;
  const advertiser = obj(row.advertiser) ?? {};
  return {
    url: `/imovel/${encodeURIComponent(row.slug)}`,
    title,
    type: row.type,
    typeLabel: TYPE_LABELS[row.type] ?? "Imóvel",
    purpose: row.purpose,
    purposeLabel: PURPOSE_LABELS[row.purpose] ?? "",
    priceLabel: money(row.priceCents),
    priceCents: row.priceCents,
    // O nome vem da tabela do IBGE; o `city` do feed só quando o município não foi resolvido.
    cityName: row.cityName ?? location.cityName,
    state: row.cityState ?? row.offerState ?? text(obj(row.location)?.state),
    neighborhood: location.neighborhood,
    bedrooms: count(property.bedrooms),
    builtArea: count(property.builtArea),
    photo: first
      ? {
          url: first.url,
          width: first.width,
          height: first.height,
          variants: first.variants,
          srcset: first.srcset,
          alt: title,
        }
      : null,
    photoCount: photos.length,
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
  /** Quantas ofertas atendem aos filtros (countSearchOffers). */
  total: number;
  suggestions: CardRow[];
  prevUrl: string | null;
  nextUrl: string | null;
  /** Caminho da página (`/busca` ou `/<uf>/<municipio>[/<tipo>]`), base dos links dos chips. */
  basePath: string;
  /** Filtros que o caminho já fixa; os outros vão na query. */
  omit: ("city" | "type")[];
  /** Ordenação escolhida na URL, ou null quando é a padrão. */
  explicitSort: SortKey | null;
  /** Descrição da meta description e título da página. */
  heading: string;
  /** Metadados da página: canônica na página sem parâmetros e `noindex` (ADR-004, item 2). */
  seo?: PageSeo;
}

/**
 * Chips dos filtros ativos. Cada link remove só o seu filtro e mantém os outros; um
 * filtro fixado pelo caminho (município ou tipo) sai para `/busca`, que não o fixa.
 */
function buildActiveFilters(input: SearchInput): ActiveFilter[] {
  const { criteria } = input;
  const removeUrl = (patch: Partial<SearchCriteria>, pathFixed: boolean): string => {
    const base = pathFixed ? "/busca" : input.basePath;
    const sort = patch.q === null && input.explicitSort === "relevance" ? null : input.explicitSort;
    const qs = searchQuery({ ...criteria, ...patch }, { sort, omit: pathFixed ? [] : input.omit });
    return qs ? `${base}?${qs}` : base;
  };
  const filters: ActiveFilter[] = [];
  if (criteria.q) {
    filters.push({ key: "q", label: `“${criteria.q}”`, removeUrl: removeUrl({ q: null }, false) });
  }
  if (input.city) {
    filters.push({
      key: "city",
      label: `${input.city.name} - ${input.city.state}`,
      removeUrl: removeUrl({ cityCode: null }, input.omit.includes("city")),
    });
  }
  if (criteria.type) {
    filters.push({
      key: "type",
      label: TYPE_PLURALS[criteria.type],
      removeUrl: removeUrl({ type: null }, input.omit.includes("type")),
    });
  }
  if (criteria.purpose) {
    filters.push({
      key: "purpose",
      label: criteria.purpose === "sale" ? "Venda" : "Aluguel",
      removeUrl: removeUrl({ purpose: null }, false),
    });
  }
  if (criteria.priceMinCents !== null) {
    filters.push({
      key: "priceMin",
      label: `A partir de ${money(criteria.priceMinCents)}`,
      removeUrl: removeUrl({ priceMinCents: null }, false),
    });
  }
  if (criteria.priceMaxCents !== null) {
    filters.push({
      key: "priceMax",
      label: `Até ${money(criteria.priceMaxCents)}`,
      removeUrl: removeUrl({ priceMaxCents: null }, false),
    });
  }
  if (criteria.bedroomsMin !== null) {
    filters.push({
      key: "bedroomsMin",
      label: bedroomsLabel(criteria.bedroomsMin),
      removeUrl: removeUrl({ bedroomsMin: null }, false),
    });
  }
  return filters;
}

/**
 * Trilha da busca: Início, o município e o tipo. O município fixado pelo caminho leva à
 * página dele; o que veio da query, à busca só com ele (a página do município pode não
 * existir quando ele não tem oferta visível). O último item é a página atual.
 */
function buildSearchBreadcrumbs(input: SearchInput): BreadcrumbView[] {
  const crumbs: BreadcrumbView[] = [{ name: "Início", url: "/" }];
  const { city } = input;
  const type = input.criteria.type;
  if (city) {
    const cityUrl = input.omit.includes("city")
      ? input.basePath.split("/").slice(0, 3).join("/")
      : `/busca?municipio=${city.code}`;
    crumbs.push({ name: `${city.name} - ${city.state}`, url: type ? cityUrl : null });
  }
  if (type) crumbs.push({ name: TYPE_PLURALS[type], url: null });
  if (!city && !type) crumbs.push({ name: "Buscar imóveis", url: null });
  return crumbs;
}

export function buildSearchView(input: SearchInput): SearchView {
  const { criteria } = input;
  const { bedroomsMin } = criteria;
  // Um mínimo fora da lista, vindo da URL, vira opção: reenviar o formulário não o perde.
  const bedroomChoices =
    bedroomsMin === null || BEDROOM_CHOICES.includes(bedroomsMin)
      ? BEDROOM_CHOICES
      : [...BEDROOM_CHOICES, bedroomsMin].sort((a, b) => a - b);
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
      bedroomsMin,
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
      bedrooms: bedroomChoices.map((min) =>
        option(String(min), bedroomsLabel(min), bedroomsMin === min),
      ),
      // A ordem padrão (relevância com texto, recentes sem) vai com valor vazio: o
      // formulário sempre envia o select, e quem digita um texto numa página sem
      // texto precisa receber a relevância, não "recentes".
      sorts: sorts.map((sort, index) =>
        option(index === 0 ? "" : sortSlug(sort), SORT_LABELS[sort], input.sort === sort),
      ),
    },
    activeFilters: buildActiveFilters(input),
    breadcrumbs: buildSearchBreadcrumbs(input),
    heading: input.heading,
    total: input.total,
    results,
    suggestions: buildOfferCards(input.suggestions),
    pagination: {
      prevUrl: input.prevUrl,
      nextUrl: input.nextUrl,
      label:
        results.length === 0
          ? "Nenhum imóvel nesta página"
          : `${pluralize(results.length, "imóvel", "imóveis")} nesta página`,
    },
    isEmpty: results.length === 0,
  };
}

export function buildSearchPage(context: PageContext, input: SearchInput): SearchTemplateData {
  const search = buildSearchView(input);
  const description = `${input.heading}. Ofertas de imóveis direto dos sites dos corretores.`;
  return { page: buildPageView(context, input.heading, description, input.seo ?? {}), search };
}
