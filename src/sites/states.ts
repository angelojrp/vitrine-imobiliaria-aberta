import type { ConnectionStatus } from "../db/schema.js";

/**
 * Estados da conexão e o que cada um permite (ADR-008, item 6). A fila de leitura, o
 * read-site e a regra de visibilidade das ofertas (src/offers/visibility.ts) usam estas
 * listas, não comparações soltas.
 */

/** A chave vale e o feed é lido: o operador modera pelo que foi lido. */
export const READABLE_STATUSES: readonly ConnectionStatus[] = ["pending", "approved", "suspended"];

/** Recusada ou encerrada: chave revogada, sem leitura, ofertas retiradas. */
export const CLOSED_STATUSES: readonly ConnectionStatus[] = ["rejected", "ended"];

export function isReadable(status: ConnectionStatus): boolean {
  return READABLE_STATUSES.includes(status);
}

/** Só uma conexão aprovada exibe ofertas (pending e suspended guardam sem exibir). */
export const VISIBLE_STATUSES: readonly ConnectionStatus[] = ["approved"];

export function offersVisible(status: ConnectionStatus): boolean {
  return VISIBLE_STATUSES.includes(status);
}

/** Rótulo do estado no painel. */
export const STATUS_LABELS: Readonly<Record<ConnectionStatus, string>> = {
  pending: "Aguardando aprovação",
  approved: "Aprovada",
  suspended: "Suspensa",
  rejected: "Recusada",
  ended: "Encerrada",
};

/**
 * Texto padrão do endpoint de status quando o operador não escreveu mensagem. É o
 * que a instalação mostra ao dono, como texto simples.
 */
export const DEFAULT_STATUS_MESSAGES: Readonly<Record<ConnectionStatus, string>> = {
  pending: "Conexão recebida. As ofertas aparecem na vitrine depois da aprovação do operador.",
  approved:
    "Conexão aprovada. As ofertas aparecem na vitrine depois da leitura do feed e da cópia das fotos.",
  suspended:
    "A exibição das ofertas está suspensa pelo operador da vitrine. A conexão continua valendo.",
  rejected: "A conexão foi recusada pelo operador da vitrine.",
  ended: "A conexão foi encerrada pela vitrine. Para voltar, conecte o site de novo.",
};

/**
 * Orientação acrescentada ao texto padrão do status quando a busca por agentes está ligada e
 * o site não autorizou (ADR-012, item 1). A mensagem do operador não a recebe: ela vale como
 * foi escrita.
 */
export const AGENT_AUTHORIZATION_HINT =
  "Para as ofertas aparecerem também em agentes de IA, autorize a conexão de novo, em /conectar nesta vitrine. Se este aviso continuar depois disso, atualize a Imobiliária Aberta para a versão 0.12.0 ou superior.";

/** Tamanho máximo da mensagem do operador (especificação v1 e CHECK do banco). */
export const MAX_STATUS_MESSAGE = 500;
