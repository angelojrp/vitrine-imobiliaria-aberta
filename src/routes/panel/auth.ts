import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  type Activation,
  activationSecret,
  confirmActivation,
  findActivation,
  setActivationPassword,
} from "../../auth/accounts.js";
import { attemptCode, attemptPassword, logout } from "../../auth/login.js";
import {
  checkPasswordPolicy,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
} from "../../auth/password.js";
import { qrDataUri } from "../../auth/qr.js";
import { loadSession, STAGE_LIFETIME_MS } from "../../auth/sessions.js";
import { formatSecret, otpauthUri } from "../../auth/totp.js";
import { LOGIN_PATH } from "../../authz/guard.js";
import { randomToken, sha256Hex } from "../../crypto/keyring.js";
import { buildLayout } from "../../views/panel.js";
import { bodyField, clientIp, cookieOptions, type PanelContext, renderPanel } from "./context.js";

/**
 * Entrada, código, sair e ativação (ADR-002, itens 1, 2, 4, 5 e 7). As rotas públicas
 * têm limite por IP e conferem o próprio vínculo de CSRF: o cookie da tela de entrada,
 * a sessão pendente ou o link de ativação. A mensagem de erro da entrada é uma só.
 *
 * `localAuthRoutes` só existe com AUTH_MODE=local; o código e o sair valem também no modo
 * oidc (./oidc.ts).
 */

/** 10 tentativas a cada 15 minutos por IP (ADR-002, item 5). */
export const ATTEMPT_RATE_LIMIT = { max: 10, timeWindow: 15 * 60 * 1000 };

const LOGIN_ERROR =
  "Não foi possível entrar. Confira o usuário, a senha e o código e tente de novo.";
const CODE_ERROR = "Não foi possível entrar. Confira o código e tente de novo.";
export const EXPIRED_ERROR = "A página expirou. Entre de novo.";
export const CODE_PATH = "/painel/entrar/codigo";

const LOGIN_COOKIE_FORMAT = /^[A-Za-z0-9_-]{43}$/;

export const activationPath = (token: string) => `/painel/ativar/${token}`;

/** O link de ativação não vai para outro site nem fica em cache. */
export const activationHeaders = (reply: FastifyReply) =>
  reply.header("Referrer-Policy", "same-origin");

export const renderInvalidLink = (ctx: PanelContext, reply: FastifyReply) =>
  renderPanel(ctx, reply, 404, "activation-invalid", {
    shell: buildLayout(ctx.chrome, "Link inválido", LOGIN_PATH, null, null),
  });

/** Cadastro do TOTP: na ativação (modo local) ou na primeira entrada (modo oidc). */
export const renderTotpSetup = (
  ctx: PanelContext,
  reply: FastifyReply,
  status: number,
  setup: {
    username: string;
    secret: string;
    action: string;
    submitLabel: string;
    /** Vínculo do token de CSRF do formulário. */
    binding: string;
    error: string | null;
  },
) =>
  renderPanel(ctx, reply, status, "activate-code", {
    shell: buildLayout(ctx.chrome, "Cadastrar o código", LOGIN_PATH, null, null),
    account: { username: setup.username },
    totp: {
      qrDataUri: qrDataUri(otpauthUri(ctx.chrome.siteName, setup.username, setup.secret)),
      secret: formatSecret(setup.secret),
    },
    form: {
      action: setup.action,
      submitLabel: setup.submitLabel,
      error: setup.error,
      csrf: ctx.csrf.token(setup.binding),
    },
  });

export const renderCode = (
  ctx: PanelContext,
  reply: FastifyReply,
  status: number,
  pendingHash: string,
  error: string | null,
) =>
  renderPanel(ctx, reply, status, "login-code", {
    shell: buildLayout(ctx.chrome, "Código de verificação", LOGIN_PATH, null, null),
    form: { action: CODE_PATH, error, csrf: ctx.csrf.token(`session:${pendingHash}`) },
  });

/** Abre o painel: grava o cookie da sessão plena. */
export function setSession(ctx: PanelContext, reply: FastifyReply, token: string): void {
  reply.setCookie(
    ctx.cookies.session,
    token,
    cookieOptions(ctx.cookies, STAGE_LIFETIME_MS.active / 1000),
  );
}

/** Tela de entrada do modo em uso, para recomeçar com uma mensagem. */
export type RenderLogin = (
  request: FastifyRequest,
  reply: FastifyReply,
  status: number,
  form: { error: string | null },
) => Promise<FastifyReply>;

