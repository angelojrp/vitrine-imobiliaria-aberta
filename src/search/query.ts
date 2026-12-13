import { and, asc, count, desc, eq, isNotNull, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  municipalities,
  offers,
  type PropertyType,
  type Purpose,
  siteConnections,
} from "../db/schema.js";
import { type VisibilityRule, visibleOfferCondition } from "../offers/visibility.js";
import { type CopiedPhoto, copiedPhotosColumn, hasCopiedPhoto } from "../photos/gallery.js";
import { type Cursor, encodeCursor, type SearchCriteria, type SortKey } from "./params.js";

/**
 * Consulta da busca (ADR-001, item 7; blueprint de backend, `search`): filtros nas
 * colunas de consulta, texto em `search_vector` com a configuração `vitrine_pt`,
 * ordenação e paginação por chave (keyset), nunca OFFSET. Toda consulta parte de
 * `visibleOfferCondition`: a busca não escreve filtro de visibilidade.
 */

/** Ofertas por página. */
export const PAGE_SIZE = 24;
/** Sugestões por similaridade quando o texto não acha nada. */
export const SUGGESTION_LIMIT = 6;
/** Limiar de pg_trgm.word_similarity: "apartameto" ainda chega a "apartamento". */
const SUGGESTION_THRESHOLD = "0.5";

type Json = Record<string, unknown> | unknown[] | null;

/** Valor `jsonb` extraído por SQL: o driver o entrega como texto, então ele é lido aqui. */
export function jsonColumn(expression: SQL) {
  return expression.mapWith((value: unknown): Json => {
    if (value === null || value === undefined) return null;
    if (typeof value === "string") {
      try {
        return JSON.parse(value) as Json;
      } catch {
        return null;
      }
    }
    return value as Json;
  });
}

/** O que um cartão precisa de uma oferta, já extraído no banco (o payload inteiro fica lá). */
export interface CardRow {
  id: string;
  slug: string;
  type: PropertyType;
  purpose: Purpose;
  priceCents: number | null;
  sourceUpdatedAt: Date | null;
  cityName: string | null;
  cityState: string | null;
  offerState: string | null;
  /** Título, quartos e área construída do `property`. */
  property: Json;
  location: Json;
  /** Fotos copiadas, na ordem da galeria. */
  photos: CopiedPhoto[] | null;
  advertiser: Json;
  /** ts_rank, só na ordenação por relevância. */
  rank: number | null;
}

const rankOf = (tsquery: SQL) => sql`ts_rank(${offers.searchVector}, ${tsquery})::float8`;

function tsqueryOf(q: string): SQL {
  return sql`websearch_to_tsquery('public.vitrine_pt'::regconfig, ${q}::text)`;
}

function cardColumns(rank: SQL | null) {
  return {
    id: offers.id,
    slug: offers.slug,
    type: offers.type,
    purpose: offers.purpose,
    priceCents: offers.priceCents,
    sourceUpdatedAt: offers.sourceUpdatedAt,
    cityName: municipalities.name,
    cityState: sql<string | null>`${municipalities.state}::text`,
    offerState: sql<string | null>`${offers.state}::text`,
    property: jsonColumn(
      sql`jsonb_build_object(
        'title', ${offers.payload} #> '{property,title}',
        'bedrooms', ${offers.payload} #> '{property,bedrooms}',
        'builtArea', ${offers.payload} #> '{property,builtArea}')`,
    ),
    location: jsonColumn(sql`${offers.payload} -> 'location'`),
    photos: copiedPhotosColumn(),
    advertiser: jsonColumn(sql`${siteConnections.advertiser}`),
    rank: (rank ? sql<number | null>`${rank}` : sql<number | null>`null`).mapWith((v: unknown) =>
      v === null || v === undefined ? null : Number(v),
    ),
  };
}

function offerBase(db: Db, columns: ReturnType<typeof cardColumns>) {
  return db
    .select(columns)
    .from(offers)
    .innerJoin(siteConnections, eq(siteConnections.id, offers.siteId))
    .leftJoin(municipalities, eq(municipalities.code, offers.cityCode));
}

/** Filtros que não são texto: município, tipo, finalidade, faixa de preço e quartos. */
function filterConditions(criteria: SearchCriteria): SQL[] {
  const conditions: SQL[] = [];
  if (criteria.cityCode !== null) conditions.push(sql`${offers.cityCode} = ${criteria.cityCode}`);
  if (criteria.type !== null) conditions.push(sql`${offers.type} = ${criteria.type}`);
  if (criteria.purpose !== null) conditions.push(sql`${offers.purpose} = ${criteria.purpose}`);
  if (criteria.priceMinCents !== null) {
    conditions.push(sql`${offers.priceCents} >= ${criteria.priceMinCents}`);
  }
  if (criteria.priceMaxCents !== null) {
    conditions.push(sql`${offers.priceCents} <= ${criteria.priceMaxCents}`);
  }
  // null (não informado) nunca é maior ou igual: a oferta fica fora.
  if (criteria.bedroomsMin !== null) {
    conditions.push(sql`${offers.bedrooms} >= ${criteria.bedroomsMin}`);
  }
  return conditions;
}

