import type { AccountSummary } from "../auth/accounts.js";
import type { LoadedSession } from "../auth/sessions.js";
import { hasPermission, ROLE_LABELS } from "../authz/permissions.js";
import type { AccountStatus, Role } from "../db/schema.js";

/**
 * Modelos de visão do painel. Os templates de templates/panel/ não fazem parte da API
 * do tema (ADR-006): recebem só estes objetos, nunca uma linha do banco ou a config.
 */

export interface PanelNavItem {
  label: string;
  url: string;
  current: boolean;
}

/** Grupo do menu lateral; `label` null é o grupo solto do topo (Início). */
export interface PanelNavGroup {
  label: string | null;
  items: PanelNavItem[];
}

export interface PanelLayoutView {
  title: string;
  siteName: string;
  cssUrl: string;
  faviconUrl: string;
  /** Conta logada; null nas telas de entrada e ativação. */
  account: { displayName: string; username: string; roleLabel: string } | null;
  /** Menu lateral em grupos (Conexões, Publicação, Administração); só com sessão. */
  nav: PanelNavGroup[];
  /** Link "Ver a vitrine" do fim do menu. */
  storefrontUrl: string;
  /** Token de CSRF da sessão (formulário de sair e demais formulários). */
  csrf: string | null;
  /** Modo local ligado (FEED_ALLOW_PRIVATE): aviso em toda tela com sessão (ADR-010). */
  localMode: boolean;
}

export interface PanelChrome {
  siteName: string;
  cssUrl: string;
  faviconUrl: string;
  localMode: boolean;
}

interface NavEntry {
  label: string;
  url: string;
  allowed: (role: Role) => boolean;
}

/** Menu do painel. Só muda a navegação: cada rota continua conferindo a permissão. */
const NAV: { label: string | null; entries: NavEntry[] }[] = [
  { label: null, entries: [{ label: "Início", url: "/painel", allowed: () => true }] },
  {
    label: "Conexões",
    entries: [
      { label: "Sites", url: "/painel/sites", allowed: (r) => hasPermission(r, "sites:read") },
    ],
  },
  {
    label: "Publicação",
    entries: [
      {
        label: "Municípios",
        url: "/painel/municipios",
        allowed: (r) => hasPermission(r, "cities:manage"),
      },
    ],
  },
  {
    label: "Administração",
    entries: [
      {
        label: "Termo de adesão",
        url: "/painel/termo",
        allowed: (r) => hasPermission(r, "terms:manage"),
      },
      {
        label: "Chaves da API",
        url: "/painel/chaves-da-api",
        allowed: (r) => hasPermission(r, "api_keys:manage"),
      },
      {
        label: "Contas",
        url: "/painel/contas",
        allowed: (r) => hasPermission(r, "accounts:manage"),
      },
      {
        label: "Auditoria",
        url: "/painel/auditoria",
        allowed: (r) => hasPermission(r, "audit:read"),
      },
    ],
  },
];

/** Vitrine pública, para onde o menu aponta em "Ver a vitrine". */
export const STOREFRONT_URL = "/";

export function buildLayout(
  chrome: PanelChrome,
  title: string,
  currentPath: string,
  session: LoadedSession | null,
  csrf: string | null,
): PanelLayoutView {
  const account = session?.account ?? null;
  return {
    title,
    siteName: chrome.siteName,
    cssUrl: chrome.cssUrl,
    faviconUrl: chrome.faviconUrl,
    account: account
      ? {
          displayName: account.displayName,
          username: account.username,
          roleLabel: ROLE_LABELS[account.role],
        }
      : null,
    // A tela esconde o que o papel não pode fazer; quem decide é o servidor.
    nav: account
      ? NAV.map((group) => ({
          label: group.label,
          items: group.entries
            .filter((item) => item.allowed(account.role))
            .map((item) => ({
              label: item.label,
              url: item.url,
              current:
                item.url === currentPath ||
                (item.url !== "/painel" && currentPath.startsWith(`${item.url}/`)),
            })),
        })).filter((group) => group.items.length > 0)
      : [],
    storefrontUrl: STOREFRONT_URL,
    csrf,
    localMode: chrome.localMode,
  };
}

