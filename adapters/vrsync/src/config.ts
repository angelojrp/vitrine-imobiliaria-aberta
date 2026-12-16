import { readFileSync } from "node:fs";

/** Configuração por variáveis de ambiente (README.md). Um erro diz qual falhou, sem o valor. */
export interface AdapterConfig {
  sourceUrl: string;
  feedKey: string;
  adapterUrl: string;
  siteUrl: string;
  listingUrlTemplate: string | null;
  advertiser: {
    name: string;
    url: string;
    creci: string | null;
    whatsapp: string | null;
    email: string | null;
  };
  refreshMs: number;
  maxAgeMs: number;
  maxPhotos: number;
  dataDir: string;
  port: number;
}

export class ConfigError extends Error {
  override name = "ConfigError";
}

export function loadConfig(env: NodeJS.ProcessEnv): AdapterConfig {
  const problems: string[] = [];
  const text = (name: string) => env[name]?.trim() || null;
  const required = (name: string) => {
    const value = text(name);
    if (value === null) problems.push(`${name}: obrigatória`);
    return value ?? "";
  };
  const number = (name: string, fallback: number, min: number, max: number) => {
    const raw = text(name);
    const value = raw === null ? fallback : Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) {
      problems.push(`${name}: use um número inteiro de ${min} a ${max}`);
    }
    return value;
  };
  const url = (name: string, protocols: string[], originOnly: boolean) => {
    const raw = required(name);
    if (raw === "") return raw;
    const parsed = URL.canParse(raw) ? new URL(raw) : null;
    if (!parsed || !protocols.includes(parsed.protocol)) {
      problems.push(`${name}: use um endereço ${protocols.map((p) => `${p}//`).join(" ou ")}`);
      return raw;
    }
    if (originOnly && (parsed.pathname !== "/" || parsed.search || parsed.hash)) {
      problems.push(`${name}: use só a origem, sem caminho`);
    }
    return originOnly ? parsed.origin : parsed.href;
  };

  const key = readKey(env, problems);
  const listingUrlTemplate = text("LISTING_URL_TEMPLATE");
  if (listingUrlTemplate !== null && !listingUrlTemplate.includes("{id}")) {
    problems.push("LISTING_URL_TEMPLATE: precisa ter {id} no lugar do código do anúncio");
  }
  const whatsapp = text("ADVERTISER_WHATSAPP");
  if (whatsapp !== null && !/^55\d{10,11}$/.test(whatsapp)) {
    problems.push("ADVERTISER_WHATSAPP: só dígitos, com o DDI 55 e o DDD");
  }
  const siteUrl = url("SITE_URL", ["https:"], true);
  const config: AdapterConfig = {
    sourceUrl: url("VRSYNC_URL", ["https:", "http:"], false),
    feedKey: key,
    adapterUrl: url("ADAPTER_URL", ["http:", "https:"], true),
    siteUrl,
    listingUrlTemplate,
    advertiser: {
      name: required("ADVERTISER_NAME").slice(0, 200),
      url: siteUrl,
      creci: text("ADVERTISER_CRECI"),
      whatsapp,
      email: text("ADVERTISER_EMAIL"),
    },
    refreshMs: number("REFRESH_MINUTES", 60, 5, 1440) * 60_000,
    maxAgeMs: number("MAX_AGE_HOURS", 48, 1, 720) * 3_600_000,
    maxPhotos: number("MAX_PHOTOS", 20, 0, 50),
    dataDir: text("DATA_DIR") ?? "/data",
    port: number("PORT", 8080, 1, 65_535),
  };
  // O catálogo não pode vencer antes de a carga seguinte ter a chance de terminar.
  if (config.maxAgeMs < 2 * config.refreshMs) {
    problems.push("MAX_AGE_HOURS: use pelo menos o dobro de REFRESH_MINUTES");
  }
  if (problems.length > 0) {
    throw new ConfigError(`configuração inválida:\n  ${problems.join("\n  ")}`);
  }
  return config;
}

function readKey(env: NodeJS.ProcessEnv, problems: string[]): string {
  let key = env.FEED_KEY?.trim() ?? "";
  if (env.FEED_KEY_FILE) {
    try {
      key = readFileSync(env.FEED_KEY_FILE, "utf8").trim();
    } catch {
      problems.push("FEED_KEY_FILE: não foi possível ler o arquivo");
      return "";
    }
  }
  if (!/^[\x21-\x7e]{16,255}$/.test(key)) {
    problems.push("FEED_KEY (ou FEED_KEY_FILE): de 16 a 255 caracteres, sem espaços nem acentos");
  }
  return key;
}
