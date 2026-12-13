import { eq, sql } from "drizzle-orm";
import { type Actor, recordAudit } from "../audit/log.js";
import type { Db } from "../db/client.js";
import {
  MAX_THRESHOLD_ADVERTISERS,
  MAX_THRESHOLD_OFFERS,
  municipalities,
  offerPublication,
  PUBLICATION_MODES,
  type PublicationMode,
  releasedCities,
} from "../db/schema.js";

/**
 * Publicação por município (ADR-013): o modo (todos os municípios ou só os liberados), a
 * lista de liberados e o limite de referência. Cada mudança trava a linha de
 * `offer_publication`, grava a auditoria na mesma transação e, se muda o que aparece, sobe
 * `revision`, que descarta as listas em memória do web (src/offers/cache.ts). A regra em si
 * fica em `visibleOfferCondition` (src/offers/visibility.ts).
 *
 * Quem chama confere a permissão `cities:manage`.
 */

export type PublicationErrorCode = "unknown_city" | "invalid_mode" | "invalid_threshold";

export class PublicationError extends Error {
  constructor(readonly code: PublicationErrorCode) {
    super(`publicação por município recusada: ${code}`);
    this.name = "PublicationError";
  }
}

/** Quantos anunciantes e quantas ofertas o operador quer antes de abrir um município. */
export interface PublicationThreshold {
  advertisers: number;
  offers: number;
}

export interface Publication {
  mode: PublicationMode;
  threshold: PublicationThreshold;
}

/** Quem pede a mudança: uma conta do painel (com o IP) ou o CLI. */
export type PublicationRequester = Extract<Actor, { kind: "account" } | { kind: "cli" }>;

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

const columns = {
  mode: offerPublication.mode,
  advertisers: offerPublication.thresholdAdvertisers,
  offers: offerPublication.thresholdOffers,
};

function toPublication(
  row: { mode: PublicationMode; advertisers: number; offers: number } | undefined,
): Publication {
  // A migração cria a linha, e nada a apaga.
  if (!row) throw new Error("offer_publication sem a linha criada pela migração");
  return {
    mode: row.mode,
    threshold: { advertisers: row.advertisers, offers: row.offers },
  };
}

/** O modo e o limite de referência em vigor. */
export async function loadPublication(db: Pick<Db, "select">): Promise<Publication> {
  const [row] = await db.select(columns).from(offerPublication);
  return toPublication(row);
}

/** Trava a linha única: as mudanças correm uma de cada vez. */
async function lockPublication(tx: Tx): Promise<Publication> {
  const [row] = await tx.select(columns).from(offerPublication).for("update");
  return toPublication(row);
}

/** Sobe a revisão: a partir do commit, nenhuma lista em memória feita antes vale. */
async function touch(tx: Tx, now: Date, values: { mode?: PublicationMode } = {}): Promise<void> {
  await tx
    .update(offerPublication)
    .set({ ...values, revision: sql`${offerPublication.revision} + 1`, updatedAt: now });
}

/** O município pelo código do IBGE; null se não existe. */
export async function getCity(db: Pick<Db, "select">, code: number) {
  const [city] = Number.isSafeInteger(code)
    ? await db
        .select({ name: municipalities.name, state: municipalities.state })
        .from(municipalities)
        // Como texto: um número fora da faixa do integer é só um município que não existe.
        .where(sql`${municipalities.code}::text = ${String(code)}`)
    : [];
  return city ?? null;
}

async function findCity(tx: Tx, code: number) {
  const city = await getCity(tx, code);
  if (!city) throw new PublicationError("unknown_city");
  return city;
}

/**
 * Libera um município. Vale também no modo `all`, para preparar a lista antes de mudar o
 * modo. Devolve false, sem gravar nem auditar, se ele já estava liberado.
 */
export async function releaseCity(
  db: Db,
  requester: PublicationRequester,
  code: number,
  now = new Date(),
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const { mode } = await lockPublication(tx);
    const city = await findCity(tx, code);
    const added = await tx
      .insert(releasedCities)
      .values({ cityCode: code, releasedAt: now })
      .onConflictDoNothing()
      .returning({ code: releasedCities.cityCode });
    if (added.length === 0) return false;
    await touch(tx, now);
    await recordAudit(tx, {
      actor: requester,
      action: "city.released",
      target: { type: "city", id: String(code) },
      details: { city: city.name, state: city.state, mode },
      at: now,
    });
    return true;
  });
}

/**
 * Fecha um município: no modo `released`, as ofertas dele somem das páginas, mas continuam
 * lidas e guardadas. Devolve false, sem gravar nem auditar, se ele não estava liberado.
 */
export async function closeCity(
  db: Db,
  requester: PublicationRequester,
  code: number,
  now = new Date(),
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const { mode } = await lockPublication(tx);
    const city = await findCity(tx, code);
    const removed = await tx
      .delete(releasedCities)
      .where(eq(releasedCities.cityCode, code))
      .returning({ code: releasedCities.cityCode });
    if (removed.length === 0) return false;
    await touch(tx, now);
    await recordAudit(tx, {
      actor: requester,
      action: "city.closed",
      target: { type: "city", id: String(code) },
      details: { city: city.name, state: city.state, mode },
      at: now,
    });
    return true;
  });
}

/**
 * Muda o modo de publicação. A lista de liberados não muda: ir para `released` não libera
 * nada sozinho, e voltar para `all` guarda a lista. Devolve false se o modo já era esse.
 */
export async function changePublicationMode(
  db: Db,
  requester: PublicationRequester,
  mode: PublicationMode,
  now = new Date(),
): Promise<boolean> {
  if (!PUBLICATION_MODES.includes(mode)) throw new PublicationError("invalid_mode");
  return db.transaction(async (tx) => {
    const current = await lockPublication(tx);
    if (current.mode === mode) return false;
    await touch(tx, now, { mode });
    await recordAudit(tx, {
      actor: requester,
      action: "publication.mode_changed",
      target: { type: "publication", id: "mode" },
      details: {
        previousMode: current.mode,
        mode,
        releasedCities: await tx.$count(releasedCities),
      },
      at: now,
    });
    return true;
  });
}

const within = (value: number, max: number) =>
  Number.isInteger(value) && value >= 1 && value <= max;

/**
 * Muda o limite de referência. Ele só orienta o operador: não muda o que aparece, e por isso
 * não sobe a revisão. Devolve false se os valores já eram esses.
 */
export async function changePublicationThreshold(
  db: Db,
  requester: PublicationRequester,
  threshold: PublicationThreshold,
  now = new Date(),
): Promise<boolean> {
  const { advertisers, offers } = threshold;
  if (!within(advertisers, MAX_THRESHOLD_ADVERTISERS) || !within(offers, MAX_THRESHOLD_OFFERS)) {
    throw new PublicationError("invalid_threshold");
  }
  return db.transaction(async (tx) => {
    const { threshold: current } = await lockPublication(tx);
    if (current.advertisers === advertisers && current.offers === offers) return false;
    await tx
      .update(offerPublication)
      .set({ thresholdAdvertisers: advertisers, thresholdOffers: offers, updatedAt: now });
    await recordAudit(tx, {
      actor: requester,
      action: "publication.threshold_changed",
      target: { type: "publication", id: "threshold" },
      details: {
        previousAdvertisers: current.advertisers,
        previousOffers: current.offers,
        advertisers,
        offers,
      },
      at: now,
    });
    return true;
  });
}
