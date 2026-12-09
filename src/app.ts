import Fastify, { type FastifyInstance, LogController } from "fastify";
import type { Config } from "./config.js";
import { healthRoutes } from "./routes/public/health.js";
import { homeRoutes } from "./routes/public/home.js";
import { themeRoutes } from "./routes/public/theme.js";
import { registerSecurityHeaders } from "./security/headers.js";
import { createPublicEngine } from "./theme/engine.js";
import { type LoadedTheme, loadTheme } from "./theme/identity.js";
import { BUILTIN_ASSETS, buildPresentation } from "./theme/presentation.js";
import { buildPageView } from "./views/page.js";

export interface AppDependencies {
  config: Pick<Config, "logLevel" | "themeDir" | "searchTextEnabled" | "publicUrlIsHttps">;
  /** Confere se o banco responde (usado pelo /healthz). */
  checkDatabase: () => Promise<boolean>;
  /** Tema já carregado (testes); por padrão, lido de config.themeDir. */
  theme?: LoadedTheme;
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

  const theme = deps.theme ?? loadTheme(deps.config.themeDir);
  for (const warning of theme.warnings) app.log.warn({ theme: theme.themeDir }, warning);
  const presentation = buildPresentation(theme);
  const engine = createPublicEngine({
    themeDir: theme.themeDir,
    themeTemplates: theme.templatesEnabled,
    themeAssetUrl: presentation.themeAssetUrl,
  });

  /** Página de status (404, 500) pelo tema; texto puro se o template falhar. */
  const renderStatusPage = async (
    template: "not-found" | "error",
    title: string,
    currentPath: string,
  ): Promise<string | null> => {
    try {
      const page = buildPageView(
        { currentPath, searchTextEnabled: deps.config.searchTextEnabled, site: presentation.site },
        title,
      );
      return await engine.renderFile(template, { page });
    } catch (err) {
      app.log.error({ err }, "falha ao renderizar a página de status");
      return null;
    }
  };

  app.setErrorHandler(async (error, request, reply) => {
    request.log.error({ err: error }, "erro na requisição");
    const status = (error as { statusCode?: number }).statusCode;
    const code = status !== undefined && status >= 400 && status < 500 ? status : 500;
    if (code === 500) {
      const path = request.url.split("?")[0] ?? "/";
      const html = await renderStatusPage("error", "Erro inesperado", path);
      if (html !== null) return reply.code(500).type("text/html; charset=utf-8").send(html);
    }
    return reply
      .code(code)
      .type("text/plain; charset=utf-8")
      .send(code === 500 ? "Erro inesperado." : "Requisição inválida.");
  });

  app.setNotFoundHandler(async (request, reply) => {
    const html = await renderStatusPage(
      "not-found",
      "Página não encontrada",
      request.url.split("?")[0] ?? "/",
    );
    if (html !== null) return reply.code(404).type("text/html; charset=utf-8").send(html);
    return reply.code(404).type("text/plain; charset=utf-8").send("Página não encontrada.");
  });

  registerSecurityHeaders(app, { hsts: deps.config.publicUrlIsHttps });

  await app.register(themeRoutes, {
    themeCss: presentation.themeCss,
    themeStatic: theme.staticDir,
    builtinAssets: BUILTIN_ASSETS,
  });
  await app.register(homeRoutes, {
    engine,
    searchTextEnabled: deps.config.searchTextEnabled,
    presentation,
  });
  await app.register(healthRoutes, { checkDatabase: deps.checkDatabase });

  return app;
}
