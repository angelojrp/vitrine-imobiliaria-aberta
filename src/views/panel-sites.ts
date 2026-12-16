import { hasPermission } from "../authz/permissions.js";
import type { ConnectionStatus, NoticeResult, NoticeType, Role } from "../db/schema.js";
import { AGENT_OFFER_MAX_AGE_MS } from "../offers/visibility.js";
import { MAX_PHOTO_ATTEMPTS } from "../photos/copy.js";
import type { PhotoFailureCode } from "../photos/download.js";
import { MAX_PHOTO_WIDTH } from "../photos/plan.js";
import type { PhotoWarning, SitePhotoSummary } from "../photos/report.js";
import type { SiteDetail, SiteSummary } from "../sites/moderation.js";
import { MAX_NOTICE_ATTEMPTS, type NoticeEntry } from "../sites/notices.js";
import type { ReadEntry } from "../sites/reads.js";
import { MAX_REVOCATION_ATTEMPTS } from "../sites/revocation.js";
import {
  CLOSED_STATUSES,
  isReadable,
  MAX_STATUS_MESSAGE,
  offersVisible,
  STATUS_LABELS,
  type UnpublishedOffers,
} from "../sites/states.js";
import { formatAge, formatBytes, formatDate, type TimeView, timeView } from "./panel.js";
import { termsVersionUrl } from "./panel-terms.js";

export { formatAge };

/**
 * Modelos de visão das telas de sites do painel (ADR-008). Nunca levam a chave
 * cifrada nem o hash do connection_token; da chave, só o final guardado para exibição.
 */

export const SITES_PATH = "/painel/sites";

/** Cadastro de um adaptador (ADR-017). */
export const ADAPTER_PATH = `${SITES_PATH}/adaptador`;

/** O que volta à tela num formulário recusado. A chave nunca volta. */
export interface AdapterFormFields {
  site?: string | undefined;
  endpoint?: string | undefined;
  authorization?: string | undefined;
}

export interface AdapterFormView {
  action: string;
  backUrl: string;
  /** Alteração de uma conexão existente: o site não muda. */
  editing: boolean;
  site: string;
  endpoint: string;
  authorization: string;
  /** Pode ficar vazia, para manter a guardada. */
  keyOptional: boolean;
  /** ADAPTER_ORIGINS; vazia, o formulário dá lugar à orientação. */
  origins: readonly string[];
  /** Termo em vigor; null se não há, e nada pode ser cadastrado. */
  terms: { version: string; url: string } | null;
  maxAuthorization: number;
}

export function adapterForm(
  fields: AdapterFormFields,
  options: {
    site: { id: string; hasKey: boolean } | null;
    origins: readonly string[];
    terms: { version: string; url: string } | null;
  },
): AdapterFormView {
  const { site } = options;
  return {
    action: site ? `${SITES_PATH}/${site.id}/adaptador` : ADAPTER_PATH,
    backUrl: site ? `${SITES_PATH}/${site.id}` : SITES_PATH,
    editing: site !== null,
    site: fields.site ?? "",
    endpoint: fields.endpoint ?? "",
    authorization: fields.authorization ?? "",
    keyOptional: site?.hasKey ?? false,
    origins: options.origins,
    terms: options.terms,
    maxAuthorization: MAX_STATUS_MESSAGE,
  };
}

/** Ordem das abas da lista: primeiro o que pede decisão. */
export const STATUS_ORDER: readonly ConnectionStatus[] = [
  "pending",
  "approved",
  "suspended",
  "rejected",
  "ended",
];

/** Valor do filtro na URL (português) para o estado. */
export const STATUS_SLUGS: Readonly<Record<ConnectionStatus, string>> = {
  pending: "pendentes",
  approved: "aprovadas",
  suspended: "suspensas",
  rejected: "recusadas",
  ended: "encerradas",
};

export function statusFromSlug(slug: unknown): ConnectionStatus | null {
  if (typeof slug !== "string") return null;
  return STATUS_ORDER.find((status) => STATUS_SLUGS[status] === slug) ?? null;
}

/** Nome do anunciante, se o feed já o trouxe (o advertiser é validado pelo contrato do feed na leitura, #44). */
function advertiserName(advertiser: unknown): string | null {
  if (!advertiser || typeof advertiser !== "object") return null;
  const name = (advertiser as { name?: unknown }).name;
  return typeof name === "string" && name.trim() !== "" ? name.trim().slice(0, 200) : null;
}

/** A partir de 3 falhas seguidas, o site aparece com problema (ADR-001, item 4). */
const FAILING_AFTER = 3;

