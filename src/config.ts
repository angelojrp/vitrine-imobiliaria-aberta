import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import path from "node:path";
import Type, { type Static } from "typebox";
import Value from "typebox/value";
import { CryptoError, type MasterKey, parseMasterKeys } from "./crypto/keyring.js";
import { isLocalPublicHost, parseSiteUrl } from "./net/site-url.js";
import { DEFAULT_AVAILABILITY_MAX_AGE_MS } from "./offers/visibility.js";

/** Padrão de AGENT_SEARCH_HOURLY_LIMIT (ADR-015, item 6). */
export const DEFAULT_AGENT_SEARCH_HOURLY_LIMIT = 1200;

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
  ADAPTER_ORIGINS: Type.Optional(Type.String()),
  FEED_TIMEOUT: Type.Optional(Type.String()),
  FEED_MAX_RESPONSE_BYTES: Type.Optional(Type.String()),
  FEED_MAX_OFFER_BYTES: Type.Optional(Type.String()),
  FEED_READ_INTERVAL: Type.Optional(Type.String()),
  FEED_CONCURRENCY: Type.Optional(Type.Integer({ minimum: 1, maximum: 32 })),
  SITE_STALE_AFTER: Type.Optional(Type.String()),
  SITE_STALE_RETIRE_AFTER: Type.Optional(Type.String()),
  AVAILABILITY_MAX_AGE: Type.Optional(Type.String()),
  TOMBSTONE_RETENTION_DAYS: Type.Optional(Type.Integer({ minimum: 1, maximum: 3650 })),
  READ_LOG_RETENTION_DAYS: Type.Optional(Type.Integer({ minimum: 1, maximum: 3650 })),
  CONNECTION_APPROVAL: Type.Optional(Type.Union([Type.Literal("manual"), Type.Literal("auto")])),
  MARKETPLACE_NAME: Type.Optional(Type.String({ maxLength: 100, pattern: "^[^\\x00-\\x1f]+$" })),
  MARKETPLACE_REGION_STATES: Type.Optional(Type.String()),
  MARKETPLACE_REGION_CITIES: Type.Optional(Type.String()),
  ROBOTS_DISALLOW_ALL: Type.Optional(Type.Union([Type.Literal("true"), Type.Literal("false")])),
  AGENT_SEARCH_ENABLED: Type.Optional(Type.Union([Type.Literal("true"), Type.Literal("false")])),
  AGENT_SEARCH_HOURLY_LIMIT: Type.Optional(Type.Integer({ minimum: 60, maximum: 100_000 })),
  AGENT_SEARCH_ASSISTANT_URI: Type.Optional(Type.String()),
  OPENAI_APPS_CHALLENGE_TOKEN: Type.Optional(Type.String()),
  TRUST_PROXY: Type.Optional(Type.String()),
  AUTH_MODE: Type.Optional(Type.String()),
  // Conferidas em readOidc, e só com AUTH_MODE=oidc: um IdP mal configurado não pode
  // impedir a volta ao modo local (ADR-007, item 5).
  OIDC_ISSUER: Type.Optional(Type.String()),
  OIDC_CLIENT_ID: Type.Optional(Type.String()),
  OIDC_CLIENT_SECRET: Type.Optional(Type.String()),
  OIDC_CLIENT_SECRET_FILE: Type.Optional(Type.String()),
  OIDC_SCOPES: Type.Optional(Type.String()),
  OIDC_LABEL: Type.Optional(Type.String()),
  OIDC_ROLE_CLAIM: Type.Optional(Type.String()),
  OIDC_ROLE_ADMIN: Type.Optional(Type.String()),
  OIDC_ROLE_OPERATOR: Type.Optional(Type.String()),
  OIDC_ALLOWED_DOMAIN: Type.Optional(Type.String()),
  OIDC_MFA: Type.Optional(Type.String()),
  AUDIT_RETENTION_DAYS: Type.Optional(Type.Integer({ minimum: 1, maximum: 3650 })),
  MEDIA_DIR: Type.Optional(Type.String()),
  PHOTOS_MAX_PER_OFFER: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
  PHOTOS_MAX_BYTES: Type.Optional(Type.String()),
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
  /** ROBOTS_DISALLOW_ALL: o robots.txt bloqueia tudo (homologação, ADR-004). */
  robotsDisallowAll: boolean;
  /** AGENT_SEARCH_ENABLED: declara agents.search no documento do cliente e abre /mcp (ADR-015, item 1). */
  agentSearchEnabled: boolean;
  /** AGENT_SEARCH_HOURLY_LIMIT: buscas de agentes por hora, de todos somados (ADR-015, item 6). */
  agentSearchHourlyLimit: number;
  /** AGENT_SEARCH_ASSISTANT_URI: assistant_uri do documento do cliente, ou null (ADR-015). */
  agentSearchAssistantUri: string | null;
  /** OPENAI_APPS_CHALLENGE_TOKEN: resposta do desafio de verificação do domínio, ou null (#92). */
  openaiAppsChallengeToken: string | null;
  /** Chaves mestras de FEED_KEYS (ou FEED_KEYS_FILE) e a ativa (ADR-001, item 5). */
  masterKeys: MasterKey[];
  masterKeyActive: string;
  /** Libera endereços privados no cliente seguro; só com PUBLIC_URL local ou .test. */
  feedAllowPrivate: boolean;
  /** Origens dos adaptadores do operador (ADR-017, item 3); vazia desliga o recurso. */
  adapterOrigins: string[];
  /** Limites da leitura do feed (ADR-001, item 6; #44). */
  feed: FeedLimits;
  /** Fila de leitura dos feeds no worker (ADR-001, item 4; #5). */
  queue: QueueConfig;
  /** Site parado e prazos de retenção (ADR-003; #5). */
  retention: RetentionConfig;
  /** Idade máxima da confirmação de disponibilidade para a oferta aparecer (ADR-001, item 7; #6). */
  availabilityMaxAgeMs: number;
  /** Estado inicial da conexão: manual grava pending; auto grava approved (ADR-008). */
  connectionApproval: ConnectionApproval;
  marketplace: MarketplaceConfig;
  /** Endereços ou faixas do proxy confiável; vazio desliga o X-Forwarded-For. */
  trustProxy: string[];
  /** Modo de entrada no painel, escolhido na instalação (ADR-007). */
  authMode: AuthMode;
  /** Configuração do provedor de identidade; null no modo local. */
  oidc: OidcConfig | null;
  /** Dias de guarda da auditoria do painel (ADR-003). */
  auditRetentionDays: number;
  /** Cópia local das fotos (ADR-011). */
  photos: PhotosConfig;
}

