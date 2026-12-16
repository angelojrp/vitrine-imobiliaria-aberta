import type { FastifyReply, FastifyRequest } from "fastify";
import type { Liquid } from "liquidjs";
import { type AccessMode, accessMode } from "../../auth/accounts.js";
import type { OidcClient } from "../../auth/oidc-client.js";
import type { LoadedSession } from "../../auth/sessions.js";
import type { ConnectionApproval, PhotosConfig } from "../../config.js";
import type { Keyring } from "../../crypto/keyring.js";
import type { Db } from "../../db/client.js";
import type { Csrf } from "../../security/csrf.js";
import type { RevocationDependencies } from "../../sites/revocation.js";
import type { CurrentTerms } from "../../terms/store.js";
import type { ThemeLegal } from "../../theme/identity.js";
import { buildLayout, type PanelChrome } from "../../views/panel.js";

/** Dependências compartilhadas pelas rotas do painel. */
export interface PanelContext {
  db: Db;
  keyring: Keyring;
  csrf: Csrf;
  engine: Liquid;
  publicUrl: string;
  chrome: PanelChrome;
  cookies: PanelCookies;
  /** Entrada pelo provedor de identidade (ADR-007); null com AUTH_MODE=local. */
  oidc: OidcClient | null;
  /** Avisos do tema mostrados no início do painel (ADR-006). */
  themeWarnings: string[];
  now: () => Date;
  /** CONNECTION_APPROVAL (aviso na lista de sites). */
  approval: ConnectionApproval;
  /** ADAPTER_ORIGINS (ADR-017); vazia, nenhum adaptador pode ser cadastrado. */
  adapterOrigins: readonly string[];
  /** SITE_STALE_AFTER: sem sucesso há mais que isso, as ofertas do site não aparecem. */
  siteStaleAfterMs: number;
  /** AVAILABILITY_MAX_AGE: a regra de visibilidade do contador "ofertas na vitrine". */
  availabilityMaxAgeMs: number;
  /** Pasta e limite das fotos, para o aviso de espaço (ADR-011); null o desliga. */
  photos: Pick<PhotosConfig, "dir" | "maxBytes"> | null;
  /** Busca por agentes ligada e disponível: as telas de sites dizem quem está nela. */
  agentSearch: () => boolean;
  /** Revogação na instalação ao recusar ou encerrar; null deixa para o worker. */
  revocation: RevocationDependencies | null;
  /** Termo de adesão em vigor (ADR-012), o mesmo que as páginas públicas usam. */
  terms: CurrentTerms;
  /** O que o tema traz: o termo que vale sem publicação no painel e a política. */
  themeLegal: ThemeLegal;
}

/** Como as contas entram nesta instalação. */
export function panelAccess(ctx: Pick<PanelContext, "oidc">): AccessMode {
  return accessMode(ctx.oidc?.config ?? null);
}

export interface PanelCookies {
  /** Sessão (etapa totp ou ativa). */
  session: string;
  /** Vínculo do CSRF da tela de entrada, antes de haver sessão. */
  login: string;
  /** O que o retorno do provedor confere (state, nonce e PKCE), no modo oidc. */
  oidc: string;
  secure: boolean;
}

export function panelCookieNames(secure: boolean): PanelCookies {
  const prefix = secure ? "__Host-" : "";
  return {
    session: `${prefix}vitrine-sessao`,
    login: `${prefix}vitrine-entrada`,
    oidc: `${prefix}vitrine-oidc`,
    secure,
  };
}

/** Atributos dos cookies do painel: __Host- exige Secure e Path=/ sem Domain. */
export function cookieOptions(cookies: PanelCookies, maxAgeSeconds?: number) {
  return {
    path: "/",
    httpOnly: true,
    secure: cookies.secure,
    sameSite: "strict" as const,
    ...(maxAgeSeconds !== undefined ? { maxAge: maxAgeSeconds } : {}),
  };
}

const HTML = "text/html; charset=utf-8";

export async function renderPanel(
  ctx: PanelContext,
  reply: FastifyReply,
  status: number,
  template: string,
  data: object,
): Promise<FastifyReply> {
  const html = await ctx.engine.renderFile(template, data);
  return reply.code(status).type(HTML).send(html);
}

/** Layout das telas com sessão, já com o token de CSRF dela. */
export function sessionLayout(
  ctx: PanelContext,
  request: FastifyRequest,
  title: string,
  currentPath: string,
) {
  const session = request.panelSession as LoadedSession;
  return buildLayout(
    ctx.chrome,
    title,
    currentPath,
    session,
    ctx.csrf.token(`session:${session.tokenHash}`),
  );
}

export function bodyField(body: unknown, name: string): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const value = (body as Record<string, unknown>)[name];
  return typeof value === "string" ? value : undefined;
}

/** IP de quem agiu, para a auditoria (vem do proxy só com TRUST_PROXY). */
export function clientIp(request: FastifyRequest): string | null {
  return request.ip || null;
}