export const STATUS_LABELS: Readonly<Record<AccountStatus, string>> = {
  pending: "Aguardando ativação",
  active: "Ativa",
  blocked: "Bloqueada",
};

const DATE_FORMAT = new Intl.DateTimeFormat("pt-BR", {
  timeZone: "UTC",
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

/** Data e hora em UTC, como o painel mostra (ex.: 10/12/2026 21:05 UTC). */
export function formatDate(date: Date | null): string | null {
  return date ? `${DATE_FORMAT.format(date).replace(",", "")} UTC` : null;
}

const BRASILIA_FORMAT = new Intl.DateTimeFormat("pt-BR", {
  timeZone: "America/Sao_Paulo",
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

/** Data e hora no horário de Brasília (ex.: 10/12/2026 18:05), sem sufixo de fuso. */
export function formatBrasilia(date: Date): string {
  return BRASILIA_FORMAT.format(date).replace(",", "");
}

/**
 * Um instante para o painel: o texto relativo (ex.: "há 3 h") vai na tela, e a data
 * completa no horário de Brasília vai em `title`. `iso` (UTC) vai em `datetime`, então
 * o valor exato continua disponível e a auditoria segue em UTC.
 */
export interface TimeView {
  iso: string;
  relative: string;
  title: string;
}

/** Há quanto tempo (ex.: "há 3 dias"). */
export function formatAge(from: Date, now: Date): string {
  const minutes = Math.max(0, Math.floor((now.getTime() - from.getTime()) / 60_000));
  if (minutes < 1) return "agora";
  if (minutes < 60) return `há ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `há ${hours} h`;
  const days = Math.floor(hours / 24);
  return days === 1 ? "há 1 dia" : `há ${days} dias`;
}

export function timeView(date: Date | null, now: Date): TimeView | null {
  return date
    ? {
        iso: date.toISOString(),
        relative: formatAge(date, now),
        title: `${formatBrasilia(date)} (horário de Brasília)`,
      }
    : null;
}

const SIZE_FORMAT = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 1 });

/** Tamanho em MB ou GB, na base 1024, como nas variáveis de ambiente (ex.: "16,4 GB"). */
export function formatBytes(bytes: number): string {
  const gigabytes = bytes / 1024 ** 3;
  return gigabytes >= 1
    ? `${SIZE_FORMAT.format(gigabytes)} GB`
    : `${SIZE_FORMAT.format(bytes / 1024 ** 2)} MB`;
}

/** Saudação pela hora em Brasília. */
export function greeting(now: Date): string {
  const hour = Number(
    new Intl.DateTimeFormat("pt-BR", {
      timeZone: "America/Sao_Paulo",
      hour: "2-digit",
      hour12: false,
    }).format(now),
  );
  if (hour >= 5 && hour < 12) return "Bom dia";
  if (hour >= 12 && hour < 18) return "Boa tarde";
  return "Boa noite";
}

export interface AccountRowView {
  id: string;
  url: string;
  username: string;
  displayName: string;
  role: Role;
  roleLabel: string;
  status: AccountStatus;
  statusLabel: string;
  /** Vinculada a uma pessoa no provedor de identidade; mostrado só no modo oidc. */
  linked: boolean;
  lastLoginAt: string | null;
  createdAt: string | null;
}

export function accountRow(account: AccountSummary): AccountRowView {
  return {
    id: account.id,
    url: `/painel/contas/${account.id}`,
    username: account.username,
    displayName: account.displayName,
    role: account.role,
    roleLabel: ROLE_LABELS[account.role],
    status: account.status,
    statusLabel: STATUS_LABELS[account.status],
    linked: account.linked,
    lastLoginAt: formatDate(account.lastLoginAt),
    createdAt: formatDate(account.createdAt),
  };
}

export const ROLE_OPTIONS = (Object.keys(ROLE_LABELS) as Role[]).map((value) => ({
  value,
  label: ROLE_LABELS[value],
}));
