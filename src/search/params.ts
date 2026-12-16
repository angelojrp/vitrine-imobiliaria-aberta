import Type from "typebox";
import Value from "typebox/value";
import type { PropertyType, Purpose } from "../db/schema.js";

/**
 * Parâmetros da busca na URL (ADR-004, #6). Os nomes ficam em português porque
 * aparecem no endereço, que o visitante lê e compartilha; os identificadores do código
 * continuam em inglês. Um valor inválido é descartado, sem erro: a página mostra os
 * filtros que valeram.
 */

/** Tipo na URL (lista fixa do ADR-004, item 2) e no feed. */
export const TYPE_SLUGS: Readonly<Record<string, PropertyType>> = {
  casas: "house",
  apartamentos: "apartment",
  terrenos: "land",
  comerciais: "commercial",
  rurais: "rural",
};

export const PURPOSE_SLUGS: Readonly<Record<string, Purpose>> = {
  venda: "sale",
  aluguel: "rent",
};

export type SortKey = "recent" | "price_asc" | "price_desc" | "relevance";

export const SORT_SLUGS: Readonly<Record<string, SortKey>> = {
  recentes: "recent",
  "menor-preco": "price_asc",
  "maior-preco": "price_desc",
  relevancia: "relevance",
};

/** Valor da tabela para a chave, só se ela for própria (`constructor` não vale como tipo). */
export function lookup<T>(table: Readonly<Record<string, T>>, key: string): T | null {
  return Object.hasOwn(table, key) ? (table[key] as T) : null;
}

const slugOf = <T extends string>(table: Readonly<Record<string, T>>, value: T): string =>
  Object.keys(table).find((slug) => table[slug] === value) as string;

export const typeSlug = (type: PropertyType): string => slugOf(TYPE_SLUGS, type);
export const purposeSlug = (purpose: Purpose): string => slugOf(PURPOSE_SLUGS, purpose);
export const sortSlug = (sort: SortKey): string => slugOf(SORT_SLUGS, sort);

/** Filtros que valem para a consulta. */
export interface SearchCriteria {
  /** Código IBGE do município (`cityCode`). */
  cityCode: number | null;
  type: PropertyType | null;
  purpose: Purpose | null;
  priceMinCents: number | null;
  priceMaxCents: number | null;
  /** Mínimo de quartos; oferta sem quartos informados fica fora (#86). */
  bedroomsMin: number | null;
  /** Texto livre já limpo; sempre null com a busca textual desligada. */
  q: string | null;
}

/**
 * Posição de uma página na ordenação por chave (keyset). `dir` é o sentido da
 * navegação (`n` para a próxima, `p` para a anterior); `keys` são os valores da linha
 * de referência, na ordem das colunas da ordenação; `id` é o desempate.
 */
export interface Cursor {
  dir: "n" | "p";
  keys: (string | number)[];
  id: string;
}

export interface SearchRequest {
  criteria: SearchCriteria;
  /** Ordenação pedida; null deixa a página escolher (relevância com texto, senão recentes). */
  sort: SortKey | null;
  /** Cursor cru (opaco); decodificado quando a ordenação final é conhecida. */
  cursor: string | null;
}

const QuerySchema = Type.Object({
  q: Type.String({ maxLength: 200 }),
  municipio: Type.String({ pattern: "^[1-9][0-9]{6}$" }),
  tipo: Type.String({ pattern: "^[a-z]{1,16}$" }),
  finalidade: Type.String({ pattern: "^[a-z]{1,16}$" }),
  preco_min: Type.String({ pattern: "^[0-9]{1,9}$" }),
  preco_max: Type.String({ pattern: "^[0-9]{1,9}$" }),
  // De 1 a 100 (o teto do contrato da busca por agentes); zero não filtra nada.
  quartos_min: Type.String({ pattern: "^([1-9][0-9]?|100)$" }),
  ordem: Type.String({ pattern: "^[a-z-]{1,16}$" }),
  apos: Type.String({ pattern: "^[A-Za-z0-9_-]{1,400}$" }),
});

type QueryName = keyof typeof QuerySchema.properties;

/** Valor de um parâmetro que passa no schema (uma única ocorrência, texto), ou null. */
function field(raw: Record<string, unknown>, name: QueryName): string | null {
  const value = raw[name];
  if (typeof value !== "string") return null;
  return Value.Check(QuerySchema.properties[name], value) ? value : null;
}

/** Texto livre limpo: sem controles, espaços simples, no máximo 200 caracteres. */
export function cleanText(value: string): string | null {
  const cleaned = value
    // biome-ignore lint/suspicious/noControlCharactersInRegex: remove caracteres de controle da entrada
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned === "" ? null : cleaned.slice(0, 200);
}