export interface SiteRowView {
  id: string;
  url: string;
  host: string;
  /** Veio de um adaptador do operador, e não do consentimento no site (ADR-017). */
  adapter: boolean;
  status: ConnectionStatus;
  statusLabel: string;
  statusSince: string | null;
  statusAge: string;
  revocationPending: boolean;
  advertiserName: string | null;
  offerCount: number;
  /** Última leitura com sucesso: relativa na tela, data de Brasília em `title`. */
  lastSuccess: TimeView | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  failing: boolean;
}

export function siteRow(site: SiteSummary, now: Date): SiteRowView {
  return {
    id: site.id,
    url: `${SITES_PATH}/${site.id}`,
    host: new URL(site.baseUrl).host,
    adapter: site.kind === "adapter",
    status: site.status,
    statusLabel: STATUS_LABELS[site.status],
    statusSince: formatDate(site.statusChangedAt),
    statusAge: formatAge(site.statusChangedAt, now),
    revocationPending: site.revocationPending,
    advertiserName: advertiserName(site.advertiser),
    offerCount: site.offerCount,
    lastSuccess: timeView(site.lastSuccessAt, now),
    lastSuccessAt: formatDate(site.lastSuccessAt),
    lastError: site.lastError,
    failing: site.consecutiveFailures >= FAILING_AFTER,
  };
}

export interface StatusTabView {
  label: string;
  url: string;
  count: number;
  current: boolean;
}

export function statusTabs(
  counts: Record<ConnectionStatus, number>,
  current: ConnectionStatus | null,
): StatusTabView[] {
  const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
  return [
    { label: "Todas", url: SITES_PATH, count: total, current: current === null },
    ...STATUS_ORDER.map((status) => ({
      label: STATUS_LABELS[status],
      url: `${SITES_PATH}?estado=${STATUS_SLUGS[status]}`,
      count: counts[status],
      current: current === status,
    })),
  ];
}

export interface SiteActionsView {
  approveUrl: string | null;
  rejectUrl: string | null;
  suspendUrl: string | null;
  reactivateUrl: string | null;
  endUrl: string | null;
  readNowUrl: string | null;
  removeUrl: string | null;
  editAdapterUrl: string | null;
  any: boolean;
}

/** Ações que o papel pode fazer no estado atual. O servidor confere de novo. */
export function siteActions(site: SiteDetail, role: Role): SiteActionsView {
  const base = `${SITES_PATH}/${site.id}`;
  const can = (permission: Parameters<typeof hasPermission>[1], when: boolean, path: string) =>
    when && hasPermission(role, permission) ? `${base}/${path}` : null;
  const actions = {
    approveUrl: can("sites:approve", site.status === "pending", "aprovar"),
    rejectUrl: can("sites:approve", site.status === "pending", "recusar"),
    suspendUrl: can("sites:suspend", site.status === "approved", "suspender"),
    reactivateUrl: can("sites:suspend", site.status === "suspended", "reativar"),
    endUrl: can("sites:end", isReadable(site.status), "encerrar"),
    readNowUrl: can("sites:read_now", isReadable(site.status), "ler-agora"),
    removeUrl: can(
      "sites:delete",
      CLOSED_STATUSES.includes(site.status) && !site.revocationPending,
      "remover",
    ),
    editAdapterUrl: can("sites:adapters", site.kind === "adapter", "adaptador"),
  };
  return { ...actions, any: Object.values(actions).some((url) => url !== null) };
}

export interface SiteDetailView extends SiteRowView {
  origin: string;
  /** Endereço do feed no adaptador; null num site conectado por OAuth. */
  adapterEndpoint: string | null;
  authorizationNote: string | null;
  statusMessage: string | null;
  offersShown: boolean;
  /** As ofertas que a publicação por município esconde (ADR-013); null se não há nenhuma. */
  unpublished: string | null;
  /** Todas as ofertas do site estão escondidas pela publicação por município. */
  allUnpublished: boolean;
  /** Aprovada, mas sem leitura bem-sucedida há mais que SITE_STALE_AFTER: ofertas escondidas. */
  stale: boolean;
  /**
   * Aprovada e com ofertas já gravadas, mas sem nenhuma passada completa ainda: as páginas
   * são gravadas uma a uma, e as ofertas só aparecem depois da última (ADR-009, item 4).
   */
  awaitingFirstRead: boolean;
  keyHint: string | null;
  keyState: "active" | "revocation_pending" | "revoked" | "revocation_failed";
  revocationAttempts: number;
  maxRevocationAttempts: number;
  termsVersion: string;
  termsAcceptedAt: string | null;
  /** Texto da versão aceita; null para a versão que veio do tema, que não fica guardada. */
  termsUrl: string | null;
  connectedAt: string | null;
  reconnectedAt: string | null;
  nextReadAt: string | null;
  readingUntil: string | null;
  lastReadAt: string | null;
  lastResult: string | null;
  maxMessageLength: number;
}

