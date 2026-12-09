import { buildApp } from "./app.js";
import { ConfigError, loadConfig } from "./config.js";
import { createDatabase, pingDatabase } from "./db/client.js";
import { createLogger } from "./logger.js";

/** Entrada do serviço web: carrega a config, monta a aplicação e escuta a porta. */
async function main() {
  const config = loadConfig();
  const database = createDatabase(config.databaseUrl);
  const app = await buildApp({ config, checkDatabase: () => pingDatabase(database.sql) });
  app.addHook("onClose", async () => database.close());

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, "encerrando o web");
    await app.close();
    process.exit(0);
  };
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));

  await app.listen({ host: "0.0.0.0", port: config.port });
}

main().catch((err: unknown) => {
  const log = createLogger("web");
  if (err instanceof ConfigError) log.fatal(err.message);
  else log.fatal({ err }, "falha ao iniciar o web");
  process.exit(1);
});