// ── Ordenação e keyset ──────────────────────────────────────────────────────────

interface KeyColumn {
  expression: SQL;
  cast: string;
  /** Valor da chave numa linha, no formato do cursor. */
  read: (row: CardRow) => string | number;
}

interface SortSpec {
  /** Colunas na ordem da ordenação; todas no mesmo sentido, o que permite comparar em linha. */
  columns: KeyColumn[];
  descending: boolean;
}

const idKey: KeyColumn = { expression: sql`${offers.id}`, cast: "uuid", read: (row) => row.id };
const updatedKey: KeyColumn = {
  expression: sql`${offers.sourceUpdatedAt}`,
  cast: "timestamptz",
  read: (row) => (row.sourceUpdatedAt as Date).toISOString(),
};
const priceKey: KeyColumn = {
  expression: sql`${offers.priceCents}`,
  cast: "bigint",
  read: (row) => row.priceCents as number,
};

function sortSpec(sort: SortKey, tsquery: SQL | null): SortSpec {
  switch (sort) {
    case "price_asc":
      return { columns: [priceKey, idKey], descending: false };
    case "price_desc":
      return { columns: [priceKey, idKey], descending: true };
    case "relevance": {
      if (!tsquery) return sortSpec("recent", null);
      const rank: KeyColumn = {
        expression: rankOf(tsquery),
        cast: "float8",
        read: (row) => row.rank as number,
      };
      return { columns: [rank, updatedKey, idKey], descending: true };
    }
    default:
      return { columns: [updatedKey, idKey], descending: true };
  }
}

/** Valores do cursor na ordem das colunas (o id é o último). */
function cursorValues(cursor: Cursor): (string | number)[] {
  return [...cursor.keys, cursor.id];
}

export interface SearchPage {
  rows: CardRow[];
  /** Cursor da página anterior; null na primeira página. */
  prev: string | null;
  /** Cursor da próxima página; null na última. */
  next: string | null;
}

export interface SearchPlan {
  criteria: SearchCriteria;
  sort: SortKey;
  cursor: Cursor | null;
  rule: VisibilityRule;
  limit?: number;
}

/** Uma página de resultados, em ordem de exibição, com os cursores de anterior e próxima. */
export async function searchOffers(db: Db, plan: SearchPlan): Promise<SearchPage> {
  const limit = plan.limit ?? PAGE_SIZE;
  const { criteria } = plan;
  const tsquery = criteria.q ? tsqueryOf(criteria.q) : null;
  const sort = plan.sort === "relevance" && !tsquery ? "recent" : plan.sort;
  const spec = sortSpec(sort, tsquery);
  const backward = plan.cursor?.dir === "p";

  const conditions: SQL[] = [
    visibleOfferCondition(plan.rule),
    isNotNull(offers.sourceUpdatedAt),
    ...filterConditions(criteria),
  ];
  if (tsquery) conditions.push(sql`${offers.searchVector} @@ ${tsquery}`);
  if (plan.cursor) {
    // Para a frente, vem depois da linha de referência na ordenação; para trás, antes.
    const after = backward ? spec.descending : !spec.descending;
    const columns = sql.join(
      spec.columns.map((c) => c.expression),
      sql`, `,
    );
    const values = sql.join(
      spec.columns.map(
        (c, index) => sql`${cursorValues(plan.cursor as Cursor)[index]}::${sql.raw(c.cast)}`,
      ),
      sql`, `,
    );
    conditions.push(sql`(${columns}) ${sql.raw(after ? ">" : "<")} (${values})`);
  }

  const descending = backward ? !spec.descending : spec.descending;
  const order = spec.columns.map(
    (c) => sql`${c.expression} ${sql.raw(descending ? "desc" : "asc")}`,
  );
  const found = await offerBase(
    db,
    cardColumns(sort === "relevance" && tsquery ? rankOf(tsquery) : null),
  )
    .where(and(...conditions))
    .orderBy(...order)
    .limit(limit + 1);

  const more = found.length > limit;
  const rows = (more ? found.slice(0, limit) : found) as CardRow[];
  if (backward) rows.reverse();

  const keysOf = (row: CardRow, dir: "n" | "p") =>
    encodeCursor({
      dir,
      id: row.id,
      keys: spec.columns.slice(0, -1).map((c) => c.read(row)),
    });
  const first = rows[0];
  const last = rows[rows.length - 1];
  // Indo para trás, a próxima página existe (veio de lá); indo para a frente, a anterior.
  const hasNext = backward ? plan.cursor !== null : more;
  const hasPrev = backward ? more : plan.cursor !== null;
  return {
    rows,
    prev: hasPrev && first ? keysOf(first, "p") : null,
    next: hasNext && last ? keysOf(last, "n") : null,
  };
}

