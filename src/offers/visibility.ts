import { and, eq, gt, inArray, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { offers, siteConnections } from "../db/schema.js";
import { VISIBLE_STATUSES } from "../sites/states.js";

/** Padrão de SITE_STALE_AFTER (ADR-003, item 2): 72 horas. */
export const DEFAULT_SITE_STALE_AFTER_MS = 72 * 3_600_000;

export interface VisibilityRule {
  /** SITE_STALE_AFTER da configuração; sem ele, o padrão de 72 h. */
  staleAfterMs?: number;
  /** Momento da consulta; sem ele, o now() do banco. */
  now?: Date;
}

/**
 * Regra de visibilidade das ofertas nas páginas públicas (ADR-003; blueprint de
 * backend, `visibility`). Toda consulta pública usa esta condição, sobre `offers`
 * junto com `site_connections`; nenhuma rota escreve o filtro à mão.
 *
 * Hoje: oferta ativa (não é marcador) E conexão `approved` E leitura bem-sucedida há
 * menos de SITE_STALE_AFTER (site parado: as ofertas ficam guardadas e escondidas até
 * a próxima leitura bem-sucedida, #5). Ofertas de conexões `pending` e `suspended`
 * ficam gravadas e escondidas; `rejected` e `ended` já foram retiradas. A #6
 * acrescenta a idade da confirmação de disponibilidade (AVAILABILITY_MAX_AGE), aqui e
 * nos testes.
 */
export function visibleOfferCondition(rule: VisibilityRule = {}): SQL {
  const staleAfterMs = rule.staleAfterMs ?? DEFAULT_SITE_STALE_AFTER_MS;
  const freshSince = rule.now
    ? gt(siteConnections.lastSuccessAt, new Date(rule.now.getTime() - staleAfterMs))
    : sql`${siteConnections.lastSuccessAt} > now() - ${staleAfterMs} * interval '1 millisecond'`;
  return and(
    eq(offers.status, "active"),
    inArray(siteConnections.status, [...VISIBLE_STATUSES]),
    freshSince,
  ) as SQL;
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
