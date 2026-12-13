import {
  type CityCounts,
  nearThreshold,
  type PublicationCounts,
  type ThresholdLevel,
  thresholdLevel,
} from "../cities/counts.js";
import type { PublicationThreshold } from "../cities/publication.js";
import {
  MAX_THRESHOLD_ADVERTISERS,
  MAX_THRESHOLD_OFFERS,
  type PublicationMode,
} from "../db/schema.js";

/** Modelos de visão da tela de municípios do painel (ADR-013, #132). */

export const CITIES_PATH = "/painel/municipios";
export const MODE_PATH = `${CITIES_PATH}/modo`;
export const THRESHOLD_PATH = `${CITIES_PATH}/limite`;

/** Valor do modo na URL (português). */
export const MODE_SLUGS: Readonly<Record<PublicationMode, string>> = {
  all: "todos",
  released: "liberados",
};

export const MODE_LABELS: Readonly<Record<PublicationMode, string>> = {
  all: "Todos os municípios",
  released: "Só os liberados",
};

export function modeFromSlug(slug: unknown): PublicationMode | null {
  if (typeof slug !== "string") return null;
  return (
    (Object.keys(MODE_SLUGS) as PublicationMode[]).find((mode) => MODE_SLUGS[mode] === slug) ?? null
  );
}

export type CityAction = "release" | "close";

export const CITY_ACTION_SLUGS: Readonly<Record<CityAction, string>> = {
  release: "liberar",
  close: "fechar",
};

export function cityActionUrl(code: number, action: CityAction): string {
  return `${CITIES_PATH}/${code}/${CITY_ACTION_SLUGS[action]}`;
}

/** "1 oferta", "2 ofertas". */
export function plural(total: number, one: string, many: string): string {
  return `${total.toLocaleString("pt-BR")} ${total === 1 ? one : many}`;
}

const offersText = (total: number) => plural(total, "oferta", "ofertas");
const advertisersText = (total: number) => plural(total, "anunciante", "anunciantes");

const LEVEL_LABELS: Readonly<Record<ThresholdLevel, string | null>> = {
  reached: "Atingiu o limite",
  near: "Perto do limite",
  below: null,
};

const LEVEL_ORDER: Readonly<Record<ThresholdLevel, number>> = { reached: 0, near: 1, below: 2 };

export interface CityRowView {
  code: number;
  name: string;
  state: string;
  released: boolean;
  level: ThresholdLevel;
  levelLabel: string | null;
  /** Anunciantes e ofertas com ofertas guardadas. */
  advertisers: number;
  offers: number;
  confirmed: number;
  /** O que se compara com o limite: o que apareceria com o município aberto. */
  readyAdvertisers: number;
  readyOffers: number;
  visibleOffers: number;
  hiddenOffers: number;
  action: { url: string; label: string };
}

function cityRow(city: CityCounts, threshold: PublicationThreshold): CityRowView {
  const level = thresholdLevel(city.ready, threshold);
  const action: CityAction = city.released ? "close" : "release";
  return {
    code: city.code,
    name: city.name,
    state: city.state,
    released: city.released,
    level,
    levelLabel: LEVEL_LABELS[level],
    advertisers: city.stored.advertisers,
    offers: city.stored.offers,
    confirmed: city.stored.confirmed,
    readyAdvertisers: city.ready.advertisers,
    readyOffers: city.ready.offers,
    visibleOffers: city.visible.offers,
    hiddenOffers: city.hidden.offers,
    action: {
      url: cityActionUrl(city.code, action),
      label: action === "release" ? "Liberar" : "Fechar",
    },
  };
}

/**
 * Primeiro o que pede decisão: os fechados (os que atingiram o limite, depois os que estão
 * perto), com mais ofertas prontas na frente; os liberados no fim.
 */
function byDecision(a: CityRowView, b: CityRowView): number {
  return (
    Number(a.released) - Number(b.released) ||
    LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level] ||
    b.readyOffers - a.readyOffers
  );
}