/** Lê os parâmetros da query. Com `textEnabled` falso, `q` é ignorado. */
export function parseSearchRequest(
  raw: Record<string, unknown>,
  textEnabled: boolean,
): SearchRequest {
  const q = textEnabled ? field(raw, "q") : null;
  const tipo = field(raw, "tipo");
  const finalidade = field(raw, "finalidade");
  const ordem = field(raw, "ordem");
  const municipio = field(raw, "municipio");
  const min = field(raw, "preco_min");
  const max = field(raw, "preco_max");
  const bedrooms = field(raw, "quartos_min");
  return {
    criteria: {
      cityCode: municipio === null ? null : Number(municipio),
      type: tipo === null ? null : lookup(TYPE_SLUGS, tipo),
      purpose: finalidade === null ? null : lookup(PURPOSE_SLUGS, finalidade),
      // O visitante informa reais inteiros; o banco guarda centavos.
      priceMinCents: min === null ? null : Number(min) * 100,
      priceMaxCents: max === null ? null : Number(max) * 100,
      bedroomsMin: bedrooms === null ? null : Number(bedrooms),
      q: q === null ? null : cleanText(q),
    },
    sort: ordem === null ? null : lookup(SORT_SLUGS, ordem),
    cursor: field(raw, "apos"),
  };
}

// ── Cursor opaco ────────────────────────────────────────────────────────────────

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify([cursor.dir, cursor.id, ...cursor.keys])).toString("base64url");
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;

/**
 * Data do cursor que o PostgreSQL aceita: no formato, no calendário (sem 30 de
 * fevereiro nem 24:00, que o JavaScript empurra para o dia seguinte) e do ano 0001 em
 * diante. Sem isso, o cast para timestamptz falha e a busca responde 500.
 */
function isCursorDate(value: unknown): boolean {
  if (typeof value !== "string" || !ISO_DATE.test(value)) return false;
  const date = new Date(value);
  return (
    !Number.isNaN(date.getTime()) &&
    date.getUTCFullYear() >= 1 &&
    date.toISOString().slice(0, 19) === value.slice(0, 19)
  );
}

/** Quantas chaves e de que tipo cada ordenação usa (as colunas ficam em src/search/query.ts). */
const KEY_SHAPES: Readonly<Record<SortKey, readonly ("date" | "int" | "float")[]>> = {
  recent: ["date"],
  price_asc: ["int"],
  price_desc: ["int"],
  relevance: ["float", "date"],
};

/** Decodifica e confere o cursor para a ordenação; cursor inválido ou de outra ordenação vira null. */
export function decodeCursor(raw: string | null, sort: SortKey): Cursor | null {
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const [dir, id, ...keys] = parsed as unknown[];
  if ((dir !== "n" && dir !== "p") || typeof id !== "string" || !UUID.test(id)) return null;
  const shape = KEY_SHAPES[sort];
  if (keys.length !== shape.length) return null;
  for (const [index, kind] of shape.entries()) {
    const value = keys[index];
    if (kind === "date" && !isCursorDate(value)) return null;
    if (kind === "int" && !(typeof value === "number" && Number.isSafeInteger(value))) return null;
    if (kind === "float" && !(typeof value === "number" && Number.isFinite(value))) return null;
  }
  return { dir, id, keys: keys as (string | number)[] };
}

// ── URLs ───────────────────────────────────────────────────────────────────────

/**
 * Query string de uma busca, só com o que está definido e numa ordem fixa. Os filtros
 * que o caminho já fixa (município e tipo nas páginas por município) ficam de fora com
 * `omit`.
 */
export function searchQuery(
  criteria: SearchCriteria,
  options: { sort?: SortKey | null; cursor?: string | null; omit?: ("city" | "type")[] } = {},
): string {
  const params = new URLSearchParams();
  const omit = options.omit ?? [];
  if (criteria.q) params.set("q", criteria.q);
  if (criteria.cityCode !== null && !omit.includes("city")) {
    params.set("municipio", String(criteria.cityCode));
  }
  if (criteria.type !== null && !omit.includes("type")) params.set("tipo", typeSlug(criteria.type));
  if (criteria.purpose !== null) params.set("finalidade", purposeSlug(criteria.purpose));
  if (criteria.priceMinCents !== null) {
    params.set("preco_min", String(Math.floor(criteria.priceMinCents / 100)));
  }
  if (criteria.priceMaxCents !== null) {
    params.set("preco_max", String(Math.floor(criteria.priceMaxCents / 100)));
  }
  if (criteria.bedroomsMin !== null) params.set("quartos_min", String(criteria.bedroomsMin));
  if (options.sort) params.set("ordem", sortSlug(options.sort));
  if (options.cursor) params.set("apos", options.cursor);
  return params.toString();
}
