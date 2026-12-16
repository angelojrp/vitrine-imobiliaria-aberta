import { and, count, eq, gt, gte, inArray, isNotNull, like, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { offerPublication, offers, releasedCities, siteConnections } from "../db/schema.js";
import { VISIBLE_STATUSES } from "../sites/states.js";

/** Padrão de SITE_STALE_AFTER (ADR-003, item 2): 72 horas. */
export const DEFAULT_SITE_STALE_AFTER_MS = 72 * 3_600_000;

/** Padrão de AVAILABILITY_MAX_AGE (ADR-001, item 7): 30 dias. */
export const DEFAULT_AVAILABILITY_MAX_AGE_MS = 30 * 24 * 3_600_000;

/**
 * Idade máxima da leitura de uma oferta que vai a um agente de IA: fixa, do contrato da busca
 * (ADR-015, item 4). FEED_READ_INTERVAL, de no máximo 6 h, fica sempre abaixo dela.
 */
export const AGENT_OFFER_MAX_AGE_MS = 24 * 3_600_000;

export interface VisibilityRule {
  /** SITE_STALE_AFTER da configuração; sem ele, o padrão de 72 h. */
  staleAfterMs?: number;
  /** AVAILABILITY_MAX_AGE da configuração; sem ele, o padrão de 30 dias. */
  availabilityMaxAgeMs?: number;
  /** Momento da consulta; sem ele, o now() do banco. */
  now?: Date;
}

/**
 * A publicação por município deixa a oferta aparecer (ADR-013): no modo `all`, sempre; no
 * `released`, só com o município dela liberado. A oferta sem município resolvido
 * (`city_code` nulo) não está em nenhum liberado. Sem a linha do modo, nada aparece.
 */
export function cityPublishedCondition(): SQL {
  return sql`(exists (select 1 from ${offerPublication} where ${offerPublication.mode} = 'all')
    or exists (select 1 from ${releasedCities} where ${releasedCities.cityCode} = ${offers.cityCode}))`;
}

/** Confirmação de disponibilidade dentro do prazo (ADR-001, item 7). */
export function availabilityConfirmedCondition(rule: VisibilityRule = {}): SQL {
  const maxAgeMs = rule.availabilityMaxAgeMs ?? DEFAULT_AVAILABILITY_MAX_AGE_MS;
  return rule.now
    ? sql`coalesce(${offers.availabilityCheckedAt}, ${offers.publishedAt}) > ${new Date(rule.now.getTime() - maxAgeMs).toISOString()}::timestamptz`
    : sql`coalesce(${offers.availabilityCheckedAt}, ${offers.publishedAt}) > now() - ${maxAgeMs} * interval '1 millisecond'`;
}

/**
 * A regra de visibilidade sem a parte do município: o que aparece quando o município da
 * oferta está publicado. Serve para as contagens do painel (src/cities/counts.ts), sobre
 * `offers` junto com `site_connections`. Consulta pública usa `visibleOfferCondition`.
 */
export function offerReadyCondition(rule: VisibilityRule = {}): SQL {
  const staleAfterMs = rule.staleAfterMs ?? DEFAULT_SITE_STALE_AFTER_MS;
  const freshSince = rule.now
    ? gt(siteConnections.lastSuccessAt, new Date(rule.now.getTime() - staleAfterMs))
    : sql`${siteConnections.lastSuccessAt} > now() - ${staleAfterMs} * interval '1 millisecond'`;
  return and(
    eq(offers.status, "active"),
    inArray(siteConnections.status, [...VISIBLE_STATUSES]),
    freshSince,
    availabilityConfirmedCondition(rule),
    isNotNull(offers.photosReadyAt),
  ) as SQL;
}

/**
 * Regra de visibilidade das ofertas nas páginas públicas (ADR-003; blueprint de
 * backend, `visibility`). Toda consulta pública usa esta condição, sobre `offers`
 * junto com `site_connections`; nenhuma rota escreve o filtro à mão.
 *
 * Hoje: oferta ativa (não é marcador) E conexão `approved` E leitura bem-sucedida há
 * menos de SITE_STALE_AFTER (site parado: as ofertas ficam guardadas e escondidas até
 * a próxima leitura bem-sucedida, #5) E confirmação de disponibilidade recente
 * (`coalesce(availability_checked_at, published_at)` há menos de AVAILABILITY_MAX_AGE, #6)
 * E fotos prontas (`photos_ready_at`, mantida por src/photos/; ADR-011, item 5)
 * E município publicado (`cityPublishedCondition`, ADR-013).
 * Ofertas de conexões `pending` e `suspended` ficam gravadas e escondidas; `rejected`
 * e `ended` já foram retiradas.
 */
export function visibleOfferCondition(rule: VisibilityRule = {}): SQL {
  return and(offerReadyCondition(rule), cityPublishedCondition()) as SQL;
}

/**
 * A `url` como a resposta do contrato da busca a aceita: `https://` em minúsculas, sem nenhum
 * espaço (os mesmos do `\s` do JSON Schema) e com até 2.000 caracteres. O feed é mais tolerante.
 */
const AGENT_URL_PATTERN =
  "^https://[^\\s\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]+$";
const AGENT_URL_MAX_LENGTH = 2000;

/**
 * O endereço do anúncio está na mesma origem do site (em minúsculas e sem a porta padrão do
 * https) e cabe na resposta. A subconsulta com OFFSET 0 lê o payload uma vez só por oferta: é a
 * parte cara da busca (#88).
 */
const listingAtSite = sql`(
  select regexp_replace(lower(substring(listing.url from '^[^:/?#]+://[^/?#]+')), ':443$', '') = ${siteConnections.baseUrl}
    and listing.url ~ ${AGENT_URL_PATTERN}
    and char_length(listing.url) <= ${AGENT_URL_MAX_LENGTH}
  from (select ${offers.payload} ->> 'url' as url offset 0) as listing)`;

/**
 * Regra única das ofertas que podem ir a um agente de IA (ADR-015, item 4; blueprint de
 * backend, `agent_visibility`): a das páginas públicas, inteira, E a marca `shareWithAgents`
 * da última leitura, numa conexão que o próprio corretor autorizou (a de um adaptador nunca vai,
 * ADR-017, item 5), E a leitura da oferta há no máximo 24 horas (`confirmed_at`, da página ou
 * da busca por ids) E o site em https com o anúncio na **mesma origem** dele,
 * num endereço que o schema da resposta aceita. Tudo isso fica na regra, e não na montagem da
 * resposta, para `total` contar só o que pode sair.
 *
 * Todo caminho até um agente usa esta condição, sobre `offers` junto com `site_connections`;
 * nenhuma rota escreve o filtro à mão. Ela é mais estreita que a das páginas: a oferta que não
 * passa aqui continua na vitrine. O que falta ou não se reconhece deixa a oferta de fora.
 */
export function agentOfferCondition(rule: VisibilityRule = {}): SQL {
  const readSince = rule.now
    ? gte(offers.confirmedAt, new Date(rule.now.getTime() - AGENT_OFFER_MAX_AGE_MS))
    : sql`${offers.confirmedAt} >= now() - ${AGENT_OFFER_MAX_AGE_MS} * interval '1 millisecond'`;
  return and(
    visibleOfferCondition(rule),
    eq(siteConnections.kind, "oauth"),
    eq(offers.shareWithAgents, true),
    readSince,
    like(siteConnections.baseUrl, "https://%"),
    listingAtSite,
  ) as SQL;
}

/**
 * Quantas ofertas de cada site podem ir a agentes agora, pela regra inteira (o painel diz quem
 * está na busca). Site sem nenhuma não aparece no mapa.
 */
export async function countAgentOffersBySite(
  db: Db,
  siteIds: string[],
  rule: VisibilityRule = {},
): Promise<Map<string, number>> {
  if (siteIds.length === 0) return new Map();
  const rows = await db
    .select({ siteId: offers.siteId, total: count() })
    .from(offers)
    .innerJoin(siteConnections, eq(siteConnections.id, offers.siteId))
    .where(and(inArray(offers.siteId, siteIds), agentOfferCondition(rule)))
    .groupBy(offers.siteId);
  return new Map(rows.map((row) => [row.siteId, row.total]));
}

/** Ofertas visíveis, com a conexão junto, para as consultas públicas acrescentarem filtros. */
export function visibleOffers(db: Db, extra?: SQL, rule: VisibilityRule = {}) {
  return db
    .select({
      id: offers.id,
      slug: offers.slug,
      siteId: offers.siteId,
      offerId: offers.offerId,
      cityCode: offers.cityCode,
      type: offers.type,
      purpose: offers.purpose,
      priceCents: offers.priceCents,
      sourceUpdatedAt: offers.sourceUpdatedAt,
    })
    .from(offers)
    .innerJoin(siteConnections, eq(siteConnections.id, offers.siteId))
    .where(extra ? and(visibleOfferCondition(rule), extra) : visibleOfferCondition(rule));
}

/** Quantas ofertas as páginas públicas mostram agora (o contador do início do painel). */
export async function countVisibleOffers(db: Db, rule: VisibilityRule = {}): Promise<number> {
  const [row] = await db
    .select({ total: count() })
    .from(offers)
    .innerJoin(siteConnections, eq(siteConnections.id, offers.siteId))
    .where(visibleOfferCondition(rule));
  return row?.total ?? 0;
}
