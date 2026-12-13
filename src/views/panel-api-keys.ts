import type { ApiKeySummary } from "../api/keys.js";
import { type ApiScope, MAX_API_KEY_NAME } from "../db/schema.js";
import { formatDate, type TimeView, timeView } from "./panel.js";

/** Modelos de visão das chaves da API (ADR-014). Nunca levam o hash da chave. */

export const API_KEYS_PATH = "/painel/chaves-da-api";

interface ScopeText {
  scope: ApiScope;
  /** Nome do campo no formulário. */
  field: string;
  label: string;
  hint: string;
}

export const SCOPE_TEXTS: readonly ScopeText[] = [
  {
    scope: "cities:read",
    field: "scope_cities",
    label: "Municípios",
    hint: "quantos anunciantes e ofertas há em cada município e se ele está liberado",
  },
  {
    scope: "connections:read",
    field: "scope_connections",
    label: "Conexões",
    hint: "os sites conectados, com nome, CRECI, WhatsApp e e-mail do anunciante",
  },
];

const scopesText = (scopes: readonly ApiScope[]) =>
  SCOPE_TEXTS.filter(({ scope }) => scopes.includes(scope))
    .map(({ label }) => label)
    .join(" e ");

export interface ApiKeyRowView {
  name: string;
  scopes: string;
  createdAt: string | null;
  createdBy: string | null;
  lastUsed: TimeView | null;
  revokeUrl: string;
}

export function apiKeyRow(key: ApiKeySummary, now: Date): ApiKeyRowView {
  return {
    name: key.name,
    scopes: scopesText(key.scopes),
    createdAt: formatDate(key.createdAt),
    createdBy: key.createdBy,
    lastUsed: timeView(key.lastUsedAt, now),
    revokeUrl: `${API_KEYS_PATH}/${key.id}/revogar`,
  };
}

/** O formulário de criação, com o que foi digitado quando a criação é recusada. */
export function apiKeyForm(typed: { name: string; scopes: readonly string[] }) {
  return {
    action: API_KEYS_PATH,
    name: typed.name,
    maxName: MAX_API_KEY_NAME,
    scopes: SCOPE_TEXTS.map(({ scope, field, label, hint }) => ({
      field,
      label,
      hint,
      checked: typed.scopes.includes(scope),
    })),
  };
}
