import { type EditableTerms, TERMS_PATH, type TermsVersionSummary } from "../terms/store.js";
import { type TimeView, timeView } from "./panel.js";

/** Modelos de visão das telas do termo de adesão no painel (ADR-012). */

export const PANEL_TERMS_PATH = "/painel/termo";
export const TERMS_REVIEW_PATH = `${PANEL_TERMS_PATH}/publicar`;

/** Tela com o texto de uma versão publicada. */
export function termsVersionUrl(version: string): string {
  return `${PANEL_TERMS_PATH}/versoes/${encodeURIComponent(version)}`;
}

/** O termo que os corretores aceitam agora em /conectar. */
export interface TermsInForceView {
  source: "panel" | "theme";
  version: string;
  url: string;
}

export function termsInForce(
  published: { version: string } | null,
  theme: { adhesionTermsUrl: string | null; adhesionTermsVersion: string | null },
): TermsInForceView | null {
  if (published) return { source: "panel", version: published.version, url: TERMS_PATH };
  if (!theme.adhesionTermsUrl || !theme.adhesionTermsVersion) return null;
  return { source: "theme", version: theme.adhesionTermsVersion, url: theme.adhesionTermsUrl };
}

export interface TermsVersionRowView {
  version: string;
  /** null na versão do tema: o texto não fica guardado. */
  url: string | null;
  publishedAt: TimeView | null;
  publishedBy: string | null;
  connections: number;
  current: boolean;
}

export function termsVersionRow(
  row: TermsVersionSummary,
  inForce: TermsInForceView | null,
  now: Date,
): TermsVersionRowView {
  return {
    version: row.version,
    url: row.publishedAt ? termsVersionUrl(row.version) : null,
    publishedAt: timeView(row.publishedAt, now),
    publishedBy: row.publishedBy,
    connections: row.connections,
    current: row.version === inForce?.version,
  };
}

/** De onde vem o texto do formulário e quem mexeu por último no rascunho. */
export function editableView(terms: EditableTerms, now: Date) {
  return {
    origin: terms.origin,
    base: terms.base,
    body: terms.body,
    updatedAt: timeView(terms.updatedAt, now),
    updatedBy: terms.updatedBy,
  };
}
