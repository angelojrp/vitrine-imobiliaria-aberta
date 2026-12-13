import formbody from "@fastify/formbody";
import rateLimit from "@fastify/rate-limit";
import type { FastifyInstance } from "fastify";
import { accountRoutes } from "./accounts.js";
import { auditRoutes } from "./audit.js";
import { authRoutes } from "./auth.js";
import type { PanelContext } from "./context.js";
import { homeRoutes } from "./home.js";
import { siteRoutes } from "./sites.js";
import { termsRoutes } from "./terms.js";

/**
 * Painel do operador (ADR-002). A autorização de cada rota é do hook da raiz
 * (src/authz/guard.ts); aqui ficam o corpo dos formulários, o limite por IP e as telas.
 */
export async function panelRoutes(app: FastifyInstance, ctx: PanelContext) {
  await app.register(formbody, { bodyLimit: 8 * 1024 });
  await app.register(rateLimit, { global: false });
  await app.register(authRoutes, ctx);
  await app.register(homeRoutes, ctx);
  await app.register(siteRoutes, ctx);
  await app.register(accountRoutes, ctx);
  await app.register(auditRoutes, ctx);
  await app.register(termsRoutes, ctx);
}
