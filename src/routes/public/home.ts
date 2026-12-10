import type { FastifyInstance } from "fastify";
import type { Liquid } from "liquidjs";
import type { Presentation } from "../../theme/presentation.js";
import { buildHomeView } from "../../views/home.js";
import type { PageContext } from "../../views/page.js";

export interface HomeRouteOptions {
  engine: Liquid;
  presentation: Presentation;
  pageContext: (currentPath: string) => PageContext;
}

/** GET / — página inicial, renderizada no servidor a partir do modelo de visão. */
export async function homeRoutes(app: FastifyInstance, options: HomeRouteOptions) {
  app.get("/", async (request, reply) => {
    const data = buildHomeView({
      ...options.pageContext(request.url.split("?")[0] ?? "/"),
      home: options.presentation.home,
    });
    const html = await options.engine.renderFile("home", data);
    return reply.type("text/html; charset=utf-8").send(html);
  });
}