/** POST do código: a segunda etapa depois da senha ou, no modo oidc, do provedor. */
export function codeRoute(app: FastifyInstance, ctx: PanelContext, renderLogin: RenderLogin) {
  const { cookies } = ctx;
  app.post(
    CODE_PATH,
    { config: { public: true, rateLimit: ATTEMPT_RATE_LIMIT } },
    async (request, reply) => {
      const now = ctx.now();
      const pending = await loadSession(ctx.db, request.cookies[cookies.session], "totp", now);
      if (!pending) return renderLogin(request, reply, 400, { error: EXPIRED_ERROR });
      if (!ctx.csrf.verify(`session:${pending.tokenHash}`, bodyField(request.body, "_csrf"))) {
        return renderLogin(request, reply, 403, { error: EXPIRED_ERROR });
      }
      const oidc = ctx.oidc !== null;
      const result = await attemptCode(
        ctx.db,
        ctx.keyring,
        { pending, code: bodyField(request.body, "code"), ip: clientIp(request), oidc },
        now,
      );
      if (!result.ok) {
        return renderCode(ctx, reply, 400, pending.tokenHash, oidc ? CODE_ERROR : LOGIN_ERROR);
      }
      setSession(ctx, reply, result.sessionToken);
      reply.clearCookie(cookies.login, cookieOptions(cookies));
      return reply.code(303).header("Location", "/painel").send();
    },
  );
}

/** Sair encerra só a sessão da vitrine, também no modo oidc (ADR-007, item 4). */
export async function logoutRoutes(app: FastifyInstance, ctx: PanelContext) {
  app.post("/painel/sair", { config: { authenticated: true } }, async (request, reply) => {
    const session = request.panelSession;
    if (session) await logout(ctx.db, session, clientIp(request), ctx.now());
    reply.clearCookie(ctx.cookies.session, cookieOptions(ctx.cookies));
    return reply.code(303).header("Location", LOGIN_PATH).send();
  });
}

