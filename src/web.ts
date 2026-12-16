import { buildApp } from "./app.js";
import { ConfigError, loadConfig } from "./config.js";
import { Keyring } from "./crypto/keyring.js";
import { createDatabase, pingDatabase } from "./db/client.js";
import { createLogger } from "./logger.js";
import { createSafeFetch } from "./net/safe-fetch.js";
import { createDiskStorage } from "./photos/storage.js";
import { checkMarketplaceRegion } from "./places/region.js";

/**
 * Validade em memória da lista de municípios, das ofertas do início e do sitemap. O worker é
 * outro processo, sem canal com este; a mudança na publicação vale antes (src/offers/cache.ts).
 */
const CITY_LIST_CACHE_MS = 60_000;

/** Entrada do serviço web: carrega a config, monta a aplicação e escuta a porta. */
async function main() {
  const config = loadConfig();
  const keyring = new Keyring(config.masterKeys, config.masterKeyActive);
  const database = createDatabase(config.databaseUrl);
  const regionProblems = await checkMarketplaceRegion(database.db, config.marketplace);
  if (regionProblems.length > 0) {
    await database.close();
    throw new ConfigError(regionProblems);
  }

  const safeFetch = createSafeFetch({ allowPrivate: config.feedAllowPrivate });
  const app = await buildApp({
    config,
    checkDatabase: () => pingDatabase(database.sql),
    photos: createDiskStorage(config.photos.dir),
    connections: {
      db: database.db,
      keyring,
      safeFetch,
      publicUrl: config.publicUrl,
      approval: config.connectionApproval,
      marketplace: config.marketplace,
      siteStaleAfterMs: config.retention.siteStaleAfterMs,
      availabilityMaxAgeMs: config.availabilityMaxAgeMs,
      cityListCacheMs: CITY_LIST_CACHE_MS,
    },
    panel: {
      db: database.db,
      keyring,
      publicUrl: config.publicUrl,
      safeFetch,
      approval: config.connectionApproval,
      adapterOrigins: config.adapterOrigins,
      siteStaleAfterMs: config.retention.siteStaleAfterMs,
      availabilityMaxAgeMs: config.availabilityMaxAgeMs,
      photos: config.photos,
      oidc: config.oidc
        ? { config: config.oidc, fetch: createSafeFetch({ allowPrivate: true }) }
        : null,
    },
  });
  app.addHook("onClose", async () => database.close());
  app.log.info({ authMode: config.authMode }, "modo de entrada no painel");
  if (config.oidc?.mfa === "idp") {
    app.log.warn(
      "OIDC_MFA=idp: o painel não pede o código da vitrine; use só com um provedor que exige o segundo fator de todos",
    );
  }
  if (config.feedAllowPrivate) {
    app.log.warn(
      "FEED_ALLOW_PRIVATE=true: endereços privados e sites locais por http liberados (só avaliação e desenvolvimento)",
    );
  }
  if (config.connectionApproval === "auto") {
    app.log.warn("CONNECTION_APPROVAL=auto: sites conectados aparecem sem moderação");
  }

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
