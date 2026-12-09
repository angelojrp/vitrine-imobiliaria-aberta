import { buildPageView, type PageContext, type PageView } from "./page.js";

export interface HomeCityView {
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

/** Modelo de visão do início (home.liquid). Listas vazias até a leitura dos feeds. */
export interface HomeView {
  cities: HomeCityView[];
  types: HomeTypeView[];
  recentOffers: never[];
}

export interface HomeTemplateData {
  page: PageView;
  home: HomeView;
}

export function buildHomeView(context: PageContext): HomeTemplateData {
  const page = buildPageView(context, "Imóveis da região");
  return { page, home: { cities: [], types: [], recentOffers: [] } };
}
