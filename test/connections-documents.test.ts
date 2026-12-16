import { beforeAll, describe, expect, it } from "vitest";
import {
  buildClientMetadata,
  type MarketplaceSources,
  resolveMarketplace,
} from "../src/connections/documents.js";
import {
  checkInstallationMetadata,
  type DiscoveryError,
  type DiscoveryErrorKind,
} from "../src/connections/installation.js";
import { normalizeSiteOrigin } from "../src/connections/site-origin.js";
import { initialStatus, keyHint, statusAfterReconnect } from "../src/connections/store.js";
import { connectionApp, PUBLIC_URL, themeWithLegal } from "./helpers/connection-app.js";
import { resetTestDatabase } from "./helpers/db.js";
import { schemaErrors } from "./helpers/marketplace-schemas.js";
import { INSTALLATION_ORIGIN, MockInstallation } from "./helpers/mock-installation.js";

// A disponibilidade depende do termo publicado no painel (ADR-012), que fica no banco.
let databaseUrl: string;

beforeAll(async () => {
  databaseUrl = await resetTestDatabase();
});

async function getJson(url: string, options: Parameters<typeof connectionApp>[0]) {
  const ctx = await connectionApp(options);
  try {
    const response = await ctx.app.inject({ method: "GET", url });
    return { response, body: response.statusCode === 200 ? response.json() : null };
  } finally {
    await ctx.close();
  }
}

describe("documento de metadados do cliente (/oauth/client.json)", () => {
  it("passa no esquema client-metadata-v1 da especificação", async () => {
    const { response, body } = await getJson("/oauth/client.json", { databaseUrl });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(response.headers["cache-control"]).toBe("public, max-age=300");
    expect(schemaErrors("client-metadata-v1", body)).toEqual([]);
    expect(body).toEqual({
      client_id: `${PUBLIC_URL}/oauth/client.json`,
      client_name: "Vitrine regional de imóveis",
      client_uri: PUBLIC_URL,
      policy_uri: `${PUBLIC_URL}/privacidade`,
      redirect_uris: [`${PUBLIC_URL}/conectar/retorno`],
      scope: "feed.read",
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      imobiliaria_aberta: {
        protocol_versions: ["1"],
        capabilities: ["feed.read", "feed.notify"],
        connection_status_endpoint: `${PUBLIC_URL}/api/conexoes/status`,
        webhook_endpoint: `${PUBLIC_URL}/api/conexoes/avisos`,
      },
    });
  });

  it("usa MARKETPLACE_NAME e a região quando configurados", async () => {
    const { body } = await getJson("/oauth/client.json", {
      databaseUrl,
      marketplace: { name: "Vitrine Fictícia", regionStates: ["BA"], regionCities: [2927408] },
      theme: themeWithLegal({ privacyUrl: "https://operador.example.com/privacidade" }),
    });
    expect(schemaErrors("client-metadata-v1", body)).toEqual([]);
    expect(body.client_name).toBe("Vitrine Fictícia");
    expect(body.policy_uri).toBe("https://operador.example.com/privacidade");
    expect(body.imobiliaria_aberta.region).toEqual({ states: ["BA"], cities: [2927408] });
  });

  it("com a busca por agentes ligada, declara agents.search e segue o esquema; desligada, não muda", async () => {
    const { body: off, response } = await getJson("/oauth/client.json", {
      databaseUrl,
      agentSearch: false,
    });
    const { body: absent, response: plain } = await getJson("/oauth/client.json", { databaseUrl });
    expect(response.body).toBe(plain.body);
    expect(off).toEqual(absent);

    const { body: on } = await getJson("/oauth/client.json", { databaseUrl, agentSearch: true });
    expect(schemaErrors("client-metadata-v1", on)).toEqual([]);
    expect(on).toEqual({
      ...off,
      imobiliaria_aberta: {
        ...off.imobiliaria_aberta,
        capabilities: ["feed.read", "feed.notify", "agents.search"],
      },
    });
  });

  it("assistant_uri só é declarado quando o operador o informa e a busca está ligada", () => {
    const assistantUri = "https://assistente.example.com/vitrine";
    const documentFor = (sources: Partial<MarketplaceSources>) => {
      const availability = resolveMarketplace({
        publicUrl: PUBLIC_URL,
        marketplace: { name: null, regionStates: [], regionCities: [] },
        siteName: "Vitrine",
        logoUrl: null,
        legal: themeWithLegal().identity.legal,
        ...sources,
      });
      if (!availability.available) throw new Error("deveria estar disponível");
      const document = buildClientMetadata(availability.marketplace);
      expect(schemaErrors("client-metadata-v1", document)).toEqual([]);
      return document.imobiliaria_aberta as Record<string, unknown>;
    };
    expect(documentFor({ agentSearch: true, assistantUri }).assistant_uri).toBe(assistantUri);
    expect(documentFor({ agentSearch: true })).not.toHaveProperty("assistant_uri");
    expect(documentFor({ agentSearch: false, assistantUri })).not.toHaveProperty("assistant_uri");
  });

  it("busca por agentes ligada sem a conexão de sites: sem documento, com aviso do que falta", async () => {
    const theme = themeWithLegal({ privacyUrl: null });
    for (const agentSearch of [true, false]) {
      const ctx = await connectionApp({ databaseUrl, theme, agentSearch });
      const response = await ctx.app.inject({ method: "GET", url: "/oauth/client.json" });
      const warnings = ctx.logs.filter((line) => line.includes("AGENT_SEARCH_ENABLED=true"));
      await ctx.close();
      expect(response.statusCode).toBe(404);
      expect(warnings).toHaveLength(agentSearch ? 1 : 0);
      if (agentSearch) expect(warnings[0]).toContain("legal.privacyUrl");
    }
  });

  it("só com UFs, a região traz só states", () => {
    const sources: MarketplaceSources = {
      publicUrl: PUBLIC_URL,
      marketplace: { name: null, regionStates: ["SE"], regionCities: [] },
      siteName: "Vitrine",
      logoUrl: "/tema/logo.svg?v=abc",
      legal: themeWithLegal().identity.legal,
    };
    const availability = resolveMarketplace(sources);
    if (!availability.available) throw new Error("deveria estar disponível");
    const document = buildClientMetadata(availability.marketplace);
    expect(schemaErrors("client-metadata-v1", document)).toEqual([]);
    expect(document.logo_uri).toBe(`${PUBLIC_URL}/tema/logo.svg?v=abc`);
    expect((document.imobiliaria_aberta as { region: unknown }).region).toEqual({
      states: ["SE"],
    });
  });

  it("diz o que falta quando a conexão fica indisponível", () => {
    const availability = resolveMarketplace({
      publicUrl: PUBLIC_URL,
      marketplace: { name: null, regionStates: [], regionCities: [] },
      siteName: "Vitrine",
      logoUrl: null,
      legal: {
        privacyUrl: null,
        termsUrl: null,
        adhesionTermsUrl: "/termo-de-adesao",
        adhesionTermsVersion: null,
      },
    });
    expect(availability).toEqual({
      available: false,
      missing: [
        "política de privacidade (legal.privacyUrl)",
        "versão do termo de adesão (legal.adhesionTermsVersion)",
      ],
    });
  });
});

