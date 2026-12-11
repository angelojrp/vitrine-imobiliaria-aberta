import type { CityCount } from "../search/query.js";
import { buildPageView, type PageContext, type PageView } from "./page.js";

export interface HomeCityView {
  /** Código IBGE, valor do filtro `municipio` da busca (1.4). */
  code: number;
  name: string;
  state: string;
  url: string;
  offerCount: number;
}

export interface HomeTypeView {
  type: string;
  label: string;
  url: string;
}

/** Modelo de visão do início (home.liquid). Os tipos e as ofertas recentes ainda vêm vazios. */
export interface HomeView {
  /** Título e introdução do theme.json (home.title, home.intro). */
  title: string;
  intro: string | null;
  cities: HomeCityView[];
  types: HomeTypeView[];
  recentOffers: never[];
}

export interface HomeTemplateData {
  page: PageView;
  home: HomeView;
}

export interface HomeContext extends PageContext {
  home: { title: string; intro: string | null };
  /** Municípios com oferta visível (src/search/query.ts); sem eles, a lista vem vazia. */
  cities?: CityCount[];
}

export function buildHomeView(context: HomeContext): HomeTemplateData {
  const page = buildPageView(context, context.home.title, context.home.intro);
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
      types: [],
      recentOffers: [],
    },
  };
}
