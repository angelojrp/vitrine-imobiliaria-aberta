import { and, between, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { offerPhotos, offers, type PhotoFile, siteConnections, workerState } from "../db/schema.js";
import { type PhotoStorage, PhotoStorageError, photoFileName } from "./storage.js";

/**
 * Conferência entre o disco e `offer_photos` (ADR-011, item 9), ao iniciar o worker e uma
 * vez por dia:
 *
 * - arquivo sem linha, ou sobra de uma gravação, com mais de 1 hora, é apagado. O prazo
 *   cobre a cópia em andamento, que grava o arquivo antes de registrá-lo;
 * - foto `copied` sem arquivo volta para `pending`, e a oferta que ficou sem nenhuma é
 *   ocultada até a nova cópia. Se só parte das versões sumiu, a foto continua no ar e as que
 *   faltam voltam à fila.
 *
 * Os arquivos das fotos soltas (`offer_id` nulo) são de cleanup.ts. A conferência anda uma
 * subpasta por vez, para não carregar o catálogo inteiro na memória.
 */

/** Idade a partir da qual um arquivo sem registro é apagado. */
export const ORPHAN_GRACE_MS = 60 * 60 * 1000;

export const PHOTO_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Espera depois de uma conferência que falhou. */
export const PHOTO_CHECK_RETRY_MS = 60 * 60 * 1000;

/** As 256 subpastas: os dois primeiros caracteres do id. */
const FOLDERS = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));

export interface PhotoCheckResult {
  /** Arquivos sem registro apagados, inclusive as sobras de gravação. */
  deleted: number;
  /** Fotos com arquivo faltando, de volta à fila. */
  requeued: number;
  /** Ofertas ocultadas por ficarem sem nenhuma foto. */
  hidden: number;
}

export interface PhotoCheckOptions {
  db: Db;
  storage: PhotoStorage;
  now?: () => Date;
  /** Abortado no encerramento do worker. */
  signal?: AbortSignal;
}

/** Uma foto `copied` à qual falta arquivo. */
interface Suspect {
  id: string;
  siteId: string;
}

async function exists(storage: PhotoStorage, name: string): Promise<boolean> {
  try {
    const opened = await storage.open(name);
    opened?.stream.destroy();
    return opened !== null;
  } catch (err) {
    // Um link ou algo que não é a foto: vale como ausente, e a nova cópia grava por cima.
    if (err instanceof PhotoStorageError) return false;
    throw err;
  }
}

/** Confere uma subpasta: apaga o que não tem registro e devolve as fotos sem arquivo. */
async function checkFolder(
  { db, storage }: PhotoCheckOptions,
  folder: string,
  limit: Date,
  result: PhotoCheckResult,
): Promise<Suspect[]> {
  // O banco vem antes do disco: o arquivo é gravado antes de ser registrado, então o que
  // está registrado aqui precisa aparecer na listagem a seguir.
  const rows = await db
    .select({
      id: offerPhotos.id,
      siteId: offerPhotos.siteId,
      offerId: offerPhotos.offerId,
      status: offerPhotos.status,
      files: offerPhotos.files,
    })
    .from(offerPhotos)
    .where(
      between(
        offerPhotos.id,
        `${folder}000000-0000-0000-0000-000000000000`,
        `${folder}ffffff-ffff-ffff-ffff-ffffffffffff`,
      ),
    );
  const ids = new Set(rows.map((row) => row.id));
  const present = new Set<string>();
  for await (const file of storage.list(folder)) {
    present.add(file.name);
    // O id são os 36 primeiros caracteres do nome.
    if (!file.temporary && ids.has(file.name.slice(0, 36))) continue;
    if (file.modifiedAt > limit) continue;
    await storage.delete(file.name);
    result.deleted += 1;
  }
  return rows.filter(
    (row) =>
      row.offerId !== null &&
      row.status === "copied" &&
      (row.files.length === 0 ||
        row.files.some((file) => !present.has(photoFileName(row.id, file.width)))),
  );
}