/** A espera depois de uma falha (`retry_at`) adia também a passada já vencida. */
function nextReadOf({ nextReadAt, retryAt }: SiteDetail): Date | null {
  return nextReadAt && retryAt && retryAt > nextReadAt ? retryAt : nextReadAt;
}

/** "3 em município não liberado e 1 sem município reconhecido"; null se não há nenhuma. */
function unpublishedText({ closedCity, unknownCity }: UnpublishedOffers): string | null {
  const parts = [
    ...(closedCity > 0 ? [`${closedCity} em município não liberado`] : []),
    ...(unknownCity > 0 ? [`${unknownCity} sem município reconhecido`] : []),
  ];
  return parts.length > 0 ? parts.join(" e ") : null;
}

export function siteDetail(
  site: SiteDetail,
  now: Date,
  staleAfterMs: number,
  offers: UnpublishedOffers & { active: number },
): SiteDetailView {
  const closed = CLOSED_STATUSES.includes(site.status);
  const keyState: SiteDetailView["keyState"] = !closed
    ? "active"
    : site.revocationPending
      ? "revocation_pending"
      : site.revocationFailedAt !== null
        ? "revocation_failed"
        : "revoked";
  const leased = site.leaseUntil !== null && site.leaseUntil.getTime() > now.getTime();
  const fresh =
    site.lastSuccessAt !== null && site.lastSuccessAt.getTime() > now.getTime() - staleAfterMs;
  const hidden = offersVisible(site.status) && site.offerCount > 0 && !fresh;
  const awaitingFirstRead = hidden && site.lastSuccessAt === null;
  const stale = hidden && !awaitingFirstRead;
  const shown = offersVisible(site.status) && !hidden;
  const allUnpublished =
    shown && offers.active > 0 && offers.closedCity + offers.unknownCity === offers.active;
  return {
    ...siteRow(site, now),
    origin: site.baseUrl,
    adapterEndpoint: site.kind === "adapter" ? site.feedEndpoint : null,
    authorizationNote: site.authorizationNote,
    statusMessage: site.statusMessage,
    offersShown: shown && !allUnpublished,
    unpublished: unpublishedText(offers),
    allUnpublished,
    stale,
    awaitingFirstRead,
    keyHint: site.hasKey && site.keyLast4 ? `…${site.keyLast4}` : null,
    keyState,
    revocationAttempts: site.revocationAttempts,
    maxRevocationAttempts: MAX_REVOCATION_ATTEMPTS,
    termsVersion: site.termsVersion,
    termsAcceptedAt: formatDate(site.termsAcceptedAt),
    termsUrl: site.termsStored ? termsVersionUrl(site.termsVersion) : null,
    connectedAt: formatDate(site.connectedAt),
    reconnectedAt: formatDate(site.reconnectedAt),
    nextReadAt: isReadable(site.status) ? formatDate(nextReadOf(site)) : null,
    readingUntil: leased ? formatDate(site.leaseUntil) : null,
    lastReadAt: formatDate(site.lastReadAt),
    lastResult: site.lastResult,
    maxMessageLength: MAX_STATUS_MESSAGE,
  };
}

export interface AgentSearchView {
  /** Alguma oferta do site pode ser entregue a um agente agora. */
  inSearch: boolean;
  label: string;
  /** O motivo de estar fora e o que fazer; na busca, quantas ofertas. */
  detail: string;
}

function outside(label: string, detail: string): AgentSearchView {
  return { inSearch: false, label, detail };
}

const CONNECTION_OUT: Readonly<Record<Exclude<ConnectionStatus, "approved">, AgentSearchView>> = {
  pending: outside("Fora: aguarda aprovação", "Só conexões aprovadas entram na busca."),
  suspended: outside("Fora: suspensa", "As ofertas do site suspenso não vão a agentes."),
  rejected: outside("Fora: recusada", "A conexão foi recusada."),
  ended: outside("Fora: encerrada", "A conexão foi encerrada."),
};

/**
 * Se o site está na busca por agentes e, se não está, o motivo (ADR-015). Quem diz que está é
 * `agentOffers`, contado pela regra única de visibilidade; o resto só explica a ausência.
 */