export async function localAuthRoutes(app: FastifyInstance, ctx: PanelContext) {
  const { cookies } = ctx;

  /** Cookie que dá o vínculo do CSRF à tela de entrada; reaproveita o que já existe. */
  const loginBinding = (request: FastifyRequest, reply: FastifyReply): string => {
    let value = request.cookies[cookies.login];
    if (!value || !LOGIN_COOKIE_FORMAT.test(value)) {
      value = randomToken(32);
      reply.setCookie(cookies.login, value, cookieOptions(cookies, 15 * 60));
    }
    return `login:${sha256Hex(value)}`;
  };

  const renderLogin = (
    request: FastifyRequest,
    reply: FastifyReply,
    status: number,
    form: { username?: string; error?: string | null },
  ) =>
    renderPanel(ctx, reply, status, "login", {
      shell: buildLayout(ctx.chrome, "Entrar", LOGIN_PATH, null, null),
      form: {
        action: LOGIN_PATH,
        username: form.username ?? "",
        error: form.error ?? null,
        csrf: ctx.csrf.token(loginBinding(request, reply)),
      },
    });

  app.get(LOGIN_PATH, { config: { public: true } }, async (request, reply) => {
    const active = await loadSession(ctx.db, request.cookies[cookies.session], "active", ctx.now());
    if (active) return reply.code(303).header("Location", "/painel").send();
    return renderLogin(request, reply, 200, {});
  });

  app.post(
    LOGIN_PATH,
    { config: { public: true, rateLimit: ATTEMPT_RATE_LIMIT } },
    async (request, reply) => {
      const username = bodyField(request.body, "username") ?? "";
      const value = request.cookies[cookies.login];
      const bound = value && LOGIN_COOKIE_FORMAT.test(value) ? `login:${sha256Hex(value)}` : null;
      if (!bound || !ctx.csrf.verify(bound, bodyField(request.body, "_csrf"))) {
        return renderLogin(request, reply, 403, { username, error: EXPIRED_ERROR });
      }
      const result = await attemptPassword(
        ctx.db,
        { username, password: bodyField(request.body, "password"), ip: clientIp(request) },
        ctx.now(),
      );
      if (!result.ok) return renderLogin(request, reply, 400, { username, error: LOGIN_ERROR });
      reply.setCookie(
        cookies.session,
        result.pendingToken,
        cookieOptions(cookies, STAGE_LIFETIME_MS.totp / 1000),
      );
      return renderCode(ctx, reply, 200, sha256Hex(result.pendingToken), null);
    },
  );

  codeRoute(app, ctx, renderLogin);

  // ── Ativação ──────────────────────────────────────────────────────────────

  const renderPassword = (
    reply: FastifyReply,
    status: number,
    token: string,
    activation: Activation,
    error: string | null,
  ) =>
    renderPanel(ctx, reply, status, "activate", {
      shell: buildLayout(ctx.chrome, "Ativar a conta", LOGIN_PATH, null, null),
      account: { username: activation.username, displayName: activation.displayName },
      form: {
        action: activationPath(token),
        error,
        minLength: PASSWORD_MIN_LENGTH,
        maxLength: PASSWORD_MAX_LENGTH,
        csrf: ctx.csrf.token(`activation:${activation.tokenHash}`),
      },
    });

  const renderSetup = (
    reply: FastifyReply,
    status: number,
    token: string,
    activation: Activation,
    secret: string,
    error: string | null,
  ) =>
    renderTotpSetup(ctx, reply, status, {
      username: activation.username,
      secret,
      action: `${activationPath(token)}/codigo`,
      submitLabel: "Ativar a conta",
      binding: `activation:${activation.tokenHash}`,
      error,
    });

  app.get<{ Params: { token: string } }>(
    "/painel/ativar/:token",
    { config: { public: true, rateLimit: ATTEMPT_RATE_LIMIT } },
    async (request, reply) => {
      activationHeaders(reply);
      const activation = await findActivation(ctx.db, request.params.token, ctx.now());
      if (!activation) return renderInvalidLink(ctx, reply);
      return renderPassword(reply, 200, request.params.token, activation, null);
    },
  );

  app.post<{ Params: { token: string } }>(
    "/painel/ativar/:token",
    { config: { public: true, rateLimit: ATTEMPT_RATE_LIMIT } },
    async (request, reply) => {
      activationHeaders(reply);
      const { token } = request.params;
      const now = ctx.now();
      const activation = await findActivation(ctx.db, token, now);
      if (!activation) return renderInvalidLink(ctx, reply);
      if (
        !ctx.csrf.verify(`activation:${activation.tokenHash}`, bodyField(request.body, "_csrf"))
      ) {
        return renderPassword(reply, 403, token, activation, "A página expirou. Tente de novo.");
      }
      const password = bodyField(request.body, "password") ?? "";
      const confirmation = bodyField(request.body, "password_confirmation") ?? "";
      const policy = checkPasswordPolicy(password);
      if (policy) return renderPassword(reply, 400, token, activation, policy);
      if (password !== confirmation) {
        return renderPassword(reply, 400, token, activation, "As duas senhas não são iguais.");
      }
      const secret = await setActivationPassword(ctx.db, ctx.keyring, activation, password, now);
      if (secret === null) return renderInvalidLink(ctx, reply);
      return renderSetup(reply, 200, token, activation, secret, null);
    },
  );

  app.post<{ Params: { token: string } }>(
    "/painel/ativar/:token/codigo",
    { config: { public: true, rateLimit: ATTEMPT_RATE_LIMIT } },
    async (request, reply) => {
      activationHeaders(reply);
      const { token } = request.params;
      const now = ctx.now();
      const activation = await findActivation(ctx.db, token, now);
      if (!activation) return renderInvalidLink(ctx, reply);
      const secret = activationSecret(ctx.keyring, activation);
      if (!secret) return renderPassword(reply, 400, token, activation, "Defina a senha primeiro.");
      if (
        !ctx.csrf.verify(`activation:${activation.tokenHash}`, bodyField(request.body, "_csrf"))
      ) {
        return renderSetup(
          reply,
          403,
          token,
          activation,
          secret,
          "A página expirou. Tente de novo.",
        );
      }
      const ok = await confirmActivation(
        ctx.db,
        ctx.keyring,
        activation,
        bodyField(request.body, "code") ?? "",
        clientIp(request),
        now,
      );
      if (!ok) {
        return renderSetup(
          reply,
          400,
          token,
          activation,
          secret,
          "O código não confere. Confira o relógio do celular e use o código atual.",
        );
      }
      return renderPanel(ctx, reply, 200, "activated", {
        shell: buildLayout(ctx.chrome, "Conta ativada", LOGIN_PATH, null, null),
        loginUrl: LOGIN_PATH,
      });
    },
  );
}
