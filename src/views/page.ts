/**
 * Modelos de visão: o que os templates recebem (API do tema, ADR-006). Os nomes dos
 * campos seguem o catálogo de `view_models` do blueprint de tema; um campo fora do
 * catálogo reprova o teste de renderização.
 */

import { escapeHtml, renderHead } from "../seo/head.js";

export interface LinkView {
  label: string;
  url: string;
}

/**
 * Item da trilha de navegação (1.4, #61): `url` null marca a página atual, o último item.
 */
export interface BreadcrumbView {
  name: string;
  url: string | null;
}

export interface SiteView {
  name: string;
  tagline: string | null;
  logoUrl: string | null;
  faviconUrl: string | null;
  /** CSS base da vitrine, /tema.css e o CSS opcional do tema, nessa ordem. */
  stylesheetUrls: string[];
  footer: { text: string | null; links: LinkView[] };
  operator: {
    name: string | null;
    email: string | null;
    whatsappUrl: string | null;
    url: string | null;
  };
  legal: { privacyUrl: string | null; termsUrl: string | null; adhesionTermsUrl: string | null };
  madeWithBadge: boolean;
}

export interface SeoView {
  title: string;
  /** HTML pronto e escapado pela vitrine; único campo da página que aceita `raw`. */
  headHtml: string;
}

export interface NavView {
  homeUrl: string;
  searchUrl: string;
  /** /conectar quando a conexão de sites está disponível; senão null. */
  connectUrl: string | null;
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
  /** /conectar, ou null quando a conexão de sites está indisponível. */
  connectUrl?: string | null;
  /** Identidade já resolvida do tema (buildPresentation). */
  site: SiteView;
  /** Origem pública (PUBLIC_URL, sem barra final), base das canônicas; null sem ela. */
  publicUrl?: string | null;
  /**
   * Modo local (FEED_ALLOW_PRIVATE): links `http:` de hosts locais aparecem. Só os
   * montadores dos modelos o usam; não vai para os templates.
   */
  localMode?: boolean;
}

export { escapeHtml };

/** O que cada página decide sobre os seus metadados (ADR-004); o resto vem do contexto. */
export interface PageSeo {
  /** URL absoluta da canônica; sem ela, a própria página (origem pública + caminho). */
  canonicalUrl?: string;
  /** `noindex, follow`; a canônica continua, apontando para a página indexável. */
  noindex?: boolean;
  /** Imagem do Open Graph, em endereço absoluto. */
  imageUrl?: string | null;
  ogType?: "website" | "article";
  jsonLd?: Record<string, unknown> | null;
  /** Sem canônica: páginas de status e de retorno de fluxo, que não são indexadas. */
  noCanonical?: boolean;
}

const DEFAULT_DESCRIPTION = "Ofertas de imóveis direto dos sites dos corretores da região.";

export function buildPageView(
  context: PageContext,
  title: string,
  description: string | null = null,
  seo: PageSeo = {},
): PageView {
  const canonicalUrl = seo.noCanonical
    ? null
    : (seo.canonicalUrl ??
      (context.publicUrl ? `${context.publicUrl}${context.currentPath}` : null));
  const headHtml = renderHead({
    title,
    siteName: context.site.name,
    description: description ?? context.site.tagline ?? DEFAULT_DESCRIPTION,
    canonicalUrl,
    noindex: seo.noindex ?? false,
    imageUrl: seo.imageUrl ?? null,
    ogType: seo.ogType ?? "website",
    jsonLd: seo.jsonLd ?? null,
  });
  return {
    site: context.site,
    seo: { title, headHtml },
    nav: {
      homeUrl: "/",
      searchUrl: "/busca",
      connectUrl: context.connectUrl ?? null,
      currentPath: context.currentPath,
    },
    search: { textEnabled: context.searchTextEnabled },
  };
}
