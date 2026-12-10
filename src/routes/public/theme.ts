import { createReadStream } from "node:fs";
import type { FastifyInstance, FastifyReply } from "fastify";
import { STATIC_CSP } from "../../security/headers.js";
import { extensionOf, STATIC_CONTENT_TYPES, type StaticDir } from "../../theme/static-files.js";

export interface ThemeRouteOptions {
  /** CSS gerado a partir das cores do theme.json. */
  themeCss: string;
  /** THEME_DIR/static, servido em /tema/. */
  themeStatic: StaticDir;
  /** assets/ da vitrine, servido em /assets/. */
  builtinAssets: StaticDir;
}

const LONG_CACHE = "public, max-age=31536000, immutable";
const SHORT_CACHE = "public, max-age=300";

function sendStatic(
  dir: StaticDir,
  file: string,
  versioned: boolean,
  reply: FastifyReply,
): FastifyReply {
  const resolved = dir.resolve(file);
  if (!resolved) {
    reply.callNotFound();
    return reply;
  }
  // Arquivos do tema ficam isolados: um SVG aberto direto não executa script (ADR-006).
  reply.header("Content-Security-Policy", STATIC_CSP);
  reply.header("Cache-Control", versioned ? LONG_CACHE : SHORT_CACHE);
  reply.type(STATIC_CONTENT_TYPES[extensionOf(file)] ?? "application/octet-stream");
  return reply.send(createReadStream(resolved));
}

function isVersioned(query: unknown): boolean {
  return typeof (query as { v?: unknown }).v === "string";
}

/** /tema.css, /tema/* (estáticos do tema) e /assets/* (estáticos da vitrine). */
export async function themeRoutes(app: FastifyInstance, options: ThemeRouteOptions) {
  app.get("/tema.css", async (request, reply) =>
    reply
      .type("text/css; charset=utf-8")
      .header("Cache-Control", isVersioned(request.query) ? LONG_CACHE : SHORT_CACHE)
      .send(options.themeCss),
  );

  app.get<{ Params: { "*": string } }>("/tema/*", async (request, reply) =>
    sendStatic(options.themeStatic, request.params["*"], isVersioned(request.query), reply),
  );

  app.get<{ Params: { "*": string } }>("/assets/*", async (request, reply) =>
    sendStatic(options.builtinAssets, request.params["*"], isVersioned(request.query), reply),
  );
}
