import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";
import { AGENT_OFFER_MAX_AGE_MS } from "../src/offers/visibility.js";

const masterKey = randomBytes(32);
const base = {
  DATABASE_URL: "postgres://vitrine:senha-ficticia@db.test:5432/vitrine",
  PUBLIC_URL: "https://vitrine.example.com",
  FEED_KEYS: `k1:${masterKey.toString("base64")}`,
  FEED_KEY_ACTIVE: "k1",
};

/** O mínimo do modo oidc (ADR-007). */
const oidc = {
  AUTH_MODE: "oidc",
  OIDC_ISSUER: "https://idp.example.com/realms/vitrine",
  OIDC_CLIENT_ID: "vitrine",
  OIDC_CLIENT_SECRET: "segredo-ficticio",
};

function problemsOf(env: Record<string, string>): string[] {
  try {
    loadConfig(env);
  } catch (err) {
    if (err instanceof ConfigError) return err.problems;
    throw err;
  }
  return [];
}

describe("loadConfig", () => {
  it("aplica os padrões", () => {
    expect(loadConfig(base)).toEqual({
      databaseUrl: base.DATABASE_URL,
      publicUrl: "https://vitrine.example.com",
      publicUrlIsHttps: true,
      port: 3000,
      logLevel: "info",
      themeDir: null,
      searchTextEnabled: true,
      robotsDisallowAll: false,
      agentSearchEnabled: false,
      agentSearchHourlyLimit: 1200,
      agentSearchAssistantUri: null,
      openaiAppsChallengeToken: null,
      masterKeys: [{ id: "k1", key: masterKey }],
      masterKeyActive: "k1",
      feedAllowPrivate: false,
      adapterOrigins: [],
      feed: { timeoutMs: 30_000, maxResponseBytes: 20 * 1024 * 1024, maxOfferBytes: 256 * 1024 },
      queue: { readIntervalMs: 4 * 3_600_000, concurrency: 4 },
      retention: {
        siteStaleAfterMs: 72 * 3_600_000,
        siteStaleRetireAfterMs: 30 * 24 * 3_600_000,
        tombstoneRetentionDays: 180,
        readLogRetentionDays: 30,
      },
      availabilityMaxAgeMs: 30 * 24 * 3_600_000,
      connectionApproval: "manual",
      marketplace: { name: null, regionStates: [], regionCities: [] },
      trustProxy: [],
      authMode: "local",
      oidc: null,
      auditRetentionDays: 365,
      photos: { dir: path.resolve("media"), maxPerOffer: 20, maxBytes: 20 * 1024 ** 3 },
    });
  });

  it("pasta e limites das fotos (ADR-011): a falta da pasta não impede a inicialização", () => {
    expect(
      loadConfig({
        ...base,
        MEDIA_DIR: "/pasta/que/nao/existe",
        PHOTOS_MAX_PER_OFFER: "50",
        PHOTOS_MAX_BYTES: "500MB",
      }).photos,
    ).toEqual({ dir: "/pasta/que/nao/existe", maxPerOffer: 50, maxBytes: 500 * 1024 ** 2 });
    for (const value of ["0", "51", "muitas"]) {
      expect(problemsOf({ ...base, PHOTOS_MAX_PER_OFFER: value })).toEqual([
        "PHOTOS_MAX_PER_OFFER: valor inválido",
      ]);
    }
    for (const value of ["20", "1000KB", "20TB", "100001GB"]) {
      expect(problemsOf({ ...base, PHOTOS_MAX_BYTES: value })).toEqual([
        "PHOTOS_MAX_BYTES: use de 1MB a 100000GB (ex.: 20GB)",
      ]);
    }
  });

  it("FEED_READ_INTERVAL vai de 1 minuto a 6 horas", () => {
    for (const [value, ms] of [
      ["1m", 60_000],
      ["30m", 30 * 60_000],
      ["6h", 6 * 3_600_000],
    ] as const) {
      expect(loadConfig({ ...base, FEED_READ_INTERVAL: value }).queue.readIntervalMs).toBe(ms);
    }
    for (const value of ["59s", "361m", "24h", "4"]) {
      expect(problemsOf({ ...base, FEED_READ_INTERVAL: value })).toContain(
        "FEED_READ_INTERVAL: use de 1m a 6h (ex.: 4h)",
      );
    }
    expect(problemsOf({ ...base, FEED_READ_INTERVAL: "6h", SITE_STALE_AFTER: "11h" })).toContain(
      "SITE_STALE_AFTER: use pelo menos o dobro de FEED_READ_INTERVAL",
    );
  });

  it("AGENT_SEARCH_ENABLED aceita true ou false, com a busca por agentes desligada por padrão", () => {
    expect(loadConfig(base).agentSearchEnabled).toBe(false);
    expect(loadConfig({ ...base, AGENT_SEARCH_ENABLED: "" }).agentSearchEnabled).toBe(false);
    expect(loadConfig({ ...base, AGENT_SEARCH_ENABLED: "false" }).agentSearchEnabled).toBe(false);
    expect(loadConfig({ ...base, AGENT_SEARCH_ENABLED: "true" }).agentSearchEnabled).toBe(true);
    expect(problemsOf({ ...base, AGENT_SEARCH_ENABLED: "sim" })).toEqual([
      "AGENT_SEARCH_ENABLED: valor inválido",
    ]);
  });

  it("AGENT_SEARCH_HOURLY_LIMIT aceita de 60 a 100000, com padrão de 1200", () => {
    expect(loadConfig(base).agentSearchHourlyLimit).toBe(1200);
    expect(loadConfig({ ...base, AGENT_SEARCH_HOURLY_LIMIT: "60" }).agentSearchHourlyLimit).toBe(
      60,
    );
    for (const value of ["59", "100001", "10.5", "mil"]) {
      expect(problemsOf({ ...base, AGENT_SEARCH_HOURLY_LIMIT: value })).toEqual([
        "AGENT_SEARCH_HOURLY_LIMIT: valor inválido",
      ]);
    }
  });

  it("com a busca por agentes ligada, FEED_READ_INTERVAL continua abaixo das 24 horas do contrato", () => {
    const agents = { ...base, AGENT_SEARCH_ENABLED: "true" };
    for (const value of ["24h", "25h", "2d"]) {
      expect(problemsOf({ ...agents, FEED_READ_INTERVAL: value })).toContain(
        "FEED_READ_INTERVAL: use de 1m a 6h (ex.: 4h)",
      );
    }
    const { readIntervalMs } = loadConfig({ ...agents, FEED_READ_INTERVAL: "6h" }).queue;
    expect(readIntervalMs).toBeLessThan(AGENT_OFFER_MAX_AGE_MS);
  });

  it("AGENT_SEARCH_ASSISTANT_URI é opcional e só aceita https, sem credenciais", () => {
    expect(loadConfig(base).agentSearchAssistantUri).toBeNull();
    const uri = "https://assistente.example.com/vitrine?p=1";
    expect(loadConfig({ ...base, AGENT_SEARCH_ASSISTANT_URI: uri }).agentSearchAssistantUri).toBe(
      uri,
    );
    for (const value of [
      "http://assistente.example.com",
      "https://usuario:senha@assistente.example.com",
      "https://assistente.example.com/com espaco",
      "assistente.example.com",
      `https://assistente.example.com/${"a".repeat(2000)}`,
    ]) {
      expect(problemsOf({ ...base, AGENT_SEARCH_ASSISTANT_URI: value })).toEqual([
        "AGENT_SEARCH_ASSISTANT_URI: use um endereço https://, sem usuário nem senha",
      ]);
    }
  });

  it("OPENAI_APPS_CHALLENGE_TOKEN é opcional e não aceita espaço no meio", () => {
    expect(loadConfig(base).openaiAppsChallengeToken).toBeNull();
    const env = { ...base, OPENAI_APPS_CHALLENGE_TOKEN: "  desafio-ficticio_123 " };
    expect(loadConfig(env).openaiAppsChallengeToken).toBe("desafio-ficticio_123");
    expect(problemsOf({ ...base, OPENAI_APPS_CHALLENGE_TOKEN: "dois textos" })).toEqual([
      "OPENAI_APPS_CHALLENGE_TOKEN: cole só o texto do desafio, sem espaços",
    ]);
  });

  it("AUTH_MODE aceita local e oidc, com local como padrão", () => {
    expect(loadConfig({ ...base, AUTH_MODE: "local" }).authMode).toBe("local");
    expect(loadConfig({ ...base, ...oidc }).authMode).toBe("oidc");
    expect(problemsOf({ ...base, AUTH_MODE: "ldap" })).toEqual(["AUTH_MODE: use local ou oidc"]);
  });

  it("AVAILABILITY_MAX_AGE aceita de 1d a 365d, com padrão de 30 dias", () => {
    expect(loadConfig({ ...base, AVAILABILITY_MAX_AGE: "7d" }).availabilityMaxAgeMs).toBe(
      7 * 24 * 3_600_000,
    );
    expect(() => loadConfig({ ...base, AVAILABILITY_MAX_AGE: "2h" })).toThrow(
      /AVAILABILITY_MAX_AGE: use de 1d a 365d/,
    );
    expect(() => loadConfig({ ...base, AVAILABILITY_MAX_AGE: "400d" })).toThrow(
      /AVAILABILITY_MAX_AGE/,
    );
    expect(() => loadConfig({ ...base, AVAILABILITY_MAX_AGE: "muito" })).toThrow(
      /AVAILABILITY_MAX_AGE/,
    );
  });

  it("AUDIT_RETENTION_DAYS aceita de 1 a 3650 dias", () => {
    expect(loadConfig({ ...base, AUDIT_RETENTION_DAYS: "30" }).auditRetentionDays).toBe(30);
    expect(() => loadConfig({ ...base, AUDIT_RETENTION_DAYS: "0" })).toThrow(
      /AUDIT_RETENTION_DAYS: valor inválido/,
    );
    expect(() => loadConfig({ ...base, AUDIT_RETENTION_DAYS: "dez" })).toThrow(
      /AUDIT_RETENTION_DAYS/,
    );
  });

  it("lê as variáveis opcionais", () => {
    const config = loadConfig({
      ...base,
      PORT: "8080",
      LOG_LEVEL: "debug",
      THEME_DIR: "/theme",
      SEARCH_TEXT_ENABLED: "false",
    });
    expect(config).toMatchObject({
      port: 8080,
      logLevel: "debug",
      themeDir: "/theme",
      searchTextEnabled: false,
    });
  });

  it("trata variável vazia como ausente", () => {
    expect(problemsOf({ ...base, DATABASE_URL: "" })).toEqual(["DATABASE_URL: obrigatória"]);
    expect(loadConfig({ ...base, THEME_DIR: "" }).themeDir).toBeNull();
  });

  it("diz quais variáveis faltam", () => {
    expect(problemsOf({})).toEqual(["DATABASE_URL: obrigatória", "PUBLIC_URL: obrigatória"]);
  });

  it("recusa valores inválidos sem ecoar o valor", () => {
    const problems = problemsOf({ ...base, PORT: "porta-secreta", SEARCH_TEXT_ENABLED: "talvez" });
    expect(problems.map((p) => p.split(":")[0])).toEqual(["PORT", "SEARCH_TEXT_ENABLED"]);
    expect(problems.join()).not.toContain("porta-secreta");
  });

  it("não ecoa a DATABASE_URL inválida", () => {
    const problems = problemsOf({ ...base, DATABASE_URL: "mysql://u:segredo@db.test/x" });
    expect(problems).toEqual(["DATABASE_URL: use postgres://"]);
    expect(problemsOf({ ...base, DATABASE_URL: "não é url" })).toEqual([
      "DATABASE_URL: não é uma URL válida",
    ]);
  });

  it("exige https:// fora de hosts locais", () => {
    expect(problemsOf({ ...base, PUBLIC_URL: "http://vitrine.example.com" })[0]).toMatch(
      /^PUBLIC_URL: use https:\/\//,
    );
    expect(problemsOf({ ...base, PUBLIC_URL: "ftp://vitrine.example.com" })).toEqual([
      "PUBLIC_URL: use https://",
    ]);
    expect(problemsOf({ ...base, PUBLIC_URL: "vitrine" })).toEqual([
      "PUBLIC_URL: não é uma URL válida",
    ]);
    for (const url of ["http://localhost:3000", "http://127.0.0.1", "http://vitrine.test"]) {
      expect(loadConfig({ ...base, PUBLIC_URL: url }).publicUrlIsHttps).toBe(false);
    }
  });

  it("aceita só a origem em PUBLIC_URL", () => {
    expect(problemsOf({ ...base, PUBLIC_URL: "https://vitrine.example.com/caminho" })).toHaveLength(
      1,
    );
    expect(loadConfig({ ...base, PUBLIC_URL: "https://vitrine.example.com/" }).publicUrl).toBe(
      "https://vitrine.example.com",
    );
  });

  it("exige a chave mestra e não ecoa o valor", () => {
    const { FEED_KEYS: _, FEED_KEY_ACTIVE: __, ...noKeys } = base;
    expect(problemsOf(noKeys)).toEqual([
      "FEED_KEYS: obrigatória (ou FEED_KEYS_FILE); gere com `node dist/cli.js generate-key`",
      "FEED_KEY_ACTIVE: obrigatória",
    ]);
    const short = randomBytes(16).toString("base64");
    const invalid = problemsOf({ ...base, FEED_KEYS: `k1:${short}` });
    expect(invalid).toEqual(["FEED_KEYS: chave 1: precisa ter 32 bytes"]);
    expect(invalid.join()).not.toContain(short);
    expect(problemsOf({ ...base, FEED_KEY_ACTIVE: "k2" })).toEqual([
      "FEED_KEY_ACTIVE: o id não está em FEED_KEYS",
    ]);
  });

  it("lê a chave de FEED_KEYS_FILE", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "vitrine-chaves-"));
    try {
      const file = path.join(dir, "feed_keys");
      writeFileSync(file, `${base.FEED_KEYS}\n`);
      const { FEED_KEYS: _, ...withoutInline } = base;
      expect(loadConfig({ ...withoutInline, FEED_KEYS_FILE: file }).masterKeys[0]?.id).toBe("k1");
      expect(problemsOf({ ...base, FEED_KEYS_FILE: file })).toEqual([
        "FEED_KEYS: use FEED_KEYS ou FEED_KEYS_FILE, não as duas",
      ]);
      expect(
        problemsOf({ ...withoutInline, FEED_KEYS_FILE: path.join(dir, "nao-existe") }),
      ).toEqual(["FEED_KEYS_FILE: não foi possível ler o arquivo"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lê a conexão dos sites e a região", () => {
    const config = loadConfig({
      ...base,
      CONNECTION_APPROVAL: "auto",
      MARKETPLACE_NAME: "  Vitrine Fictícia  ",
      MARKETPLACE_REGION_STATES: "ba, se,BA",
      MARKETPLACE_REGION_CITIES: "2927408, 2800308",
    });
    expect(config.connectionApproval).toBe("auto");
    expect(config.marketplace).toEqual({
      name: "Vitrine Fictícia",
      regionStates: ["BA", "SE"],
      regionCities: [2927408, 2800308],
    });
    expect(problemsOf({ ...base, CONNECTION_APPROVAL: "sempre" })).toEqual([
      "CONNECTION_APPROVAL: valor inválido",
    ]);
    expect(problemsOf({ ...base, MARKETPLACE_NAME: "x".repeat(101) })).toEqual([
      "MARKETPLACE_NAME: valor inválido",
    ]);
    expect(
      problemsOf({
        ...base,
        MARKETPLACE_REGION_STATES: "Bahia",
        MARKETPLACE_REGION_CITIES: "123",
      }).map((p) => p.split(":")[0]),
    ).toEqual(["MARKETPLACE_REGION_STATES", "MARKETPLACE_REGION_CITIES"]);
  });

  it("FEED_ALLOW_PRIVATE só com PUBLIC_URL local ou .test", () => {
    expect(problemsOf({ ...base, FEED_ALLOW_PRIVATE: "true" })).toEqual([
      "FEED_ALLOW_PRIVATE: só em desenvolvimento e testes (PUBLIC_URL em localhost ou .test)",
    ]);
    const local = loadConfig({
      ...base,
      PUBLIC_URL: "http://localhost:3000",
      FEED_ALLOW_PRIVATE: "true",
    });
    expect(local.feedAllowPrivate).toBe(true);
    expect(
      loadConfig({ ...base, PUBLIC_URL: "http://[::1]:3000", FEED_ALLOW_PRIVATE: "true" })
        .feedAllowPrivate,
    ).toBe(true);
  });

  it.each([
    "https://vitrine.example.com",
    "https://localhost.example.com",
    "https://vitrine.test.example.com",
    "https://meulocalhost",
    "https://192.168.0.10",
    "https://203.0.113.7",
  ])("com PUBLIC_URL pública (%s), o modo local não inicia", (publicUrl) => {
    expect(loadConfig({ ...base, PUBLIC_URL: publicUrl }).feedAllowPrivate).toBe(false);
    expect(problemsOf({ ...base, PUBLIC_URL: publicUrl, FEED_ALLOW_PRIVATE: "true" })).toEqual([
      "FEED_ALLOW_PRIVATE: só em desenvolvimento e testes (PUBLIC_URL em localhost ou .test)",
    ]);
  });

  it("lê os limites do feed com unidade e recusa fora da faixa sem ecoar o valor", () => {
    expect(
      loadConfig({
        ...base,
        FEED_TIMEOUT: "10s",
        FEED_MAX_RESPONSE_BYTES: "5MB",
        FEED_MAX_OFFER_BYTES: "128KB",
      }).feed,
    ).toEqual({ timeoutMs: 10_000, maxResponseBytes: 5 * 1024 * 1024, maxOfferBytes: 128 * 1024 });
    expect(
      problemsOf({
        ...base,
        FEED_TIMEOUT: "30",
        FEED_MAX_RESPONSE_BYTES: "1GB",
        FEED_MAX_OFFER_BYTES: "1B",
      }),
    ).toEqual([
      "FEED_TIMEOUT: use de 1s a 10m (ex.: 30s)",
      "FEED_MAX_RESPONSE_BYTES: use de 1KB a 512MB (ex.: 20MB)",
      "FEED_MAX_OFFER_BYTES: use de 1KB a 16MB (ex.: 256KB)",
    ]);
  });

  it("ADAPTER_ORIGINS aceita só origens, inclusive http e de rede interna", () => {
    const value =
      "http://adaptador-vrsync:8080, https://feed.example.com/,http://adaptador-vrsync:8080";
    expect(loadConfig({ ...base, ADAPTER_ORIGINS: value }).adapterOrigins).toEqual([
      "http://adaptador-vrsync:8080",
      "https://feed.example.com",
    ]);
    for (const bad of ["adaptador:8080", "http://a:8080/feed", "http://u:p@a", "ftp://a", "*"]) {
      const [problem, ...others] = problemsOf({ ...base, ADAPTER_ORIGINS: bad });
      expect(problem).toMatch(/^ADAPTER_ORIGINS: use só origens/);
      expect(others).toEqual([]);
    }
  });

  it("TRUST_PROXY aceita endereços e faixas", () => {
    expect(loadConfig({ ...base, TRUST_PROXY: "10.0.0.2, 172.18.0.0/16,::1" }).trustProxy).toEqual([
      "10.0.0.2",
      "172.18.0.0/16",
      "::1",
    ]);
    for (const value of ["proxy.example.com", "10.0.0.0/33", "10.0.0.0/8/1", "::1/x"]) {
      expect(problemsOf({ ...base, TRUST_PROXY: value })).toEqual([
        "TRUST_PROXY: use endereços IP ou faixas CIDR separados por vírgula",
      ]);
    }
  });
});

