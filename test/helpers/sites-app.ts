import { randomBytes } from "node:crypto";
import { MockAgent } from "undici";
import { buildApp } from "../../src/app.js";
import type { ConnectionApproval } from "../../src/config.js";
import { clientIdFor } from "../../src/connections/documents.js";
import type { InstallationMetadata } from "../../src/connections/installation.js";
import { saveConnection } from "../../src/connections/store.js";
import { Keyring, randomToken } from "../../src/crypto/keyring.js";
import { createDatabase } from "../../src/db/client.js";
import { createSafeFetch, type SafeFetch } from "../../src/net/safe-fetch.js";
import { createDiskStorage } from "../../src/photos/storage.js";
import type { RevocationDependencies } from "../../src/sites/revocation.js";
import type { LoadedTheme } from "../../src/theme/identity.js";
import { themeWithLegal } from "./connection-app.js";
import { MockInstallation } from "./mock-installation.js";
import { Clock, type PanelTestContext, PUBLIC_URL } from "./panel-app.js";

/**
 * Aplicação com o painel e a conexão dos sites juntos, sobre instalações simuladas
 * (MockAgent). Os sites são gravados direto pelo store, com chave e connection_token
 * gerados no teste: o fluxo OAuth tem os próprios testes.
 */

export interface SitesTestContext extends PanelTestContext {
  agent: MockAgent;
  safeFetch: SafeFetch;
  revocation: RevocationDependencies;
  /** Uma instalação simulada por origem, registradas no mesmo MockAgent. */
  installation: (origin: string) => MockInstallation;
}

export async function sitesApp(
  databaseUrl: string,
  options: {
    approval?: ConnectionApproval;
    /** ADAPTER_ORIGINS (padrão: nenhuma). */
    adapterOrigins?: string[];
    /** SEARCH_TEXT_ENABLED (padrão ligado). */
    searchText?: boolean;
    /** AVAILABILITY_MAX_AGE em ms (padrão: 30 dias). */
    availabilityMaxAgeMs?: number;
    /** Validade em ms das listas em memória (padrão: sem cache). */
    cityListCacheMs?: number;
    /** MEDIA_DIR e PHOTOS_MAX_BYTES do painel e de /fotos (padrão: sem o aviso e sem a rota). */
    photos?: { dir: string; maxBytes: number };
    /** AGENT_SEARCH_ENABLED (padrão: ausente, como desligada). */
    agentSearch?: boolean;
    /** AGENT_SEARCH_HOURLY_LIMIT (padrão: 1200). */
    agentSearchHourlyLimit?: number;
    /** Tema (padrão: o embutido, com a política e o termo). */
    theme?: LoadedTheme;
  } = {},
): Promise<SitesTestContext> {
  const agent = new MockAgent();
  agent.disableNetConnect();
  const installations = new Map<string, MockInstallation>();
  const installation = (origin: string) => {
    let found = installations.get(origin);
    if (!found) {
      found = new MockInstallation(origin);
      found.install(agent);
      installations.set(origin, found);
    }
    return found;
  };
  const safeFetch = createSafeFetch({ dispatcher: agent });
  const database = createDatabase(databaseUrl, { max: 4 });
  const keyring = new Keyring([{ id: "k1", key: randomBytes(32) }], "k1");
  const clock = new Clock();
  const logs: string[] = [];
  const approval = options.approval ?? "manual";
  const app = await buildApp({
    config: {
      logLevel: "debug",
      themeDir: null,
      searchTextEnabled: options.searchText ?? true,
      publicUrlIsHttps: true,
      ...(options.agentSearch !== undefined ? { agentSearchEnabled: options.agentSearch } : {}),
      ...(options.agentSearchHourlyLimit !== undefined
        ? { agentSearchHourlyLimit: options.agentSearchHourlyLimit }
        : {}),
    },
    checkDatabase: async () => true,
    theme: options.theme ?? themeWithLegal(),
    ...(options.photos ? { photos: createDiskStorage(options.photos.dir) } : {}),
    logStream: { write: (line: string) => void logs.push(line) },
    connections: {
      db: database.db,
      keyring,
      safeFetch,
      publicUrl: PUBLIC_URL,
      approval,
      marketplace: { name: null, regionStates: [], regionCities: [] },
      ...(options.availabilityMaxAgeMs !== undefined
        ? { availabilityMaxAgeMs: options.availabilityMaxAgeMs }
        : {}),
      ...(options.cityListCacheMs !== undefined
        ? { cityListCacheMs: options.cityListCacheMs }
        : {}),
      now: clock.now,
    },
    panel: {
      db: database.db,
      keyring,
      publicUrl: PUBLIC_URL,
      now: clock.now,
      safeFetch,
      approval,
      adapterOrigins: options.adapterOrigins ?? [],
      ...(options.availabilityMaxAgeMs !== undefined
        ? { availabilityMaxAgeMs: options.availabilityMaxAgeMs }
        : {}),
      ...(options.photos ? { photos: options.photos } : {}),
    },
  });
  return {
    app,
    database,
    keyring,
    clock,
    logs,
    agent,
    safeFetch,
    revocation: { db: database.db, keyring, safeFetch, clientId: clientIdFor(PUBLIC_URL) },
    installation,
    close: async () => {
      await app.close();
      await agent.close();
      await database.close();
    },
  };
}

export interface TestSite {
  id: string;
  origin: string;
  key: string;
  connectionToken: string;
  installation: MockInstallation;
}

let sequence = 0;

/**
 * Conecta um site fictício como a troca do código faria: grava a conexão e registra a
 * chave como a atual na instalação simulada.
 */
export async function connectSite(
  ctx: SitesTestContext,
  options: { approval?: ConnectionApproval; origin?: string } = {},
): Promise<TestSite> {
  sequence++;
  const origin = options.origin ?? `https://imobiliaria-${sequence}.test`;
  const installation = ctx.installation(origin);
  const key = `imobiliaria_aberta_feed_${randomToken()}`;
  const connectionToken = randomToken();
  const saved = await saveConnection(
    ctx.database.db,
    ctx.keyring,
    options.approval ?? "manual",
    {
      origin,
      metadata: {
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        revocation_endpoint: `${origin}/oauth/revoke`,
        feed_endpoint: `${origin}/api/marketplace/v2/offers`,
      } as InstallationMetadata,
      key,
      connectionToken,
      termsVersion: "2026-12-10",
      termsAcceptedAt: ctx.clock.now(),
    },
    ctx.clock.now(),
  );
  installation.currentKeys.set(new URL(PUBLIC_URL).origin, key);
  installation.issuedKeys.push(key);
  return { id: saved.id, origin, key, connectionToken, installation };
}

/** GET /api/conexoes/status como a instalação manda. */
export function getStatus(ctx: SitesTestContext, authorization: string | null, ip?: string) {
  return ctx.app.inject({
    method: "GET",
    url: "/api/conexoes/status",
    headers: {
      accept: "application/json",
      ...(authorization !== null ? { authorization } : {}),
    },
    ...(ip ? { remoteAddress: ip } : {}),
  });
}
