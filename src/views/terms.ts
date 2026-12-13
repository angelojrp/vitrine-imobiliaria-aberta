import { renderTermsHtml } from "../terms/markdown.js";
import { type PublishedTerms, TERMS_PATH } from "../terms/store.js";
import { buildPageView, type PageContext, type PageView } from "./page.js";

/** adhesion-terms.liquid (API do tema 1.8, ADR-012): o termo publicado no painel. */
export interface AdhesionTermsView {
  version: string;
  /** Data da publicação em ISO 8601. */
  publishedAt: string;
  /** A mesma data, no horário de Brasília (ex.: 13/12/2026). */
  publishedAtLabel: string;
  /** HTML pronto e escapado pela vitrine (src/terms/markdown.ts). */
  contentHtml: string;
}

export const TERMS_TITLE = "Termo de adesão";
export const TERMS_DESCRIPTION = "Condições para conectar o site de um corretor a esta vitrine.";

const dateFormat = new Intl.DateTimeFormat("pt-BR", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  timeZone: "America/Sao_Paulo",
});

export function buildAdhesionTermsView(
  context: PageContext,
  terms: PublishedTerms,
): { page: PageView; terms: AdhesionTermsView } {
  return {
    page: buildPageView({ ...context, currentPath: TERMS_PATH }, TERMS_TITLE, TERMS_DESCRIPTION),
    terms: {
      version: terms.version,
      publishedAt: terms.publishedAt.toISOString(),
      publishedAtLabel: dateFormat.format(terms.publishedAt),
      contentHtml: renderTermsHtml(terms.body),
    },
  };
}
