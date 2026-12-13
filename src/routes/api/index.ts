import rateLimit from "@fastify/rate-limit";
import type { FastifyInstance, FastifyReply } from "fastify";
import { CITY_KEY, citiesDocument } from "../../api/cities.js";
import { CONNECTION_KEY, connectionsDocument } from "../../api/connections.js";
import { parsePage } from "../../api/page.js";
import { registerApiGuard, sendApiError } from "../../authz/api-guard.js";
import type { Db } from "../../db/client.js";
import type { VisibilityRule } from "../../offers/visibility.js";

/**
 * API de leitura para os sistemas do operador (ADR-014; contrato em
 * docs/api/leitura-v1.openapi.json). Só `GET`. Registrada sob API_PREFIX; sem nenhuma chave
 * criada no painel, todo pedido recebe 401.
 */

export const API_PREFIX = "/api/v1";

export interface ApiRouteOptions {
  db: Db;
  /** A regra das páginas públicas e do painel, com a configuração e o relógio. */
  visibility: () => VisibilityRule;
  localMode: boolean;
  now: () => Date;
}

/** Por IP, contado antes da chave: freia quem tenta adivinhar uma. */
const IP_RATE_LIMIT = { max: 120, timeWindow: 60_000 };

const send = (reply: FastifyReply, document: object) =>
  reply.type("application/json; charset=utf-8").send(JSON.stringify(document));

export async function apiRoutes(app: FastifyInstance, options: ApiRouteOptions) {
  const { db, visibility, localMode, now } = options;
  await app.register(rateLimit, { global: false });

  app.setErrorHandler(async (error, request, reply) => {
    const status = (error as { statusCode?: number }).statusCode ?? 500;
    if (status === 429) return sendApiError(reply, 429, "too_many_requests");
    if (status >= 400 && status < 500) return sendApiError(reply, status, "invalid_request");
    request.log.error({ err: error }, "erro na API de leitura");
    return sendApiError(reply, 500, "internal_error");
  });

  // A ordem importa: sem cache em toda resposta, limite por IP, chave e escopo.
  app.addHook("onRequest", async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
  });
  app.addHook("onRequest", app.rateLimit(IP_RATE_LIMIT));
  registerApiGuard(app, { db, now });

  app.get("/municipios", { config: { apiScope: "cities:read" } }, async (request, reply) => {
    const page = parsePage(request.query, CITY_KEY);
    if (!page) return sendApiError(reply, 400, "invalid_request");
    return send(reply, await citiesDocument(db, visibility(), page, now()));
  });

  app.get("/conexoes", { config: { apiScope: "connections:read" } }, async (request, reply) => {
    const page = parsePage(request.query, CONNECTION_KEY);
    if (!page) return sendApiError(reply, 400, "invalid_request");
    return send(reply, await connectionsDocument(db, visibility(), page, now(), localMode));
  });

  // Sem ela, o resto do prefixo cairia na página /<uf>/<municipio>/<tipo>.
  app.all("/*", { config: { apiScope: "any" } }, async (_request, reply) =>
    sendApiError(reply, 404, "not_found"),
  );
}
