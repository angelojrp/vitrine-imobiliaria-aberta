import rateLimit from "@fastify/rate-limit";
import type { FastifyInstance, FastifyReply } from "fastify";
import { STATUS_PATH } from "../../connections/documents.js";
import { bearerToken, connectionStatusFor, TokenRateLimiter } from "../../connections/status.js";
import { sha256Hex } from "../../crypto/keyring.js";
import type { Db } from "../../db/client.js";

/**
 * GET /api/conexoes/status (ADR-008, item 7): a instalação do corretor consulta o
 * status com `Authorization: Bearer <connection_token>`. Pública e anônima (fora de
 * /painel), só leitura, com limite por IP e por token. Responde mesmo com a conexão de
 * novos sites indisponível: quem já está conectado continua consultando.
 */

export interface ConnectionStatusRouteOptions {
  db: Db;
  /** Busca por agentes ligada e disponível: o status orienta quem não autorizou. */
  agentSearch: () => boolean;
}

/** Por IP: várias instalações podem sair do mesmo endereço. */
const IP_RATE_LIMIT = { max: 120, timeWindow: 60_000 };
/** Por token: a instalação consulta no máximo a cada 30 s ao voltar e a cada 5 min. */
const TOKEN_RATE_LIMIT = { max: 20, windowMs: 60_000 };

function unauthorized(reply: FastifyReply) {
  return reply
    .code(401)
    .header("WWW-Authenticate", 'Bearer realm="vitrine"')
    .type("application/json; charset=utf-8")
    .send(JSON.stringify({ error: "invalid_token" }));
}

export async function connectionStatusRoutes(
  app: FastifyInstance,
  options: ConnectionStatusRouteOptions,
) {
  await app.register(rateLimit, { global: false });
  const perToken = new TokenRateLimiter(TOKEN_RATE_LIMIT.max, TOKEN_RATE_LIMIT.windowMs);

  app.get(STATUS_PATH, { config: { rateLimit: IP_RATE_LIMIT } }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const token = bearerToken(request.headers.authorization);
    if (token === null) return unauthorized(reply);
    if (!perToken.allow(sha256Hex(token))) {
      return reply
        .code(429)
        .header("Retry-After", String(TOKEN_RATE_LIMIT.windowMs / 1000))
        .type("application/json; charset=utf-8")
        .send(JSON.stringify({ error: "too_many_requests" }));
    }
    const document = await connectionStatusFor(options.db, token, {
      agentSearch: options.agentSearch(),
    });
    if (document === null) return unauthorized(reply);
    return reply.type("application/json; charset=utf-8").send(JSON.stringify(document));
  });
}