export function agentSearchView(
  site: Pick<SiteSummary, "kind" | "baseUrl" | "status" | "agentsAuthorized" | "lastSuccessAt">,
  agentOffers: number,
  now: Date,
  staleAfterMs: number,
): AgentSearchView {
  if (site.status !== "approved") return CONNECTION_OUT[site.status];
  if (site.kind === "adapter") {
    return outside(
      "Fora: adaptador",
      "As ofertas de um adaptador não vão a agentes: só o corretor autoriza isso, conectando o próprio site.",
    );
  }
  if (agentOffers > 0) {
    return {
      inSearch: true,
      label: "Na busca",
      detail: `${agentOffers} ${agentOffers === 1 ? "oferta pode" : "ofertas podem"} ser entregue${agentOffers === 1 ? "" : "s"} a agentes de IA.`,
    };
  }
  if (!site.baseUrl.startsWith("https://")) {
    return outside("Fora: sem https", "Sites sem https não vão a agentes.");
  }
  if (site.agentsAuthorized === false) {
    return outside(
      "Fora: não autorizou",
      "O corretor precisa autorizar a conexão de novo. Se continuar assim, o site precisa da Imobiliária Aberta 0.12.0 ou superior.",
    );
  }
  // O prazo menor dos dois: o da busca e o que esconde o site parado nas páginas.
  const maxAge = Math.min(AGENT_OFFER_MAX_AGE_MS, staleAfterMs);
  if (site.lastSuccessAt === null || site.lastSuccessAt.getTime() < now.getTime() - maxAge) {
    const hours = Math.round(maxAge / 3_600_000);
    return outside(
      "Fora: sem leitura recente",
      `Sem leitura completa com sucesso nas últimas ${hours} horas. Confira o último erro.`,
    );
  }
  if (site.agentsAuthorized === null) {
    return outside(
      "Fora: ainda não se sabe",
      "Nenhuma oferta foi lida desde a última autorização.",
    );
  }
  return outside(
    "Fora: sem oferta liberada",
    "Nenhuma oferta está liberada pelo corretor para agentes e visível na vitrine agora.",
  );
}

/** Leituras mostradas no detalhe do site. */
export const RECENT_READS = 20;

/** Rótulo do resultado da leitura no histórico. */
const READ_RESULT_LABELS: Readonly<Record<string, string>> = {
  ok: "Sucesso",
  partial: "Sucesso com ofertas recusadas",
  unauthorized: "Chave recusada (conexão encerrada)",
  discarded: "Descartada",
  interrupted: "Interrompida pelo encerramento do worker",
};

export interface ReadEntryView {
  startedAt: string | null;
  durationSeconds: string;
  result: string;
  resultLabel: string;
  success: boolean;
  httpStatus: number | null;
  /** Páginas lidas (ex.: "3 páginas"); null no histórico de antes do feed v2. */
  pages: string | null;
  offersSeen: number | null;
  offersUpserted: number | null;
  offersRemoved: number | null;
  offersRejected: number | null;
  /** Avisos (id da oferta e motivo), até 5 por leitura. */
  warnings: string[];
  moreWarnings: number;
  error: string | null;
}

const WARNINGS_SHOWN = 5;

export function readEntryView(entry: ReadEntry): ReadEntryView {
  const duration = Math.max(0, entry.finishedAt.getTime() - entry.startedAt.getTime()) / 1000;
  const warnings = entry.warnings.map((warning) =>
    warning.kind === "rejected"
      ? `${warning.offerId ?? "sem id"}: recusada (${warning.reason ?? "motivo não informado"})`
      : `${warning.offerId ?? "sem id"}: município não encontrado`,
  );
  return {
    startedAt: formatDate(entry.startedAt),
    durationSeconds: duration.toFixed(1),
    result: entry.result,
    resultLabel: READ_RESULT_LABELS[entry.result] ?? "Falha",
    success: entry.result === "ok" || entry.result === "partial",
    httpStatus: entry.httpStatus,
    pages:
      entry.pages === null ? null : `${entry.pages} ${entry.pages === 1 ? "página" : "páginas"}`,
    offersSeen: entry.offersSeen,
    offersUpserted: entry.offersUpserted,
    offersRemoved: entry.offersRemoved,
    offersRejected: entry.offersRejected,
    warnings: warnings.slice(0, WARNINGS_SHOWN),
    moreWarnings: Math.max(0, warnings.length - WARNINGS_SHOWN),
    error: entry.error,
  };
}

/** Avisos de mudança mostrados no detalhe do site (ADR-009, item 8). */
export const RECENT_NOTICES = 20;

