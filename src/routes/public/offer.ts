import type { FastifyInstance } from "fastify";
import type { Liquid } from "liquidjs";
import type { Db } from "../../db/client.js";
import { findOfferBySlug } from "../../offers/page.js";
import type { VisibilityRule } from "../../offers/visibility.js";
import { buildGonePage, buildOfferPage, buildOfferView } from "../../views/offer.js";
import type { PageContext } from "../../views/page.js";

export interface OfferRouteOptions {
  db: Db;
  engine: Liquid;
  pageContext: (currentPath: string) => PageContext;
  /** Regra de visibilidade do momento (SITE_STALE_AFTER da configuração e o relógio). */
  visibility?: () => VisibilityRule;
}

/**
 * GET /imovel/:slug (ADR-004): a página da oferta, renderizada no servidor.
 * Slug antigo responde 301 ao atual; oferta que saiu do feed, 410; oferta escondida
 * pela moderação, de site parado ou inexistente, 404 (a página de 404 do tema).
 */
export async function offerRoutes(app: FastifyInstance, options: OfferRouteOptions) {
  const { db, engine, pageContext } = options;
  const visibility = options.visibility ?? (() => ({}));

  app.get<{ Params: { slug: string } }>("/imovel/:slug", async (request, reply) => {
    const path = request.url.split("?")[0] ?? "/";
    const lookup = await findOfferBySlug(db, request.params.slug, visibility());

    if (lookup.kind === "gone") {
      const html = await engine.renderFile(
        "gone",
        buildGonePage(pageContext(path), { searchUrl: "/busca", cityUrl: null, typeUrl: null }),
      );
      return reply.code(410).type("text/html; charset=utf-8").send(html);
    }
    if (lookup.kind !== "found") return reply.callNotFound();

    const { row } = lookup;
    if (row.slug !== request.params.slug) {
      return reply.redirect(`/imovel/${encodeURIComponent(row.slug)}`, 301);
    }
    const offer = buildOfferView({
      payload: row.payload,
      advertiser: row.advertiser,
      siteBaseUrl: row.siteBaseUrl,
      sourceUpdatedAt: row.sourceUpdatedAt,
    });
    // Payload sem o mínimo para exibir: tratado como oferta que não existe.
    if (!offer) return reply.callNotFound();
    const html = await engine.renderFile("offer", buildOfferPage(pageContext(path), offer));
    return reply.type("text/html; charset=utf-8").send(html);
  });
}
