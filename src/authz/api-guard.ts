import type { FastifyInstance, FastifyReply } from "fastify";
import { API_KEY_FORMAT, useApiKey } from "../api/keys.js";
import { bearerToken, TokenRateLimiter } from "../connections/status.js";
import { sha256Hex } from "../crypto/keyring.js";
import type { Db } from "../db/client.js";
import { API_SCOPES, type ApiScope } from "../db/schema.js";

/**
 * Autorização da API de leitura (ADR-014, itens 2 a 4). Toda rota da API declara em `config`
 * o escopo que exige (`apiScope`, ou `any` para qualquer chave em vigor); a que não declarar é
 * **negada por padrão**. A chave vem só no cabeçalho `Authorization`, e a conferência acontece
 * antes de qualquer consulta de dados.
 */

declare module "fastify" {
  interface FastifyContextConfig {
    apiScope?: ApiScope | "any";
  }
}

/** Por chave: folga para ler todas as páginas das duas coleções de uma vez. */
export const API_KEY_RATE_LIMIT = { max: 60, windowMs: 60_000 };

export function sendApiError(reply: FastifyReply, status: number, error: string) {
  return reply.code(status).type("application/json; charset=utf-8").send(JSON.stringify({ error }));
}

export interface ApiGuardOptions {
  db: Db;
  now: () => Date;
}

/** Registra o hook no plugin da API: vale para todas as rotas dele. */
export function registerApiGuard(app: FastifyInstance, options: ApiGuardOptions): void {
  const perKey = new TokenRateLimiter(API_KEY_RATE_LIMIT.max, API_KEY_RATE_LIMIT.windowMs);

  app.addHook("onRequest", async (request, reply) => {
    const unauthorized = () =>
      sendApiError(
        reply.header("WWW-Authenticate", 'Bearer realm="vitrine-api"'),
        401,
        "invalid_key",
      );

    const key = bearerToken(request.headers.authorization, API_KEY_FORMAT);
    if (key === null) return unauthorized();
    const now = options.now();
    if (!perKey.allow(sha256Hex(key), now.getTime())) {
      reply.header("Retry-After", String(API_KEY_RATE_LIMIT.windowMs / 1000));
      return sendApiError(reply, 429, "too_many_requests");
    }
    const found = await useApiKey(options.db, key, now);
    if (!found) return unauthorized();

    const scope = request.routeOptions.config.apiScope;
    if (scope === "any") return;
    if (scope === undefined || !API_SCOPES.includes(scope)) {
      request.log.error({ route: request.routeOptions.url }, "rota da API sem escopo declarado");
      return sendApiError(reply, 403, "insufficient_scope");
    }
    if (!found.scopes.includes(scope)) {
      reply.header("WWW-Authenticate", `Bearer error="insufficient_scope", scope="${scope}"`);
      return sendApiError(reply, 403, "insufficient_scope");
    }
  });
}
