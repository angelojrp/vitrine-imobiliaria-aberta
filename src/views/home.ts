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
}

export function buildHomeView(context: HomeContext): HomeTemplateData {
  const page = buildPageView(context, context.home.title, context.home.intro);
  return {
    page,
    home: {
      title: context.home.title,
      intro: context.home.intro,
      cities: [],
      types: [],
      recentOffers: [],
    },
  };
}
