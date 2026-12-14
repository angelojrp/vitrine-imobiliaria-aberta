import formbody from "@fastify/formbody";
import rateLimit from "@fastify/rate-limit";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { Liquid } from "liquidjs";
import {
  buildClientMetadata,
  buildDiscovery,
  CALLBACK_PATH,
  CLIENT_METADATA_PATH,
  CONNECT_PATH,
  DISCOVERY_PATH,
  type Marketplace,
  type MarketplaceAvailability,
} from "../../connections/documents.js";
import {
  type CompleteResult,
  type ConnectionFlowDependencies,
  completeConnection,
  type StartFailure,
  startConnection,
} from "../../connections/flow.js";
import {
  COMPLETE_MESSAGES,
  type FailureMessage,
  START_MESSAGES,
  successMessage,
} from "../../connections/messages.js";
import { normalizeSiteOrigin } from "../../connections/site-origin.js";
import {
  buildConnectView,
  buildRedirectView,
  buildResultView,
  type ConnectView,
  type ResultView,
} from "../../views/connect.js";
import type { PageContext } from "../../views/page.js";

/**
 * Rotas públicas e anônimas da conexão dos sites (ADR-008, itens 2 e 3). O GET de
 * /conectar não busca nem grava nada; o POST confere Origin, tem limite por IP e
 * teto de pedidos abertos. A saída para a instalação usa página de passagem
 * (Refresh e link), não 302, por causa do form-action 'self' da CSP.
 */

export interface ConnectionRouteOptions {
  engine: Liquid;
  /** Contexto de página (identidade, busca e link de /conectar). */
  pageContext: (currentPath: string) => PageContext;
  /** Lida a cada pedido: o termo publicado no painel vale na hora (ADR-012). */
  availability: () => Promise<MarketplaceAvailability>;
  /** Dependências do fluxo, sem o marketplace (vem de availability). */
  flow: Omit<ConnectionFlowDependencies, "marketplace">;
  publicUrl: string;
  /** PUBLIC_URL em https: cookie __Host- com Secure. Sem https, só fora de produção. */
  secureCookie: boolean;
}

/** Cookie da sessão anônima do fluxo: 10 minutos, uso único. */
const COOKIE_MAX_AGE_S = 600;

/** POST /conectar: cada pedido faz a vitrine buscar um site de terceiro. */
const START_RATE_LIMIT = { max: 10, timeWindow: 10 * 60 * 1000 };
const CALLBACK_RATE_LIMIT = { max: 30, timeWindow: 10 * 60 * 1000 };

const HTML = "text/html; charset=utf-8";

function bodyField(body: unknown, name: string): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const value = (body as Record<string, unknown>)[name];
  return typeof value === "string" ? value : undefined;
}

function messageView(message: FailureMessage): ConnectView["error"] {
  return { title: message.title, message: message.message, hint: message.hint };
}

function retryUrl(site: string | null): string {
  return site ? `${CONNECT_PATH}?site=${encodeURIComponent(site)}` : CONNECT_PATH;
}

