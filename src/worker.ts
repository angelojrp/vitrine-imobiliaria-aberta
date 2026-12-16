import { hostname } from "node:os";
import { ConfigError, loadConfig } from "./config.js";
import { clientIdFor } from "./connections/documents.js";
import { deleteExpiredRequests } from "./connections/requests.js";
import { Keyring } from "./crypto/keyring.js";
import { createDatabase } from "./db/client.js";
import { housekeepingTask } from "./housekeeping/index.js";
import { createLogger } from "./logger.js";
import { createSafeFetch } from "./net/safe-fetch.js";
import { photoCheckTask } from "./photos/check.js";
import { deleteReleasedPhotos } from "./photos/cleanup.js";
import { createPhotoSpace } from "./photos/space.js";
import { queueStoredOffers } from "./photos/state.js";
import { createDiskStorage, storageProblem } from "./photos/storage.js";
import { createFeedQueue } from "./queue/feed-queue.js";
import { createPhotoQueue } from "./queue/photo-queue.js";
import { startWorkerLoop } from "./queue/worker-loop.js";
import { revocationTask } from "./sites/revocation.js";

/**
 * Entrada do worker: laço com o batimento, a fila de leitura dos feeds (passadas, #5, e
 * avisos de mudança, #94), a fila da cópia das fotos e a limpeza das retiradas (ADR-011), a
 * limpeza dos pedidos de conexão vencidos, as retentativas de revogação das chaves (ADR-008),
 * a cada hora, a limpeza (ADR-003) e, ao iniciar e uma vez por dia, a conferência das fotos
 * (ADR-011, item 9). As leituras, as cópias e a conferência correm fora do ciclo. Sem poder
 * gravar em MEDIA_DIR, o worker não inicia.
 */
async function main() {
  const config = loadConfig();
  const log = createLogger("worker", config.logLevel);
  const problem = await storageProblem(config.photos.dir);
  if (problem) throw new ConfigError([`MEDIA_DIR (${config.photos.dir}): ${problem}`]);
  // Leituras do feed e cópias de fotos correm ao mesmo tempo.
  const database = createDatabase(config.databaseUrl, { max: 10 });
  const workerId = `${hostname()}:${process.pid}`;
  const keyring = new Keyring(config.masterKeys, config.masterKeyActive);
  const safeFetch = createSafeFetch({ allowPrivate: config.feedAllowPrivate });
  if (config.feedAllowPrivate)
    log.warn("FEED_ALLOW_PRIVATE=true: endereços privados e sites locais por http liberados");
  // Cliente à parte: a exceção de rede vale só para os adaptadores do operador (ADR-017).
  const adapterFetch = createSafeFetch({ onlyOrigins: config.adapterOrigins });
  if (config.adapterOrigins.length > 0)
    log.info({ origins: config.adapterOrigins }, "adaptadores liberados por ADAPTER_ORIGINS");
  const queue = createFeedQueue({
    deps: {
      db: database.db,
      keyring,
      safeFetch,
      adapterFetch,
      limits: config.feed,
      readIntervalMs: config.queue.readIntervalMs,
      maxPhotosPerOffer: config.photos.maxPerOffer,
      localMode: config.feedAllowPrivate,
      log,
    },
    concurrency: config.queue.concurrency,
    log,
  });

  const storage = createDiskStorage(config.photos.dir);
  const photoQueue = createPhotoQueue({
    deps: {
      db: database.db,
      safeFetch,
      adapterFetch,
      storage,
      space: createPhotoSpace({
        db: database.db,
        dir: config.photos.dir,
        maxBytes: config.photos.maxBytes,
      }),
      log,
    },
  });
  /** As ofertas gravadas antes da cópia local entram na fila no primeiro ciclo. */
  let storedQueued = false;
  const queueStored = async () => {
    if (storedQueued) return;
    const queued = await queueStoredOffers(database.db, config.photos.maxPerOffer, new Date());
    storedQueued = true;
    if (queued > 0) log.info({ offers: queued }, "ofertas já gravadas na fila das fotos");
  };

  const photoCheck = photoCheckTask({ db: database.db, storage, workerId, log });

  const loop = startWorkerLoop({
    db: database.db,
    workerId,
    log,
    tasks: [
      queue.fill,
      async () => void (await deleteReleasedPhotos(database.db, storage, log)),
      queueStored,
      photoQueue.fill,
      photoCheck.run,
      async () => {
        const removed = await deleteExpiredRequests(database.db);
        if (removed > 0) log.info({ removed }, "pedidos de conexão vencidos apagados");
      },
      housekeepingTask(database.db, {
        auditRetentionDays: config.auditRetentionDays,
        tombstoneRetentionDays: config.retention.tombstoneRetentionDays,
        readLogRetentionDays: config.retention.readLogRetentionDays,
        siteStaleRetireAfterMs: config.retention.siteStaleRetireAfterMs,
        workerId,
        log,
      }),
      revocationTask(
        {
          db: database.db,
          keyring,
          safeFetch,
          clientId: clientIdFor(config.publicUrl),
          localMode: config.feedAllowPrivate,
        },
        log,
      ),
    ],
  });
  log.info(
    { workerId, concurrency: config.queue.concurrency, intervalMs: config.queue.readIntervalMs },
    "worker iniciado",
  );

  const shutdown = async (signal: string) => {
    log.info({ signal }, "encerrando o worker");
    await loop.stop();
    await Promise.all([queue.stop(), photoQueue.stop(), photoCheck.stop()]);
    await database.close();
    process.exit(0);
  };
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err: unknown) => {
  const log = createLogger("worker");
  if (err instanceof ConfigError) log.fatal(err.message);
  else log.fatal({ err }, "falha ao iniciar o worker");
  process.exit(1);
});
