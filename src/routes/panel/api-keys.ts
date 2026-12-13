import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  ApiKeyError,
  type ApiKeyErrorCode,
  type ApiKeyRequester,
  createApiKey,
  getApiKey,
  listApiKeys,
  revokeApiKey,
} from "../../api/keys.js";
import type { LoadedSession } from "../../auth/sessions.js";
import { API_KEYS_PATH, apiKeyForm, apiKeyRow, SCOPE_TEXTS } from "../../views/panel-api-keys.js";
import { API_PREFIX } from "../api/index.js";
import { bodyField, clientIp, type PanelContext, renderPanel, sessionLayout } from "./context.js";

/**
 * Chaves da API de leitura (ADR-014), só com `api_keys:manage`. A chave aparece uma única
 * vez, na resposta que a criou. Revogar pede confirmação numa página própria.
 */

const TITLE = "Chaves da API";

const ERROR_MESSAGES: Record<ApiKeyErrorCode, string> = {
  invalid_name: "Dê um nome à chave, com até 80 caracteres.",
  invalid_scopes: "Escolha pelo menos um acesso.",
  name_taken: "Já existe uma chave com esse nome.",
};

function requester(request: FastifyRequest): ApiKeyRequester {
  const session = request.panelSession as LoadedSession;
  return { kind: "account", accountId: session.account.id, ip: clientIp(request) };
}

export async function apiKeyRoutes(app: FastifyInstance, ctx: PanelContext) {
  const config = { permission: "api_keys:manage" } as const;

  const renderList = async (
    request: FastifyRequest,
    reply: FastifyReply,
    status: number,
    message: {
      notice?: string | null;
      error?: string;
      typed?: { name: string; scopes: string[] };
    } = {},
  ) => {
    const now = ctx.now();
    return renderPanel(ctx, reply, status, "api-keys", {
      shell: sessionLayout(ctx, request, TITLE, API_KEYS_PATH),
      keys: (await listApiKeys(ctx.db)).map((key) => apiKeyRow(key, now)),
      form: apiKeyForm(message.typed ?? { name: "", scopes: [] }),
      notice: message.notice ?? null,
      error: message.error ?? null,
    });
  };

  const notFound = (request: FastifyRequest, reply: FastifyReply) =>
    renderList(request, reply, 404, {
      error: "Chave não encontrada. Ela já pode ter sido revogada.",
    });

  app.get<{ Querystring: { feito?: unknown } }>(API_KEYS_PATH, { config }, async (request, reply) =>
    renderList(request, reply, 200, {
      notice:
        request.query.feito === "revogada"
          ? "Chave revogada. Ela não vale mais a partir de agora."
          : null,
    }),
  );

  app.post(API_KEYS_PATH, { config }, async (request, reply) => {
    const typed = {
      name: bodyField(request.body, "name") ?? "",
      scopes: SCOPE_TEXTS.filter(({ field }) => bodyField(request.body, field) === "1").map(
        ({ scope }) => scope,
      ),
    };
    try {
      const created = await createApiKey(ctx.db, requester(request), typed, ctx.now());
      return renderPanel(ctx, reply, 200, "api-key-created", {
        shell: sessionLayout(ctx, request, "Chave criada", API_KEYS_PATH),
        name: created.name,
        key: created.key,
        apiUrl: `${ctx.publicUrl}${API_PREFIX}`,
        backUrl: API_KEYS_PATH,
      });
    } catch (err) {
      if (!(err instanceof ApiKeyError)) throw err;
      return renderList(request, reply, err.code === "name_taken" ? 409 : 400, {
        error: ERROR_MESSAGES[err.code],
        typed,
      });
    }
  });

  const revokePath = `${API_KEYS_PATH}/:id/revogar`;

  app.get<{ Params: { id: string } }>(revokePath, { config }, async (request, reply) => {
    const key = await getApiKey(ctx.db, request.params.id);
    if (!key) return notFound(request, reply);
    return renderPanel(ctx, reply, 200, "api-key-revoke", {
      shell: sessionLayout(ctx, request, "Revogar a chave", API_KEYS_PATH),
      key: apiKeyRow(key, ctx.now()),
      backUrl: API_KEYS_PATH,
    });
  });

  app.post<{ Params: { id: string } }>(revokePath, { config }, async (request, reply) => {
    const name = await revokeApiKey(ctx.db, requester(request), request.params.id, ctx.now());
    if (name === null) return notFound(request, reply);
    return reply.code(303).header("Location", `${API_KEYS_PATH}?feito=revogada`).send();
  });
}
