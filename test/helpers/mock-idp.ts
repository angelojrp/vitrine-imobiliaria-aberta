import { createHash, generateKeyPairSync, type KeyObject, randomUUID, sign } from "node:crypto";
import { type SafeFetch, SafeFetchError, type SafeResponse } from "../../src/net/safe-fetch.js";

export const ISSUER = "https://idp.test/realms/vitrine";
export const CLIENT_ID = "vitrine-painel";
export const CLIENT_SECRET = "segredo-ficticio-do-cliente";

type Claims = Record<string, unknown>;

/** O que o próximo retorno tem de errado, ou de diferente do padrão. */
export interface IdpBehavior {
  /** Claims que substituem os do ID token (undefined remove). */
  claims?: Claims;
  /** Assina com uma chave que não está no JWKS. */
  forgedSignature?: boolean;
  /** Algoritmo no cabeçalho, sem assinatura de verdade (none, HS256). */
  alg?: string;
  /** Não devolve o ID token. */
  withoutIdToken?: boolean;
  /** Erro OAuth do token endpoint. */
  tokenError?: string;
}

interface PendingCode {
  nonce: string;
  challenge: string;
  redirectUri: string;
  claims: Claims;
  behavior: IdpBehavior;
}

const b64 = (value: string | Buffer) => Buffer.from(value).toString("base64url");

/**
 * Provedor de identidade simulado: descoberta, JWKS e token endpoint, que confere o segredo
 * do cliente, o código de uso único, o redirect_uri e o PKCE como um provedor de verdade.
 */
export class MockIdp {
  readonly requests: string[] = [];
  /** Tokens e códigos emitidos, para conferir que nenhum aparece no log. */
  readonly issued: string[] = [];
  down = false;
  metadata: Claims = {};
  private readonly keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  private readonly otherKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  private readonly codes = new Map<string, PendingCode>();

  constructor(readonly issuer = ISSUER) {}

  readonly fetch: SafeFetch = async (request) => {
    const url = new URL(request.url);
    this.requests.push(`${request.method ?? "GET"} ${url.pathname}`);
    if (this.down) throw new SafeFetchError("network");
    if (url.href === `${this.issuer}/.well-known/openid-configuration`) {
      return this.json(200, {
        issuer: this.issuer,
        authorization_endpoint: `${this.issuer}/auth`,
        token_endpoint: `${this.issuer}/token`,
        jwks_uri: `${this.issuer}/certs`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
        ...this.metadata,
      });
    }
    if (url.href === `${this.issuer}/certs`) {
      const jwk = this.keys.publicKey.export({ format: "jwk" });
      return this.json(200, { keys: [{ ...jwk, kid: "idp-1", use: "sig", alg: "RS256" }] });
    }
    if (url.href === `${this.issuer}/token`) {
      return this.token(new URLSearchParams(request.body ?? ""), request.headers ?? {});
    }
    return this.json(404, { error: "not_found" });
  };

  /**
   * A pessoa entra no provedor: confere o pedido de autorização e devolve o caminho do
   * retorno, com o código e o state.
   */
  authorize(authorizationUrl: string, claims: Claims, behavior: IdpBehavior = {}): string {
    const url = new URL(authorizationUrl);
    const param = (name: string) => url.searchParams.get(name) ?? "";
    if (`${url.origin}${url.pathname}` !== `${this.issuer}/auth`) throw new Error("outro endereço");
    if (param("client_id") !== CLIENT_ID || param("response_type") !== "code") {
      throw new Error("pedido de autorização inválido");
    }
    if (param("code_challenge_method") !== "S256" || !param("nonce") || !param("state")) {
      throw new Error("pedido sem PKCE, nonce ou state");
    }
    const code = `codigo-${randomUUID()}`;
    this.issued.push(code);
    this.codes.set(code, {
      nonce: param("nonce"),
      challenge: param("code_challenge"),
      redirectUri: param("redirect_uri"),
      claims,
      behavior,
    });
    const callback = new URL(param("redirect_uri"));
    callback.searchParams.set("code", code);
    callback.searchParams.set("state", param("state"));
    return `${callback.pathname}${callback.search}`;
  }

  private token(body: URLSearchParams, headers: Record<string, string>): SafeResponse {
    const basic = /^Basic (.+)$/.exec(new Headers(headers).get("authorization") ?? "")?.[1];
    const [user = "", password = ""] = Buffer.from(basic ?? "", "base64")
      .toString("utf8")
      .split(":")
      .map(decodeURIComponent);
    const authorized =
      (user === CLIENT_ID && password === CLIENT_SECRET) ||
      (body.get("client_id") === CLIENT_ID && body.get("client_secret") === CLIENT_SECRET);
    if (!authorized) return this.json(401, { error: "invalid_client" });
    const pending = this.codes.get(body.get("code") ?? "");
    this.codes.delete(body.get("code") ?? "");
    const challenge = createHash("sha256")
      .update(body.get("code_verifier") ?? "")
      .digest("base64url");
    if (
      !pending ||
      pending.challenge !== challenge ||
      pending.redirectUri !== body.get("redirect_uri")
    ) {
      return this.json(400, { error: "invalid_grant" });
    }
    const { behavior } = pending;
    if (behavior.tokenError) return this.json(400, { error: behavior.tokenError });
    const accessToken = `acesso-${randomUUID()}`;
    this.issued.push(accessToken);
    const response: Claims = { access_token: accessToken, token_type: "Bearer", expires_in: 300 };
    if (!behavior.withoutIdToken) {
      const now = Math.floor(Date.now() / 1000);
      response.id_token = this.idToken(
        {
          iss: this.issuer,
          aud: CLIENT_ID,
          iat: now,
          exp: now + 300,
          nonce: pending.nonce,
          ...pending.claims,
          ...behavior.claims,
        },
        behavior,
      );
      this.issued.push(response.id_token as string);
    }
    return this.json(200, response);
  }

  private idToken(claims: Claims, behavior: IdpBehavior): string {
    const alg = behavior.alg ?? "RS256";
    const input = `${b64(JSON.stringify({ alg, kid: "idp-1", typ: "JWT" }))}.${b64(JSON.stringify(claims))}`;
    if (alg === "none") return `${input}.`;
    const key: KeyObject = (behavior.forgedSignature ? this.otherKeys : this.keys).privateKey;
    return `${input}.${b64(sign("sha256", Buffer.from(input), key))}`;
  }

  private json(status: number, body: Claims): SafeResponse {
    return {
      status,
      headers: new Headers({ "content-type": "application/json" }),
      body: Buffer.from(JSON.stringify(body)),
    };
  }
}
