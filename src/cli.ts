import { ConfigError, loadConfig } from "./config.js";
import { CryptoError, generateMasterKey } from "./crypto/keyring.js";
import { createDatabase } from "./db/client.js";
import { runMigrations } from "./db/migrate.js";
import { createLogger } from "./logger.js";
import { isWorkerHealthy } from "./queue/heartbeat.js";

/**
 * Comandos de execução única: `migrate`, `healthcheck` e `generate-key`. Os demais
 * (reencrypt-keys, read-site, create-admin, reset-access) entram nas issues que os
 * implementam.
 */
const USAGE = "uso: node dist/cli.js <migrate | healthcheck web|worker | generate-key [id]>";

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

/**
 * Gera uma chave mestra nova (ADR-001, item 5) e a imprime no formato de FEED_KEYS.
 * Não lê a configuração: é o comando que cria a chave que falta. Só imprime o que
 * acabou de gerar.
 */
function generateKey(id: string | undefined): number {
  try {
    process.stdout.write(`${generateMasterKey(id ?? "k1")}\n`);
  } catch (err) {
    log.error(err instanceof CryptoError ? err.message : "falha ao gerar a chave");
    return 2;
  }
  return 0;
}

async function main(argv: string[]): Promise<number> {
  const [command, ...args] = argv;
  switch (command) {
    case "migrate":
      return migrate();
    case "healthcheck":
      return healthcheck(args[0]);
    case "generate-key":
      return generateKey(args[0]);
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
