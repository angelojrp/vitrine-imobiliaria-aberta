import { fileURLToPath } from "node:url";
import { Liquid } from "liquidjs";

/** Templates do painel: embutidos, nunca sobrescritos pelo tema (ADR-006). */
export const PANEL_TEMPLATES = fileURLToPath(new URL("../../templates/panel", import.meta.url));

/**
 * Motor Liquid do painel, separado do público: só templates/panel, saída escapada por
 * padrão, sem filtros do tema e só com propriedades próprias dos objetos.
 */
export function createPanelEngine(): Liquid {
  return new Liquid({
    root: [PANEL_TEMPLATES],
    partials: [PANEL_TEMPLATES],
    layouts: [PANEL_TEMPLATES],
    extname: ".liquid",
    outputEscape: "escape",
    relativeReference: false,
    ownPropertyOnly: true,
    strictFilters: true,
    jsTruthy: false,
    cache: true,
  });
}
