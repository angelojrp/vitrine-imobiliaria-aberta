import { hostname } from "node:os";
import { ConfigError, loadConfig } from "./config.js";
import { deleteExpiredRequests } from "./connections/requests.js";
import { createDatabase } from "./db/client.js";
import { createLogger } from "./logger.js";
import { startWorkerLoop } from "./queue/worker-loop.js";

/**
 * Entrada do worker: laço da fila e batimento, e a limpeza dos pedidos de conexão
 * vencidos (ADR-008). A leitura dos feeds entra na #5 e a limpeza do ADR-003 na
 * issue que a implementar.
 */
async function main() {
  const config = loadConfig();
  const log = createLogger("worker", config.logLevel);
  const database = createDatabase(config.databaseUrl, { max: 5 });
  const workerId = `${hostname()}:${process.pid}`;

  const loop = startWorkerLoop({
    db: database.db,
    workerId,
    log,
    tasks: [
      async () => {
        const removed = await deleteExpiredRequests(database.db);
        if (removed > 0) log.info({ removed }, "pedidos de conexão vencidos apagados");
      },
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
