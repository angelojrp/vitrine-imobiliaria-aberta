import Fastify, { type FastifyInstance, LogController } from "fastify";
import type { Config } from "./config.js";
import { healthRoutes } from "./routes/public/health.js";
import { homeRoutes } from "./routes/public/home.js";
import { registerSecurityHeaders } from "./security/headers.js";
import { createPublicEngine } from "./theme/engine.js";

export interface AppDependencies {
  config: Pick<Config, "logLevel" | "themeDir" | "searchTextEnabled" | "publicUrlIsHttps">;
  /** Confere se o banco responde (usado pelo /healthz). */
  checkDatabase: () => Promise<boolean>;
}

/** Caminhos redigidos no log (blueprint de backend, logging). */
export const LOG_REDACT_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  'res.headers["set-cookie"]',
];

/**
 * Monta a aplicação Fastify sem abrir porta. web.ts chama listen(); os testes usam
 * inject().
 */
export async function buildApp(deps: AppDependencies): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: deps.config.logLevel,
      redact: { paths: LOG_REDACT_PATHS, censor: "[redigido]" },
    },
    // O log por requisição é feito abaixo, sem IP e sem query string (ADR-003).
    logController: new LogController({ disableRequestLogging: true }),
    trustProxy: false,
  });

  app.addHook("onResponse", async (request, reply) => {
    request.log.info(
      {
        method: request.method,
        route: request.routeOptions.url ?? "(sem rota)",
        statusCode: reply.statusCode,
        durationMs: Math.round(reply.elapsedTime),
      },
      "requisição",
    );
  });

  app.setErrorHandler(async (error, request, reply) => {
    request.log.error({ err: error }, "erro na requisição");
    const status = (error as { statusCode?: number }).statusCode;
    const code = status !== undefined && status >= 400 && status < 500 ? status : 500;
    return reply
      .code(code)
      .type("text/plain; charset=utf-8")
      .send(code === 500 ? "Erro inesperado." : "Requisição inválida.");
  });

  app.setNotFoundHandler(async (_request, reply) =>
    reply.code(404).type("text/plain; charset=utf-8").send("Página não encontrada."),
  );

  registerSecurityHeaders(app, { hsts: deps.config.publicUrlIsHttps });

  const engine = createPublicEngine({ themeDir: deps.config.themeDir });
  await app.register(homeRoutes, {
    engine,
    searchTextEnabled: deps.config.searchTextEnabled,
  });
  await app.register(healthRoutes, { checkDatabase: deps.checkDatabase });

  return app;
}
