import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import Type, { type Static } from "typebox";
import Value from "typebox/value";
import { CryptoError, type MasterKey, parseMasterKeys } from "./crypto/keyring.js";

/**
 * Variáveis de ambiente lidas pela vitrine. A lista completa e planejada fica em
 * `config.variables` do blueprint de backend; cada issue acrescenta aqui as que
 * passa a usar, junto com o `.env.example` e o handbook de infra.
 */
const EnvSchema = Type.Object({
  DATABASE_URL: Type.String({ minLength: 1 }),
  PUBLIC_URL: Type.String({ minLength: 1 }),
  PORT: Type.Optional(Type.Integer({ minimum: 1, maximum: 65535 })),
  LOG_LEVEL: Type.Optional(
    Type.Union([
      Type.Literal("fatal"),
      Type.Literal("error"),
      Type.Literal("warn"),
      Type.Literal("info"),
      Type.Literal("debug"),
      Type.Literal("trace"),
      Type.Literal("silent"),
    ]),
  ),
  THEME_DIR: Type.Optional(Type.String()),
  SEARCH_TEXT_ENABLED: Type.Optional(Type.Union([Type.Literal("true"), Type.Literal("false")])),
  FEED_KEYS: Type.Optional(Type.String()),
  FEED_KEYS_FILE: Type.Optional(Type.String()),
  FEED_KEY_ACTIVE: Type.Optional(Type.String({ pattern: "^[A-Za-z0-9_-]{1,32}$" })),
  FEED_ALLOW_PRIVATE: Type.Optional(Type.Union([Type.Literal("true"), Type.Literal("false")])),
  CONNECTION_APPROVAL: Type.Optional(Type.Union([Type.Literal("manual"), Type.Literal("auto")])),
  MARKETPLACE_NAME: Type.Optional(Type.String({ maxLength: 100, pattern: "^[^\\x00-\\x1f]+$" })),
  MARKETPLACE_REGION_STATES: Type.Optional(Type.String()),
  MARKETPLACE_REGION_CITIES: Type.Optional(Type.String()),
  TRUST_PROXY: Type.Optional(Type.String()),
  AUTH_MODE: Type.Optional(Type.String()),
  AUDIT_RETENTION_DAYS: Type.Optional(Type.Integer({ minimum: 1, maximum: 3650 })),
});

type Env = Static<typeof EnvSchema>;

export type LogLevel = NonNullable<Env["LOG_LEVEL"]>;

export interface Config {
  databaseUrl: string;
  /** Origem pública da vitrine, sem barra final (ex.: https://vitrine.example.com). */
  publicUrl: string;
  /** true quando PUBLIC_URL usa https: (liga o HSTS). */
  publicUrlIsHttps: boolean;
  port: number;
  logLevel: LogLevel;
  /** Diretório do tema do operador, ou null para usar só o tema embutido. */
  themeDir: string | null;
  searchTextEnabled: boolean;
  /** Chaves mestras de FEED_KEYS (ou FEED_KEYS_FILE) e a ativa (ADR-001, item 5). */
  masterKeys: MasterKey[];
  masterKeyActive: string;
  /** Libera endereços privados no cliente seguro; só com PUBLIC_URL local ou .test. */
  feedAllowPrivate: boolean;
  /** Estado inicial da conexão: manual grava pending; auto grava approved (ADR-008). */
  connectionApproval: ConnectionApproval;
  marketplace: MarketplaceConfig;
  /** Endereços ou faixas do proxy confiável; vazio desliga o X-Forwarded-For. */
  trustProxy: string[];
  /** Modo de entrada no painel (ADR-007). Só `local` por enquanto; `oidc` entra na #32. */
  authMode: AuthMode;
  /** Dias de guarda da auditoria do painel (ADR-003). */
  auditRetentionDays: number;
}

export type AuthMode = "local";

export type ConnectionApproval = "manual" | "auto";

