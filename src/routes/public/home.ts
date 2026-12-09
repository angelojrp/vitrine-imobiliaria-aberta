import type { FastifyInstance } from "fastify";
import type { Liquid } from "liquidjs";
import { buildHomeView } from "../../views/home.js";

export interface HomeRouteOptions {
  engine: Liquid;
  searchTextEnabled: boolean;
}

/** GET / — página inicial, renderizada no servidor a partir do modelo de visão. */
export async function homeRoutes(app: FastifyInstance, options: HomeRouteOptions) {
  app.get("/", async (request, reply) => {
    const data = buildHomeView({
      currentPath: request.url.split("?")[0] ?? "/",
      searchTextEnabled: options.searchTextEnabled,
    });
    const html = await options.engine.renderFile("home", data);
    return reply.type("text/html; charset=utf-8").send(html);
  });
}
