import { type CityTally, countByCity } from "../cities/counts.js";
import type { PublicationThreshold } from "../cities/publication.js";
import type { Db } from "../db/client.js";
import type { PublicationMode } from "../db/schema.js";
import type { VisibilityRule } from "../offers/visibility.js";
import { API_VERSION, type PageRequest, slicePage } from "./page.js";

/** GET /api/v1/municipios (ADR-014): os números da tela de municípios do painel. */

/** A chave do cursor: o código do IBGE. */
export const CITY_KEY = /^\d{7}$/;

export interface CityDocument extends CityTally {
  code: number;
  name: string;
  state: string;
  released: boolean;
}

export interface CitiesDocument {
  version: string;
  generatedAt: string;
  publicationMode: PublicationMode;
  threshold: PublicationThreshold;
  /** Ofertas sem município resolvido. */
  unresolved: CityTally;
  cities: CityDocument[];
  nextCursor: string | null;
}

export async function citiesDocument(
  db: Db,
  rule: VisibilityRule,
  page: PageRequest,
  now: Date,
): Promise<CitiesDocument> {
  const counts = await countByCity(db, rule);
  const after = page.after === null ? 0 : Number(page.after);
  const rest = counts.cities.filter((city) => city.code > after).sort((a, b) => a.code - b.code);
  const { items, nextCursor } = slicePage(rest, page.limit, (city) => String(city.code));
  return {
    version: API_VERSION,
    generatedAt: now.toISOString(),
    publicationMode: counts.mode,
    threshold: counts.threshold,
    unresolved: counts.unresolved,
    // Campo a campo: o que a contagem ganhar depois não sai sem entrar no contrato.
    cities: items.map(({ code, name, state, released, stored, ready, visible, hidden }) => ({
      code,
      name,
      state,
      released,
      stored,
      ready,
      visible,
      hidden,
    })),
    nextCursor,
  };
}