const NOTICE_TYPE_LABELS: Readonly<Record<NoticeType, string>> = {
  "offers.changed": "Ofertas mudaram",
  "advertiser.changed": "Anunciante mudou",
  "catalog.reset": "Catálogo mudou muito",
  "connection.revoked": "Conexão desligada no site",
};

const NOTICE_RESULT_LABELS: Readonly<Record<NoticeResult, string>> = {
  done: "Atendido",
  covered: "Coberto pela leitura completa",
  gave_up: `Sem sucesso depois de ${MAX_NOTICE_ATTEMPTS} tentativas; fica para a leitura completa`,
  not_confirmed: "Descartado: o feed não confirmou o desligamento",
  connection_closed: "Descartado: conexão recusada ou encerrada",
  reconnected: "Descartado: o site foi conectado de novo",
};

export interface NoticeEntryView {
  receivedAt: string | null;
  typeLabel: string;
  /** Só em "Ofertas mudaram" (ex.: "3 ofertas"). */
  offers: string | null;
  resultLabel: string;
  processedAt: string | null;
  /** A vitrine desistiu de buscar o que o aviso pedia. */
  failed: boolean;
  repeats: string | null;
}

export function noticeEntryView(entry: NoticeEntry): NoticeEntryView {
  const times = (n: number) => `${n} ${n === 1 ? "vez" : "vezes"}`;
  const pending =
    entry.attempts > 0 ? `Aguardando nova tentativa (falhou ${times(entry.attempts)})` : "Na fila";
  return {
    receivedAt: formatDate(entry.receivedAt),
    typeLabel: NOTICE_TYPE_LABELS[entry.type],
    offers:
      entry.offerCount > 0
        ? `${entry.offerCount} ${entry.offerCount === 1 ? "oferta" : "ofertas"}`
        : null,
    resultLabel: entry.result === null ? pending : NOTICE_RESULT_LABELS[entry.result],
    processedAt: formatDate(entry.processedAt),
    failed: entry.result === "gave_up",
    repeats: entry.repeats > 0 ? `recebido de novo ${times(entry.repeats)}` : null,
  };
}

/** Avisos de fotos mostrados no detalhe do site (ADR-011, item 10). */
export const PHOTO_WARNINGS_SHOWN = 20;

/** Por que a foto não foi copiada. Os `http_` são montados a partir do status. */
const PHOTO_REASON_LABELS: Readonly<Record<Exclude<PhotoFailureCode, `http_${number}`>, string>> = {
  network: "o site não respondeu",
  timeout: "o site demorou demais para responder",
  too_large: "arquivo grande demais",
  redirect: "o endereço redireciona para outro",
  blocked_address: "endereço privado ou reservado",
  not_listed: "a origem do adaptador não está em ADAPTER_ORIGINS",
  not_https: "endereço sem https",
  invalid_url: "endereço inválido",
  content_type: "o site não entregou um JPEG",
  not_jpeg: "o arquivo não é um JPEG",
  dimensions: "dimensões diferentes das informadas no feed",
  no_variant: "a versão reduzida saiu do feed",
};

function photoReason(reason: string): string {
  if (reason.startsWith("http_")) return `o site respondeu HTTP ${reason.slice("http_".length)}`;
  return PHOTO_REASON_LABELS[reason as keyof typeof PHOTO_REASON_LABELS] ?? "motivo desconhecido";
}

export interface PhotosView extends Omit<SitePhotoSummary, "usedBytes"> {
  /** Espaço ocupado pelas fotos do site (ex.: "12,3 MB"). */
  used: string;
  /** Larguras acima desta não são copiadas. */
  maxWidth: number;
  warnings: {
    offerId: string;
    position: number;
    reason: string;
    /** O que acontece agora com a foto. */
    situation: string;
    gaveUp: boolean;
  }[];
}

export function photosView(summary: SitePhotoSummary, warnings: PhotoWarning[]): PhotosView {
  const { usedBytes, ...counts } = summary;
  return {
    ...counts,
    used: formatBytes(usedBytes),
    maxWidth: MAX_PHOTO_WIDTH,
    warnings: warnings.map(({ offerId, position, reason, attempts, status }) => ({
      offerId,
      position,
      reason: photoReason(reason),
      situation:
        status === "failed" || attempts >= MAX_PHOTO_ATTEMPTS
          ? "sem sucesso; volta à fila na próxima leitura completa"
          : attempts === 0
            ? "na fila de novo"
            : `aguardando nova tentativa (${attempts} de ${MAX_PHOTO_ATTEMPTS})`,
      gaveUp: status === "failed",
    })),
  };
}