describe("descoberta (/.well-known/imobiliaria-aberta)", () => {
  it("passa no esquema marketplace-discovery-v1 da especificação", async () => {
    const { response, body } = await getJson("/.well-known/imobiliaria-aberta", { databaseUrl });
    expect(response.statusCode).toBe(200);
    expect(schemaErrors("marketplace-discovery-v1", body)).toEqual([]);
    expect(body).toEqual({
      client_id: `${PUBLIC_URL}/oauth/client.json`,
      connect_uri: `${PUBLIC_URL}/conectar`,
      protocol_versions: ["1"],
    });
  });
});

describe("instalação simulada", () => {
  it("segue os esquemas da especificação (metadados e token)", () => {
    const installation = new MockInstallation();
    expect(schemaErrors("installation-metadata-v1", installation.metadata())).toEqual([]);
    expect(
      schemaErrors("token-response-v1", {
        access_token: "imobiliaria_aberta_feed_ficticia",
        token_type: "Bearer",
        scope: "feed.read",
      }),
    ).toEqual([]);
  });
});

describe("normalizeSiteOrigin", () => {
  it.each([
    ["https://imobiliaria.example.com/painel?x=1#y", "https://imobiliaria.example.com"],
    ["imobiliaria.example.com", "https://imobiliaria.example.com"],
    ["  HTTPS://Imobiliaria.Example.com:8443/  ", "https://imobiliaria.example.com:8443"],
    ["https://imobiliaria.example.com:443", "https://imobiliaria.example.com"],
    ["imobiliaria.example.com:8443", "https://imobiliaria.example.com:8443"],
    ["imobiliaria.example.com:8443/painel", "https://imobiliaria.example.com:8443"],
  ])("%s → %s", (input, origin) => {
    expect(normalizeSiteOrigin(input)).toMatchObject({ origin });
  });

  it.each([
    [undefined, "site_empty"],
    ["", "site_empty"],
    ["http://imobiliaria.example.com", "site_not_https"],
    ["ftp://imobiliaria.example.com", "site_invalid"],
    ["javascript:alert(1)", "site_invalid"],
    ["mailto:corretor@example.com", "site_invalid"],
    ["https://usuario:senha@imobiliaria.example.com", "site_invalid"],
    ["https://com espaço.example.com", "site_invalid"],
    ["https://", "site_invalid"],
    [`https://${"a".repeat(2001)}.example.com`, "site_invalid"],
  ])("recusa %s", (input, error) => {
    expect(normalizeSiteOrigin(input)).toBe(error);
  });
});

