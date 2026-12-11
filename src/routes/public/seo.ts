import type { FastifyInstance } from "fastify";
import { renderRobots } from "../../seo/robots.js";
import type { Sitemap } from "../../seo/sitemap.js";

export interface SeoRouteOptions {
  /** Origem pública (PUBLIC_URL); sem ela, as rotas não existem. */
  publicUrl: string;
  disallowAll: boolean;
  /** Sem banco (só o tema), não há sitemap. */
  sitemap: Sitemap | null;
}

/** GET /robots.txt, /sitemap.xml e /sitemap-N.xml (ADR-004, item 4). */
export async function seoRoutes(app: FastifyInstance, options: SeoRouteOptions) {
  const { publicUrl, disallowAll, sitemap } = options;

  app.get("/robots.txt", async (_request, reply) =>
    reply.type("text/plain; charset=utf-8").send(renderRobots(publicUrl, disallowAll)),
  );

  if (!sitemap) return;
  const sendXml = (reply: import("fastify").FastifyReply, body: string) =>
    reply
      .header("Cache-Control", "public, max-age=300")
      .type("application/xml; charset=utf-8")
      .send(body);

  app.get("/sitemap.xml", async (_request, reply) => {
    if (disallowAll) return reply.callNotFound();
    return sendXml(reply, await sitemap.root(publicUrl));
  });

  app.get<{ Params: { file: string } }>("/:file", async (request, reply) => {
    const match = /^sitemap-([1-9]\d{0,5})\.xml$/.exec(request.params.file);
    if (!match || disallowAll) return reply.callNotFound();
    const body = await sitemap.part(publicUrl, Number(match[1]));
    if (body === null) return reply.callNotFound();
    return sendXml(reply, body);
  });
}
