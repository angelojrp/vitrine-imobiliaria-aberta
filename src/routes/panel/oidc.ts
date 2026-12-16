import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { type Activation, findActivation } from "../../auth/accounts.js";
import { type OidcAuthorization, type OidcClient, OidcError } from "../../auth/oidc-client.js";
import {
  completeOidcLogin,
  confirmTotpSetup,
  recordOidcFailure,
  totpSetupSecret,
} from "../../auth/oidc-login.js";
import { OIDC_TRANSACTION_MS, OidcTransactions } from "../../auth/oidc-transaction.js";
import { type LoadedSession, loadSession, STAGE_LIFETIME_MS } from "../../auth/sessions.js";
import { LOGIN_PATH } from "../../authz/guard.js";
import type { SessionStage } from "../../db/schema.js";
import { buildLayout } from "../../views/panel.js";
import {
  ATTEMPT_RATE_LIMIT,
  activationHeaders,
  activationPath,
  CODE_PATH,
  codeRoute,
  EXPIRED_ERROR,
  type RenderLogin,
  renderCode,
  renderInvalidLink,
  renderTotpSetup,
  setSession,
} from "./auth.js";
import { bodyField, clientIp, cookieOptions, type PanelContext, renderPanel } from "./context.js";

/**
 * Entrada pelo provedor de identidade (ADR-007), só com AUTH_MODE=oidc, quando as rotas de
 * senha não existem. As rotas públicas têm o mesmo limite por IP da entrada local. O
 * visitante vê uma mensagem genérica; o motivo vai para o log, sem token nem segredo, e
 * para a auditoria.
 */

const START_PATH = "/painel/oidc/iniciar";
export const OIDC_CALLBACK_PATH = "/painel/oidc/retorno";
const SETUP_PATH = "/painel/entrar/cadastrar-codigo";

const LOGIN_ERROR = "Não foi possível entrar. Tente de novo ou fale com um administrador.";
const LINK_ERROR =
  "Não foi possível vincular a conta. Abra o link de ativação de novo ou fale com um administrador.";
const UNAVAILABLE_ERROR =
  "O provedor de identidade não respondeu. Tente de novo em alguns minutos.";
const CODE_ERROR = "O código não confere. Confira o relógio do celular e use o código atual.";

/** Para onde a página de passagem leva, conforme a etapa em que a sessão nasceu. */
const NEXT_PATH: Readonly<Record<SessionStage, string>> = {
  active: "/painel",
  totp: CODE_PATH,
  totp_setup: SETUP_PATH,
};

/** "Entrar com Google" vira "Vincular com Google"; outro texto fica como está. */
export function linkLabel(label: string): string {
  const match = /^entrar com (.+)$/i.exec(label);
  return match ? `Vincular com ${match[1]}` : `Vincular a conta: ${label}`;
}

