import {
  and,
  asc,
  count,
  countDistinct,
  eq,
  inArray,
  isNotNull,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { Db } from "../db/client.js";
import { municipalities, offers, releasedCities, siteConnections } from "../db/schema.js";
import {
  availabilityConfirmedCondition,
  offerReadyCondition,
  type VisibilityRule,
  visibleOfferCondition,
} from "../offers/visibility.js";
import { loadPublication, type Publication, type PublicationThreshold } from "./publication.js";

/**
 * Contagem por município (ADR-013, #132): a única que o painel e a API de leitura (#128)
 * usam. Conta só ofertas ativas (marcador não é oferta guardada), e o anunciante é o site.
 * O que aparece e o que está pronto para aparecer saem das condições de
 * src/offers/visibility.ts, sem filtro próprio.
 */

export interface OfferTally {
  advertisers: number;
  offers: number;
}

export interface CityTally {
  /** Tudo o que está guardado, de qualquer conexão. */
  stored: OfferTally & {
    /** As que têm a disponibilidade confirmada dentro do prazo. */
    confirmed: number;
  };
  /** O que aparece com o município publicado: passa em toda a regra menos a do município. */
  ready: OfferTally;
  /** O que as páginas públicas mostram agora. */
  visible: OfferTally;
  /** O que está guardado sem aparecer, por qualquer motivo. */
  hidden: OfferTally;
}

export interface CityCounts extends CityTally {
  /** Código do IBGE. */
  code: number;
  name: string;
  state: string;
  released: boolean;
}

export interface PublicationCounts extends Publication {
  /** Municípios com ofertas guardadas ou liberados, por nome. */
  cities: CityCounts[];
  /** Ofertas sem município resolvido (ADR-005). */
  unresolved: CityTally;
}

const emptyTally = (): CityTally => ({
  stored: { advertisers: 0, offers: 0, confirmed: 0 },
  ready: { advertisers: 0, offers: 0 },
  visible: { advertisers: 0, offers: 0 },
  hidden: { advertisers: 0, offers: 0 },
});

const offersWhere = (condition: SQL) => sql`count(*) filter (where ${condition})`.mapWith(Number);

const advertisersWhere = (condition: SQL) =>
  sql`count(distinct ${offers.siteId}) filter (where ${condition})`.mapWith(Number);

/** O modo, o limite e as contagens, lidos do mesmo instante do banco. */
export async function countByCity(db: Db, rule: VisibilityRule = {}): Promise<PublicationCounts> {
  const ready = offerReadyCondition(rule);
  const visible = visibleOfferCondition(rule);
  // `is not true`: a condição dá null para o site nunca lido e a oferta sem data.
  const hidden = sql`(${visible}) is not true`;

  return db.transaction(
    async (tx) => {
      const publication = await loadPublication(tx);
      const rows = await tx
        .select({
          code: offers.cityCode,
          storedAdvertisers: countDistinct(offers.siteId),
          storedOffers: count(),
          storedConfirmed: offersWhere(availabilityConfirmedCondition(rule)),
          readyAdvertisers: advertisersWhere(ready),
          readyOffers: offersWhere(ready),
          visibleAdvertisers: advertisersWhere(visible),
          visibleOffers: offersWhere(visible),
          hiddenAdvertisers: advertisersWhere(hidden),
          hiddenOffers: offersWhere(hidden),
        })
        .from(offers)
        .innerJoin(siteConnections, eq(siteConnections.id, offers.siteId))
        .where(eq(offers.status, "active"))
        .groupBy(offers.cityCode);

      const tallies = new Map<number | null, CityTally>(
        rows.map((row) => [
          row.code,
          {
            stored: {
              advertisers: row.storedAdvertisers,
              offers: row.storedOffers,
              confirmed: row.storedConfirmed,
            },
            ready: { advertisers: row.readyAdvertisers, offers: row.readyOffers },
            visible: { advertisers: row.visibleAdvertisers, offers: row.visibleOffers },
            hidden: { advertisers: row.hiddenAdvertisers, offers: row.hiddenOffers },
          },
        ]),
      );
      const withOffers = [...tallies.keys()].filter((code): code is number => code !== null);

      const found = await tx
        .select({
          code: municipalities.code,
          name: municipalities.name,
          state: municipalities.state,
          releasedCode: releasedCities.cityCode,
        })
        .from(municipalities)
        .leftJoin(releasedCities, eq(releasedCities.cityCode, municipalities.code))
        .where(or(inArray(municipalities.code, withOffers), isNotNull(releasedCities.cityCode)))
        .orderBy(asc(municipalities.name), asc(municipalities.state));

      return {
        ...publication,
        cities: found.map(({ releasedCode, ...city }) => ({
          ...city,
          released: releasedCode !== null,
          ...(tallies.get(city.code) ?? emptyTally()),
        })),
        unresolved: tallies.get(null) ?? emptyTally(),
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

/** Ofertas guardadas de um site num município e, delas, as que aparecem agora. */
export interface SiteCityCount {
  siteId: string;
  /** null: as ofertas sem município resolvido (ADR-005). */
  city: { code: number; name: string; state: string } | null;
  stored: number;
  visible: number;
}

/**
 * A mesma contagem, aberta por site, para a API de leitura (ADR-014): somados, os sites de um
 * município dão o `stored.offers` e o `visible.offers` de `countByCity`.
 */
export async function countBySite(
  db: Pick<Db, "select">,
  siteIds: readonly string[],
  rule: VisibilityRule = {},
): Promise<SiteCityCount[]> {
  if (siteIds.length === 0) return [];
  return db
    .select({
      siteId: offers.siteId,
      city: {
        code: municipalities.code,
        name: municipalities.name,
        state: municipalities.state,
      },
      stored: count(),
      visible: offersWhere(visibleOfferCondition(rule)),
    })
    .from(offers)
    .innerJoin(siteConnections, eq(siteConnections.id, offers.siteId))
    .leftJoin(municipalities, eq(municipalities.code, offers.cityCode))
    .where(and(eq(offers.status, "active"), inArray(offers.siteId, [...siteIds])))
    .groupBy(offers.siteId, municipalities.code)
    .orderBy(asc(municipalities.code));
}

/** Situação do município diante do limite de referência. */
export type ThresholdLevel = "reached" | "near" | "below";

/**
 * "Perto" do limite: pelo menos esta fração dos anunciantes e das ofertas pedidos,
 * arredondada para baixo (3 anunciantes pedidos: a partir de 2) e nunca zero.
 */
export const NEAR_THRESHOLD_RATIO = 0.75;

/** O mínimo de anunciantes e de ofertas prontas para o município contar como perto. */
export function nearThreshold(threshold: PublicationThreshold): PublicationThreshold {
  const floor = (wanted: number) => Math.max(1, Math.floor(wanted * NEAR_THRESHOLD_RATIO));
  return { advertisers: floor(threshold.advertisers), offers: floor(threshold.offers) };
}

/**
 * Compara o que o município mostraria se estivesse aberto (`ready`) com o limite. Vale o
 * par: chegar só aos anunciantes, ou só às ofertas, não conta.
 */
export function thresholdLevel(ready: OfferTally, threshold: PublicationThreshold): ThresholdLevel {
  const reaches = (wanted: PublicationThreshold) =>
    ready.advertisers >= wanted.advertisers && ready.offers >= wanted.offers;
  if (reaches(threshold)) return "reached";
  return reaches(nearThreshold(threshold)) ? "near" : "below";
}
