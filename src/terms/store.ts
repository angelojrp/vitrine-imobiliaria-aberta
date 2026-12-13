import { randomUUID } from "node:crypto";
import { count, desc, eq, sql } from "drizzle-orm";
import { type Actor, recordAudit } from "../audit/log.js";
import type { Db } from "../db/client.js";
import {
  accounts,
  adhesionTermDraft,
  adhesionTerms,
  connectionRequests,
  MAX_TERMS_LENGTH,
  siteConnections,
} from "../db/schema.js";
import { findPlaceholders } from "./markdown.js";

/**
 * Termo de adesão no banco (ADR-012): um rascunho e as versões publicadas, que nunca mudam.
 * Salvar e publicar conferem o ponto de partida de quem editou (`base`) sob uma trava, para
 * um admin não apagar sem ver o que outro gravou.
 */

/** Página pública do termo em vigor. */
export const TERMS_PATH = "/termo-de-adesao";

export interface PublishedTerms {
  id: number;
  version: string;
  body: string;
  publishedAt: Date;
}

export type TermsErrorCode =
  | "empty"
  | "too_long"
  | "conflict"
  | "no_draft"
  | "not_reviewed"
  | "placeholders"
  | "unchanged";

export class TermsError extends Error {
  constructor(readonly code: TermsErrorCode) {
    super(`termo de adesão: ${code}`);
    this.name = "TermsError";
  }
}

const publishedColumns = {
  id: adhesionTerms.id,
  version: adhesionTerms.version,
  body: adhesionTerms.body,
  publishedAt: adhesionTerms.publishedAt,
};

type Reader = Pick<Db, "select">;

async function readCurrent(db: Reader): Promise<PublishedTerms | null> {
  const [row] = await db
    .select(publishedColumns)
    .from(adhesionTerms)
    .orderBy(desc(adhesionTerms.id))
    .limit(1);
  return row ?? null;
}

/**
 * O termo em vigor. `read()` consulta o banco e é o que /conectar e /termo-de-adesao usam,
 * para a versão nova valer na hora; `latest` é a última leitura, para o rodapé e o menu das
 * outras páginas, sem uma consulta por página.
 */
export class CurrentTerms {
  latest: PublishedTerms | null = null;

  constructor(private readonly db: Db | null) {}

  async read(): Promise<PublishedTerms | null> {
    this.latest = this.db ? await readCurrent(this.db) : null;
    return this.latest;
  }
}

/** Uma versão publicada, com quem a publicou. */
export async function getTermsVersion(db: Db, version: string) {
  const [row] = await db
    .select({ ...publishedColumns, publishedBy: accounts.username })
    .from(adhesionTerms)
    .leftJoin(accounts, eq(accounts.id, adhesionTerms.publishedBy))
    .where(eq(adhesionTerms.version, version));
  return row ?? null;
}

export interface TermsVersionSummary {
  version: string;
  /** null na versão que veio do tema: só a contagem é conhecida. */
  publishedAt: Date | null;
  publishedBy: string | null;
  /** Conexões cujo último aceite é desta versão, em qualquer estado. */
  connections: number;
}

/** Histórico: as versões do painel, da mais nova à mais antiga, e depois as do tema. */
export async function listTermsVersions(db: Db): Promise<TermsVersionSummary[]> {
  const [published, accepted] = await Promise.all([
    db
      .select({
        version: adhesionTerms.version,
        publishedAt: adhesionTerms.publishedAt,
        publishedBy: accounts.username,
      })
      .from(adhesionTerms)
      .leftJoin(accounts, eq(accounts.id, adhesionTerms.publishedBy))
      .orderBy(desc(adhesionTerms.id)),
    db
      .select({ version: siteConnections.termsVersion, total: count() })
      .from(siteConnections)
      .groupBy(siteConnections.termsVersion)
      .orderBy(desc(siteConnections.termsVersion)),
  ]);
  const totals = new Map(accepted.map((row) => [row.version, row.total]));
  const fromPanel = new Set(published.map((row) => row.version));
  return [
    ...published.map((row) => ({ ...row, connections: totals.get(row.version) ?? 0 })),
    ...accepted
      .filter((row) => !fromPanel.has(row.version))
      .map((row) => ({
        version: row.version,
        publishedAt: null,
        publishedBy: null,
        connections: row.total,
      })),
  ];
}

export interface EditableTerms {
  /** De onde vem o texto: o rascunho, a versão em vigor ou o modelo do projeto. */
  origin: "draft" | "published" | "model";
  body: string;
  /** Identifica o ponto de partida; volta no formulário e é conferido ao gravar. */
  base: string;
  updatedAt: Date | null;
  updatedBy: string | null;
}