/**
 * Quantas ofertas atendem aos filtros e ao texto da busca (search.total, 1.4, #61): as
 * mesmas condições de `searchOffers`, sem cursor nem ordenação.
 */
export async function countSearchOffers(
  db: Db,
  criteria: SearchCriteria,
  rule: VisibilityRule,
): Promise<number> {
  const conditions: SQL[] = [
    visibleOfferCondition(rule),
    isNotNull(offers.sourceUpdatedAt),
    ...filterConditions(criteria),
  ];
  if (criteria.q) conditions.push(sql`${offers.searchVector} @@ ${tsqueryOf(criteria.q)}`);
  const [row] = await db
    .select({ total: count() })
    .from(offers)
    .innerJoin(siteConnections, eq(siteConnections.id, offers.siteId))
    .where(and(...conditions));
  return row?.total ?? 0;
}

/**
 * Ofertas próximas do texto por similaridade de trigramas (pg_trgm) sobre título e
 * bairro, para quando a busca textual não acha nada. Respeita a visibilidade e os
 * outros filtros; só o texto muda.
 */
export async function suggestOffers(
  db: Db,
  criteria: SearchCriteria,
  rule: VisibilityRule,
  limit = SUGGESTION_LIMIT,
): Promise<CardRow[]> {
  if (!criteria.q) return [];
  const term = sql`lower(public.unaccent(${criteria.q}::text))`;
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select set_config('pg_trgm.word_similarity_threshold', ${SUGGESTION_THRESHOLD}, true)`,
    );
    return (await offerBase(tx as unknown as Db, cardColumns(null))
      .where(
        and(
          visibleOfferCondition(rule),
          isNotNull(offers.sourceUpdatedAt),
          ...filterConditions(criteria),
          sql`${term} <% ${offers.searchTerms}`,
        ),
      )
      .orderBy(sql`word_similarity(${term}, ${offers.searchTerms}) desc`, sql`${offers.id} desc`)
      .limit(limit)) as CardRow[];
  });
}

// ── Municípios e existência ─────────────────────────────────────────────────────

export interface CityCount {
  code: number;
  name: string;
  state: string;
  slug: string;
  offerCount: number;
}

/** Municípios com pelo menos uma oferta visível, em ordem alfabética. */
export async function listVisibleCities(db: Db, rule: VisibilityRule): Promise<CityCount[]> {
  const rows = await db
    .select({
      code: municipalities.code,
      name: municipalities.name,
      state: sql<string>`${municipalities.state}::text`,
      slug: municipalities.slug,
      offerCount: sql<number>`count(*)`.mapWith(Number),
    })
    .from(offers)
    .innerJoin(siteConnections, eq(siteConnections.id, offers.siteId))
    .innerJoin(municipalities, eq(municipalities.code, offers.cityCode))
    .where(visibleOfferCondition(rule))
    .groupBy(municipalities.code, municipalities.name, municipalities.state, municipalities.slug)
    .orderBy(asc(municipalities.name), asc(municipalities.state));
  return rows;
}

/**
 * Lista de municípios com validade curta em memória. O web e o worker são processos
 * separados, sem canal entre eles; a lista se renova sozinha a cada `ttlMs` (blueprint de
 * backend, `search`). Com `ttlMs` 0, não guarda nada.
 */
export class CityList {
  private cached: { at: number; cities: CityCount[] } | null = null;

  constructor(
    private readonly db: Db,
    private readonly rule: () => VisibilityRule,
    private readonly ttlMs: number,
  ) {}

  async list(): Promise<CityCount[]> {
    const now = Date.now();
    if (this.cached && this.ttlMs > 0 && now - this.cached.at < this.ttlMs) {
      return this.cached.cities;
    }
    const cities = await listVisibleCities(this.db, this.rule());
    this.cached = { at: now, cities };
    return cities;
  }
}

// ── Início: tipos, recentes e destaque (1.4, #61) ───────────────────────────────

export interface TypeCount {
  type: PropertyType;
  offerCount: number;
}

/** Tipos com pelo menos uma oferta visível, do que tem mais ofertas para o que tem menos. */
export async function listVisibleTypes(db: Db, rule: VisibilityRule): Promise<TypeCount[]> {
  return db
    .select({ type: offers.type, offerCount: sql<number>`count(*)`.mapWith(Number) })
    .from(offers)
    .innerJoin(siteConnections, eq(siteConnections.id, offers.siteId))
    .where(visibleOfferCondition(rule))
    .groupBy(offers.type)
    .orderBy(sql`count(*) desc`, asc(offers.type));
}

/** As ofertas visíveis mais recentes, na ordem da busca "Mais recentes". */
export async function listRecentOffers(
  db: Db,
  rule: VisibilityRule,
  limit: number,
): Promise<CardRow[]> {
  if (limit <= 0) return [];
  return (await offerBase(db, cardColumns(null))
    .where(and(visibleOfferCondition(rule), isNotNull(offers.sourceUpdatedAt)))
    .orderBy(desc(offers.sourceUpdatedAt), desc(offers.id))
    .limit(limit)) as CardRow[];
}

/** Candidatas ao destaque do início: as mais recentes com pelo menos uma foto. */
export const FEATURED_CANDIDATES = 5;

/**
 * As ofertas visíveis mais recentes com foto copiada. O modelo de visão escolhe a primeira
 * que vira cartão, por isso vêm algumas candidatas.
 */
export async function listFeaturedCandidates(db: Db, rule: VisibilityRule): Promise<CardRow[]> {
  return (await offerBase(db, cardColumns(null))
    .where(and(visibleOfferCondition(rule), isNotNull(offers.sourceUpdatedAt), hasCopiedPhoto()))
    .orderBy(desc(offers.sourceUpdatedAt), desc(offers.id))
    .limit(FEATURED_CANDIDATES)) as CardRow[];
}

export interface HomeOffers {
  types: TypeCount[];
  recent: CardRow[];
  featured: CardRow[];
}

/**
 * Tipos, recentes e candidatas ao destaque do início, com a mesma validade curta em
 * memória da lista de municípios (`CityList`). Com `ttlMs` 0, não guarda nada.
 */
export class HomeOfferList {
  private cached: { at: number; offers: HomeOffers } | null = null;

  constructor(
    private readonly db: Db,
    private readonly rule: () => VisibilityRule,
    private readonly recentLimit: number,
    private readonly ttlMs: number,
  ) {}

  async list(): Promise<HomeOffers> {
    const now = Date.now();
    if (this.cached && this.ttlMs > 0 && now - this.cached.at < this.ttlMs) {
      return this.cached.offers;
    }
    const rule = this.rule();
    const [types, recent, featured] = await Promise.all([
      listVisibleTypes(this.db, rule),
      listRecentOffers(this.db, rule, this.recentLimit),
      listFeaturedCandidates(this.db, rule),
    ]);
    const offers = { types, recent, featured };
    this.cached = { at: now, offers };
    return offers;
  }
}

export interface CityRef {
  code: number;
  name: string;
  state: string;
  slug: string;
}

/** Município pela sigla da UF (minúscula) e pelo slug do IBGE (ADR-004, item 2). */
export async function findCityBySlug(db: Db, uf: string, slug: string): Promise<CityRef | null> {
  const [row] = await db
    .select({
      code: municipalities.code,
      name: municipalities.name,
      state: sql<string>`${municipalities.state}::text`,
      slug: municipalities.slug,
    })
    .from(municipalities)
    .where(and(sql`lower(${municipalities.state}) = ${uf}`, eq(municipalities.slug, slug)))
    .limit(1);
  return row ?? null;
}

/** Município pelo código IBGE. */
export async function findCityByCode(db: Db, code: number): Promise<CityRef | null> {
  const [row] = await db
    .select({
      code: municipalities.code,
      name: municipalities.name,
      state: sql<string>`${municipalities.state}::text`,
      slug: municipalities.slug,
    })
    .from(municipalities)
    .where(eq(municipalities.code, code))
    .limit(1);
  return row ?? null;
}

/** Há alguma oferta visível neste município (e tipo)? Define o 404 das páginas por município. */
export async function hasVisibleOffers(
  db: Db,
  cityCode: number,
  type: PropertyType | null,
  rule: VisibilityRule,
): Promise<boolean> {
  const rows = await db
    .select({ id: offers.id })
    .from(offers)
    .innerJoin(siteConnections, eq(siteConnections.id, offers.siteId))
    .where(
      and(
        visibleOfferCondition(rule),
        sql`${offers.cityCode} = ${cityCode}`,
        ...(type ? [sql`${offers.type} = ${type}`] : []),
      ),
    )
    .limit(1);
  return rows.length > 0;
}
