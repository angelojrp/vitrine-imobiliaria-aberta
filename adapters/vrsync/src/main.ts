import { Catalog, nextRefreshMs } from "./catalog.ts";
import { ConfigError, loadConfig } from "./config.ts";
import { createFeedServer, FEED_PATH } from "./server.ts";

const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`);

function main(): void {
  const config = loadConfig(process.env);
  const catalog = new Catalog({ ...config, log });
  const server = createFeedServer({
    feedKey: config.feedKey,
    advertiser: config.advertiser,
    photosDir: catalog.photosDir,
    offers: () => catalog.current(),
  });
  server.listen(config.port, () => {
    log(`adaptador no ar; cadastre na vitrine o endereço ${config.adapterUrl}${FEED_PATH}`);
  });
  let timer: NodeJS.Timeout | undefined;
  const cycle = async () => {
    const loaded = await catalog.refresh();
    timer = setTimeout(cycle, nextRefreshMs(loaded, catalog.current() !== null, config.refreshMs));
  };
  void cycle();

  const stop = () => {
    clearTimeout(timer);
    server.close(() => process.exit(0));
    server.closeIdleConnections();
    // Uma carga em andamento pode ser abandonada: o estado só é gravado no fim dela.
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

try {
  main();
} catch (err) {
  if (!(err instanceof ConfigError)) throw err;
  console.error(err.message);
  process.exit(1);
}
