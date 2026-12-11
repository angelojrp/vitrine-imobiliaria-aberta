import type { FastifyInstance } from "fastify";
import type { Liquid } from "liquidjs";
import type { CityList, HomeOfferList } from "../../search/query.js";
import type { Presentation } from "../../theme/presentation.js";
import { buildHomeView } from "../../views/home.js";
import type { PageContext } from "../../views/page.js";

export interface HomeRouteOptions {
  engine: Liquid;
  presentation: Presentation;
  pageContext: (currentPath: string) => PageContext;
  /** Municípios com oferta visível; null quando a vitrine está sem banco (só o tema). */
  cities: CityList | null;
  /** Tipos, recentes e destaque do início (1.4); null quando a vitrine está sem banco. */
  offers: HomeOfferList | null;
}

/** GET / — página inicial, renderizada no servidor a partir do modelo de visão. */
export async function homeRoutes(app: FastifyInstance, options: HomeRouteOptions) {
  app.get("/", async (request, reply) => {
    const [cities, offers] = await Promise.all([
      options.cities ? options.cities.list() : [],
      options.offers ? options.offers.list() : undefined,
    ]);
    const data = buildHomeView({
      ...options.pageContext(request.url.split("?")[0] ?? "/"),
      home: options.presentation.home,
      cities,
      ...(offers ? { offers } : {}),
    });
    const html = await options.engine.renderFile("home", data);
    return reply.type("text/html; charset=utf-8").send(html);
  });
}
