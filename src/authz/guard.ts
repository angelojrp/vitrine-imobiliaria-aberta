import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { LoadedSession } from "../auth/sessions.js";
import { PANEL_CSP } from "../security/headers.js";
import { hasPermission, isPermission, type Permission } from "./permissions.js";

/**
 * Autorização do painel (ADR-002, itens 3 e 7). Toda rota sob /painel declara o
 * acesso em `config`:
 *
 * - `permission: "<permissão>"`: exige sessão e a permissão no papel da conta;
 * - `authenticated: true`: exige só a sessão (início do painel e sair);
 * - `public: true`: sem sessão (entrar, código e ativar), com CSRF próprio da rota.
 *
 * Um hook na raiz da aplicação confere a declaração antes do handler e **nega por
 * padrão** a rota do painel que não declarar nada, onde quer que ela seja registrada.
 * Todo envio que não é GET confere o Origin contra PUBLIC_URL; nas rotas com sessão,
 * também o token de CSRF do formulário.
 */

declare module "fastify" {
  interface FastifyContextConfig {
    permission?: Permission;
    authenticated?: boolean;
    public?: boolean;
  }
  interface FastifyRequest {
    /** Sessão ativa do painel, preenchida pelo hook nas rotas com sessão. */
    panelSession: LoadedSession | null;
  }
}

export const PANEL_PREFIX = "/painel";
export const LOGIN_PATH = "/painel/entrar";

export function isPanelPath(url: string): boolean {
  return url === PANEL_PREFIX || url.startsWith(`${PANEL_PREFIX}/`);
}

export type RouteAccess =
  | { kind: "public" }
  | { kind: "authenticated" }
  | { kind: "permission"; permission: Permission }
  | { kind: "undeclared" }
  | { kind: "invalid" };

/** Lê a declaração de acesso de uma rota. Mais de uma declaração é inválida. */
export function routeAccess(config: unknown): RouteAccess {
  const c = (config ?? {}) as { permission?: unknown; authenticated?: unknown; public?: unknown };
  const declared = [
    c.permission !== undefined,
    c.authenticated !== undefined,
    c.public !== undefined,
  ];
  const count = declared.filter(Boolean).length;
  if (count === 0) return { kind: "undeclared" };
  if (count > 1) return { kind: "invalid" };
  if (c.public !== undefined) return c.public === true ? { kind: "public" } : { kind: "invalid" };
  if (c.authenticated !== undefined) {
    return c.authenticated === true ? { kind: "authenticated" } : { kind: "invalid" };
  }
  return isPermission(c.permission)
    ? { kind: "permission", permission: c.permission }
    : { kind: "invalid" };
}

export interface PanelGuardOptions {
  publicUrl: string;
  /** Sessão ativa a partir do cookie da requisição; null sem sessão válida. */
  loadSession: (request: FastifyRequest) => Promise<LoadedSession | null>;
  /** Confere o token de CSRF do formulário contra a sessão. */
  verifyCsrf: (session: LoadedSession, token: unknown) => boolean;
  /** Página de acesso negado (403). */
  forbidden: (request: FastifyRequest, reply: FastifyReply, reason: string) => Promise<unknown>;
}

const SAFE_METHODS = new Set(["GET", "HEAD"]);

export interface PanelRouteInfo {
  method: string;
  url: string;
  config: unknown;
}

const ROUTE_TABLES = new WeakMap<FastifyInstance, PanelRouteInfo[]>();

/**
 * Rotas do painel registradas na aplicação, com a configuração de cada uma. O teste
 * que percorre as rotas usa esta lista e falha se alguma não declarar acesso.
 */
export function panelRouteTable(app: FastifyInstance): readonly PanelRouteInfo[] {
  return ROUTE_TABLES.get(app) ?? [];
}

function formField(body: unknown, name: string): unknown {
  if (!body || typeof body !== "object") return undefined;
  return (body as Record<string, unknown>)[name];
}

/** Registra o hook na raiz: vale para toda rota sob /painel, de qualquer plugin. */
export function registerPanelGuard(app: FastifyInstance, options: PanelGuardOptions): void {
  app.decorateRequest("panelSession", null);

  const table: PanelRouteInfo[] = [];
  ROUTE_TABLES.set(app, table);
  app.addHook("onRoute", (route) => {
    if (!isPanelPath(route.url)) return;
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) {
      table.push({ method: String(method), url: route.url, config: route.config });
      if (routeAccess(route.config).kind === "undeclared") {
        app.log.error({ route: route.url, method }, "rota do painel sem declaração de acesso");
      }
    }
  });

  app.addHook("onRequest", async (request, reply) => {
    const url = request.routeOptions.url;
    if (url === undefined || !isPanelPath(url)) return;
    reply.header("Content-Security-Policy", PANEL_CSP);
    reply.header("Cache-Control", "no-store");
    reply.header("X-Frame-Options", "DENY");

    const access = routeAccess(request.routeOptions.config);
    if (access.kind === "undeclared" || access.kind === "invalid") {
      request.log.error({ route: url }, "rota do painel sem declaração de acesso válida");
      return options.forbidden(request, reply, "route");
    }
    if (!SAFE_METHODS.has(request.method) && request.headers.origin !== options.publicUrl) {
      return options.forbidden(request, reply, "origin");
    }
    if (access.kind === "public") return;

    const session = await options.loadSession(request);
    if (!session) return reply.code(303).header("Location", LOGIN_PATH).send();
    request.panelSession = session;
    if (access.kind === "permission" && !hasPermission(session.account.role, access.permission)) {
      return options.forbidden(request, reply, "permission");
    }
  });

  // CSRF depois da leitura do corpo, só nas rotas com sessão: as públicas conferem o
  // próprio vínculo (cookie da entrada, sessão pendente ou link de ativação).
  app.addHook("preValidation", async (request, reply) => {
    const url = request.routeOptions.url;
    if (url === undefined || !isPanelPath(url) || SAFE_METHODS.has(request.method)) return;
    const session = request.panelSession;
    if (!session) return;
    if (!options.verifyCsrf(session, formField(request.body, "_csrf"))) {
      return options.forbidden(request, reply, "csrf");
    }
  });
}