export interface PhotosConfig {
  /** Pasta das fotos, em caminho absoluto (MEDIA_DIR, padrão ./media; /media no Compose). */
  dir: string;
  /** Fotos copiadas por oferta, as primeiras da galeria (PHOTOS_MAX_PER_OFFER, padrão 20). */
  maxPerOffer: number;
  /** Total das fotos guardadas, em bytes (PHOTOS_MAX_BYTES, padrão 20GB). */
  maxBytes: number;
}

export type AuthMode = "local" | "oidc";

/** Segundo fator no modo oidc: o TOTP da vitrine (padrão) ou só o do provedor. */
export type OidcMfa = "totp" | "idp";

/** Papéis entregues pelo provedor (OIDC_ROLE_CLAIM). */
export interface OidcRoleMapping {
  /** Nome ou caminho do claim (ex.: `groups`, `realm_access.roles`). */
  claim: string;
  /** Valor do claim que vira `admin`. */
  admin: string;
  /** Valor do claim que vira `operator`. */
  operator: string;
}

export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  scopes: string;
  /** Texto do botão de entrada. */
  label: string;
  /** null quando o provedor só autentica: o papel é o do painel. */
  roles: OidcRoleMapping | null;
  /** Exige o claim `hd` com este domínio; null não confere. */
  allowedDomain: string | null;
  mfa: OidcMfa;
}

export interface FeedLimits {
  /** Prazo de cada pedido ao feed (conexão e resposta), em milissegundos (FEED_TIMEOUT, padrão 30s). */
  timeoutMs: number;
  /** Tamanho máximo de cada resposta do feed, em bytes (FEED_MAX_RESPONSE_BYTES, padrão 20MB). */
  maxResponseBytes: number;
  /** Tamanho máximo de uma oferta, em bytes (FEED_MAX_OFFER_BYTES, padrão 256KB). */
  maxOfferBytes: number;
}

