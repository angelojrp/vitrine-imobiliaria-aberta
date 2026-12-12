import type { ReadWarning } from "../db/schema.js";
import type { StoredOffers } from "../offers/store.js";
import { MAX_READ_WARNINGS, type ReadRecord } from "../sites/reads.js";
import { type CheckedFeed, type OfferRejection, REJECTION_LABELS } from "./contract.js";

/** Contagens de uma passada, para o resultado, o log e o histórico. */
export interface PassCounts {
  /** Páginas lidas e gravadas, inclusive as de antes de um recomeço. */
  pages: number;
  /** Ofertas nas páginas (válidas e recusadas). */
  seen: number;
  inserted: number;
  /** Alteradas, inclusive marcadores que voltaram ao feed. */
  updated: number;
  unchanged: number;
  rejected: number;
  /** Ofertas sem município resolvido (ADR-005). */
  unresolvedCities: number;
  discardedPhotos: number;
}

/** O que conta de uma gravação, sem as retiradas (que só existem nas buscas). */
type StoredCounts = Omit<StoredOffers, "removed">;

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * O que uma leitura fez até agora, resposta a resposta (ADR-009, item 8): as páginas de uma
 * passada ou as buscas de um grupo de avisos. Só contagens, ids e motivos: nenhum dado das
 * ofertas fica em memória entre os pedidos.
 */
export class PassTally {
  private pages = 0;
  private lookupCount = 0;
  private removedCount = 0;
  private inserted = 0;
  private updated = 0;
  private seen = 0;
  private unchanged = 0;
  private discardedPhotos = 0;
  private unresolvedCities = 0;
  private rejectedBy = new Map<OfferRejection, number>();
  private rejections: ReadWarning[] = [];
  private unresolved: ReadWarning[] = [];

  /** Buscas por ids respondidas. */
  get lookups(): number {
    return this.lookupCount;
  }

  /** Ofertas retiradas pelas buscas por ids. */
  get removed(): number {
    return this.removedCount;
  }

  /** Soma uma página gravada. */
  add(checked: CheckedFeed, stored: StoredCounts): void {
    this.pages += 1;
    this.addOffers(checked, stored);
  }

  /** Soma uma página pedida só pelo anunciante ou para conferir a chave, sem as ofertas. */
  addProbe(): void {
    this.pages += 1;
  }

  /** Soma uma busca por ids gravada. */
  addLookup(checked: CheckedFeed, stored: StoredOffers): void {
    this.lookupCount += 1;
    this.removedCount += stored.removed;
    this.addOffers(checked, stored);
  }

  private addOffers(checked: CheckedFeed, stored: StoredCounts): void {
    this.inserted += stored.inserted;
    this.updated += stored.updated;
    this.unchanged += stored.unchanged;
    this.seen += checked.valid.length + checked.rejected.length;
    this.discardedPhotos += checked.discardedPhotos;
    this.unresolvedCities += stored.unresolvedOfferIds.length;
    for (const { offerId, reason } of checked.rejected) {
      this.rejectedBy.set(reason, (this.rejectedBy.get(reason) ?? 0) + 1);
      if (this.rejections.length < MAX_READ_WARNINGS) {
        this.rejections.push({ kind: "rejected", offerId, reason });
      }
    }
    for (const offerId of stored.unresolvedOfferIds) {
      if (this.unresolved.length >= MAX_READ_WARNINGS) break;
      this.unresolved.push({ kind: "unresolved_city", offerId });
    }
  }

  /**
   * A passada recomeçou do início (`invalid_cursor`): as ofertas vêm todas de novo, então
   * o que foi visto conta do zero. As páginas pedidas e o que já foi gravado ficam.
   */
  restart(): void {
    this.seen = 0;
    this.unchanged = 0;
    this.discardedPhotos = 0;
    this.unresolvedCities = 0;
    this.rejectedBy = new Map();
    this.rejections = [];
    this.unresolved = [];
  }

  private get rejected(): number {
    let total = 0;
    for (const count of this.rejectedBy.values()) total += count;
    return total;
  }

  counts(): PassCounts {
    return {
      pages: this.pages,
      seen: this.seen,
      inserted: this.inserted,
      updated: this.updated,
      unchanged: this.unchanged,
      rejected: this.rejected,
      unresolvedCities: this.unresolvedCities,
      discardedPhotos: this.discardedPhotos,
    };
  }

  /**
   * Colunas do histórico. Sem nenhuma resposta lida, as contagens das ofertas ficam nulas:
   * "0 no feed" pareceria um catálogo vazio.
   */
  record(): Pick<
    ReadRecord,
    "pages" | "offersSeen" | "offersUpserted" | "offersRemoved" | "offersRejected" | "warnings"
  > {
    if (this.pages === 0 && this.lookupCount === 0) return { pages: 0 };
    return {
      pages: this.pages,
      offersSeen: this.seen,
      offersUpserted: this.inserted + this.updated,
      offersRemoved: this.removedCount,
      offersRejected: this.rejected,
      warnings: [...this.rejections, ...this.unresolved],
    };
  }

  /**
   * Resumo das recusas e avisos, gravado em last_error (o painel o mostra). Só contagens
   * e motivos: nenhum dado da oferta.
   */
  summary(): string | null {
    const parts: string[] = [];
    if (this.rejected > 0) {
      const detail = [...this.rejectedBy]
        .map(([reason, count]) => `${count} ${REJECTION_LABELS[reason]}`)
        .join("; ");
      parts.push(`${plural(this.rejected, "oferta recusada", "ofertas recusadas")}: ${detail}.`);
    }
    if (this.unresolvedCities > 0) {
      parts.push(
        `Município não encontrado na tabela do IBGE em ${plural(this.unresolvedCities, "oferta", "ofertas")}.`,
      );
    }
    if (this.discardedPhotos > 0) {
      parts.push(
        `${plural(this.discardedPhotos, "foto descartada", "fotos descartadas")} (url que não é https ou fora do contrato).`,
      );
    }
    return parts.length > 0 ? parts.join(" ") : null;
  }
}
