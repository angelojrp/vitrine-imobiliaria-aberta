import {
  AccountError,
  accessMode,
  activationUrl,
  createAccount,
  findAccountByUsername,
  resetAccess,
  resetSecondFactor,
} from "./auth/accounts.js";
import { ConfigError, loadConfig } from "./config.js";
import { CryptoError, generateMasterKey, Keyring } from "./crypto/keyring.js";
import { createDatabase } from "./db/client.js";
import { runMigrations } from "./db/migrate.js";
import { failureMessage, findSiteId, readSite } from "./feed/read.js";
import { createLogger } from "./logger.js";
import { createSafeFetch } from "./net/safe-fetch.js";
import { isWorkerHealthy } from "./queue/heartbeat.js";

/**
 * Comandos de execução única: `migrate`, `healthcheck`, `generate-key`, `create-admin`,
 * `reset-access` e `read-site`. O reencrypt-keys entra na issue que o implementa.
 */
const USAGE =
  "uso: node dist/cli.js <migrate | healthcheck web|worker | generate-key [id] | create-admin <usuario> | reset-access <usuario> | read-site <id|origem>>";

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

const ACCOUNT_ERRORS: Partial<Record<AccountError["code"], string>> = {
  invalid_username:
    "usuário inválido: de 3 a 64 caracteres, letras minúsculas, números, ponto, hífen ou sublinhado",
  username_taken: "já existe uma conta com esse usuário (use reset-access para recuperá-la)",
  managed_by_idp:
    "com OIDC_ROLE_CLAIM, a conta nasce na primeira entrada pelo provedor, com o papel que ele informar",
  not_linked:
    "com OIDC_ROLE_CLAIM, só entra quem tem conta no provedor, e esta conta não está vinculada a ninguém",
};

/**
 * create-admin e reset-access (ADR-002, item 4): o stdout recebe só o link que acabaram
 * de gerar (fácil de copiar ou de usar num script), e a ação entra na auditoria com o
 * ator cli.
 */
async function accountCommand(
  command: "create-admin" | "reset-access",
  username: string | undefined,
) {
  if (!username) {
    log.error(USAGE);
    return 2;
  }
  const config = loadConfig();
  const access = accessMode(config.oidc);
  const database = createDatabase(config.databaseUrl, { max: 1 });
  try {
    let token: string;
    if (command === "create-admin") {
      const created = await createAccount(
        database.db,
        { username, role: "admin", requester: { kind: "cli" } },
        new Date(),
        access,
      );
      token = created.activationToken;
    } else {
      const account = await findAccountByUsername(database.db, username);
      if (!account) {
        log.error("conta não encontrada");
        return 1;
      }
      if (access === "oidc_claim") {
        await resetSecondFactor(database.db, { kind: "cli" }, account.id);
        process.stdout.write(
          "Acesso redefinido. A pessoa entra pelo provedor e cadastra o código de novo.\n",
        );
        return 0;
      }
      token = await resetAccess(database.db, { kind: "cli" }, account.id, new Date(), access);
    }
    process.stdout.write(`${activationUrl(config.publicUrl, token)}\n`);
    return 0;
  } catch (err) {
    if (err instanceof AccountError) {
      log.error(ACCOUNT_ERRORS[err.code] ?? "não foi possível concluir");
      return 1;
    }
    throw err;
  } finally {
    await database.close();
  }
}

/**
 * read-site <id|origem> (#44): lê o feed de um site uma vez, todas as páginas, pelo
 * cliente seguro, e grava as ofertas. Respeita a concessão (não lê um site que já está
 * sendo lido) e audita o pedido com o ator cli. O stdout recebe só o resumo, sem chave nem
 * dados das ofertas.
 */
async function readSiteCommand(target: string | undefined): Promise<number> {
  if (!target) {
    log.error(USAGE);
    return 2;
  }
  const config = loadConfig();
  if (config.feedAllowPrivate)
    log.warn("FEED_ALLOW_PRIVATE=true: endereços privados e sites locais por http liberados");
  const database = createDatabase(config.databaseUrl, { max: 2 });
  try {
    const siteId = await findSiteId(database.db, target);
    if (!siteId) {
      log.error("site não encontrado");
      return 1;
    }
    const result = await readSite(
      {
        db: database.db,
        keyring: new Keyring(config.masterKeys, config.masterKeyActive),
        safeFetch: createSafeFetch({ allowPrivate: config.feedAllowPrivate }),
        adapterFetch: createSafeFetch({ onlyOrigins: config.adapterOrigins }),
        limits: config.feed,
        readIntervalMs: config.queue.readIntervalMs,
        maxPhotosPerOffer: config.photos.maxPerOffer,
        localMode: config.feedAllowPrivate,
        log,
      },
      siteId,
      { requester: { kind: "cli" } },
    );
    if (result.ok) {
      const c = result.counts;
      process.stdout.write(
        `${result.result}: ${c.seen} no feed em ${c.pages} ${c.pages === 1 ? "página" : "páginas"}, ` +
          `${c.inserted} novas, ${c.updated} alteradas, ` +
          `${c.unchanged} sem mudança, ${c.removed} retiradas, ${c.rejected} recusadas; ` +
          `${c.active} ativas\n`,
      );
      if (result.warning) process.stdout.write(`${result.warning}\n`);
      return 0;
    }
    if (result.code === "discarded") {
      log.error(
        "a conexão mudou durante a leitura (encerrada, reconectada ou lida por outra leitura), que parou sem concluir",
      );
      return 1;
    }
    if (result.code === "interrupted") {
      log.error("a leitura foi interrompida; nenhuma oferta foi retirada");
      return 1;
    }
    if (result.code === "unauthorized") {
      log.error(
        `${failureMessage("unauthorized")}; ${result.offersRemoved} ofertas retiradas. Conecte o site de novo (num adaptador, cadastre a chave no painel).`,
      );
      return 1;
    }
    log.error(failureMessage(result.code, result.httpStatus));
    return 1;
  } finally {
    await database.close();
  }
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
    case "create-admin":
    case "reset-access":
      return accountCommand(command, args[0]);
    case "read-site":
      return readSiteCommand(args[0]);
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