describe("modo oidc (ADR-007)", () => {
  const roles = {
    OIDC_ROLE_CLAIM: "realm_access.roles",
    OIDC_ROLE_ADMIN: "vitrine-admin",
    OIDC_ROLE_OPERATOR: "vitrine-operador",
  };

  it("aplica os padrões e lê todas as variáveis", () => {
    expect(loadConfig({ ...base, ...oidc }).oidc).toEqual({
      issuer: oidc.OIDC_ISSUER,
      clientId: "vitrine",
      clientSecret: "segredo-ficticio",
      scopes: "openid email profile",
      label: "Entrar com o provedor de identidade",
      roles: null,
      allowedDomain: null,
      mfa: "totp",
    });
    const full = loadConfig({
      ...base,
      ...oidc,
      ...roles,
      OIDC_SCOPES: "openid  groups",
      OIDC_LABEL: "Entrar com Google",
      OIDC_ALLOWED_DOMAIN: "Example.com",
      OIDC_MFA: "idp",
    }).oidc;
    expect(full).toMatchObject({
      scopes: "openid groups",
      label: "Entrar com Google",
      roles: { claim: "realm_access.roles", admin: "vitrine-admin", operator: "vitrine-operador" },
      allowedDomain: "example.com",
      mfa: "idp",
    });
  });

  it("no modo local, as variáveis OIDC_* não são conferidas: a emergência não depende delas", () => {
    const config = loadConfig({
      ...base,
      ...oidc,
      AUTH_MODE: "local",
      OIDC_ISSUER: "quebrado",
      OIDC_CLIENT_SECRET_FILE: "/nao/existe",
    });
    expect(config.oidc).toBeNull();
  });

  it("diz quais variáveis faltam ou estão erradas, sem ecoar o valor", () => {
    expect(problemsOf({ ...base, AUTH_MODE: "oidc" })).toEqual([
      "OIDC_ISSUER: obrigatória com AUTH_MODE=oidc",
      "OIDC_CLIENT_ID: obrigatória com AUTH_MODE=oidc",
      "OIDC_CLIENT_SECRET_FILE: obrigatória com AUTH_MODE=oidc (ou OIDC_CLIENT_SECRET)",
    ]);
    const wrong: [Record<string, string>, RegExp][] = [
      [{ OIDC_ISSUER: "idp" }, /^OIDC_ISSUER/],
      [{ OIDC_ISSUER: "http://idp.test" }, /^OIDC_ISSUER: use uma URL https/],
      [{ OIDC_ISSUER: "https://ana:x@idp.example.com" }, /^OIDC_ISSUER/],
      [{ OIDC_ISSUER: "https://idp.example.com?x=1" }, /^OIDC_ISSUER: informe só o emissor/],
      [
        { OIDC_ISSUER: "https://idp.example.com/.well-known/openid-configuration" },
        /^OIDC_ISSUER: informe só o emissor/,
      ],
      [{ OIDC_SCOPES: "email" }, /^OIDC_SCOPES/],
      [{ OIDC_LABEL: "x".repeat(81) }, /^OIDC_LABEL/],
      [{ OIDC_ALLOWED_DOMAIN: "https://example.com" }, /^OIDC_ALLOWED_DOMAIN/],
      [{ OIDC_MFA: "nenhum" }, /^OIDC_MFA: use totp ou idp/],
      [{ OIDC_ROLE_CLAIM: "groups", OIDC_ROLE_ADMIN: "a" }, /^OIDC_ROLE_OPERATOR: obrigatória/],
      [{ OIDC_ROLE_CLAIM: "groups", OIDC_ROLE_OPERATOR: "a" }, /^OIDC_ROLE_ADMIN: obrigatória/],
      [{ OIDC_ROLE_ADMIN: "a" }, /^OIDC_ROLE_CLAIM: obrigatória/],
      [{ ...roles, OIDC_ROLE_OPERATOR: "vitrine-admin" }, /^OIDC_ROLE_OPERATOR: use um valor/],
    ];
    for (const [env, message] of wrong) {
      const problems = problemsOf({ ...base, ...oidc, ...env });
      expect(problems, JSON.stringify(env)).toHaveLength(1);
      expect(problems[0]).toMatch(message);
    }
  });

  it("o emissor http: só vale em host local, com a vitrine também local", () => {
    const local = { ...base, ...oidc, PUBLIC_URL: "http://localhost:3000" };
    expect(loadConfig({ ...local, OIDC_ISSUER: "http://idp.test:8080" }).oidc?.issuer).toBe(
      "http://idp.test:8080",
    );
    expect(problemsOf({ ...local, OIDC_ISSUER: "http://idp.example.com" })).toHaveLength(1);
  });

  it("lê o segredo do arquivo, sem a quebra de linha do fim, e recusa as duas formas juntas", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "vitrine-oidc-"));
    try {
      const file = path.join(dir, "segredo");
      const { OIDC_CLIENT_SECRET: _direct, ...byFile } = oidc;
      const env = { ...base, ...byFile, OIDC_CLIENT_SECRET_FILE: file };
      writeFileSync(file, "segredo do arquivo \n");
      expect(loadConfig(env).oidc?.clientSecret).toBe("segredo do arquivo ");
      writeFileSync(file, "\n");
      expect(problemsOf(env)).toEqual(["OIDC_CLIENT_SECRET_FILE: o arquivo está vazio"]);
      expect(problemsOf({ ...env, OIDC_CLIENT_SECRET: "x" })).toEqual([
        "OIDC_CLIENT_SECRET: use OIDC_CLIENT_SECRET ou OIDC_CLIENT_SECRET_FILE",
      ]);
      expect(problemsOf({ ...env, OIDC_CLIENT_SECRET_FILE: path.join(dir, "outro") })).toEqual([
        "OIDC_CLIENT_SECRET_FILE: não foi possível ler o arquivo",
      ]);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});
