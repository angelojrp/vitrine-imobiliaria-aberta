import { statfs } from "node:fs/promises";
import { eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { offerPhotos } from "../db/schema.js";

/**
 * Espaço das fotos (ADR-011, item 1): com PHOTOS_MAX_BYTES atingido, ou com menos de 2 GB
 * livres no disco, nada é baixado. O disco é dividido com o banco: se ele encher, o
 * PostgreSQL para.
 */

/** Espaço livre mínimo no disco das fotos. */
export const MIN_FREE_BYTES = 2 * 1024 ** 3;

/** Por quanto tempo a conta vale antes de ser refeita. */
const CHECK_INTERVAL_MS = 60_000;

/** `limit`: PHOTOS_MAX_BYTES atingido. `disk`: pouco espaço livre no disco. */
export type SpaceProblem = "limit" | "disk";

export interface PhotoSpace {
  /** Por que não dá para baixar agora, ou null. */
  check: () => Promise<SpaceProblem | null>;
  /** Soma o que acabou de ser gravado, até a próxima conta. */
  added: (bytes: number) => void;
}

/**
 * Bytes das fotos guardadas, de todos os sites ou de um, inclusive as soltas que o worker
 * ainda vai apagar.
 */
export async function storedPhotoBytes(db: Db, siteId?: string): Promise<number> {
  const [row] = await db
    .select({ total: sql<string>`coalesce(sum((file->>'bytes')::bigint), 0)` })
    .from(sql`${offerPhotos}, jsonb_array_elements(${offerPhotos.files}) as file`)
    .where(siteId === undefined ? undefined : eq(offerPhotos.siteId, siteId));
  return Number(row?.total ?? 0);
}

/** Bytes livres no disco de uma pasta, para quem não é root. */
export async function freeDiskBytes(dir: string): Promise<number> {
  const { bavail, bsize } = await statfs(dir);
  return bavail * bsize;
}

export interface PhotoSpaceOptions {
  db: Db;
  /** MEDIA_DIR. */
  dir: string;
  /** PHOTOS_MAX_BYTES. */
  maxBytes: number;
  now?: () => Date;
  /** Espaço livre no disco; os testes trocam. */
  freeBytes?: () => Promise<number>;
}

export function createPhotoSpace(options: PhotoSpaceOptions): PhotoSpace {
  const now = options.now ?? (() => new Date());
  const freeBytes = options.freeBytes ?? (() => freeDiskBytes(options.dir));
  let checkedAt = Number.NEGATIVE_INFINITY;
  let stored = 0;
  let free = 0;
  return {
    async check() {
      const elapsed = now().getTime() - checkedAt;
      // O relógio pode voltar: a conta é refeita.
      if (elapsed < 0 || elapsed >= CHECK_INTERVAL_MS) {
        [stored, free] = await Promise.all([storedPhotoBytes(options.db), freeBytes()]);
        checkedAt = now().getTime();
      }
      if (stored >= options.maxBytes) return "limit";
      return free < MIN_FREE_BYTES ? "disk" : null;
    },
    added(bytes) {
      stored += bytes;
      free -= bytes;
    },
  };
}