/** O texto a editar. Só lê: o rascunho nasce quando alguém salva. */
export async function loadEditable(db: Reader, model: string): Promise<EditableTerms> {
  const [draft] = await db
    .select({
      body: adhesionTermDraft.body,
      revision: adhesionTermDraft.revision,
      updatedAt: adhesionTermDraft.updatedAt,
      updatedBy: accounts.username,
    })
    .from(adhesionTermDraft)
    .leftJoin(accounts, eq(accounts.id, adhesionTermDraft.updatedBy));
  if (draft) {
    return {
      origin: "draft",
      body: draft.body,
      base: `draft:${draft.revision}`,
      updatedAt: draft.updatedAt,
      updatedBy: draft.updatedBy,
    };
  }
  const current = await readCurrent(db);
  const none = { updatedAt: null, updatedBy: null };
  return current
    ? { origin: "published", body: current.body, base: `published:${current.version}`, ...none }
    : { origin: "model", body: model, base: "model", ...none };
}

/** Quebras de linha em \n, sem caracteres de controle (o PostgreSQL recusa o nulo). */
export function normalizeTermsBody(value: string): string {
  return (
    value
      .replace(/\r\n?/g, "\n")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: são os que precisam sair
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
      .trim()
  );
}

/** Serializa salvar e publicar, inclusive quando ainda não há linha para travar. */
async function lockTerms(tx: Pick<Db, "execute">): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('vitrine-adhesion-terms'))`);
}

type AccountActor = Extract<Actor, { kind: "account" }>;

export interface SaveDraftInput {
  body: string;
  base: string;
  actor: AccountActor;
}

/** Grava o rascunho. Sem mudança no texto, não grava nem audita. */
export async function saveDraft(db: Db, input: SaveDraftInput, now = new Date()): Promise<void> {
  const body = normalizeTermsBody(input.body);
  if (body === "") throw new TermsError("empty");
  if ([...body].length > MAX_TERMS_LENGTH) throw new TermsError("too_long");
  await db.transaction(async (tx) => {
    await lockTerms(tx);
    const stored = await loadEditable(tx, "");
    if (stored.base !== input.base) throw new TermsError("conflict");
    if (stored.origin === "draft" && stored.body === body) return;
    const values = {
      body,
      revision: randomUUID(),
      updatedAt: now,
      updatedBy: input.actor.accountId,
    };
    await tx
      .insert(adhesionTermDraft)
      .values({ id: 1, ...values })
      .onConflictDoUpdate({ target: adhesionTermDraft.id, set: values });
    await recordAudit(tx, {
      actor: input.actor,
      action: "terms.draft_saved",
      target: { type: "terms", id: "draft" },
      details: { characters: [...body].length },
      at: now,
    });
  });
}

const DAY_FORMAT = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Sao_Paulo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** `2026-12-13`, ou `2026-12-13.2`, `.3`... quando o valor do dia já foi usado. */
export function nextVersion(now: Date, taken: ReadonlySet<string>): string {
  const day = DAY_FORMAT.format(now);
  if (!taken.has(day)) return day;
  let n = 2;
  while (taken.has(`${day}.${n}`)) n++;
  return `${day}.${n}`;
}

export interface PublishInput {
  /** `base` do rascunho mostrado na revisão: publica exatamente o que a pessoa leu. */
  base: string;
  /** A pessoa confirmou que revisou o texto. */
  reviewed: boolean;
  actor: AccountActor;
  /** Versão do termo do tema, que pode ter aceites em andamento. */
  themeVersion: string | null;
}

/** Publica o rascunho como versão nova e o apaga. Devolve a versão. */
export async function publishDraft(db: Db, input: PublishInput, now = new Date()): Promise<string> {
  return db.transaction(async (tx) => {
    await lockTerms(tx);
    const draft = await loadEditable(tx, "");
    if (draft.base !== input.base) throw new TermsError("conflict");
    if (draft.origin !== "draft") throw new TermsError("no_draft");
    if (findPlaceholders(draft.body).length > 0) throw new TermsError("placeholders");
    const current = await readCurrent(tx);
    if (current?.body === draft.body) throw new TermsError("unchanged");
    if (!input.reviewed) throw new TermsError("not_reviewed");

    // A versão não pode repetir nenhuma já aceita, nem a do tema: ela diz qual texto vale.
    const used = await tx
      .select({ version: adhesionTerms.version })
      .from(adhesionTerms)
      .union(tx.select({ version: siteConnections.termsVersion }).from(siteConnections))
      .union(tx.select({ version: connectionRequests.termsVersion }).from(connectionRequests));
    const taken = new Set(used.map((row) => row.version));
    if (input.themeVersion) taken.add(input.themeVersion);
    const version = nextVersion(now, taken);

    await tx.insert(adhesionTerms).values({
      version,
      body: draft.body,
      publishedAt: now,
      publishedBy: input.actor.accountId,
    });
    await tx.delete(adhesionTermDraft);
    await recordAudit(tx, {
      actor: input.actor,
      action: "terms.published",
      target: { type: "terms", id: version },
      details: { version, previousVersion: current?.version ?? input.themeVersion },
      at: now,
    });
    return version;
  });
}
