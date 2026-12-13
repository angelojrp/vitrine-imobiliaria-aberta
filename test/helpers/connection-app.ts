import { randomBytes } from "node:crypto";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { MockAgent } from "undici";
import { buildApp } from "../../src/app.js";
import type { ConnectionApproval, MarketplaceConfig } from "../../src/config.js";
import { Keyring } from "../../src/crypto/keyring.js";
import { createDatabase, type Database } from "../../src/db/client.js";
import { createSafeFetch, type SafeFetch } from "../../src/net/safe-fetch.js";
import { type LoadedTheme, loadTheme } from "../../src/theme/identity.js";
import { MockInstallation } from "./mock-installation.js";

export const PUBLIC_URL = "https://vitrine.test";
export const TERMS_VERSION = "2026-12-10";

/** Tema embutido com a política e o termo configurados (conexão disponível). */
export function themeWithLegal(legal: Partial<LoadedTheme["identity"]["legal"]> = {}) {
  const theme = loadTheme(null);
  theme.identity.legal = {
    privacyUrl: "/privacidade",
    termsUrl: null,
    adhesionTermsUrl: "https://vitrine.test/termo-de-adesao",
    adhesionTermsVersion: TERMS_VERSION,
    ...legal,
  };
  return theme;
}

export interface ConnectionTestOptions {
  databaseUrl: string;
  approval?: ConnectionApproval;
  theme?: LoadedTheme;
  marketplace?: Partial<MarketplaceConfig>;
  /** Cliente seguro próprio (ex.: Agent real com DNS simulado). */
  safeFetch?: SafeFetch;
  /** AGENT_SEARCH_ENABLED (padrão: ausente, como desligada). */
  agentSearch?: boolean;
}

export interface ConnectionTestContext {
  app: FastifyInstance;
  agent: MockAgent;
  installation: MockInstallation;
  database: Database;
  keyring: Keyring;
  /** Linhas do log do web. */
  logs: string[];
  close: () => Promise<void>;
}

export async function connectionApp(
  options: ConnectionTestOptions,
): Promise<ConnectionTestContext> {
  const agent = new MockAgent();
  agent.disableNetConnect();
  const installation = new MockInstallation();
  installation.install(agent);
  const database = createDatabase(options.databaseUrl, { max: 2 });
  const keyring = new Keyring([{ id: "k1", key: randomBytes(32) }], "k1");
  const logs: string[] = [];
  const app = await buildApp({
    config: {
      logLevel: "debug",
      themeDir: null,
      searchTextEnabled: true,
      publicUrlIsHttps: true,
      ...(options.agentSearch !== undefined ? { agentSearchEnabled: options.agentSearch } : {}),
    },
    checkDatabase: async () => true,
    theme: options.theme ?? themeWithLegal(),
    logStream: { write: (line: string) => void logs.push(line) },
    connections: {
      db: database.db,
      keyring,
      safeFetch: options.safeFetch ?? createSafeFetch({ dispatcher: agent }),
      publicUrl: PUBLIC_URL,
      approval: options.approval ?? "manual",
      marketplace: { name: null, regionStates: [], regionCities: [], ...options.marketplace },
    },
  });
  return {
    app,
    agent,
    installation,
    database,
    keyring,
    logs,
    close: async () => {
      await app.close();
      await agent.close();
      await database.close();
    },
  };
}

export const COOKIE_NAME = "__Host-vitrine-conexao";

/** POST /conectar como o navegador manda: formulário, Origin da vitrine e cookie. */
export function postConnect(
  app: FastifyInstance,
  fields: Record<string, string>,
  extra: { origin?: string | null; cookie?: string; ip?: string } = {},
) {
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
  };
  if (extra.origin !== null) headers.origin = extra.origin ?? PUBLIC_URL;
  if (extra.cookie) headers.cookie = `${COOKIE_NAME}=${extra.cookie}`;
  return app.inject({
    method: "POST",
    url: "/conectar",
    headers,
    payload: new URLSearchParams(fields).toString(),
    ...(extra.ip ? { remoteAddress: extra.ip } : {}),
  });
}

/** Valor do cookie da sessão do fluxo gravado na resposta (ou null). */
export function sessionCookie(response: LightMyRequestResponse): string | null {
  const cookie = response.cookies.find((c) => c.name === COOKIE_NAME);
  return cookie && cookie.value !== "" ? cookie.value : null;
}

/** Endereço de autorização do cabeçalho Refresh da página de passagem. */
export function refreshTarget(response: LightMyRequestResponse): string {
  const header = String(response.headers.refresh ?? "");
  const match = /^0; url=(.+)$/.exec(header);
  if (!match?.[1]) throw new Error("resposta sem Refresh");
  return match[1];
}

/** GET /conectar/retorno com a query montada pela instalação e o cookie. */
export function callback(app: FastifyInstance, back: URL, cookie: string | null) {
  return app.inject({
    method: "GET",
    url: `/conectar/retorno${back.search}`,
    headers: cookie ? { cookie: `${COOKIE_NAME}=${cookie}` } : {},
  });
}
