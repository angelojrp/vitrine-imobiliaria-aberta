import { hostname } from "node:os";
import { ConfigError, loadConfig } from "./config.js";
import { clientIdFor } from "./connections/documents.js";
import { deleteExpiredRequests } from "./connections/requests.js";
import { Keyring } from "./crypto/keyring.js";
import { createDatabase } from "./db/client.js";
import { housekeepingTask } from "./housekeeping/index.js";
import { createLogger } from "./logger.js";
import { createSafeFetch } from "./net/safe-fetch.js";
import { startWorkerLoop } from "./queue/worker-loop.js";
import { revocationTask } from "./sites/revocation.js";

/**
 * Entrada do worker: laço da fila e batimento, a limpeza dos pedidos de conexão
 * vencidos e as retentativas de revogação das chaves (ADR-008) e, a cada hora, a limpeza do painel (sessões, links e auditoria,
 * ADR-003). A leitura dos feeds e o resto da limpeza entram na #5.
 */
async function main() {
  const config = loadConfig();
  const log = createLogger("worker", config.logLevel);
  const database = createDatabase(config.databaseUrl, { max: 5 });
  const workerId = `${hostname()}:${process.pid}`;
  const keyring = new Keyring(config.masterKeys, config.masterKeyActive);

  const loop = startWorkerLoop({
    db: database.db,
    workerId,
    log,
    tasks: [
      async () => {
        const removed = await deleteExpiredRequests(database.db);
        if (removed > 0) log.info({ removed }, "pedidos de conexão vencidos apagados");
      },
      housekeepingTask(database.db, {
        auditRetentionDays: config.auditRetentionDays,
        workerId,
        log,
      }),
      revocationTask(
        {
          db: database.db,
          keyring,
          safeFetch: createSafeFetch({ allowPrivate: config.feedAllowPrivate }),
          clientId: clientIdFor(config.publicUrl),
        },
        log,
      ),
    ],
  });
  log.info({ workerId }, "worker iniciado");

  const shutdown = async (signal: string) => {
    log.info({ signal }, "encerrando o worker");
    await loop.stop();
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
