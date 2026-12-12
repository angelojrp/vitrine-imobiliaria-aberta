import { typeSlug } from "../search/params.js";
import type { CityCount, HomeOffers } from "../search/query.js";
import { TYPE_PLURALS } from "./offer.js";
import { buildPageView, type PageContext, type PageView } from "./page.js";
import { buildOfferCard, buildOfferCards, type OfferCard } from "./search.js";

export interface HomeCityView {
  /** Código IBGE, valor do filtro `municipio` da busca (1.4). */
  code: number;
  name: string;
  state: string;
  url: string;
  offerCount: number;
}

export interface HomeTypeView {
  /** Tipo do imóvel (`house`, `apartment`, `land`, `commercial` ou `rural`). */
  type: string;
  /** Nome no plural (`Apartamentos`). */
  label: string;
  /** Busca só com esse tipo (`/busca?tipo=apartamentos`). */
  url: string;
  /** Ofertas visíveis desse tipo (1.4, #61). */
  offerCount: number;
}

/** Modelo de visão do início (home.liquid). */
export interface HomeView {
  /** Título e introdução do theme.json (home.title, home.intro). */
  title: string;
  intro: string | null;
  cities: HomeCityView[];
  /** Tipos com oferta visível, do que tem mais ofertas para o que tem menos (1.4, #61). */
  types: HomeTypeView[];
  /** Ofertas mais recentes, até theme.json home.recentLimit (1.4, #61). */
  recentOffers: OfferCard[];
  /** A oferta mais recente com foto, para o destaque; null sem nenhuma (1.4, #61). */
  featured: OfferCard | null;
}

export interface HomeTemplateData {
  page: PageView;
  home: HomeView;
}

export interface HomeContext extends PageContext {
  home: { title: string; intro: string | null };
  /** Municípios com oferta visível (src/search/query.ts); sem eles, a lista vem vazia. */
  cities?: CityCount[];
  /** Tipos, recentes e candidatas ao destaque (HomeOfferList); sem eles, vazios. */
  offers?: HomeOffers;
}

export function buildHomeView(context: HomeContext): HomeTemplateData {
  const page = buildPageView(context, context.home.title, context.home.intro);
  const offers = context.offers ?? { types: [], recent: [], featured: [] };
  const featured =
    offers.featured
      .map((row) => buildOfferCard(row, context.localMode))
      .find((card) => card !== null && card.photo !== null) ?? null;
  return {
    page,
    home: {
      title: context.home.title,
      intro: context.home.intro,
      cities: (context.cities ?? []).map((city) => ({
        code: city.code,
        name: city.name,
        state: city.state,
        url: `/${city.state.toLowerCase()}/${city.slug}`,
        offerCount: city.offerCount,
      })),
      types: offers.types.map((entry) => ({
        type: entry.type,
        label: TYPE_PLURALS[entry.type],
        url: `/busca?tipo=${typeSlug(entry.type)}`,
        offerCount: entry.offerCount,
      })),
      recentOffers: buildOfferCards(offers.recent, context.localMode),
      featured,
    },
  };
}
