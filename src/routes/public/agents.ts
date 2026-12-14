import rateLimit from "@fastify/rate-limit";
import type { FastifyInstance, FastifyReply } from "fastify";
import { ERROR, errorBody, handleMcp } from "../../agents/mcp.js";
import { type AgentSearchDependencies, searchForAgents } from "../../agents/search.js";
import { TokenRateLimiter } from "../../connections/status.js";

/**
 * POST /mcp (ADR-015): o endereço da busca por agentes de IA. Público e só de leitura, sem login
 * nem chave. Só é registrado com AGENT_SEARCH_ENABLED. Sem a variável, ou enquanto a conexão de
 * sites não está disponível, responde 404 como qualquer endereço que não existe.
 *
 * Toda recusa é um erro JSON-RPC sem detalhe. O log ganha o método do MCP, o estado, a cobertura
 * e a quantidade de ofertas: nunca os filtros, o corpo, o IP nem o `_meta`.
 */

export const MCP_PATH = "/mcp";

export interface AgentRouteOptions extends Omit<AgentSearchDependencies, "onFailure"> {
  /** A conexão de sites está disponível agora; o termo pode ser publicado com o processo no ar. */
  available: () => boolean;
  /** Nome da vitrine, informado ao agente. */
  serverName: string;
  /** AGENT_SEARCH_HOURLY_LIMIT: chamadas da ferramenta por hora, de todos somados. */
  hourlyLimit: number;
  /** Relógio (testes). */
  now?: () => Date;
}

const BODY_LIMIT = 16 * 1024;
/** Por IP, folgado: muitas pessoas chegam pelos endereços do mesmo assistente. */
const IP_RATE_LIMIT = { max: 120, timeWindow: 60_000 };
const HOUR_MS = 3_600_000;
/** O limite por hora tem uma janela só, de todos os clientes. */
const EVERYONE = "todos";

/** Recusas que o Fastify faz antes do handler. */
const REFUSALS: Readonly<Record<number, string>> = {
  413: "O pedido passa do tamanho aceito.",
  415: "Use Content-Type: application/json.",
  429: "Muitos pedidos. Tente de novo em instantes.",
};

function send(reply: FastifyReply, status: number, body: unknown) {
  return reply.code(status).type("application/json; charset=utf-8").send(JSON.stringify(body));
}

export async function agentRoutes(app: FastifyInstance, options: AgentRouteOptions) {
  await app.register(rateLimit, { global: false });
  const perHour = new TokenRateLimiter(options.hourlyLimit, HOUR_MS);
  const now = options.now ?? (() => new Date());

  // O corpo chega cru: quem confere o JSON e responde é handleMcp.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_request, body, done) =>
    done(null, body),
  );

  app.addHook("onRequest", async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    if (!options.available()) return reply.callNotFound();
  });

  app.setErrorHandler(async (error, request, reply) => {
    const status = (error as { statusCode?: number }).statusCode ?? 500;
    if (status >= 400 && status < 500) {
      const message = REFUSALS[status] ?? "Pedido inválido.";
      return send(reply, status, errorBody(ERROR.refused, message));
    }
    request.log.error({ err: error }, "erro na busca por agentes");
    return send(reply, 500, errorBody(ERROR.internal, "Erro inesperado."));
  });

  app.route({
    method: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    url: MCP_PATH,
    exposeHeadRoute: false,
    bodyLimit: BODY_LIMIT,
    config: { rateLimit: IP_RATE_LIMIT },
    // Depois do limite por IP e antes de ler o corpo.
    preParsing: async (request, reply) => {
      const { origin } = request.headers;
      if (origin !== undefined && origin !== options.publicUrl) {
        return send(reply, 403, errorBody(ERROR.refused, "Origem não aceita."));
      }
      if (request.method !== "POST") {
        reply.header("Allow", "POST");
        return send(reply, 405, errorBody(ERROR.refused, "Use POST."));
      }
    },
    handler: async (request, reply) => {
      const answer = await handleMcp(
        {
          body: request.body as string | undefined,
          header: (name) => {
            const value = request.headers[name];
            return Array.isArray(value) ? value.join(", ") : value;
          },
        },
        {
          serverName: options.serverName,
          publicUrl: options.publicUrl,
          countCall: () => {
            const at = now().getTime();
            return perHour.allow(EVERYONE, at) ? null : perHour.retryAfterSeconds(EVERYONE, at);
          },
          search: (args) =>
            searchForAgents(args, {
              ...options,
              // Só o código: a mensagem do banco poderia repetir um filtro.
              onFailure: (reason) =>
                request.log.error({ reason }, "a busca por agentes não pôde ser feita"),
            }),
        },
      );
      request.log.info(answer.log, "busca por agentes");
      if (answer.retryAfter !== undefined) reply.header("Retry-After", String(answer.retryAfter));
      if (answer.body === null) return reply.code(answer.status).send();
      return send(reply, answer.status, answer.body);
    },
  });
}