export async function connectionRoutes(app: FastifyInstance, options: ConnectionRouteOptions) {
  await app.register(formbody, { bodyLimit: 8 * 1024 });
  await app.register(rateLimit, {
    global: false,
    errorResponseBuilder: (_request, context) => ({
      statusCode: 429,
      error: "Too Many Requests",
      message: `Muitos pedidos. Tente de novo em ${Math.ceil(context.ttl / 60000)} minuto(s).`,
    }),
  });

  const cookieName = options.secureCookie ? "__Host-vitrine-conexao" : "vitrine-conexao";
  const cookieOptions = {
    path: "/",
    httpOnly: true,
    secure: options.secureCookie,
    sameSite: "lax" as const,
  };
  const currentMarketplace = async (): Promise<Marketplace | null> => {
    const availability = await options.availability();
    return availability.available ? availability.marketplace : null;
  };

  const render = async (
    reply: FastifyReply,
    status: number,
    template: string,
    data: object,
  ): Promise<FastifyReply> => {
    const html = await options.engine.renderFile(template, data);
    return reply.code(status).type(HTML).send(html);
  };

  const renderForm = (
    reply: FastifyReply,
    marketplace: Marketplace | null,
    status: number,
    form: Partial<ConnectView>,
  ) =>
    render(
      reply,
      status,
      "connect",
      buildConnectView(options.pageContext(CONNECT_PATH), {
        available: marketplace !== null,
        marketplaceName: marketplace?.name ?? "",
        formAction: CONNECT_PATH,
        site: null,
        confirmHost: null,
        terms: marketplace ? { ...marketplace.terms } : null,
        agentSearch: marketplace?.agentSearch ?? false,
        error: marketplace ? null : messageView(START_MESSAGES.unavailable),
        ...form,
      }),
    );

  // ── Documentos públicos ──────────────────────────────────────────────────────

  app.get(CLIENT_METADATA_PATH, async (_request, reply) => {
    const marketplace = await currentMarketplace();
    if (!marketplace) return reply.callNotFound();
    return reply
      .type("application/json; charset=utf-8")
      .header("Cache-Control", "public, max-age=300")
      .send(JSON.stringify(buildClientMetadata(marketplace)));
  });

  app.get(DISCOVERY_PATH, async (_request, reply) => {
    const marketplace = await currentMarketplace();
    if (!marketplace) return reply.callNotFound();
    return reply
      .type("application/json; charset=utf-8")
      .header("Cache-Control", "public, max-age=300")
      .send(JSON.stringify(buildDiscovery(marketplace)));
  });

  // ── /conectar ───────────────────────────────────────────────────────────────

  app.get<{ Querystring: { site?: unknown } }>(CONNECT_PATH, async (request, reply) => {
    const marketplace = await currentMarketplace();
    if (!marketplace) return renderForm(reply, marketplace, 503, {});
    const raw = typeof request.query.site === "string" ? request.query.site : undefined;
    if (raw === undefined) return renderForm(reply, marketplace, 200, {});
    // Vindo da instalação (connect_uri?site=): só preenche e pede confirmação.
    const site = normalizeSiteOrigin(raw, options.flow.localMode);
    if (typeof site === "string") {
      return renderForm(reply, marketplace, 200, {
        site: raw,
        error: messageView(START_MESSAGES[site]),
      });
    }
    return renderForm(reply, marketplace, 200, { site: site.origin, confirmHost: site.host });
  });

  app.post(CONNECT_PATH, { config: { rateLimit: START_RATE_LIMIT } }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    if (request.headers.origin !== options.publicUrl) {
      return reply.code(403).type("text/plain; charset=utf-8").send("Origem recusada.");
    }
    const marketplace = await currentMarketplace();
    if (!marketplace) return renderForm(reply, marketplace, 503, {});
    const flow: ConnectionFlowDependencies = { ...options.flow, marketplace };

    const site = bodyField(request.body, "site");
    const confirm = bodyField(request.body, "confirm") === "1";
    const result = await startConnection(flow, {
      site,
      terms: bodyField(request.body, "terms"),
      previousSessionToken: request.cookies[cookieName] ?? null,
    });

    if (!result.ok) {
      const normalized = normalizeSiteOrigin(result.site ?? undefined, options.flow.localMode);
      const keepConfirm = confirm && typeof normalized !== "string";
      return renderForm(reply, marketplace, statusOf(result.failure), {
        site: result.site,
        confirmHost: keepConfirm ? normalized.host : null,
        error: messageView(START_MESSAGES[result.failure]),
      });
    }

    reply.setCookie(cookieName, result.sessionToken, {
      ...cookieOptions,
      maxAge: COOKIE_MAX_AGE_S,
    });
    reply.header("Refresh", `0; url=${result.authorizationUrl}`);
    return render(
      reply,
      200,
      "connect-redirect",
      buildRedirectView(options.pageContext(CONNECT_PATH), {
        url: result.authorizationUrl,
        host: result.host,
      }),
    );
  });

  // ── /conectar/retorno ───────────────────────────────────────────────────────

  app.get(CALLBACK_PATH, { config: { rateLimit: CALLBACK_RATE_LIMIT } }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    reply.header("Referrer-Policy", "no-referrer");
    const sessionToken = request.cookies[cookieName] ?? null;
    // O pedido é de uso único: o cookie sai em qualquer resultado.
    if (sessionToken !== null) reply.clearCookie(cookieName, cookieOptions);

    const marketplace = await currentMarketplace();
    const context = options.pageContext(CALLBACK_PATH);
    if (!marketplace) {
      const message = START_MESSAGES.unavailable;
      return render(
        reply,
        503,
        "connect-result",
        buildResultView(context, failureView(message, null, null)),
      );
    }

    const query = new URL(request.url, options.publicUrl).searchParams;
    const result = await completeConnection({ ...options.flow, marketplace }, sessionToken, query);
    if (result.ok) {
      const message = successMessage(result.host, result.status, result.reconnected);
      return render(
        reply,
        200,
        "connect-result",
        buildResultView(context, {
          success: true,
          title: message.title,
          message: message.message,
          nextStep: message.nextStep,
          host: result.host,
          status: result.status,
          errorCode: null,
          retryUrl: retryUrl(result.site),
        }),
      );
    }
    return render(
      reply,
      result.failure === "unreachable" ? 502 : 400,
      "connect-result",
      buildResultView(context, failureView(COMPLETE_MESSAGES[result.failure], result, result.site)),
    );
  });
}

function statusOf(failure: StartFailure): number {
  if (failure === "too_many_requests") return 503;
  if (failure === "unreachable") return 502;
  return 422;
}

function failureView(
  message: FailureMessage,
  result: Extract<CompleteResult, { ok: false }> | null,
  site: string | null,
): ResultView {
  return {
    success: false,
    title: message.title,
    message: message.message,
    nextStep: message.hint,
    host: site ? new URL(site).host : null,
    status: null,
    errorCode: result?.oauthError ?? null,
    retryUrl: retryUrl(site),
  };
}
