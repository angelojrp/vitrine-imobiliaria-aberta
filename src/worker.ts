import { hostname } from "node:os";
import { ConfigError, loadConfig } from "./config.js";
import { clientIdFor } from "./connections/documents.js";
import { deleteExpiredRequests } from "./connections/requests.js";
import { Keyring } from "./crypto/keyring.js";
import { createDatabase } from "./db/client.js";
import { housekeepingTask } from "./housekeeping/index.js";
import { createLogger } from "./logger.js";
import { createSafeFetch } from "./net/safe-fetch.js";
import { createFeedQueue } from "./queue/feed-queue.js";
import { startWorkerLoop } from "./queue/worker-loop.js";
import { revocationTask } from "./sites/revocation.js";

/**
 * Entrada do worker: laço com o batimento, a fila de leitura dos feeds (passadas, #5, e
 * avisos de mudança, #94), a limpeza
 * dos pedidos de conexão vencidos, as retentativas de revogação das chaves (ADR-008) e,
 * a cada hora, a limpeza (ADR-003). As leituras correm no pool da fila, fora do ciclo.
 */
async function main() {
  const config = loadConfig();
  const log = createLogger("worker", config.logLevel);
  const database = createDatabase(config.databaseUrl, { max: 5 });
  const workerId = `${hostname()}:${process.pid}`;
  const keyring = new Keyring(config.masterKeys, config.masterKeyActive);
  const safeFetch = createSafeFetch({ allowPrivate: config.feedAllowPrivate });
  if (config.feedAllowPrivate)
    log.warn("FEED_ALLOW_PRIVATE=true: endereços privados e sites locais por http liberados");
  const queue = createFeedQueue({
    deps: {
      db: database.db,
      keyring,
      safeFetch,
      limits: config.feed,
      readIntervalMs: config.queue.readIntervalMs,
      localMode: config.feedAllowPrivate,
      log,
    },
    concurrency: config.queue.concurrency,
    log,
  });

  const loop = startWorkerLoop({
    db: database.db,
    workerId,
    log,
    tasks: [
      queue.fill,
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
    await queue.stop();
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