export async function oidcRoutes(
  app: FastifyInstance,
  { ctx, client }: { ctx: PanelContext; client: OidcClient },
) {
  const { cookies } = ctx;
  const { config } = client;
  const transactions = new OidcTransactions(ctx.keyring);
  // Lax, e não Strict: a volta do provedor é uma navegação que começa em outro site.
  const transactionCookie = { ...cookieOptions(cookies), sameSite: "lax" as const };
  const limited = { config: { public: true, rateLimit: ATTEMPT_RATE_LIMIT } };

  const renderLogin: RenderLogin = (_request, reply, status, form) =>
    renderPanel(ctx, reply, status, "login-oidc", {
      shell: buildLayout(ctx.chrome, "Entrar", LOGIN_PATH, null, null),
      form: { startUrl: START_PATH, label: config.label, error: form.error },
    });

  /**
   * Página que navega para `url`, em vez de um 302: no retorno, o navegador não mandaria o
   * cookie SameSite=Strict numa cadeia que começou no provedor; na ativação, o form-action
   * da CSP barraria o redirecionamento do formulário para outro site.
   */
  const renderPassage = (reply: FastifyReply, title: string, url: string) => {
    reply.header("Refresh", `0; url=${url}`);
    return renderPanel(ctx, reply, 200, "passage", {
      shell: buildLayout(ctx.chrome, title, LOGIN_PATH, null, null),
      passage: { url },
    });
  };

  /** Monta a ida ao provedor e guarda o que o retorno vai conferir; null se ele não responde. */
  const start = async (
    request: FastifyRequest,
    reply: FastifyReply,
    activation: string | null,
  ): Promise<string | null> => {
    let authorization: OidcAuthorization;
    try {
      authorization = await client.start();
    } catch (err) {
      if (!(err instanceof OidcError)) throw err;
      request.log.warn({ reason: err.reason, detail: err.detail }, "provedor OIDC indisponível");
      return null;
    }
    const { url, ...expected } = authorization;
    reply.setCookie(cookies.oidc, transactions.seal({ ...expected, activation }, ctx.now()), {
      ...transactionCookie,
      maxAge: OIDC_TRANSACTION_MS / 1000,
    });
    return url;
  };

  app.get(LOGIN_PATH, { config: { public: true } }, async (request, reply) => {
    const active = await loadSession(ctx.db, request.cookies[cookies.session], "active", ctx.now());
    if (active) return reply.code(303).header("Location", "/painel").send();
    return renderLogin(request, reply, 200, { error: null });
  });

  app.get(START_PATH, limited, async (request, reply) => {
    const url = await start(request, reply, null);
    if (!url) return renderLogin(request, reply, 503, { error: UNAVAILABLE_ERROR });
    return reply.code(302).header("Location", url).send();
  });

  app.get(OIDC_CALLBACK_PATH, limited, async (request, reply) => {
    // O endereço desta página traz o código do provedor.
    reply.header("Referrer-Policy", "no-referrer");
    const now = ctx.now();
    const ip = clientIp(request);
    const transaction = transactions.open(request.cookies[cookies.oidc], now);
    // Uso único: o cookie sai em qualquer resultado.
    reply.clearCookie(cookies.oidc, transactionCookie);
    if (!transaction) {
      request.log.info({ reason: "no_transaction" }, "entrada por OIDC recusada");
      return renderLogin(request, reply, 400, { error: EXPIRED_ERROR });
    }
    const failure = transaction.activation ? LINK_ERROR : LOGIN_ERROR;

    const query = new URL(request.url, ctx.publicUrl).searchParams;
    const identity = await client.finish(query, transaction).catch((err: unknown) => {
      if (err instanceof OidcError) return err;
      throw err;
    });
    if (identity instanceof OidcError) {
      const { reason, detail } = identity;
      request.log.warn({ reason, detail }, "entrada por OIDC recusada");
      if (reason === "unavailable") {
        return renderLogin(request, reply, 503, { error: UNAVAILABLE_ERROR });
      }
      await recordOidcFailure(ctx.db, reason, ip, now);
      return renderLogin(request, reply, 400, { error: failure });
    }

    const result = await completeOidcLogin(
      ctx.db,
      ctx.keyring,
      config,
      { identity, activation: transaction.activation, ip },
      now,
    );
    if (!result.ok) {
      request.log.info({ reason: result.reason }, "entrada por OIDC recusada");
      if (result.reason === "invalid_link") return renderInvalidLink(ctx, reply);
      return renderLogin(request, reply, 400, { error: failure });
    }
    reply.setCookie(
      cookies.session,
      result.sessionToken,
      cookieOptions(cookies, STAGE_LIFETIME_MS[result.stage] / 1000),
    );
    return renderPassage(reply, "Entrando no painel", NEXT_PATH[result.stage]);
  });

  // ── Código da vitrine (OIDC_MFA=totp) ─────────────────────────────────────

  if (config.mfa === "totp") {
    const pendingSession = (request: FastifyRequest, stage: SessionStage) =>
      loadSession(ctx.db, request.cookies[cookies.session], stage, ctx.now());

    app.get(CODE_PATH, { config: { public: true } }, async (request, reply) => {
      const pending = await pendingSession(request, "totp");
      if (!pending) return renderLogin(request, reply, 400, { error: EXPIRED_ERROR });
      return renderCode(ctx, reply, 200, pending.tokenHash, null);
    });
    codeRoute(app, ctx, renderLogin);

    const renderSetup = async (
      request: FastifyRequest,
      reply: FastifyReply,
      status: number,
      pending: LoadedSession,
      error: string | null,
    ) => {
      const secret = await totpSetupSecret(ctx.db, ctx.keyring, pending);
      if (!secret) return renderLogin(request, reply, 400, { error: EXPIRED_ERROR });
      return renderTotpSetup(ctx, reply, status, {
        username: pending.account.username,
        secret,
        action: SETUP_PATH,
        submitLabel: "Cadastrar e entrar",
        binding: `session:${pending.tokenHash}`,
        error,
      });
    };

    app.get(SETUP_PATH, { config: { public: true } }, async (request, reply) => {
      const pending = await pendingSession(request, "totp_setup");
      if (!pending) return renderLogin(request, reply, 400, { error: EXPIRED_ERROR });
      return renderSetup(request, reply, 200, pending, null);
    });

    app.post(SETUP_PATH, limited, async (request, reply) => {
      const pending = await pendingSession(request, "totp_setup");
      if (!pending) return renderLogin(request, reply, 400, { error: EXPIRED_ERROR });
      if (!ctx.csrf.verify(`session:${pending.tokenHash}`, bodyField(request.body, "_csrf"))) {
        return renderLogin(request, reply, 403, { error: EXPIRED_ERROR });
      }
      const result = await confirmTotpSetup(
        ctx.db,
        ctx.keyring,
        { pending, code: bodyField(request.body, "code") ?? "", ip: clientIp(request) },
        ctx.now(),
      );
      if (!result.ok) {
        return result.reason === "wrong_code"
          ? renderSetup(request, reply, 400, pending, CODE_ERROR)
          : renderLogin(request, reply, 400, { error: EXPIRED_ERROR });
      }
      setSession(ctx, reply, result.sessionToken);
      return reply.code(303).header("Location", "/painel").send();
    });
  }

  // ── Ativação: vincula a conta à pessoa no provedor ─────────────────────────

  // Com OIDC_ROLE_CLAIM a conta nasce na entrada, e não há link de ativação.
  if (config.roles) return;

  const renderActivation = (
    reply: FastifyReply,
    status: number,
    token: string,
    activation: Activation,
    error: string | null,
  ) =>
    renderPanel(ctx, reply, status, "activate-oidc", {
      shell: buildLayout(ctx.chrome, "Ativar a conta", LOGIN_PATH, null, null),
      account: { username: activation.username, displayName: activation.displayName },
      form: {
        action: activationPath(token),
        label: linkLabel(config.label),
        error,
        csrf: ctx.csrf.token(`activation:${activation.tokenHash}`),
      },
    });

  app.get<{ Params: { token: string } }>(
    "/painel/ativar/:token",
    limited,
    async (request, reply) => {
      activationHeaders(reply);
      const { token } = request.params;
      const activation = await findActivation(ctx.db, token, ctx.now());
      if (!activation) return renderInvalidLink(ctx, reply);
      return renderActivation(reply, 200, token, activation, null);
    },
  );

  app.post<{ Params: { token: string } }>(
    "/painel/ativar/:token",
    limited,
    async (request, reply) => {
      activationHeaders(reply);
      const { token } = request.params;
      const activation = await findActivation(ctx.db, token, ctx.now());
      if (!activation) return renderInvalidLink(ctx, reply);
      const { tokenHash } = activation;
      if (!ctx.csrf.verify(`activation:${tokenHash}`, bodyField(request.body, "_csrf"))) {
        return renderActivation(reply, 403, token, activation, "A página expirou. Tente de novo.");
      }
      const url = await start(request, reply, tokenHash);
      if (!url) return renderActivation(reply, 503, token, activation, UNAVAILABLE_ERROR);
      return renderPassage(reply, "Indo para o provedor de identidade", url);
    },
  );
}