/** Põe de volta na fila as fotos sem arquivo de um site, com o site travado. */
async function requeueSite(
  { db, storage }: PhotoCheckOptions,
  siteId: string,
  ids: string[],
  now: Date,
  result: PhotoCheckResult,
): Promise<void> {
  const counted = await db.transaction(async (tx) => {
    await tx
      .select({ id: siteConnections.id })
      .from(siteConnections)
      .where(eq(siteConnections.id, siteId))
      .for("no key update");
    // Relido com a trava: a foto pode ter saído nesse meio tempo.
    const rows = await tx
      .select({ id: offerPhotos.id, offerId: offerPhotos.offerId, files: offerPhotos.files })
      .from(offerPhotos)
      .where(
        and(
          inArray(offerPhotos.id, ids),
          isNotNull(offerPhotos.offerId),
          eq(offerPhotos.status, "copied"),
        ),
      );
    let requeued = 0;
    const emptied = new Set<string>();
    for (const row of rows) {
      const kept: PhotoFile[] = [];
      for (const file of row.files) {
        if (await exists(storage, photoFileName(row.id, file.width))) kept.push(file);
      }
      if (kept.length === row.files.length && kept.length > 0) continue;
      requeued += 1;
      if (kept.length === 0) emptied.add(row.offerId as string);
      await tx
        .update(offerPhotos)
        .set(
          kept.length === 0
            ? { status: "pending", files: [], copiedAt: null, attempts: 0, nextAttemptAt: null }
            : { files: kept, attempts: 0, nextAttemptAt: now },
        )
        .where(eq(offerPhotos.id, row.id));
    }
    if (emptied.size === 0) return { requeued, hidden: 0 };
    const hidden = await tx
      .update(offers)
      .set({ photosReadyAt: null })
      .where(
        and(
          inArray(offers.id, [...emptied]),
          isNotNull(offers.photosReadyAt),
          sql`not exists (select 1 from ${offerPhotos} where ${offerPhotos.offerId} = ${offers.id} and ${offerPhotos.status} = 'copied')`,
        ),
      )
      .returning({ id: offers.id });
    return { requeued, hidden: hidden.length };
  });
  result.requeued += counted.requeued;
  result.hidden += counted.hidden;
}

/** Faz uma conferência completa. null se o worker encerrou no meio. */
export async function checkStoredPhotos(
  options: PhotoCheckOptions,
): Promise<PhotoCheckResult | null> {
  const now = options.now?.() ?? new Date();
  const limit = new Date(now.getTime() - ORPHAN_GRACE_MS);
  const result: PhotoCheckResult = { deleted: 0, requeued: 0, hidden: 0 };
  for (const folder of FOLDERS) {
    if (options.signal?.aborted) return null;
    const suspects = await checkFolder(options, folder, limit, result);
    for (const [siteId, rows] of Map.groupBy(suspects, (row) => row.siteId)) {
      await requeueSite(
        options,
        siteId,
        rows.map((row) => row.id),
        now,
        result,
      );
    }
  }
  return result;
}

/** Quando terminou a última conferência, de qualquer worker; null antes da primeira. */
export async function lastPhotoCheck(db: Db): Promise<Date | null> {
  const [row] = await db
    .select({ at: workerState.lastPhotoCheckAt })
    .from(workerState)
    .where(isNotNull(workerState.lastPhotoCheckAt))
    .orderBy(sql`${workerState.lastPhotoCheckAt} desc`)
    .limit(1);
  return row?.at ?? null;
}

export interface PhotoCheckTaskOptions extends Omit<PhotoCheckOptions, "signal"> {
  workerId: string;
  log: {
    info: (obj: object, msg: string) => void;
    error: (obj: object, msg: string) => void;
  };
}

export interface PhotoCheckTask {
  /** Tarefa do ciclo do worker: começa a conferência, se for a hora, sem esperar por ela. */
  run: () => Promise<void>;
  /** Espera a conferência em andamento. */
  idle: () => Promise<void>;
  /** Interrompe a conferência em andamento e espera ela parar. */
  stop: () => Promise<void>;
}

/**
 * A conferência no worker: na primeira volta do ciclo e depois a cada 24 h. Corre fora do
 * ciclo, para um catálogo grande não atrasar o batimento nem a retirada das fotos.
 */
export function photoCheckTask(options: PhotoCheckTaskOptions): PhotoCheckTask {
  const { db, workerId, log } = options;
  const clock = options.now ?? (() => new Date());
  const shutdown = new AbortController();
  let nextAt = Number.NEGATIVE_INFINITY;
  let running: Promise<void> | null = null;

  const check = async () => {
    try {
      const result = await checkStoredPhotos({ ...options, signal: shutdown.signal });
      if (!result) return;
      const now = clock();
      await db
        .insert(workerState)
        .values({ workerId, heartbeatAt: now, lastPhotoCheckAt: now })
        .onConflictDoUpdate({ target: workerState.workerId, set: { lastPhotoCheckAt: now } });
      log.info(result, "conferência das fotos executada");
    } catch (err) {
      nextAt = clock().getTime() + PHOTO_CHECK_RETRY_MS;
      log.error({ err }, "falha na conferência das fotos");
    }
  };

  return {
    run: async () => {
      const now = clock().getTime();
      if (running || shutdown.signal.aborted || now < nextAt) return;
      nextAt = now + PHOTO_CHECK_INTERVAL_MS;
      running = check().finally(() => {
        running = null;
      });
    },
    idle: async () => {
      await running;
    },
    stop: async () => {
      shutdown.abort();
      await running;
    },
  };
}
