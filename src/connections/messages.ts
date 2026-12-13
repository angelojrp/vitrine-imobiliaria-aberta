import type { ConnectionStatus } from "../db/schema.js";
import type { CompleteFailure, StartFailure } from "./flow.js";

/**
 * Mensagens ao corretor: o motivo e o que fazer (ADR-008, regra das mensagens). Texto
 * simples; os templates escapam tudo.
 */

export interface FailureMessage {
  title: string;
  message: string;
  hint: string | null;
}

const UNREACHABLE: FailureMessage = {
  title: "Não foi possível acessar o site",
  message: "Não foi possível acessar o site com segurança.",
  hint: "Confira o endereço: use o endereço exato do site, com https e sem redirecionamento (com ou sem www). Se estiver certo, tente de novo em alguns minutos.",
};

const INVALID_DATA: FailureMessage = {
  title: "Dados de conexão inválidos",
  message: "O site respondeu com dados de conexão inválidos.",
  hint: "Confira se o endereço é o do seu site. Se for, peça ao responsável pelo site para conferir a instalação.",
};

export const START_MESSAGES: Record<StartFailure | "unavailable", FailureMessage> = {
  unavailable: {
    title: "Conexão indisponível",
    message: "A conexão de sites está indisponível nesta vitrine no momento.",
    hint: "Fale com quem opera a vitrine.",
  },
  site_empty: {
    title: "Informe o endereço",
    message: "Informe o endereço do seu site.",
    hint: "Exemplo: https://imobiliaria.example.com",
  },
  site_invalid: {
    title: "Endereço inválido",
    message: "O endereço informado não é válido.",
    hint: "Use o endereço do seu site, como https://imobiliaria.example.com.",
  },
  site_not_https: {
    title: "Endereço sem https",
    message: "O endereço do site precisa usar https.",
    hint: "Use https:// no começo do endereço. Sites sem https não se conectam à vitrine.",
  },
  terms_required: {
    title: "Aceite o termo de adesão",
    message: "Para conectar o site, leia e aceite o termo de adesão.",
    hint: null,
  },
  terms_outdated: {
    title: "O termo de adesão mudou",
    message: "O termo de adesão mudou desde que você abriu esta página.",
    hint: "Leia a versão atual e aceite de novo.",
  },
  too_many_requests: {
    title: "Muitos pedidos em andamento",
    message: "Há muitos pedidos de conexão em andamento nesta vitrine.",
    hint: "Tente de novo em alguns minutos.",
  },
  no_metadata: {
    title: "Site sem conexão a marketplaces",
    message:
      "Este site não usa a Imobiliária Aberta, ou usa uma versão antiga, que ainda não conecta a marketplaces. Peça ao responsável pelo site para atualizar para a versão 0.11.0 ou mais nova.",
    hint: null,
  },
  outdated_feed: {
    title: "Site desatualizado",
    message:
      "Este site usa uma versão da Imobiliária Aberta anterior à 0.10.0, com um formato de ofertas que a vitrine não lê. Peça ao responsável pelo site para atualizar para a versão 0.11.0 ou mais nova e conecte de novo.",
    hint: null,
  },
  incompatible_protocol: {
    title: "Versão incompatível",
    message: "A versão do protocolo deste site não é compatível com a vitrine.",
    hint: "Peça ao responsável pelo site para conferir a versão da Imobiliária Aberta.",
  },
  invalid_metadata: INVALID_DATA,
  unreachable: UNREACHABLE,
};

export const COMPLETE_MESSAGES: Record<CompleteFailure, FailureMessage> = {
  request_missing: {
    title: "Pedido de conexão não encontrado",
    message: "O pedido de conexão venceu (ele vale 10 minutos) ou já foi usado.",
    hint: "Comece de novo pelo formulário de conexão.",
  },
  state_mismatch: {
    title: "Retorno não confirmado",
    message: "Não foi possível confirmar que este retorno é do seu pedido de conexão.",
    hint: "Comece de novo pelo formulário de conexão, no mesmo navegador.",
  },
  issuer_mismatch: INVALID_DATA,
  access_denied: {
    title: "Conexão recusada no seu site",
    message: "A conexão foi recusada no painel do seu site. Nada mudou na vitrine.",
    hint: "Se foi engano, comece de novo e autorize a conexão.",
  },
  temporarily_unavailable: {
    title: "Autorizações pendentes",
    message: "Seu site já tem autorizações pendentes para esta vitrine.",
    hint: "Espere alguns minutos e tente de novo.",
  },
  authorization_error: {
    title: "Autorização não concluída",
    message: "O seu site não concluiu a autorização.",
    hint: "Tente de novo. Se o erro continuar, fale com o responsável pelo site.",
  },
  invalid_callback: {
    title: "Retorno incompleto",
    message: "O retorno do seu site veio incompleto.",
    hint: "Comece de novo pelo formulário de conexão.",
  },
  invalid_grant: {
    title: "Código vencido",
    message: "O código de autorização venceu ou já foi usado.",
    hint: "Comece de novo: o código vale só 1 minuto depois da autorização.",
  },
  token_rejected: {
    title: "Troca do código recusada",
    message: "O seu site recusou a troca do código de autorização.",
    hint: "Tente de novo. Se o erro continuar, fale com o responsável pelo site.",
  },
  invalid_token_response: INVALID_DATA,
  unreachable: UNREACHABLE,
};

export interface SuccessMessage {
  title: string;
  message: string;
  nextStep: string;
}

export function successMessage(
  host: string,
  status: ConnectionStatus,
  reconnected: boolean,
): SuccessMessage {
  const title = reconnected ? "Conexão renovada" : "Site conectado";
  const message = reconnected
    ? `A conexão com ${host} foi renovada, e a chave de acesso ao feed foi trocada.`
    : `O site ${host} foi conectado à vitrine.`;
  const nextStep =
    status === "approved"
      ? "As ofertas do seu site aparecem na vitrine depois da primeira leitura, que começa em instantes, e da cópia das fotos."
      : status === "suspended"
        ? "A exibição das ofertas continua suspensa pelo operador da vitrine. Acompanhe o status no painel do seu site."
        : "O operador da vitrine vai analisar a conexão antes de as ofertas aparecerem. A vitrine já lê as ofertas do seu site para a análise. Acompanhe o status no painel do seu site.";
  return { title, message, nextStep };
}
