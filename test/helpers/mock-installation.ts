import { createHash, randomBytes } from "node:crypto";
import type { MockAgent } from "undici";

/**
 * Instalação simulada da Imobiliária Aberta: servidor de autorização mínimo que segue
 * a especificação do protocolo de marketplace v1 (metadados, autorização, token e
 * revogação). Responde pelo MockAgent do undici, que entra no cliente seguro da
 * vitrine no lugar do Agent de rede. Dados fictícios: domínio .test e chaves geradas
 * na hora.
 */

export const INSTALLATION_ORIGIN = "https://imobiliaria.test";

interface Authorization {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  used: boolean;
  issuedAt: number;
  /** Chave emitida com o código (revogada se o código for usado de novo). */
  key: string | null;
}

export interface Reply {
  statusCode: number;
  data: string | object;
  headers?: Record<string, string>;
}

export type AuthorizeDecision =
  | "allow"
  | "deny"
  | {
      error?: string;
      /** Troca o state ou o iss devolvidos (testes de ataque). */
      state?: string | null;
      iss?: string | null;
    };

const B64TOKEN = /^[A-Za-z0-9\-._~+/]{32,512}=*$/;
const CODE_VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;

function s256(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

export class MockInstallation {
  readonly authorizations = new Map<string, Authorization>();
  /** Corpos recebidos no /oauth/token e no /oauth/revoke, na ordem. */
  readonly tokenRequests: URLSearchParams[] = [];
  readonly revocations: URLSearchParams[] = [];
  /** Chave atual por origem do client_id (uma conexão por origem). */
  readonly currentKeys = new Map<string, string>();
  readonly issuedKeys: string[] = [];
  metadataRequests = 0;

  /** Substitui a resposta dos metadados (status, corpo cru ou documento). */
  metadataReply: ((metadata: Record<string, unknown>) => Reply) | null = null;
  /** Substitui a resposta do token depois das conferências (null segue o fluxo normal). */
  tokenReply: ((params: URLSearchParams) => Reply | null) | null = null;

  constructor(readonly origin = INSTALLATION_ORIGIN) {}

  metadata(): Record<string, unknown> {
    const o = this.origin;
    return {
      issuer: o,
      authorization_endpoint: `${o}/oauth/authorize`,
      token_endpoint: `${o}/oauth/token`,
      revocation_endpoint: `${o}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      scopes_supported: ["feed.read"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      authorization_response_iss_parameter_supported: true,
      client_id_metadata_document_supported: true,
      service_documentation: "https://docs.example.com/marketplace/README.md",
      imobiliaria_aberta: {
        protocol_versions: ["1"],
        feed_endpoint: `${o}/api/marketplace/v2/offers`,
      },
    };
  }

  /** Registra as rotas da instalação no MockAgent. */
  install(agent: MockAgent): void {
    const pool = agent.get(this.origin);
    pool
      .intercept({ path: "/.well-known/oauth-authorization-server", method: "GET" })
      .reply(() => {
        this.metadataRequests++;
        const reply = this.metadataReply?.(this.metadata()) ?? {
          statusCode: 200,
          data: this.metadata(),
        };
        return toMock(reply);
      })
      .persist();
    pool
      .intercept({ path: "/oauth/token", method: "POST" })
      .reply((opts) => toMock(this.token(opts.headers, String(opts.body ?? ""))))
      .persist();
    pool
      .intercept({ path: "/oauth/revoke", method: "POST" })
      .reply((opts) => toMock(this.revoke(opts.headers, String(opts.body ?? ""))))
      .persist();
  }

  /**
   * Responde um pedido feito por um servidor HTTP de verdade (sites locais, ADR-010).
   * Devolve null para um caminho que não é do protocolo.
   */
  handle(method: string, path: string, headers: unknown, body: string): Reply | null {
    if (method === "GET" && path === "/.well-known/oauth-authorization-server") {
      this.metadataRequests++;
      return { statusCode: 200, data: this.metadata() };
    }
    if (method === "POST" && path === "/oauth/token") return this.token(headers, body);
    if (method === "POST" && path === "/oauth/revoke") return this.revoke(headers, body);
    return null;
  }

  /**
   * O dono abre o pedido de autorização e decide. Confere os parâmetros como a
   * instalação e devolve o endereço de retorno (code, state e iss, ou error).
   */
  authorize(authorizationUrl: string, decision: AuthorizeDecision = "allow"): URL {
    const url = new URL(authorizationUrl);
    if (`${url.origin}${url.pathname}` !== `${this.origin}/oauth/authorize`) {
      throw new Error("pedido fora do authorization_endpoint");
    }
    const p = url.searchParams;
    for (const name of [
      "response_type",
      "client_id",
      "redirect_uri",
      "scope",
      "state",
      "code_challenge",
      "code_challenge_method",
    ]) {
      if (p.getAll(name).length !== 1) throw new Error(`parâmetro ${name} ausente ou repetido`);
    }
    if (p.get("response_type") !== "code") throw new Error("response_type inválido");
    if (p.get("code_challenge_method") !== "S256") throw new Error("PKCE sem S256");
    if (!/^[A-Za-z0-9_-]{43}$/.test(p.get("code_challenge") ?? "")) {
      throw new Error("code_challenge fora do formato S256");
    }
    if (!(p.get("scope") ?? "").split(" ").includes("feed.read")) throw new Error("sem feed.read");
    const clientId = new URL(p.get("client_id") as string);
    const redirect = new URL(p.get("redirect_uri") as string);
    // Só uma instalação local por http: aceita uma vitrine também por http:.
    const secure = clientId.protocol === "https:" || this.origin.startsWith("http:");
    if (!secure || redirect.origin !== clientId.origin) {
      throw new Error("redirect_uri fora da origem do client_id");
    }

    const back = new URL(redirect);
    const custom = typeof decision === "object" ? decision : {};
    const state = custom.state === undefined ? p.get("state") : custom.state;
    const iss = custom.iss === undefined ? this.origin : custom.iss;
    const error = decision === "deny" ? "access_denied" : custom.error;
    if (error) {
      back.searchParams.set("error", error);
    } else {
      const code = randomBytes(24).toString("base64url");
      this.authorizations.set(code, {
        clientId: clientId.href,
        redirectUri: redirect.href,
        codeChallenge: p.get("code_challenge") as string,
        used: false,
        issuedAt: Date.now(),
        key: null,
      });
      back.searchParams.set("code", code);
    }
    if (state !== null) back.searchParams.set("state", state);
    if (iss !== null) back.searchParams.set("iss", iss);
    return back;
  }

  private token(headers: unknown, body: string): Reply {
    const params = new URLSearchParams(body);
    this.tokenRequests.push(params);
    const error = (code: string): Reply => ({
      statusCode: 400,
      data: { error: code },
      headers: { "cache-control": "no-store" },
    });
    if (!contentType(headers).startsWith("application/x-www-form-urlencoded")) {
      return error("invalid_request");
    }
    const names = ["grant_type", "code", "redirect_uri", "client_id", "code_verifier"];
    for (const name of [...names, "connection_token"]) {
      if (params.getAll(name).length !== 1) return error("invalid_request");
    }
    if (params.get("grant_type") !== "authorization_code") return error("unsupported_grant_type");
    if (!CODE_VERIFIER.test(params.get("code_verifier") ?? "")) return error("invalid_request");
    if (!B64TOKEN.test(params.get("connection_token") ?? "")) return error("invalid_request");

    const code = params.get("code") as string;
    const auth = this.authorizations.get(code);
    if (!auth || Date.now() - auth.issuedAt > 60_000) return error("invalid_grant");
    if (auth.used) {
      // Código usado duas vezes: revoga a chave emitida com ele.
      if (auth.key) this.dropKey(auth.clientId, auth.key);
      return error("invalid_grant");
    }
    auth.used = true;
    if (
      params.get("client_id") !== auth.clientId ||
      params.get("redirect_uri") !== auth.redirectUri ||
      s256(params.get("code_verifier") as string) !== auth.codeChallenge
    ) {
      return error("invalid_grant");
    }
    const override = this.tokenReply?.(params);
    if (override) return override;

    const key = `imobiliaria_aberta_feed_${randomBytes(32).toString("base64url")}`;
    auth.key = key;
    this.issuedKeys.push(key);
    this.currentKeys.set(new URL(auth.clientId).origin, key);
    return {
      statusCode: 200,
      data: { access_token: key, token_type: "Bearer", scope: "feed.read" },
      headers: { "cache-control": "no-store" },
    };
  }

  private revoke(headers: unknown, body: string): Reply {
    const params = new URLSearchParams(body);
    this.revocations.push(params);
    if (!contentType(headers).startsWith("application/x-www-form-urlencoded")) {
      return { statusCode: 400, data: { error: "invalid_request" } };
    }
    const token = params.get("token");
    if (!token) return { statusCode: 400, data: { error: "invalid_request" } };
    const clientId = params.get("client_id");
    if (!clientId) return { statusCode: 400, data: { error: "unauthorized_client" } };
    this.dropKey(clientId, token);
    return { statusCode: 200, data: "" };
  }

  private dropKey(clientId: string, key: string): void {
    const origin = new URL(clientId).origin;
    if (this.currentKeys.get(origin) === key) this.currentKeys.delete(origin);
  }
}

function contentType(headers: unknown): string {
  if (headers instanceof Headers) return headers.get("content-type") ?? "";
  const record = (headers ?? {}) as Record<string, string | string[] | undefined>;
  const value = record["content-type"] ?? record["Content-Type"];
  return (Array.isArray(value) ? value[0] : value) ?? "";
}

function toMock(reply: Reply) {
  const data = typeof reply.data === "string" ? reply.data : JSON.stringify(reply.data);
  const headers: Record<string, string> = { ...(reply.headers ?? {}) };
  if (typeof reply.data !== "string" && !("content-type" in headers)) {
    headers["content-type"] = "application/json";
  }
  return { statusCode: reply.statusCode, data, responseOptions: { headers } };
}
