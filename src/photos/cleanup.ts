import { and, asc, gt, inArray, isNull } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { offerPhotos } from "../db/schema.js";
import { type PhotoStorage, photoFileName } from "./storage.js";

/**
 * Apaga as fotos soltas (`offer_id` nulo: oferta retirada, foto fora do feed ou site
 * removido; ADR-011, item 9): primeiro os arquivos, depois a linha. Se o worker parar no
 * meio, a linha continua lá, e o ciclo seguinte termina. O `web` nunca apaga arquivo.
 */

/** Fotos por lote e lotes por ciclo: o resto fica para o ciclo seguinte. */
export const RELEASED_BATCH = 500;
const MAX_BATCHES = 10;

export interface CleanupLog {
  info: (obj: object, msg: string) => void;
  error: (obj: object, msg: string) => void;
}

export async function deleteReleasedPhotos(
  db: Db,
  storage: PhotoStorage,
  log: CleanupLog,
): Promise<number> {
  let deleted = 0;
  let left = 0;
  let error: unknown = null;
  // Cada lote começa depois do anterior: os arquivos que não dá para apagar não travam o resto.
  let last: string | undefined;
  for (let batch = 0; batch < MAX_BATCHES; batch++) {
    const rows = await db
      .select({ id: offerPhotos.id, files: offerPhotos.files })
      .from(offerPhotos)
      .where(and(isNull(offerPhotos.offerId), last ? gt(offerPhotos.id, last) : undefined))
      .orderBy(asc(offerPhotos.id))
      .limit(RELEASED_BATCH);
    const done: string[] = [];
    for (const { id, files } of rows) {
      try {
        for (const { width } of files) await storage.delete(photoFileName(id, width));
        done.push(id);
      } catch (err) {
        error = err;
      }
    }
    if (done.length > 0) await db.delete(offerPhotos).where(inArray(offerPhotos.id, done));
    deleted += done.length;
    left += rows.length - done.length;
    last = rows.at(-1)?.id;
    if (rows.length < RELEASED_BATCH) break;
  }
  if (left > 0) log.error({ err: error, left }, "falha ao apagar fotos retiradas");
  if (deleted > 0) log.info({ deleted }, "fotos retiradas apagadas");
  return deleted;
}
