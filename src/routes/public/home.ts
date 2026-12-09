import type { FastifyInstance } from "fastify";
import type { Liquid } from "liquidjs";
import type { Presentation } from "../../theme/presentation.js";
import { buildHomeView } from "../../views/home.js";

export interface HomeRouteOptions {
  engine: Liquid;
  searchTextEnabled: boolean;
  presentation: Presentation;
}

/** GET / — página inicial, renderizada no servidor a partir do modelo de visão. */
export async function homeRoutes(app: FastifyInstance, options: HomeRouteOptions) {
  app.get("/", async (request, reply) => {
    const data = buildHomeView({
      currentPath: request.url.split("?")[0] ?? "/",
      searchTextEnabled: options.searchTextEnabled,
      site: options.presentation.site,
      home: options.presentation.home,
    });
    const html = await options.engine.renderFile("home", data);
    return reply.type("text/html; charset=utf-8").send(html);
  });
}
