import { and, asc, eq, isNotNull, ne, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { offerPhotos, offers, type PhotoStatus } from "../db/schema.js";
import { MAX_PHOTO_WIDTH } from "./plan.js";
import { freeDiskBytes, MIN_FREE_BYTES, storedPhotoBytes } from "./space.js";

/** Consultas do painel sobre a cópia das fotos (ADR-011, itens 1 e 10). Nunca o endereço. */

export interface SitePhotoSummary {
  copied: number;
  /** Na fila, inclusive as que esperam uma nova tentativa. */
  pending: number;
  /** Desistiram por ora. */
  failed: number;
  /** Fotos do feed sem versão reduzida: não são copiadas nem mostradas. */
  withoutVariants: number;
  /** Ofertas escondidas à espera das fotos. */
  waitingOffers: number;
  /** O feed lido é o 2.0, sem versões reduzidas: o site precisa atualizar. */
  outdatedFeed: boolean;
  /** Espaço ocupado no disco pelas fotos do site. */
  usedBytes: number;
}

export async function sitePhotoSummary(db: Db, siteId: string): Promise<SitePhotoSummary> {
  const statuses = await db
    .select({ status: offerPhotos.status, total: sql<number>`count(*)::int` })
    .from(offerPhotos)
    .where(and(eq(offerPhotos.siteId, siteId), isNotNull(offerPhotos.offerId)))
    .groupBy(offerPhotos.status);
  const count = (status: PhotoStatus) => statuses.find((row) => row.status === status)?.total ?? 0;
  const path = `$.variants[*] ? (@.width <= ${MAX_PHOTO_WIDTH})`;
  const [row] = await db
    .select({
      waitingOffers: sql<number>`(count(*) filter (where ${offers.photosReadyAt} is null))::int`,
      outdatedFeed: sql<boolean>`coalesce(bool_or(${offers.feedVersion} = '2.0'), false)`,
      withoutVariants: sql<number>`coalesce(sum((
        select count(*) from jsonb_array_elements(
          case jsonb_typeof(${offers.payload}->'photos') when 'array' then ${offers.payload}->'photos' else '[]'::jsonb end
        ) as photo where not jsonb_path_exists(photo, ${path}::jsonpath)
      )), 0)::int`,
    })
    .from(offers)
    .where(and(eq(offers.siteId, siteId), eq(offers.status, "active")));
  return {
    copied: count("copied"),
    pending: count("pending"),
    failed: count("failed"),
    withoutVariants: row?.withoutVariants ?? 0,
    waitingOffers: row?.waitingOffers ?? 0,
    outdatedFeed: row?.outdatedFeed ?? false,
    usedBytes: await storedPhotoBytes(db, siteId),
  };
}

export interface PhotoWarning {
  /** Id da oferta no feed. */
  offerId: string;
  position: number;
  /** Código da última falha (PhotoFailureCode, em download.ts). */
  reason: string;
  attempts: number;
  status: PhotoStatus;
}

/** Fotos cuja última tentativa falhou, até serem copiadas; primeiro as que desistiram. */
export async function listPhotoWarnings(
  db: Db,
  siteId: string,
  limit: number,
): Promise<PhotoWarning[]> {
  const rows = await db
    .select({
      offerId: offers.offerId,
      position: offerPhotos.position,
      reason: offerPhotos.lastError,
      attempts: offerPhotos.attempts,
      status: offerPhotos.status,
    })
    .from(offerPhotos)
    .innerJoin(offers, eq(offers.id, offerPhotos.offerId))
    .where(and(eq(offerPhotos.siteId, siteId), isNotNull(offerPhotos.lastError)))
    .orderBy(
      sql`${ne(offerPhotos.status, "failed")}`,
      asc(offers.offerId),
      asc(offerPhotos.position),
    )
    .limit(limit);
  return rows.map((row) => ({ ...row, reason: row.reason ?? "" }));
}

/** A partir desta parte do limite, o painel avisa. */
export const SPACE_WARNING_RATIO = 0.8;

export interface PhotoSpaceStatus {
  usedBytes: number;
  maxBytes: number;
  /** A cópia está parada: limite atingido ou pouco espaço livre no disco. */
  stopped: "limit" | "disk" | null;
  /** Parada, ou já a partir de 80% do limite: o início do painel avisa. */
  warning: boolean;
}

/** Espaço ocupado e limite, para o início do painel. */
export async function photoSpaceStatus(
  db: Db,
  photos: { dir: string; maxBytes: number },
  freeBytes: () => Promise<number> = () => freeDiskBytes(photos.dir),
): Promise<PhotoSpaceStatus> {
  const usedBytes = await storedPhotoBytes(db);
  // Sem a pasta no web, vale só a conta do banco: quem precisa dela é o worker.
  const free = await freeBytes().catch(() => Number.POSITIVE_INFINITY);
  const { maxBytes } = photos;
  const stopped = usedBytes >= maxBytes ? "limit" : free < MIN_FREE_BYTES ? "disk" : null;
  const warning = stopped !== null || usedBytes >= maxBytes * SPACE_WARNING_RATIO;
  return { usedBytes, maxBytes, stopped, warning };
}
