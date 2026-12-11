/**
 * Modelos de visão: o que os templates recebem (API do tema, ADR-006). Os nomes dos
 * campos seguem o catálogo de `view_models` do blueprint de tema; um campo fora do
 * catálogo reprova o teste de renderização.
 */

export interface LinkView {
  label: string;
  url: string;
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
}

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char);
}

/** Metadados do <head>. A canônica, o Open Graph e o JSON-LD chegam com as ofertas. */
function buildHeadHtml(site: SiteView, description: string | null, extra: string): string {
  const text = description ?? site.tagline;
  const meta = text ? `<meta name="description" content="${escapeHtml(text)}">` : "";
  return [meta, extra].filter(Boolean).join("\n  ");
}

export function buildPageView(
  context: PageContext,
  title: string,
  description: string | null = null,
  /** HTML de <head> já escapado pela vitrine (a canônica da oferta, por exemplo). */
  extraHeadHtml = "",
): PageView {
  return {
    site: context.site,
    seo: { title, headHtml: buildHeadHtml(context.site, description, extraHeadHtml) },
    nav: {
      homeUrl: "/",
      searchUrl: "/busca",
      connectUrl: context.connectUrl ?? null,
      currentPath: context.currentPath,
    },
    search: { textEnabled: context.searchTextEnabled },
  };
}
