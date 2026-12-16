import { buildPageView, type PageContext, type PageView } from "./page.js";

/**
 * Modelos de visão das páginas de conexão dos sites (API do tema 1.1, ADR-006 e
 * ADR-008): o formulário de /conectar, a página de passagem para a instalação e o
 * resultado do retorno. Nenhum deles leva state, code, chave ou connection_token.
 */

export interface MessageView {
  title: string;
  message: string;
  hint: string | null;
}

export interface TermsView {
  url: string;
  version: string;
}

/** connect.liquid: formulário de /conectar. */
export interface ConnectView {
  /** false quando a vitrine não oferece conexão (sem política ou termo configurados). */
  available: boolean;
  /** Nome da vitrine como marketplace (client_name). */
  marketplaceName: string;
  formAction: string;
  /** Endereço do site já preenchido (digitado ou vindo de ?site=), ou null. */
  site: string | null;
  /** Host a confirmar quando o endereço veio da instalação (?site=), ou null. */
  confirmHost: string | null;
  terms: TermsView | null;
  /** (1.9) Busca por agentes de IA ligada: o formulário avisa quem vai conectar. */
  agentSearch: boolean;
  error: MessageView | null;
}

/** connect-redirect.liquid: página de passagem para a autorização na instalação. */
export interface RedirectView {
  /** Endereço de autorização na instalação (também no cabeçalho Refresh). */
  url: string;
  host: string;
}

/** connect-result.liquid: resultado do retorno da instalação. */
export interface ResultView {
  success: boolean;
  title: string;
  message: string;
  /** O que o corretor faz agora (sucesso) ou como resolver (falha). */
  nextStep: string | null;
  host: string | null;
  /** pending, approved ou suspended (sucesso); null na falha. */
  status: string | null;
  /** Código OAuth informado pela instalação, quando houver. */
  errorCode: string | null;
  /** /conectar, com o endereço do site quando conhecido. */
  retryUrl: string;
}

export function buildConnectView(
  context: PageContext,
  connect: ConnectView,
): { page: PageView; connect: ConnectView } {
  return {
    page: buildPageView(
      context,
      "Conectar seu site",
      "Conecte o seu site Imobiliária Aberta para publicar as suas ofertas nesta vitrine regional.",
    ),
    connect,
  };
}

export function buildRedirectView(
  context: PageContext,
  redirect: RedirectView,
): { page: PageView; redirect: RedirectView } {
  return {
    page: buildPageView(context, "Indo para o seu site", "Redirecionando para o seu site.", {
      noindex: true,
      noCanonical: true,
    }),
    redirect,
  };
}

export function buildResultView(
  context: PageContext,
  result: ResultView,
): { page: PageView; result: ResultView } {
  return {
    page: buildPageView(context, result.title, result.message, {
      noindex: true,
      noCanonical: true,
    }),
    result,
  };
}
