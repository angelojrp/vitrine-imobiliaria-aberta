import type { Db } from "../db/client.js";
import { offerPublication } from "../db/schema.js";

/**
 * Lista de ofertas em memória do web, com validade curta (a lista de municípios, o início e
 * o sitemap). O worker é outro processo, sem canal com o web: o que ele grava aparece quando
 * a validade acaba. Já uma mudança do operador (liberar ou fechar um município, mudar o
 * modo; ADR-013) vale na requisição seguinte: ela sobe `offer_publication.revision`, e cada
 * leitura confere a revisão antes de usar o que está guardado.
 *
 * A revisão é lida antes da lista. Se uma mudança entra no meio, o valor fica marcado com a
 * revisão antiga e é refeito no pedido seguinte. Com `ttlMs` 0, não guarda nada.
 */
export class OfferCache<T> {
  private cached: { at: number; revision: number | null; value: T } | null = null;

  constructor(
    private readonly db: Db,
    private readonly load: () => Promise<T>,
    private readonly ttlMs: number,
  ) {}

  async get(): Promise<T> {
    if (this.ttlMs <= 0) return this.load();
    const [row] = await this.db
      .select({ revision: offerPublication.revision })
      .from(offerPublication);
    const revision = row?.revision ?? null;
    const now = Date.now();
    const { cached } = this;
    if (cached && cached.revision === revision && now - cached.at < this.ttlMs) {
      return cached.value;
    }
    const value = await this.load();
    this.cached = { at: now, revision, value };
    return value;
  }
}
