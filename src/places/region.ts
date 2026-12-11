import { inArray } from "drizzle-orm";
import type { MarketplaceConfig } from "../config.js";
import type { Db } from "../db/client.js";
import { municipalities, states } from "../db/schema.js";

/**
 * Confere MARKETPLACE_REGION_STATES e MARKETPLACE_REGION_CITIES contra a tabela do
 * IBGE (ADR-005, ADR-008). Devolve um problema por variável, com as posições dos
 * itens desconhecidos, no formato dos erros de configuração.
 */
export async function checkMarketplaceRegion(
  db: Db,
  marketplace: Pick<MarketplaceConfig, "regionStates" | "regionCities">,
): Promise<string[]> {
  const problems: string[] = [];
  const positions = <T>(list: T[], known: Set<T>) =>
    list.flatMap((item, index) => (known.has(item) ? [] : [index + 1]));

  if (marketplace.regionStates.length > 0) {
    const rows = await db
      .select({ abbr: states.abbr })
      .from(states)
      .where(inArray(states.abbr, marketplace.regionStates));
    const unknown = positions(marketplace.regionStates, new Set(rows.map((r) => r.abbr)));
    if (unknown.length > 0) {
      problems.push(
        `MARKETPLACE_REGION_STATES: UF fora da tabela do IBGE (posição ${unknown.join(", ")})`,
      );
    }
  }
  if (marketplace.regionCities.length > 0) {
    const rows = await db
      .select({ code: municipalities.code })
      .from(municipalities)
      .where(inArray(municipalities.code, marketplace.regionCities));
    const unknown = positions(marketplace.regionCities, new Set(rows.map((r) => r.code)));
    if (unknown.length > 0) {
      problems.push(
        `MARKETPLACE_REGION_CITIES: município fora da tabela do IBGE (posição ${unknown.join(", ")})`,
      );
    }
  }
  return problems;
}
