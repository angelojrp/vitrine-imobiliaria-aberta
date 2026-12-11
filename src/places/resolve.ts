import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { municipalities } from "../db/schema.js";
import { nameKey } from "./normalize.js";

/**
 * Resolução do município de uma oferta pela tabela do IBGE (ADR-005, item 2):
 *
 * 1. `cityCode` preenchido e existente na tabela;
 * 2. senão, `name_key` da `city` dentro da `state` informada;
 * 3. sem `state`, o nome só se for único no país;
 * 4. senão, null (a leitura registra o aviso).
 *
 * O cache vale por leitura: o mesmo feed repete o município em quase todas as ofertas.
 */

export interface ResolvedCity {
  code: number;
  state: string;
}

export interface CityInput {
  cityCode: number | null;
  city: string;
  state: string | null;
}

type Executor = Pick<Db, "select">;

export class CityResolver {
  private readonly cache = new Map<string, ResolvedCity | null>();

  constructor(private readonly db: Executor) {}

  async resolve(input: CityInput): Promise<ResolvedCity | null> {
    const key = `${input.cityCode ?? ""}|${input.state ?? ""}|${nameKey(input.city)}`;
    if (this.cache.has(key)) return this.cache.get(key) ?? null;
    const found = await this.lookup(input);
    this.cache.set(key, found);
    return found;
  }

  private async lookup(input: CityInput): Promise<ResolvedCity | null> {
    const columns = { code: municipalities.code, state: municipalities.state };
    if (input.cityCode !== null) {
      const [byCode] = await this.db
        .select(columns)
        .from(municipalities)
        .where(eq(municipalities.code, input.cityCode));
      if (byCode) return byCode;
    }
    const key = nameKey(input.city);
    if (key === "") return null;
    if (input.state !== null) {
      const [byName] = await this.db
        .select(columns)
        .from(municipalities)
        .where(and(eq(municipalities.nameKey, key), eq(municipalities.state, input.state)));
      return byName ?? null;
    }
    const matches = await this.db
      .select(columns)
      .from(municipalities)
      .where(eq(municipalities.nameKey, key))
      .limit(2);
    return matches.length === 1 ? (matches[0] as ResolvedCity) : null;
  }
}