export function citiesView(counts: PublicationCounts) {
  const released = counts.mode === "released";
  const target: PublicationMode = released ? "all" : "released";
  return {
    modeLabel: MODE_LABELS[counts.mode],
    released,
    nothingReleased: released && !counts.cities.some((city) => city.released),
    changeModeUrl: `${MODE_PATH}?modo=${MODE_SLUGS[target]}`,
    changeModeLabel: MODE_LABELS[target].toLowerCase(),
    threshold: counts.threshold,
    near: nearThreshold(counts.threshold),
    maxAdvertisers: MAX_THRESHOLD_ADVERTISERS,
    maxOffers: MAX_THRESHOLD_OFFERS,
    // A ordem por nome, que vem da contagem, desempata.
    cities: counts.cities.map((city) => cityRow(city, counts.threshold)).sort(byDecision),
    unresolved: {
      total: counts.unresolved.stored.offers,
      visible: counts.unresolved.visible.offers,
    },
  };
}

/** A confirmação de liberar ou fechar: o que muda na vitrine, no modo em vigor. */
export function cityConfirmView(
  city: { code: number; name: string; state: string },
  counts: PublicationCounts,
  action: CityAction,
) {
  const found = counts.cities.find((entry) => entry.code === city.code);
  const ready = found?.ready.offers ?? 0;
  const stored = found?.stored.offers ?? 0;
  const label = `${city.name} (${city.state})`;
  const effects: string[] = [];
  if (counts.mode === "all") {
    effects.push(
      "O modo atual é todos os municípios: nada muda na vitrine agora. A lista de liberados passa a valer quando o modo for só os liberados.",
    );
  } else if (action === "release") {
    effects.push(
      ready === 0
        ? "Nenhuma oferta deste município está pronta para aparecer agora. Elas aparecem quando estiverem, sem outra ação."
        : `${offersText(ready)} ${ready === 1 ? "passa" : "passam"} a aparecer na vitrine na próxima requisição.`,
    );
  } else {
    const visible = found?.visible.offers ?? 0;
    effects.push(
      `${offersText(visible)} ${visible === 1 ? "deixa" : "deixam"} de aparecer. As páginas do município e dessas ofertas passam a responder 404.`,
    );
    effects.push(
      "Nada é apagado: as ofertas continuam sendo lidas e voltam com os mesmos endereços se você liberar de novo.",
    );
  }
  return {
    label,
    title: action === "release" ? `Liberar ${label}?` : `Fechar ${label}?`,
    button: action === "release" ? "Liberar o município" : "Fechar o município",
    danger: action === "close" && counts.mode === "released",
    summary:
      stored > 0 && found
        ? `Ofertas guardadas: ${stored.toLocaleString("pt-BR")}, de ${advertisersText(found.stored.advertisers)}.`
        : "Nenhuma oferta guardada neste município.",
    effects,
    url: cityActionUrl(city.code, action),
  };
}

/** A confirmação da mudança de modo: quantas ofertas aparecem antes e depois. */
export function modeConfirmView(counts: PublicationCounts, mode: PublicationMode) {
  const releasedCities = counts.cities.filter((city) => city.released);
  const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
  const now = sum(counts.cities.map((c) => c.visible.offers)) + counts.unresolved.visible.offers;
  const after =
    mode === "released"
      ? sum(releasedCities.map((c) => c.ready.offers))
      : sum(counts.cities.map((c) => c.ready.offers)) + counts.unresolved.ready.offers;

  let warning: string | null = null;
  if (mode === "released" && releasedCities.length === 0) {
    warning =
      "Nenhum município está liberado: a vitrine ficará sem nenhuma oferta até você liberar algum.";
  } else if (mode === "released" && after === 0) {
    warning = "Os municípios liberados não têm ofertas prontas: a vitrine ficará sem ofertas.";
  }
  return {
    title: `Mudar o modo para ${MODE_LABELS[mode].toLowerCase()}?`,
    mode: MODE_SLUGS[mode],
    action: MODE_PATH,
    releasedCities: plural(releasedCities.length, "município liberado", "municípios liberados"),
    now: offersText(now),
    after: offersText(after),
    unresolved:
      mode === "released" && counts.unresolved.ready.offers > 0
        ? counts.unresolved.ready.offers
        : null,
    warning,
  };
}
