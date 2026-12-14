import type { FastifyInstance } from "fastify";
import type { Liquid } from "liquidjs";
import type { CurrentTerms } from "../../terms/store.js";
import { LEGAL_PAGES, type LegalPage } from "../../theme/identity.js";
import { buildPageView, type PageContext } from "../../views/page.js";
import { buildAdhesionTermsView, TERMS_DESCRIPTION, TERMS_TITLE } from "../../views/terms.js";

export interface LegalRouteOptions {
  engine: Liquid;
  pageContext: (currentPath: string) => PageContext;
  /** Páginas que o tema traz (templates/legal/); as demais respondem 404. */
  pages: Record<LegalPage, boolean>;
  /** Termo publicado no painel, que vale no lugar do texto do tema (ADR-012). */
  terms: CurrentTerms;
}

const TITLES: Record<LegalPage, string> = {
  privacy: "Política de privacidade",
  adhesionTerms: TERMS_TITLE,
};

const DESCRIPTIONS: Record<LegalPage, string> = {
  privacy: "Como esta vitrine trata os dados de quem a visita.",
  adhesionTerms: TERMS_DESCRIPTION,
};

/**
 * GET /privacidade e GET /termo-de-adesao: textos legais do operador, nos templates
 * do tema (templates/legal/privacy.liquid e templates/legal/adhesion-terms.liquid).
 * O termo publicado no painel prevalece sobre o do tema (ADR-012). A vitrine não tem texto
 * legal embutido: os modelos ficam em docs/modelos/.
 */
export async function legalRoutes(app: FastifyInstance, options: LegalRouteOptions) {
  for (const page of Object.keys(LEGAL_PAGES) as LegalPage[]) {
    const { template, path } = LEGAL_PAGES[page];
    app.get(path, async (_request, reply) => {
      if (page === "adhesionTerms") {
        const terms = await options.terms.read();
        if (terms) {
          const view = buildAdhesionTermsView(options.pageContext(path), terms);
          const html = await options.engine.renderFile("adhesion-terms", view);
          return reply.type("text/html; charset=utf-8").send(html);
        }
      }
      if (!options.pages[page]) return reply.callNotFound();
      const data = {
        page: buildPageView(options.pageContext(path), TITLES[page], DESCRIPTIONS[page]),
      };
      const html = await options.engine.renderFile(template, data);
      return reply.type("text/html; charset=utf-8").send(html);
    });
  }
}
