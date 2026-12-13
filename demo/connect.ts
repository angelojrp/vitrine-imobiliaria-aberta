/**
 * Conecta as três imobiliárias à vitrine com chaves novas, lê as ofertas e copia as fotos (#108). Roda na
 * construção da imagem, que falha se algo não conectar, e a cada início, para nenhuma chave
 * da imagem valer em duas execuções.
 *
 * Segue o contrato do protocolo: descobre a instalação pelos metadados, emite a chave pela
 * função da Imobiliária Aberta e a guarda cifrada pela da vitrine. Só a tela de autorização
 * é pulada, porque a Imobiliária Aberta não aceita um marketplace em localhost.
 */
import { loadConfig } from "../src/config.js";
import { discoverInstallation } from "../src/connections/installation.js";
import { saveConnection } from "../src/connections/store.js";
import { Keyring, randomToken } from "../src/crypto/keyring.js";
import { createDatabase } from "../src/db/client.js";
import { readSite } from "../src/feed/read.js";
import { createLogger } from "../src/logger.js";
import { createSafeFetch } from "../src/net/safe-fetch.js";
import { createPhotoSpace } from "../src/photos/space.js";
import { createDiskStorage, storageProblem } from "../src/photos/storage.js";
import { createPhotoQueue } from "../src/queue/photo-queue.js";
import { type DemoSite, OPERATOR_ID, SITE_OWNER_ID, SITES, siteUrl } from "./sites.ts";

const config = loadConfig();
const log = createLogger("demo", config.logLevel);
const keyring = new Keyring(config.masterKeys, config.masterKeyActive);
const { db, sql, close } = createDatabase(config.databaseUrl, { max: 3 });
const safeFetch = createSafeFetch({ allowPrivate: config.feedAllowPrivate });

/** Desliga a chave anterior na imobiliária e emite outra. */
async function issueKey(site: DemoSite): Promise<string> {
  const name = `imobiliaria${site.number}`;
  const dist = `/opt/sites/${name}/dist`;
  const { createDb } = await import(`${dist}/db/client.js`);
  const credentials = await import(`${dist}/marketplace/credentials.js`);
  const database = createDb(`mysql://demo:demo@127.0.0.1:3306/${name}`);
  try {
    for (const { id } of await credentials.listConnections(database.db)) {
      await credentials.revokeConnection(database.db, id);
    }
    const issued = await credentials.createManualConnection(
      database.db,
      SITE_OWNER_ID,
      config.marketplace.name ?? "Vitrine",
    );
    if (issued === "limit") throw new Error(`${name}: limite de conexões`);
    return issued.token;
  } finally {
    await database.close();
  }
}

async function connect(site: DemoSite): Promise<void> {
  const origin = siteUrl(site);
  const metadata = await discoverInstallation(safeFetch, origin, config.feedAllowPrivate);
  const { id } = await saveConnection(db, keyring, "auto", {
    origin,
    metadata,
    key: await issueKey(site),
    connectionToken: randomToken(32),
    termsVersion: "demonstracao",
    termsAcceptedAt: new Date(),
  });
  // Um contêiner reiniciado volta ao começo, mesmo que o site tenha sido suspenso no painel
  // ou que a parada tenha interrompido uma leitura.
  await sql`update site_connections set status = 'approved', status_message = null, lease_until = null where id = ${id}`;
  const result = await readSite(
    {
      db,
      keyring,
      safeFetch,
      limits: config.feed,
      readIntervalMs: config.queue.readIntervalMs,
      maxPhotosPerOffer: config.photos.maxPerOffer,
      localMode: config.feedAllowPrivate,
      log,
    },
    id,
    { requester: { kind: "cli" } },
  );
  if (!result.ok || result.counts.active === 0) {
    throw new Error(`${origin}: leitura sem ofertas (${JSON.stringify(result)})`);
  }
  console.log(`${site.identity.name}: ${result.counts.active} ofertas`);
}

/** Senha e TOTP aleatórios, que ninguém conhece: só se entra pelo atalho (operator.ts). */
async function saveOperator(): Promise<void> {
  const password = randomToken(32);
  const totp = keyring.encrypt(randomToken(32), `account:${OPERATOR_ID}`);
  await sql`
    insert into accounts (id, username, display_name, role, status, password_hash, totp_secret_ciphertext, activated_at)
    values (${OPERATOR_ID}, 'operador', 'Operador da demonstração', 'admin', 'active', ${password}, ${totp}, now())
    on conflict (id) do update set username = excluded.username, role = excluded.role, status = excluded.status,
      password_hash = excluded.password_hash, totp_secret_ciphertext = excluded.totp_secret_ciphertext`;
}

/** Copia as fotos pela fila do worker: a demonstração só fica pronta com todas as ofertas no ar. */
async function copyPhotos(): Promise<void> {
  const problem = await storageProblem(config.photos.dir);
  if (problem) throw new Error(`MEDIA_DIR: ${problem}`);
  const queue = createPhotoQueue({
    deps: {
      db,
      safeFetch,
      storage: createDiskStorage(config.photos.dir),
      space: createPhotoSpace({ db, dir: config.photos.dir, maxBytes: config.photos.maxBytes }),
      log,
    },
  });
  let left = 0;
  // Uma foto que falha volta à fila sem a espera do worker, até três vezes.
  for (let attempt = 1; attempt <= 3; attempt++) {
    await sql`update site_connections set photos_lease_until = null, photos_retry_at = null`;
    await sql`update offer_photos set status = 'pending', attempts = 0, next_attempt_at = null where status <> 'copied'`;
    await queue.fill();
    await queue.idle();
    const [row] = await sql<{ copied: number; left: number; hidden: number }[]>`
      select count(*) filter (where status = 'copied')::int as copied,
        count(*) filter (where status <> 'copied')::int as left,
        (select count(*)::int from offers where status = 'active' and photos_ready_at is null) as hidden
      from offer_photos where offer_id is not null`;
    if (row && row.copied > 0 && row.left + row.hidden === 0) {
      console.log(`${row.copied} fotos copiadas`);
      return;
    }
    left = row?.left ?? 0;
  }
  throw new Error(`${left} fotos não copiadas`);
}

try {
  await saveOperator();
  await Promise.all(SITES.map(connect));
  await copyPhotos();
} finally {
  await close();
}
// A Imobiliária Aberta deixa temporizadores abertos ao ser importada.
process.exit(0);
