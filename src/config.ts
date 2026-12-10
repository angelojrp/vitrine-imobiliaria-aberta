import Type, { type Static } from "typebox";
import Value from "typebox/value";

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
  if (problems.length > 0 || publicUrl === null) throw new ConfigError(problems);

  return {
    databaseUrl: parsed.DATABASE_URL,
    publicUrl: publicUrl.origin,
    publicUrlIsHttps: publicUrl.protocol === "https:",
    port: parsed.PORT ?? 3000,
    logLevel: parsed.LOG_LEVEL ?? "info",
    themeDir: parsed.THEME_DIR ?? null,
    searchTextEnabled: (parsed.SEARCH_TEXT_ENABLED ?? "true") === "true",
  };
}
