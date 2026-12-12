import rateLimit from "@fastify/rate-limit";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { parseChangeNotice } from "../../connections/change-notice.js";
import { NOTICE_PATH } from "../../connections/documents.js";
import { bearerToken, connectionByToken, TokenRateLimiter } from "../../connections/status.js";
import { sha256Hex } from "../../crypto/keyring.js";
import type { Db } from "../../db/client.js";
import { enqueueNotice, type NoticeSite } from "../../sites/notices.js";

/**
 * POST /api/conexoes/avisos (ADR-009, item 3): a instalação avisa quais ofertas mudaram, com
 * `Authorization: Bearer <connection_token>`. Pública e anônima (fora de /painel). A rota
 * **só enfileira**: nenhum site é chamado aqui, e quem busca é o worker.
 *
 * As recusas acontecem antes de ler o corpo (limite por IP, token e limite por conexão) e
 * não gravam nada. O token e o corpo não vão para o log.
 */

export interface ConnectionNoticeRouteOptions {
  db: Db;
  /** Relógio (testes). */
  now?: () => Date;
}

const BODY_LIMIT = 16 * 1024;
/** Por IP: várias instalações podem sair do mesmo endereço. */
const IP_RATE_LIMIT = { max: 120, timeWindow: 60_000 };
/** Por conexão: folga para a maior rajada prevista (até 2.000 ofertas, em avisos de 100). */
const TOKEN_RATE_LIMIT = { max: 30, windowMs: 60_000 };

const JSON_TYPE = "application/json; charset=utf-8";

function refuse(reply: FastifyReply, status: number, error: string) {
  return reply.code(status).type(JSON_TYPE).send(JSON.stringify({ error }));
}

export async function connectionNoticeRoutes(
  app: FastifyInstance,
  options: ConnectionNoticeRouteOptions,
) {
  await app.register(rateLimit, { global: false });
  const perConnection = new TokenRateLimiter(TOKEN_RATE_LIMIT.max, TOKEN_RATE_LIMIT.windowMs);
  const now = options.now ?? (() => new Date());

  // O corpo chega cru, seja qual for o Content-Type: quem o julga é parseChangeNotice.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", { parseAs: "buffer" }, (_request, body, done) => done(null, body));

  /** A conexão do token, guardada entre a conferência e o handler. */
  const sites = new WeakMap<FastifyRequest, NoticeSite>();

  const unauthorized = (reply: FastifyReply) =>
    refuse(reply.header("WWW-Authenticate", 'Bearer realm="vitrine"'), 401, "invalid_token");

  app.post(
    NOTICE_PATH,
    {
      bodyLimit: BODY_LIMIT,
      config: { rateLimit: IP_RATE_LIMIT },
      // Antes de ler o corpo: um remetente sem token não faz a vitrine ler nada.
      preParsing: async (request, reply) => {
        reply.header("Cache-Control", "no-store");
        const token = bearerToken(request.headers.authorization);
        if (token === null) return unauthorized(reply);
        if (!perConnection.allow(sha256Hex(token), now().getTime())) {
          reply.header("Retry-After", String(TOKEN_RATE_LIMIT.windowMs / 1000));
          return refuse(reply, 429, "too_many_requests");
        }
        const site = await connectionByToken(options.db, token);
        if (!site) return unauthorized(reply);
        sites.set(request, { id: site.id, status: site.status, keyVersion: site.keyVersion });
      },
    },
    async (request, reply) => {
      const site = sites.get(request);
      if (!site) return unauthorized(reply);
      const notice = parseChangeNotice(request.body);
      if (!notice) {
        request.log.info({ site: site.id }, "aviso de mudança recusado: corpo inválido");
        return refuse(reply, 400, "invalid_notice");
      }
      const outcome = await enqueueNotice(options.db, site, notice, now());
      request.log.info(
        {
          site: site.id,
          eventId: notice.eventId,
          type: notice.type,
          offers: notice.offerIds?.length ?? 0,
          outcome,
        },
        "aviso de mudança recebido",
      );
      return reply.code(202).send();
    },
  );
}
