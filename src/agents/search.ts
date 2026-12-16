import { and, count, desc, eq, inArray, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { municipalities, offers, siteConnections } from "../db/schema.js";
import {
  AGENT_OFFER_MAX_AGE_MS,
  agentOfferCondition,
  DEFAULT_SITE_STALE_AFTER_MS,
  type VisibilityRule,
} from "../offers/visibility.js";
import { type CopiedPhoto, copiedPhotosColumn } from "../photos/gallery.js";
import { nameKey } from "../places/normalize.js";
import { jsonColumn } from "../search/query.js";
import { buildLocation } from "../views/offer.js";
import { buildCopiedPhotos } from "../views/photos.js";
import {
  type AgentOffer,
  CONDITIONS,
  DEFAULT_LIMIT,
  MAX_OFFERS_PER_SEARCH,
  type SearchArguments,
  type SearchResult,
} from "./contract.js";

/**
 * A busca da ferramenta `search_offers` (ADR-015, itens 4 e 5). Só o banco responde: nenhum site
 * é chamado, e não há cache. Toda consulta parte de `agentOfferCondition`, a regra única do que
 * pode ir a um agente, e a resposta é montada campo a campo.
 */

/** Prazo da busca inteira; acima dele, a resposta é `unavailable`. */
export const SEARCH_TIMEOUT_MS = 5000;

/** Versão da foto entregue: esta largura, ou a maior que houver abaixo dela. */
const PHOTO_WIDTH = 800;

/** Textos fixos da vitrine para a pessoa: nunca dizem qual site falta nem por quê. */
export const MESSAGES = {
  needsFilter: "Informe a finalidade (venda ou aluguel), o tipo do imóvel ou a localidade.",
  partialResults:
    "Parte dos sites conectados está sem leitura recente. Pode haver outras ofertas além destas.",
  partialEmpty:
    "Nada foi encontrado, mas parte dos sites conectados está sem leitura recente. Pode haver ofertas que não aparecem aqui.",
  unavailable: "A busca está fora do ar no momento. Tente de novo em alguns minutos.",
  /** As UFs são as que têm ofertas que podem ir a agentes. */
  ambiguousCity: (states: readonly string[]) =>
    `Há ofertas em municípios com esse nome em mais de um estado: ${states.join(", ")}. Informe a UF no filtro state.`,
} as const;

export interface AgentSearchDependencies {
  db: Db;
  /** Regra de visibilidade, com a configuração e o relógio. */
  visibility: () => VisibilityRule;
  /** PUBLIC_URL, para o endereço absoluto das fotos. */
  publicUrl: string;
  /** Prazo da busca em ms (testes). */
  timeoutMs?: number;
  /** A busca falhou: só o código do erro, sem a consulta nem os filtros. */
  onFailure: (reason: string) => void;
}

const notSearched = (
  status: "needs_refinement" | "unavailable",
  message: string,
): SearchResult => ({ status, coverage: null, message, total: null, offset: null, offers: [] });

// ── Filtros ──────────────────────────────────────────────────────────────────────

/** A localidade a procurar; null quando, sem espaços e acentos soltos, não sobra texto. */
function localityOf(args: SearchArguments): string | null {
  const text = args.locality?.trim() ?? "";
  return text.normalize("NFD").replace(/\p{M}/gu, "").trim() === "" ? null : text;
}

/** Preço máximo em centavos, sem o erro de arredondamento da multiplicação. */
const toCents = (reais: number) => Math.floor(Number((reais * 100).toFixed(4)));

function filterConditions(args: SearchArguments, locality: string | null): SQL[] {
  const conditions: SQL[] = [];
  if (args.purpose) conditions.push(sql`${offers.purpose} = ${args.purpose}`);
  if (args.type) conditions.push(sql`${offers.type} = ${args.type}`);
  if (args.state) conditions.push(sql`${offers.state} = ${args.state}`);
  if (args.maxPrice !== undefined) {
    conditions.push(sql`${offers.priceCents} <= ${toCents(args.maxPrice)}`);
  }
  // Quartos não informados só entram com 0, que não filtra.
  if (args.minBedrooms) conditions.push(sql`${offers.bedrooms} >= ${args.minBedrooms}`);
  const withCondition = (purpose: "sale" | "rent", condition: string) =>
    sql`(${offers.purpose} = ${purpose} and ${offers.payload} -> 'conditions' @> ${JSON.stringify([condition])}::jsonb)`;
  if (args.acceptsFinancing) conditions.push(withCondition("sale", "acceptsFinancing"));
  if (args.acceptsPets) conditions.push(withCondition("rent", "acceptsPets"));
  if (locality !== null) {
    // strpos, e não LIKE: o texto é procurado como veio, e % e _ não são curingas. O
    // jsonb_to_record lê o payload uma vez só, e a quebra de linha separa os três campos. O
    // bairro e a referência só contam até location.precision: achar a oferta por um lugar que o
    // anunciante não autorizou mostrar também o revelaria.
    conditions.push(sql`exists (
      select 1 from jsonb_to_record(${offers.payload} -> 'location')
        as place(precision text, city text, neighborhood text, reference text)
      where strpos(
        lower(public.unaccent(concat_ws(E'\\n',
          place.city,
          case when place.precision in ('neighborhood', 'reference', 'point') then place.neighborhood end,
          case when place.precision in ('reference', 'point') then place.reference end))),
        (select lower(public.unaccent(${locality}::text)))) > 0)`);
  }
  return conditions;
}

// ── Consultas ────────────────────────────────────────────────────────────────────

/** Antes de cada consulta: lança se o prazo da busca venceu e dá ao banco só o que resta dele. */
type Deadline = () => Promise<void>;

/**
 * As UFs com ofertas que podem ir a agentes, quando a localidade é o nome exato de municípios em
 * mais de uma delas; senão, null. Os outros filtros não contam.
 */
async function ambiguousStates(
  db: Db,
  locality: string,
  rule: VisibilityRule,
  deadline: Deadline,
): Promise<string[] | null> {
  await deadline();
  const cities = await db
    .select({ code: municipalities.code })
    .from(municipalities)
    .where(eq(municipalities.nameKey, nameKey(locality)));
  if (cities.length < 2) return null;
  await deadline();
  const rows = await db
    .selectDistinct({ state: sql<string>`${municipalities.state}::text` })
    .from(offers)
    .innerJoin(siteConnections, eq(siteConnections.id, offers.siteId))
    .innerJoin(municipalities, eq(municipalities.code, offers.cityCode))
    .where(
      and(
        inArray(
          offers.cityCode,
          cities.map((city) => city.code),
        ),
        agentOfferCondition(rule),
      ),
    );
  const states = rows.map((row) => row.state).sort();
  return states.length > 1 ? states : null;
}

/**
 * Falta algum site? Uma conexão aprovada que autorizou agentes, ou que ainda não se sabe, sem
 * leitura completa nas últimas 24 horas, ou em SITE_STALE_AFTER, se menor, que já esconde as
 * ofertas do site. A leitura de antes da última autorização não conta: as ofertas dela não vão a
 * agentes. O site que não autorizou não falta (ADR-015, item 5).
 */
async function isPartial(db: Db, rule: VisibilityRule, deadline: Deadline): Promise<boolean> {
  await deadline();
  const ago = (ms: number) =>
    rule.now
      ? sql`${new Date(rule.now.getTime() - ms).toISOString()}::timestamptz`
      : sql`now() - ${ms} * interval '1 millisecond'`;
  const { lastSuccessAt, reconnectedAt } = siteConnections;
  const [site] = await db
    .select({ id: siteConnections.id })
    .from(siteConnections)
    .where(
      and(
        eq(siteConnections.status, "approved"),
        sql`${siteConnections.agentsAuthorized} is not false`,
        sql`(${lastSuccessAt} is null
          or ${lastSuccessAt} < ${ago(AGENT_OFFER_MAX_AGE_MS)}
          or ${lastSuccessAt} <= ${ago(rule.staleAfterMs ?? DEFAULT_SITE_STALE_AFTER_MS)}
          or ${lastSuccessAt} < ${reconnectedAt})`,
      ),
    )
    .limit(1);
  return site !== undefined;
}

/** Total das ofertas que atendem e os ids desta página, na ordem da publicação. */
async function findOffers(db: Db, where: SQL, limit: number, offset: number, deadline: Deadline) {
  await deadline();
  const ids = await db
    .select({ id: offers.id, total: sql<number>`count(*) over ()`.mapWith(Number) })
    .from(offers)
    .innerJoin(siteConnections, eq(siteConnections.id, offers.siteId))
    .where(where)
    .orderBy(sql`${offers.publishedAt} desc nulls last`, desc(offers.id))
    .limit(limit)
    .offset(offset);
  const [first] = ids;
  if (first) return { ids: ids.map((row) => row.id), total: first.total };
  if (offset === 0) return { ids: [], total: 0 };
  // Página depois do fim: sem linhas, o total não veio junto.
  await deadline();
  const [row] = await db
    .select({ total: count() })
    .from(offers)
    .innerJoin(siteConnections, eq(siteConnections.id, offers.siteId))
    .where(where);
  return { ids: [], total: row?.total ?? 0 };
}

/** O que a resposta usa do payload; a descrição e os contatos nem saem do banco. */
interface OfferData {
  url: string;
  condoFeeCents: number | null;
  iptu: { amountCents: number; period: "month" | "year" } | null;
  conditions: string[] | null;
  title: string;
  bedrooms: number | null;
  bathrooms: number | null;
  parkingSpaces: number | null;
  builtArea: number | null;
  landArea: number | null;
  location: { precision: string; city: string; state: string | null; neighborhood: string | null };
  advertiserName: string;
  advertiserCreci: string | null;
}

const fromPayload = (path: string) => sql`${offers.payload} #> ${sql.raw(`'{${path}}'`)}`;

async function loadOffers(
  db: Db,
  ids: string[],
  publicUrl: string,
  deadline: Deadline,
): Promise<AgentOffer[]> {
  if (ids.length === 0) return [];
  await deadline();
  const rows = await db
    .select({
      id: offers.id,
      site: siteConnections.baseUrl,
      offerId: offers.offerId,
      propertyId: offers.propertyId,
      purpose: offers.purpose,
      type: offers.type,
      priceCents: offers.priceCents,
      availabilityCheckedAt: offers.availabilityCheckedAt,
      confirmedAt: offers.confirmedAt,
      photos: copiedPhotosColumn(),
      data: jsonColumn(sql`jsonb_build_object(
        'url', ${fromPayload("url")},
        'condoFeeCents', ${fromPayload("condoFeeCents")},
        'iptu', ${fromPayload("iptu")},
        'conditions', ${fromPayload("conditions")},
        'title', ${fromPayload("property,title")},
        'bedrooms', ${fromPayload("property,bedrooms")},
        'bathrooms', ${fromPayload("property,bathrooms")},
        'parkingSpaces', ${fromPayload("property,parkingSpaces")},
        'builtArea', ${fromPayload("property,builtArea")},
        'landArea', ${fromPayload("property,landArea")},
        'location', jsonb_build_object(
          'precision', ${fromPayload("location,precision")},
          'city', ${fromPayload("location,city")},
          'state', ${fromPayload("location,state")},
          'neighborhood', ${fromPayload("location,neighborhood")}),
        'advertiserName', ${siteConnections.advertiser} -> 'name',
        'advertiserCreci', ${siteConnections.advertiser} -> 'creci')`),
    })
    .from(offers)
    .innerJoin(siteConnections, eq(siteConnections.id, offers.siteId))
    .where(inArray(offers.id, ids));
  const byId = new Map(rows.map((row) => [row.id, row]));
  return ids.flatMap((id) => {
    const row = byId.get(id);
    return row ? [offerView(row, row.data as unknown as OfferData, publicUrl)] : [];
  });
}

// ── Resposta ─────────────────────────────────────────────────────────────────────

interface OfferColumns {
  site: string;
  offerId: string;
  propertyId: string;
  purpose: "sale" | "rent";
  type: AgentOffer["type"];
  priceCents: number | null;
  availabilityCheckedAt: Date | null;
  confirmedAt: Date | null;
  photos: CopiedPhoto[] | null;
}

const toReais = (cents: number) => cents / 100;

/** A primeira foto da galeria, na cópia da vitrine; null sem foto ou com a vitrine em http. */
function photoUrl(photos: CopiedPhoto[] | null, publicUrl: string): string | null {
  const variants = buildCopiedPhotos(photos)[0]?.variants ?? [];
  const chosen = variants.findLast((variant) => variant.width <= PHOTO_WIDTH) ?? variants[0];
  return chosen && publicUrl.startsWith("https://") ? `${publicUrl}${chosen.url}` : null;
}

/** Cada campo é escrito aqui, um a um: o objeto do feed nunca é repassado. */
function offerView(row: OfferColumns, data: OfferData, publicUrl: string): AgentOffer {
  return {
    site: row.site,
    offerId: row.offerId,
    propertyId: row.propertyId,
    url: data.url,
    advertiser: { name: data.advertiserName, creci: data.advertiserCreci },
    purpose: row.purpose,
    price: toReais(row.priceCents as number),
    priceUnit: row.purpose === "sale" ? "total" : "month",
    condoFee: data.condoFeeCents === null ? null : toReais(data.condoFeeCents),
    iptu: data.iptu && { amount: toReais(data.iptu.amountCents), period: data.iptu.period },
    conditions: CONDITIONS.filter((condition) => data.conditions?.includes(condition)),
    type: row.type,
    title: data.title,
    bedrooms: data.bedrooms,
    bathrooms: data.bathrooms,
    parkingSpaces: data.parkingSpaces,
    builtArea: data.builtArea,
    landArea: data.landArea,
    city: data.location.city,
    state: data.location.state,
    // Até a precisão autorizada, pela mesma regra da página da oferta.
    neighborhood: buildLocation(data.location, null).neighborhood,
    photo: photoUrl(row.photos, publicUrl),
    availabilityCheckedAt: row.availabilityCheckedAt?.toISOString() ?? null,
    readAt: (row.confirmedAt as Date).toISOString(),
  };
}

// ── Busca ────────────────────────────────────────────────────────────────────────

async function search(
  db: Db,
  args: SearchArguments,
  deps: AgentSearchDependencies,
  deadline: Deadline,
): Promise<SearchResult> {
  // A que esperou demais por uma conexão para aqui, sem consultar nada.
  await deadline();
  const rule = deps.visibility();
  const locality = localityOf(args);
  if (locality !== null && args.state === undefined) {
    const states = await ambiguousStates(db, locality, rule, deadline);
    if (states) return notSearched("needs_refinement", MESSAGES.ambiguousCity(states));
  }
  const offset = args.offset ?? 0;
  // O teto soma as páginas: a que passaria da 50ª oferta é cortada.
  const limit = Math.min(args.limit ?? DEFAULT_LIMIT, MAX_OFFERS_PER_SEARCH - offset);
  const where = and(agentOfferCondition(rule), ...filterConditions(args, locality)) as SQL;
  const { ids, total } = await findOffers(db, where, limit, offset, deadline);
  const partial = await isPartial(db, rule, deadline);
  const empty = total === 0;
  return {
    status: empty ? "empty" : "results",
    coverage: partial ? "partial" : "complete",
    message: partial ? (empty ? MESSAGES.partialEmpty : MESSAGES.partialResults) : null,
    total,
    offset,
    offers: await loadOffers(db, ids, deps.publicUrl, deadline),
  };
}

class SearchTimeout extends Error {
  readonly code = "search_timeout";
}

/** Código do erro (SQLSTATE ou do driver), da causa quando o Drizzle o embrulha. */
function failureReason(err: unknown): string {
  for (let current = err; current instanceof Error; current = current.cause) {
    const { code } = current as { code?: unknown };
    if (typeof code === "string") return code;
  }
  return err instanceof Error ? err.name : "unknown";
}

/**
 * Busca as ofertas. Nunca lança: a falha do banco, ou o prazo vencido, é `unavailable`, e nunca
 * `empty`. As consultas veem o banco no mesmo instante (REPEATABLE READ), para `total`, ofertas e
 * cobertura concordarem. O prazo é da busca inteira: depois dele, o banco interrompe a consulta em
 * andamento, nenhuma outra começa, e a conexão volta para as páginas.
 */
export async function searchForAgents(
  args: SearchArguments,
  deps: AgentSearchDependencies,
): Promise<SearchResult> {
  if (!args.purpose && !args.type && localityOf(args) === null) {
    return notSearched("needs_refinement", MESSAGES.needsFilter);
  }
  const timeoutMs = deps.timeoutMs ?? SEARCH_TIMEOUT_MS;
  const endsAt = performance.now() + timeoutMs;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      deps.db.transaction(
        async (tx) => {
          const deadline = async () => {
            const left = Math.ceil(endsAt - performance.now());
            if (left <= 0) throw new SearchTimeout();
            await tx.execute(sql`select set_config('statement_timeout', ${String(left)}, true)`);
          };
          return search(tx as unknown as Db, args, deps, deadline);
        },
        { isolationLevel: "repeatable read", accessMode: "read only" },
      ),
      // Cobre também a espera por uma conexão, que o banco não mede.
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new SearchTimeout()), timeoutMs);
      }),
    ]);
  } catch (err) {
    deps.onFailure(failureReason(err));
    return notSearched("unavailable", MESSAGES.unavailable);
  } finally {
    clearTimeout(timer);
  }
}
