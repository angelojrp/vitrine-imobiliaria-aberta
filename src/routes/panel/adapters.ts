import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { LoadedSession } from "../../auth/sessions.js";
import {
  AdapterError,
  type AdapterErrorCode,
  addAdapter,
  updateAdapter,
} from "../../sites/adapters.js";
import { getSite, type SiteRequester } from "../../sites/moderation.js";
import {
  ADAPTER_PATH,
  type AdapterFormFields,
  adapterForm,
  SITES_PATH,
} from "../../views/panel-sites.js";
import { termsInForce } from "../../views/panel-terms.js";
import { bodyField, clientIp, type PanelContext, renderPanel, sessionLayout } from "./context.js";

/**
 * Cadastro e alteração dos adaptadores (ADR-017), só com `sites:adapters`. A chave nunca
 * volta à tela, nem quando o formulário é recusado.
 */

const ERROR_MESSAGES: Record<AdapterErrorCode, string> = {
  site_empty: "Informe o endereço do site do corretor.",
  site_invalid: "O endereço do site do corretor não é válido.",
  site_not_https: "O site do corretor precisa usar https.",
  endpoint_invalid:
    "O endereço do feed não é válido. Use o endereço completo, sem usuário, senha nem parâmetros.",
  endpoint_not_listed:
    "A origem do endereço do feed não está em ADAPTER_ORIGINS. Acrescente-a na configuração do servidor e reinicie a vitrine.",
  key_invalid: "A chave precisa ter de 16 a 255 caracteres, sem espaços nem acentos.",
  authorization_required: "Descreva como o corretor autorizou a publicação.",
  authorization_invalid: "A descrição da autorização pode ter até 500 caracteres de texto simples.",
  terms_unavailable:
    "Não há termo de adesão em vigor. Publique o termo antes de cadastrar um adaptador.",
  terms_required:
    "Confirme que o corretor autorizou a publicação e aceitou a versão em vigor do termo de adesão.",
  site_exists:
    "Este site já tem uma conexão na vitrine. Se ela é de um adaptador, altere-a no detalhe do site. Se é do próprio corretor e já terminou, remova o registro antes.",
  not_found: "Site não encontrado.",
  not_adapter: "Esta conexão foi feita pelo próprio corretor e não usa adaptador.",
};

function statusFor(code: AdapterErrorCode): number {
  if (code === "not_found") return 404;
  if (code === "site_exists" || code === "not_adapter" || code === "terms_unavailable") return 409;
  return 400;
}

function requester(request: FastifyRequest): SiteRequester {
  const session = request.panelSession as LoadedSession;
  return { kind: "account", accountId: session.account.id, ip: clientIp(request) };
}

const currentTerms = async (ctx: PanelContext) =>
  termsInForce(await ctx.terms.read(), ctx.themeLegal);

export async function adapterRoutes(app: FastifyInstance, ctx: PanelContext) {
  const config = { permission: "sites:adapters" } as const;
  const deps = {
    db: ctx.db,
    keyring: ctx.keyring,
    approval: ctx.approval,
    origins: ctx.adapterOrigins,
    localMode: ctx.chrome.localMode,
  };

  const render = async (
    request: FastifyRequest,
    reply: FastifyReply,
    status: number,
    options: {
      fields: AdapterFormFields;
      /** Conexão em alteração; sem ela, é um cadastro novo. */
      site?: { id: string; host: string; hasKey: boolean };
      error?: string;
    },
  ) => {
    const title = options.site ? `Alterar o adaptador de ${options.site.host}` : "Novo adaptador";
    return renderPanel(ctx, reply, status, "site-adapter", {
      shell: sessionLayout(ctx, request, title, SITES_PATH),
      title,
      form: adapterForm(options.fields, {
        site: options.site ?? null,
        origins: ctx.adapterOrigins,
        terms: await currentTerms(ctx),
      }),
      error: options.error ?? null,
    });
  };

  const typedFields = (request: FastifyRequest) => ({
    endpoint: bodyField(request.body, "endpoint"),
    authorization: bodyField(request.body, "authorization"),
  });

  const input = (request: FastifyRequest) => ({
    ...typedFields(request),
    key: bodyField(request.body, "key"),
    terms: bodyField(request.body, "terms"),
  });

  app.get(ADAPTER_PATH, { config }, async (request, reply) =>
    render(request, reply, 200, { fields: {} }),
  );

  app.post(ADAPTER_PATH, { config }, async (request, reply) => {
    const site = bodyField(request.body, "site");
    try {
      const { id } = await addAdapter(
        deps,
        requester(request),
        { ...input(request), site },
        (await currentTerms(ctx))?.version ?? null,
        ctx.now(),
      );
      return reply.code(303).header("Location", `${SITES_PATH}/${id}?feito=adaptador`).send();
    } catch (err) {
      if (!(err instanceof AdapterError)) throw err;
      return render(request, reply, statusFor(err.code), {
        fields: { ...typedFields(request), site },
        error: ERROR_MESSAGES[err.code],
      });
    }
  });

  const editPath = `${SITES_PATH}/:id/adaptador`;
  type EditRequest = FastifyRequest<{ Params: { id: string } }>;

  /** A conexão do adaptador; null (com a resposta já dada) se não for uma. */
  const loadAdapter = async (request: EditRequest, reply: FastifyReply) => {
    const site = await getSite(ctx.db, request.params.id);
    if (site?.kind === "adapter") {
      return { ...site, host: new URL(site.baseUrl).host };
    }
    // O detalhe do site mostra o 404 da lista ou a conexão como ela é.
    await reply.code(303).header("Location", `${SITES_PATH}/${request.params.id}`).send();
    return null;
  };

  app.get<{ Params: { id: string } }>(editPath, { config }, async (request, reply) => {
    const site = await loadAdapter(request, reply);
    if (!site) return reply;
    return render(request, reply, 200, {
      site,
      fields: {
        site: site.baseUrl,
        endpoint: site.feedEndpoint,
        authorization: site.authorizationNote ?? "",
      },
    });
  });

  app.post<{ Params: { id: string } }>(editPath, { config }, async (request, reply) => {
    const site = await loadAdapter(request, reply);
    if (!site) return reply;
    try {
      await updateAdapter(
        deps,
        requester(request),
        site.id,
        input(request),
        (await currentTerms(ctx))?.version ?? null,
        ctx.now(),
      );
      return reply
        .code(303)
        .header("Location", `${SITES_PATH}/${site.id}?feito=adaptador-alterado`)
        .send();
    } catch (err) {
      if (!(err instanceof AdapterError)) throw err;
      return render(request, reply, statusFor(err.code), {
        site,
        fields: { ...typedFields(request), site: site.baseUrl },
        error: ERROR_MESSAGES[err.code],
      });
    }
  });
}
