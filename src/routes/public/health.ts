import type { FastifyInstance } from "fastify";
import Type from "typebox";

export interface HealthRouteOptions {
  /** Confere se o banco responde. */
  checkDatabase: () => Promise<boolean>;
}

const HealthResponse = Type.Object({
  status: Type.Union([Type.Literal("ok"), Type.Literal("degraded")]),
  database: Type.Union([Type.Literal("ok"), Type.Literal("unavailable")]),
});

/** GET /healthz — saúde do web, sem detalhes internos. */
export async function healthRoutes(app: FastifyInstance, options: HealthRouteOptions) {
  app.get(
    "/healthz",
    { schema: { response: { 200: HealthResponse, 503: HealthResponse } } },
    async (_request, reply) => {
      const databaseOk = await options.checkDatabase();
      reply.header("Cache-Control", "no-store");
      if (databaseOk) return { status: "ok", database: "ok" };
      return reply.code(503).send({ status: "degraded", database: "unavailable" });
    },
  );
}
