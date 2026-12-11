import { and, eq, inArray, type SQL } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { offers, siteConnections } from "../db/schema.js";
import { VISIBLE_STATUSES } from "../sites/states.js";

/**
 * Regra de visibilidade das ofertas nas páginas públicas (ADR-003; blueprint de
 * backend, `visibility`). Toda consulta pública usa esta condição, sobre `offers`
 * junto com `site_connections`; nenhuma rota escreve o filtro à mão.
 *
 * Hoje: oferta ativa (não é marcador) E conexão `approved`. Ofertas de conexões
 * `pending` e `suspended` ficam gravadas e escondidas; `rejected` e `ended` já foram
 * retiradas. A #5 acrescenta o site parado (SITE_STALE_AFTER) e a #6, a idade da
 * confirmação de disponibilidade (AVAILABILITY_MAX_AGE), aqui e nos testes.
 */
export function visibleOfferCondition(): SQL {
  return and(
    eq(offers.status, "active"),
    inArray(siteConnections.status, [...VISIBLE_STATUSES]),
  ) as SQL;
}

/** Ofertas visíveis, com a conexão junto, para as consultas públicas acrescentarem filtros. */
export function visibleOffers(db: Db, extra?: SQL) {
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
    .where(extra ? and(visibleOfferCondition(), extra) : visibleOfferCondition());
}