export interface QueueConfig {
  /** Intervalo entre leituras completas de cada site (FEED_READ_INTERVAL, padrão 4h). */
  readIntervalMs: number;
  /** Leituras simultâneas por worker (FEED_CONCURRENCY, padrão 4). */
  concurrency: number;
}

export interface RetentionConfig {
  /** Sem sucesso há mais que isto, as ofertas do site somem (SITE_STALE_AFTER, padrão 72h). */
  siteStaleAfterMs: number;
  /** Sem sucesso há mais que isto, as ofertas viram marcador (SITE_STALE_RETIRE_AFTER, padrão 30d). */
  siteStaleRetireAfterMs: number;
  /** Dias de guarda dos marcadores (TOMBSTONE_RETENTION_DAYS, padrão 180). */
  tombstoneRetentionDays: number;
  /** Dias de guarda do histórico de leituras (READ_LOG_RETENTION_DAYS, padrão 30). */
  readLogRetentionDays: number;
}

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

/** http: só é aceito para hosts locais ou de teste; o resto exige https:. */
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
  if (url.protocol === "http:" && !isLocalPublicHost(url.hostname)) {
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

const DURATION_UNITS: Record<string, number> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/** Duração como `30s`, `500ms`, `2m`, `1h` ou `30d`, em milissegundos; null se inválida. */
export function parseDuration(raw: string): number | null {
  const match = /^([0-9]{1,9})(ms|s|m|h|d)$/.exec(raw.trim());
  if (!match) return null;
  return Number(match[1]) * (DURATION_UNITS[match[2] as string] as number);
}

const SIZE_UNITS: Record<string, number> = {
  B: 1,
  KB: 1024,
  MB: 1024 * 1024,
  GB: 1024 * 1024 * 1024,
};

/** Tamanho como `256KB`, `20MB`, `20GB` ou `1000B`, em bytes; null se inválido. */
export function parseSize(raw: string): number | null {
  const match = /^([0-9]{1,9})(B|KB|MB|GB)$/i.exec(raw.trim());
  if (!match) return null;
  return Number(match[1]) * (SIZE_UNITS[(match[2] as string).toUpperCase()] as number);
}

/** Uma variável com unidade, dentro dos limites; o erro diz a faixa, sem o valor. */
function readWithUnit(
  name: string,
  raw: string | undefined,
  parse: (raw: string) => number | null,
  limits: { fallback: number; min: number; max: number; hint: string },
  problems: string[],
): number {
  if (raw === undefined) return limits.fallback;
  const value = parse(raw);
  if (value === null || value < limits.min || value > limits.max) {
    problems.push(`${name}: ${limits.hint}`);
    return limits.fallback;
  }
  return value;
}

function readFeedLimits(env: Env, problems: string[]): FeedLimits {
  return {
    timeoutMs: readWithUnit(
      "FEED_TIMEOUT",
      env.FEED_TIMEOUT,
      parseDuration,
      { fallback: 30_000, min: 1000, max: 600_000, hint: "use de 1s a 10m (ex.: 30s)" },
      problems,
    ),
    maxResponseBytes: readWithUnit(
      "FEED_MAX_RESPONSE_BYTES",
      env.FEED_MAX_RESPONSE_BYTES,
      parseSize,
      {
        fallback: 20 * 1024 * 1024,
        min: 1024,
        max: 512 * 1024 * 1024,
        hint: "use de 1KB a 512MB (ex.: 20MB)",
      },
      problems,
    ),
    maxOfferBytes: readWithUnit(
      "FEED_MAX_OFFER_BYTES",
      env.FEED_MAX_OFFER_BYTES,
      parseSize,
      {
        fallback: 256 * 1024,
        min: 1024,
        max: 16 * 1024 * 1024,
        hint: "use de 1KB a 16MB (ex.: 256KB)",
      },
      problems,
    ),
  };
}

function readPhotos(env: Env, problems: string[]): PhotosConfig {
  return {
    dir: path.resolve(env.MEDIA_DIR ?? "media"),
    maxPerOffer: env.PHOTOS_MAX_PER_OFFER ?? 20,
    maxBytes: readWithUnit(
      "PHOTOS_MAX_BYTES",
      env.PHOTOS_MAX_BYTES,
      parseSize,
      {
        fallback: 20 * 1024 ** 3,
        min: 1024 ** 2,
        max: 100_000 * 1024 ** 3,
        hint: "use de 1MB a 100000GB (ex.: 20GB)",
      },
      problems,
    ),
  };
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

function readQueue(env: Env, problems: string[]): QueueConfig {
  return {
    readIntervalMs: readWithUnit(
      "FEED_READ_INTERVAL",
      env.FEED_READ_INTERVAL,
      parseDuration,
      { fallback: 4 * HOUR_MS, min: 60_000, max: 6 * HOUR_MS, hint: "use de 1m a 6h (ex.: 4h)" },
      problems,
    ),
    concurrency: env.FEED_CONCURRENCY ?? 4,
  };
}

function readRetention(env: Env, queue: QueueConfig, problems: string[]): RetentionConfig {
  const siteStaleAfterMs = readWithUnit(
    "SITE_STALE_AFTER",
    env.SITE_STALE_AFTER,
    parseDuration,
    { fallback: 72 * HOUR_MS, min: HOUR_MS, max: 90 * DAY_MS, hint: "use de 1h a 90d (ex.: 72h)" },
    problems,
  );
  const siteStaleRetireAfterMs = readWithUnit(
    "SITE_STALE_RETIRE_AFTER",
    env.SITE_STALE_RETIRE_AFTER,
    parseDuration,
    { fallback: 30 * DAY_MS, min: HOUR_MS, max: 365 * DAY_MS, hint: "use de 1h a 365d (ex.: 30d)" },
    problems,
  );
  // Um site lido no prazo não pode sumir entre duas leituras.
  if (siteStaleAfterMs < 2 * queue.readIntervalMs) {
    problems.push("SITE_STALE_AFTER: use pelo menos o dobro de FEED_READ_INTERVAL");
  }
  if (siteStaleRetireAfterMs <= siteStaleAfterMs) {
    problems.push("SITE_STALE_RETIRE_AFTER: use um prazo maior que SITE_STALE_AFTER");
  }
  return {
    siteStaleAfterMs,
    siteStaleRetireAfterMs,
    tombstoneRetentionDays: env.TOMBSTONE_RETENTION_DAYS ?? 180,
    readLogRetentionDays: env.READ_LOG_RETENTION_DAYS ?? 30,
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

/** Teto do `assistant_uri` no esquema do documento do cliente. */
const MAX_ASSISTANT_URI_LENGTH = 2000;

/** https, sem credenciais nem espaços: o `assistant_uri` é um link para pessoas. */
function readAssistantUri(raw: string | undefined, problems: string[]): string | null {
  const value = raw?.trim();
  if (!value) return null;
  const url = URL.canParse(value) ? new URL(value) : null;
  if (
    !/^https:\/\/\S+$/.test(value) ||
    value.length > MAX_ASSISTANT_URI_LENGTH ||
    url === null ||
    url.username !== "" ||
    url.password !== ""
  ) {
    problems.push("AGENT_SEARCH_ASSISTANT_URI: use um endereço https://, sem usuário nem senha");
  }
  return value;
}

/** O texto que o diretório manda publicar: uma palavra só, em ASCII visível. */
function readChallengeToken(raw: string | undefined, problems: string[]): string | null {
  const value = raw?.trim();
  if (!value) return null;
  if (!/^[\x21-\x7e]{1,512}$/.test(value)) {
    problems.push("OPENAI_APPS_CHALLENGE_TOKEN: cole só o texto do desafio, sem espaços");
  }
  return value;
}

/** `https:`, ou `http:` num host local quando a própria vitrine é local (ADR-007, riscos). */
function checkIssuer(raw: string, publicUrl: URL | null, problems: string[]): void {
  const local = publicUrl !== null && isLocalPublicHost(publicUrl.hostname);
  const url = parseSiteUrl(raw, local);
  if (url === null) {
    problems.push(
      "OIDC_ISSUER: use uma URL https:// (http:// só em host local, com PUBLIC_URL também local)",
    );
  } else if (url.search || url.hash || raw.includes("/.well-known/")) {
    problems.push("OIDC_ISSUER: informe só o emissor, sem query, fragmento nem /.well-known/");
  }
}

function readClientSecret(env: Env, problems: string[]): string {
  if (env.OIDC_CLIENT_SECRET !== undefined && env.OIDC_CLIENT_SECRET_FILE !== undefined) {
    problems.push("OIDC_CLIENT_SECRET: use OIDC_CLIENT_SECRET ou OIDC_CLIENT_SECRET_FILE");
    return "";
  }
  if (env.OIDC_CLIENT_SECRET_FILE === undefined) {
    if (env.OIDC_CLIENT_SECRET === undefined) {
      problems.push(
        "OIDC_CLIENT_SECRET_FILE: obrigatória com AUTH_MODE=oidc (ou OIDC_CLIENT_SECRET)",
      );
    }
    return env.OIDC_CLIENT_SECRET ?? "";
  }
  try {
    // Só a quebra de linha do fim do arquivo não faz parte do segredo.
    const secret = readFileSync(env.OIDC_CLIENT_SECRET_FILE, "utf8").replace(/\r?\n$/, "");
    if (secret === "") problems.push("OIDC_CLIENT_SECRET_FILE: o arquivo está vazio");
    return secret;
  } catch {
    problems.push("OIDC_CLIENT_SECRET_FILE: não foi possível ler o arquivo");
    return "";
  }
}

function readOidcRoles(env: Env, problems: string[]): OidcRoleMapping | null {
  const { OIDC_ROLE_CLAIM: claim, OIDC_ROLE_ADMIN: admin, OIDC_ROLE_OPERATOR: operator } = env;
  if (claim === undefined) {
    if (admin !== undefined || operator !== undefined) {
      problems.push("OIDC_ROLE_CLAIM: obrigatória com OIDC_ROLE_ADMIN ou OIDC_ROLE_OPERATOR");
    }
    return null;
  }
  if (admin === undefined) problems.push("OIDC_ROLE_ADMIN: obrigatória com OIDC_ROLE_CLAIM");
  if (operator === undefined) problems.push("OIDC_ROLE_OPERATOR: obrigatória com OIDC_ROLE_CLAIM");
  if (admin === undefined || operator === undefined) return null;
  if (admin === operator) {
    problems.push("OIDC_ROLE_OPERATOR: use um valor diferente do de OIDC_ROLE_ADMIN");
  }
  return { claim, admin, operator };
}

/** Configuração do provedor de identidade (ADR-007, item 1), só com AUTH_MODE=oidc. */
function readOidc(env: Env, publicUrl: URL | null, problems: string[]): OidcConfig {
  if (env.OIDC_ISSUER === undefined) {
    problems.push("OIDC_ISSUER: obrigatória com AUTH_MODE=oidc");
  } else {
    checkIssuer(env.OIDC_ISSUER, publicUrl, problems);
  }
  if (env.OIDC_CLIENT_ID === undefined) {
    problems.push("OIDC_CLIENT_ID: obrigatória com AUTH_MODE=oidc");
  }
  const scopes = (env.OIDC_SCOPES ?? "openid email profile").trim().split(/\s+/);
  if (!scopes.includes("openid")) problems.push("OIDC_SCOPES: inclua o escopo openid");
  const label = (env.OIDC_LABEL ?? "Entrar com o provedor de identidade").trim();
  if (label === "" || label.length > 80 || /\p{Cc}/u.test(label)) {
    problems.push("OIDC_LABEL: use de 1 a 80 caracteres, sem caracteres de controle");
  }
  const allowedDomain = env.OIDC_ALLOWED_DOMAIN?.trim().toLowerCase() ?? null;
  if (allowedDomain !== null && !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(allowedDomain)) {
    problems.push("OIDC_ALLOWED_DOMAIN: use um domínio (ex.: example.com)");
  }
  const mfa = env.OIDC_MFA ?? "totp";
  if (mfa !== "totp" && mfa !== "idp") problems.push("OIDC_MFA: use totp ou idp");
  return {
    issuer: env.OIDC_ISSUER ?? "",
    clientId: env.OIDC_CLIENT_ID ?? "",
    clientSecret: readClientSecret(env, problems),
    scopes: scopes.join(" "),
    label,
    roles: readOidcRoles(env, problems),
    allowedDomain,
    mfa: mfa === "idp" ? "idp" : "totp",
  };
}

/**
 * Origens dos adaptadores: só esquema, host e porta. `http:` e endereço privado são aceitos,
 * porque quem escreve a lista é o operador do servidor, e não o painel.
 */
function readAdapterOrigins(raw: string | undefined, problems: string[]): string[] {
  const entries = splitList(raw);
  const origins = entries.flatMap((entry) => {
    const url = URL.canParse(entry) ? new URL(entry) : null;
    const isOrigin =
      url !== null &&
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.pathname === "/" &&
      !url.search &&
      !url.hash &&
      !url.username &&
      !url.password;
    return isOrigin ? [url.origin] : [];
  });
  if (origins.length < entries.length) {
    problems.push(
      "ADAPTER_ORIGINS: use só origens http:// ou https:// separadas por vírgula, sem caminho (ex.: http://adaptador-vrsync:8080)",
    );
  }
  return [...new Set(origins)];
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
  if (feedAllowPrivate && publicUrl !== null && !isLocalPublicHost(publicUrl.hostname)) {
    problems.push(
      "FEED_ALLOW_PRIVATE: só em desenvolvimento e testes (PUBLIC_URL em localhost ou .test)",
    );
  }
  const adapterOrigins = readAdapterOrigins(parsed.ADAPTER_ORIGINS, problems);
  const feed = readFeedLimits(parsed, problems);
  const queue = readQueue(parsed, problems);
  const retention = readRetention(parsed, queue, problems);
  const availabilityMaxAgeMs = readWithUnit(
    "AVAILABILITY_MAX_AGE",
    parsed.AVAILABILITY_MAX_AGE,
    parseDuration,
    {
      fallback: DEFAULT_AVAILABILITY_MAX_AGE_MS,
      min: DAY_MS,
      max: 365 * DAY_MS,
      hint: "use de 1d a 365d (ex.: 30d)",
    },
    problems,
  );
  const trustProxy = splitList(parsed.TRUST_PROXY);
  if (trustProxy.some((entry) => !isAddressOrRange(entry))) {
    problems.push("TRUST_PROXY: use endereços IP ou faixas CIDR separados por vírgula");
  }
  const authMode = parsed.AUTH_MODE ?? "local";
  if (authMode !== "local" && authMode !== "oidc") problems.push("AUTH_MODE: use local ou oidc");
  const oidc = authMode === "oidc" ? readOidc(parsed, publicUrl, problems) : null;
  const photos = readPhotos(parsed, problems);
  const agentSearchAssistantUri = readAssistantUri(parsed.AGENT_SEARCH_ASSISTANT_URI, problems);
  const openaiAppsChallengeToken = readChallengeToken(parsed.OPENAI_APPS_CHALLENGE_TOKEN, problems);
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
    robotsDisallowAll: parsed.ROBOTS_DISALLOW_ALL === "true",
    agentSearchEnabled: parsed.AGENT_SEARCH_ENABLED === "true",
    agentSearchHourlyLimit: parsed.AGENT_SEARCH_HOURLY_LIMIT ?? DEFAULT_AGENT_SEARCH_HOURLY_LIMIT,
    agentSearchAssistantUri,
    openaiAppsChallengeToken,
    masterKeys: masterKeys.keys,
    masterKeyActive: masterKeys.active,
    feedAllowPrivate,
    adapterOrigins,
    feed,
    queue,
    retention,
    availabilityMaxAgeMs,
    connectionApproval: parsed.CONNECTION_APPROVAL ?? "manual",
    marketplace: { name: parsed.MARKETPLACE_NAME?.trim() || null, ...region },
    trustProxy,
    authMode: oidc ? "oidc" : "local",
    oidc,
    auditRetentionDays: parsed.AUDIT_RETENTION_DAYS ?? 365,
    photos,
  };
}
