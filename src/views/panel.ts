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

export interface PanelLayoutView {
  title: string;
  siteName: string;
  cssUrl: string;
  faviconUrl: string;
  /** Conta logada; null nas telas de entrada e ativação. */
  account: { displayName: string; username: string; roleLabel: string } | null;
  nav: PanelNavItem[];
  /** Token de CSRF da sessão (formulário de sair e demais formulários). */
  csrf: string | null;
}

export interface PanelChrome {
  siteName: string;
  cssUrl: string;
  faviconUrl: string;
}

const NAV: { label: string; url: string; allowed: (role: Role) => boolean }[] = [
  { label: "Início", url: "/painel", allowed: () => true },
  { label: "Sites", url: "/painel/sites", allowed: (r) => hasPermission(r, "sites:read") },
  { label: "Contas", url: "/painel/contas", allowed: (r) => hasPermission(r, "accounts:manage") },
  { label: "Auditoria", url: "/painel/auditoria", allowed: (r) => hasPermission(r, "audit:read") },
];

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
      ? NAV.filter((item) => item.allowed(account.role)).map((item) => ({
          label: item.label,
          url: item.url,
          current:
            item.url === currentPath ||
            (item.url !== "/painel" && currentPath.startsWith(`${item.url}/`)),
        }))
      : [],
    csrf,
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

export interface AccountRowView {
  id: string;
  url: string;
  username: string;
  displayName: string;
  role: Role;
  roleLabel: string;
  status: AccountStatus;
  statusLabel: string;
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
    lastLoginAt: formatDate(account.lastLoginAt),
    createdAt: formatDate(account.createdAt),
  };
}

export const ROLE_OPTIONS = (Object.keys(ROLE_LABELS) as Role[]).map((value) => ({
  value,
  label: ROLE_LABELS[value],
}));