export interface MarketplaceConfig {
  /** client_name do documento do cliente; null usa o nome do tema. */
  name: string | null;
  /** Siglas das UFs (conferidas contra a tabela do IBGE na inicialização do web). */
  regionStates: string[];
  /** Códigos IBGE de 7 dígitos (conferidos contra a tabela na inicialização do web). */
  regionCities: number[];
}

/** Erro de configuração: diz quais variáveis falharam, sem ecoar os valores. */
export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`Configuração inválida:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "ConfigError";
  }
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** http: só é aceito para hosts locais ou de teste; o resto exige https:. */
function isLocalHost(hostname: string): boolean {
  return LOCAL_HOSTS.has(hostname) || hostname.endsWith(".localhost") || hostname.endsWith(".test");
}

function checkPublicUrl(raw: string, problems: string[]): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    problems.push("PUBLIC_URL: não é uma URL válida");
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    problems.push("PUBLIC_URL: use https://");
    return null;
  }
  if (url.protocol === "http:" && !isLocalHost(url.hostname)) {
    problems.push("PUBLIC_URL: use https:// (http:// só para localhost ou domínios .test)");
    return null;
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    problems.push("PUBLIC_URL: informe só a origem, sem caminho, credenciais, query ou fragmento");
    return null;
  }
  return url;
}

function checkDatabaseUrl(raw: string, problems: string[]): void {
  try {
    const url = new URL(raw);
    if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
      problems.push("DATABASE_URL: use postgres://");
    }
  } catch {
    problems.push("DATABASE_URL: não é uma URL válida");
  }
}

function readMasterKeys(
  env: Pick<Env, "FEED_KEYS" | "FEED_KEYS_FILE" | "FEED_KEY_ACTIVE">,
  problems: string[],
): { keys: MasterKey[]; active: string } | null {
  let raw: string | undefined = env.FEED_KEYS;
  let source = "FEED_KEYS";
  if (env.FEED_KEYS !== undefined && env.FEED_KEYS_FILE !== undefined) {
    problems.push("FEED_KEYS: use FEED_KEYS ou FEED_KEYS_FILE, não as duas");
    return null;
  }
  if (env.FEED_KEYS_FILE !== undefined) {
    source = "FEED_KEYS_FILE";
    try {
      raw = readFileSync(env.FEED_KEYS_FILE, "utf8");
    } catch {
      problems.push("FEED_KEYS_FILE: não foi possível ler o arquivo");
      return null;
    }
  }
  if (raw === undefined) {
    problems.push(
      "FEED_KEYS: obrigatória (ou FEED_KEYS_FILE); gere com `node dist/cli.js generate-key`",
    );
  }
  if (env.FEED_KEY_ACTIVE === undefined) problems.push("FEED_KEY_ACTIVE: obrigatória");
  if (raw === undefined || env.FEED_KEY_ACTIVE === undefined) return null;
  let keys: MasterKey[];
  try {
    keys = parseMasterKeys(raw);
  } catch (err) {
    problems.push(`${source}: ${err instanceof CryptoError ? err.message : "valor inválido"}`);
    return null;
  }
  if (!keys.some((k) => k.id === env.FEED_KEY_ACTIVE)) {
    problems.push(`FEED_KEY_ACTIVE: o id não está em ${source}`);
    return null;
  }
  return { keys, active: env.FEED_KEY_ACTIVE };
}

function splitList(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");
}

function readRegion(
  env: Env,
  problems: string[],
): Pick<MarketplaceConfig, "regionStates" | "regionCities"> {
  const regionStates = splitList(env.MARKETPLACE_REGION_STATES).map((s) => s.toUpperCase());
  if (regionStates.some((s) => !/^[A-Z]{2}$/.test(s))) {
    problems.push("MARKETPLACE_REGION_STATES: use siglas de UF separadas por vírgula (ex.: BA,SE)");
  }
  const cityTexts = splitList(env.MARKETPLACE_REGION_CITIES);
  if (cityTexts.some((c) => !/^[1-9][0-9]{6}$/.test(c))) {
    problems.push("MARKETPLACE_REGION_CITIES: use códigos IBGE de 7 dígitos separados por vírgula");
  }
  if (cityTexts.length > 1000) {
    problems.push("MARKETPLACE_REGION_CITIES: no máximo 1000 municípios");
  }
  return {
    regionStates: [...new Set(regionStates)],
    regionCities: [...new Set(cityTexts.map(Number))],
  };
}

/** Endereço IP ou faixa CIDR (IPv4 ou IPv6). */
function isAddressOrRange(value: string): boolean {
  const [address = "", prefix, extra] = value.split("/");
  if (extra !== undefined) return false;
  const family = isIP(address);
  if (family === 0) return false;
  if (prefix === undefined) return true;
  if (!/^\d{1,3}$/.test(prefix)) return false;
  return Number(prefix) <= (family === 4 ? 32 : 128);
}

/** Lê e valida a configuração a partir das variáveis de ambiente. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const picked: Record<string, unknown> = {};
  for (const key of Object.keys(EnvSchema.properties)) {
    const value = env[key];
    // Variável vazia vale como ausente, como no .env.example.
    if (value !== undefined && value !== "") picked[key] = value;
  }
  const converted = Value.Convert(EnvSchema, picked);
  // Uma mensagem por variável; uma união inválida gera vários erros para a mesma.
  const byVariable = new Map<string, string>();
  for (const error of Value.Errors(EnvSchema, converted)) {
    const required = (error.params as { requiredProperties?: string[] }).requiredProperties;
    if (required) {
      for (const missing of required) byVariable.set(missing, `${missing}: obrigatória`);
    } else {
      const name = error.instancePath.replace(/^\//, "");
      if (!byVariable.has(name)) byVariable.set(name, `${name}: valor inválido`);
    }
  }
  const problems = [...byVariable.values()];
  if (problems.length > 0) throw new ConfigError(problems);

  const parsed = converted as Env;
  checkDatabaseUrl(parsed.DATABASE_URL, problems);
  const publicUrl = checkPublicUrl(parsed.PUBLIC_URL, problems);
  const masterKeys = readMasterKeys(parsed, problems);
  const region = readRegion(parsed, problems);
  const feedAllowPrivate = parsed.FEED_ALLOW_PRIVATE === "true";
  if (feedAllowPrivate && publicUrl !== null && !isLocalHost(publicUrl.hostname)) {
    problems.push(
      "FEED_ALLOW_PRIVATE: só em desenvolvimento e testes (PUBLIC_URL em localhost ou .test)",
    );
  }
  const trustProxy = splitList(parsed.TRUST_PROXY);
  if (trustProxy.some((entry) => !isAddressOrRange(entry))) {
    problems.push("TRUST_PROXY: use endereços IP ou faixas CIDR separados por vírgula");
  }
  const authMode = parsed.AUTH_MODE ?? "local";
  if (authMode === "oidc") {
    problems.push("AUTH_MODE: o modo oidc ainda não está disponível nesta versão; use local");
  } else if (authMode !== "local") {
    problems.push("AUTH_MODE: use local");
  }
  if (problems.length > 0 || publicUrl === null || masterKeys === null) {
    throw new ConfigError(problems);
  }

  return {
    databaseUrl: parsed.DATABASE_URL,
    publicUrl: publicUrl.origin,
    publicUrlIsHttps: publicUrl.protocol === "https:",
    port: parsed.PORT ?? 3000,
    logLevel: parsed.LOG_LEVEL ?? "info",
    themeDir: parsed.THEME_DIR ?? null,
    searchTextEnabled: (parsed.SEARCH_TEXT_ENABLED ?? "true") === "true",
    masterKeys: masterKeys.keys,
    masterKeyActive: masterKeys.active,
    feedAllowPrivate,
    connectionApproval: parsed.CONNECTION_APPROVAL ?? "manual",
    marketplace: { name: parsed.MARKETPLACE_NAME?.trim() || null, ...region },
    trustProxy,
    authMode: "local",
    auditRetentionDays: parsed.AUDIT_RETENTION_DAYS ?? 365,
  };
}
