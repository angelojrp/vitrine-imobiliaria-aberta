import type { FastifyInstance } from "fastify";

/**
 * GET /.well-known/openai-apps-challenge: o diretório de plugins confere o domínio do operador
 * lendo aqui o texto que o painel dele gerou (ADR-012, item 3; docs/operacao/publicar-plugin.md).
 * A resposta é só o texto, sem mais nada. Só é registrada com OPENAI_APPS_CHALLENGE_TOKEN, e
 * não depende da busca estar ligada.
 */

export const DOMAIN_CHALLENGE_PATH = "/.well-known/openai-apps-challenge";

export async function domainChallengeRoutes(app: FastifyInstance, options: { token: string }) {
  app.get(DOMAIN_CHALLENGE_PATH, async (_request, reply) =>
    reply.type("text/plain; charset=utf-8").header("Cache-Control", "no-store").send(options.token),
  );
}
