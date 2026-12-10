import { ConfigError, loadConfig } from "./config.js";
import { createDatabase } from "./db/client.js";
import { runMigrations } from "./db/migrate.js";
import { createLogger } from "./logger.js";
import { isWorkerHealthy } from "./queue/heartbeat.js";

/**
 * Comandos de execução única. O esqueleto (#3) traz `migrate` e `healthcheck`; os
 * demais (generate-key, reencrypt-keys, read-site, create-admin, reset-access) entram
 * nas issues que os implementam.
 */
const USAGE = "uso: node dist/cli.js <migrate | healthcheck web|worker>";

const log = createLogger("cli");

async function migrate(): Promise<number> {
  const config = loadConfig();
  await runMigrations(config.databaseUrl);
  log.info("migrações aplicadas");
  return 0;
}

async function healthcheck(target: string | undefined): Promise<number> {
  const config = loadConfig();
  if (target === "web") {
    const response = await fetch(`http://127.0.0.1:${config.port}/healthz`, {
      signal: AbortSignal.timeout(5000),
    });
    return response.ok ? 0 : 1;
  }
  if (target === "worker") {
    const database = createDatabase(config.databaseUrl, { max: 1 });
    try {
      return (await isWorkerHealthy(database.db)) ? 0 : 1;
    } finally {
      await database.close();
    }
  }
  log.error(USAGE);
  return 2;
}

async function main(argv: string[]): Promise<number> {
  const [command, ...args] = argv;
  switch (command) {
    case "migrate":
      return migrate();
    case "healthcheck":
      return healthcheck(args[0]);
    default:
      log.error(USAGE);
      return 2;
  }
}

main(process.argv.slice(2))
  .then((code) => process.exit(code))
  .catch((err: unknown) => {
    if (err instanceof ConfigError) log.fatal(err.message);
    else log.fatal({ err }, "falha no comando");
    process.exit(1);
  });
