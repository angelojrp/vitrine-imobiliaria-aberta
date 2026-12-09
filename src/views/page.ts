/**
 * Modelos de visão: o que os templates recebem (API do tema, ADR-006). Os nomes dos
 * campos seguem o catálogo de `view_models` do blueprint de tema; o esqueleto (#3)
 * monta só um subconjunto, e a #9 completa a identidade do tema.
 */

export interface SiteView {
  name: string;
  tagline: string | null;
}

export interface SeoView {
  title: string;
}

export interface NavView {
  homeUrl: string;
  searchUrl: string;
  currentPath: string;
}

export interface PageView {
  site: SiteView;
  seo: SeoView;
  nav: NavView;
  search: { textEnabled: boolean };
}

export interface PageContext {
  currentPath: string;
  searchTextEnabled: boolean;
}

/** Nome padrão do tema embutido; não se apresenta como site oficial do projeto. */
export const DEFAULT_SITE_NAME = "Vitrine regional de imóveis";

export function buildPageView(context: PageContext, title: string): PageView {
  return {
    site: { name: DEFAULT_SITE_NAME, tagline: null },
    seo: { title },
    nav: { homeUrl: "/", searchUrl: "/busca", currentPath: context.currentPath },
    search: { textEnabled: context.searchTextEnabled },
  };
}