describe("checkInstallationMetadata", () => {
  const base = new MockInstallation().metadata();

  function kindOf(doc: unknown, origin = INSTALLATION_ORIGIN): DiscoveryErrorKind | "ok" {
    try {
      checkInstallationMetadata(doc, origin);
      return "ok";
    } catch (err) {
      return (err as DiscoveryError).kind;
    }
  }

  function feedAt(path: string) {
    return { protocol_versions: ["1"], feed_endpoint: `${INSTALLATION_ORIGIN}${path}` };
  }

  it("um caminho de feed desconhecido é aceito: quem julga é a versão da primeira leitura", () => {
    const doc = { ...base, imobiliaria_aberta: feedAt("/outro/caminho/v3") };
    expect(checkInstallationMetadata(doc, INSTALLATION_ORIGIN).feed_endpoint).toBe(
      `${INSTALLATION_ORIGIN}/outro/caminho/v3`,
    );
  });

  it("aceita o documento da especificação e devolve os endpoints", () => {
    expect(checkInstallationMetadata(base, INSTALLATION_ORIGIN)).toEqual({
      issuer: INSTALLATION_ORIGIN,
      authorization_endpoint: `${INSTALLATION_ORIGIN}/oauth/authorize`,
      token_endpoint: `${INSTALLATION_ORIGIN}/oauth/token`,
      revocation_endpoint: `${INSTALLATION_ORIGIN}/oauth/revoke`,
      feed_endpoint: `${INSTALLATION_ORIGIN}/api/marketplace/v2/offers`,
    });
  });

  it.each<[string, unknown, DiscoveryErrorKind]>([
    ["não é objeto", [], "no_metadata"],
    ["sem imobiliaria_aberta", { ...base, imobiliaria_aberta: null }, "no_metadata"],
    [
      "protocol_versions ausente",
      { ...base, imobiliaria_aberta: { feed_endpoint: "x" } },
      "incompatible_protocol",
    ],
    [
      "protocol_versions sem 1",
      { ...base, imobiliaria_aberta: { protocol_versions: ["2"] } },
      "incompatible_protocol",
    ],
    [
      "feed_endpoint do feed v1",
      { ...base, imobiliaria_aberta: feedAt("/api/marketplace/v1/offers") },
      "outdated_feed",
    ],
    [
      "feed_endpoint do feed v1 numa subpasta, com barra no fim",
      { ...base, imobiliaria_aberta: feedAt("/site/api/marketplace/v1/offers/") },
      "outdated_feed",
    ],
    [
      "feed v1 com o resto fora do esquema: vale o esquema",
      {
        ...base,
        scopes_supported: [],
        imobiliaria_aberta: feedAt("/api/marketplace/v1/offers"),
      },
      "invalid_metadata",
    ],
    ["issuer com barra", { ...base, issuer: `${INSTALLATION_ORIGIN}/` }, "invalid_metadata"],
    [
      "feed fora da origem",
      {
        ...base,
        imobiliaria_aberta: { protocol_versions: ["1"], feed_endpoint: "https://cdn.test/feed" },
      },
      "invalid_metadata",
    ],
    [
      "endpoint http",
      { ...base, token_endpoint: "http://imobiliaria.test/oauth/token" },
      "invalid_metadata",
    ],
    ["endpoint inválido", { ...base, revocation_endpoint: "não é url" }, "invalid_metadata"],
    ["sem S256", { ...base, code_challenge_methods_supported: ["plain"] }, "invalid_metadata"],
    [
      "sem iss no retorno",
      { ...base, authorization_response_iss_parameter_supported: false },
      "invalid_metadata",
    ],
    [
      "revogação com autenticação",
      { ...base, revocation_endpoint_auth_methods_supported: ["client_secret_basic"] },
      "invalid_metadata",
    ],
  ])("%s", (_name, doc, kind) => {
    expect(kindOf(doc)).toBe(kind);
  });

  it("aceita revocation_endpoint_auth_methods_supported ausente", () => {
    const { revocation_endpoint_auth_methods_supported: _, ...doc } = base;
    expect(kindOf(doc)).toBe("ok");
  });
});

describe("final da chave para exibição", () => {
  it("guarda os 4 últimos caracteres só de chave longa", () => {
    expect(keyHint("imobiliaria_aberta_feed_abcd1234")).toBe("1234");
    expect(keyHint("k9Zq")).toBe("");
    expect(keyHint("chave-de-15-car")).toBe("");
  });
});

describe("estados da conexão", () => {
  it("estado inicial pelo CONNECTION_APPROVAL", () => {
    expect(initialStatus("manual")).toBe("pending");
    expect(initialStatus("auto")).toBe("approved");
  });

  it("estado depois de reconectar (ADR-008, item 4)", () => {
    for (const approval of ["manual", "auto"] as const) {
      expect(statusAfterReconnect("pending", approval)).toBe("pending");
      expect(statusAfterReconnect("approved", approval)).toBe("approved");
      expect(statusAfterReconnect("suspended", approval)).toBe("suspended");
      expect(statusAfterReconnect("rejected", approval)).toBe("pending");
    }
    expect(statusAfterReconnect("ended", "manual")).toBe("pending");
    expect(statusAfterReconnect("ended", "auto")).toBe("approved");
  });
});
