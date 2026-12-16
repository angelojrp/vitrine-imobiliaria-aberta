import * as client from "openid-client";
import type { OidcConfig, OidcRoleMapping } from "../config.js";
import { constantTimeEqual } from "../crypto/keyring.js";
import type { Role } from "../db/schema.js";
import { type SafeFetch, SafeFetchError, toFetchFunction } from "../net/safe-fetch.js";

/**
 * Cliente OpenID Connect do painel (ADR-007, item 1): authorization code com PKCE S256,
 * `state` e `nonce`, pelo servidor. O openid-client confere o emissor, o público, a
 * validade, o `nonce` e, com enableNonRepudiationChecks, a assinatura do ID token pelo
 * JWKS. Daqui só saem a identidade já conferida ou um OidcError com um código curto: nunca
 * token, código, segredo do cliente ou o corpo de uma resposta, que a biblioteca carrega
 * nos próprios erros.
 */

/** Descoberta, JWKS e troca do código: respostas pequenas e prazo curto. */
export const OIDC_LIMITS = { timeoutMs: 10_000, maxBytes: 512 * 1024 };
/** Validade da descoberta em memória: uma mudança no provedor vale sem reiniciar o web. */
const DISCOVERY_TTL_MS = 60 * 60 * 1000;
/** Limite do `sub` na especificação do OpenID Connect. */
const SUBJECT_MAX = 255;

/**
 * - `unavailable`: descoberta ou rede; o provedor não respondeu como deveria;
 * - `state`: o retorno não é da entrada que este navegador começou;
 * - `idp_error`: o provedor recusou (a pessoa cancelou, cliente mal configurado...);
 * - `invalid_token`: resposta ou ID token que não passa na conferência.
 */
export type OidcErrorReason = "unavailable" | "state" | "idp_error" | "invalid_token";

export class OidcError extends Error {
  constructor(
    readonly reason: OidcErrorReason,
    /** Código curto para o log (da biblioteca, do OAuth ou o nome do claim). */
    readonly detail: string | null = null,
  ) {
    super(`entrada pelo provedor recusada: ${reason}`);
    this.name = "OidcError";
  }
}

/** A pessoa, como o ID token conferido a descreve. O e-mail não sai daqui. */
export interface OidcIdentity {
  issuer: string;
  subject: string;
  /** Nome para mostrar (`name` ou `preferred_username`); null se faltar ou parecer e-mail. */
  displayName: string | null;
  preferredUsername: string | null;
  /** Claim `hd` (Google Workspace), em minúsculas. */
  hostedDomain: string | null;
  /** Papel pelo OIDC_ROLE_CLAIM; null sem o mapeamento ou sem valor reconhecido. */
  role: Role | null;
}

export interface OidcAuthorization {
  url: string;
  state: string;
  nonce: string;
  codeVerifier: string;
}

/** Valor curto e sem espaços, que pode ir para o log. */
const SAFE_CODE = /^[A-Za-z0-9_.-]{1,64}$/;

function safeCode(value: unknown): string | null {
  return typeof value === "string" && SAFE_CODE.test(value) ? value : null;
}

/** O erro e as causas dele, do mais externo ao mais interno. */
function causes(err: unknown): object[] {
  const chain: object[] = [];
  let current = err;
  while (current && typeof current === "object" && chain.length < 6) {
    chain.push(current);
    current = (current as { cause?: unknown }).cause;
  }
  return chain;
}

function toOidcError(err: unknown): OidcError {
  if (err instanceof OidcError) return err;
  const chain = causes(err);
  const network = chain.find((item) => item instanceof SafeFetchError);
  if (network) return new OidcError("unavailable", (network as SafeFetchError).code);
  if (err instanceof client.AuthorizationResponseError || err instanceof client.ResponseBodyError) {
    return new OidcError("idp_error", safeCode(err.error));
  }
  // O nome do claim que não confere (nonce, iss, aud...) diz mais que o código da biblioteca.
  const claim = chain.map((item) => safeCode((item as { claim?: unknown }).claim)).find(Boolean);
  const code = chain.map((item) => safeCode((item as { code?: unknown }).code)).find(Boolean);
  return new OidcError("invalid_token", claim ?? code ?? null);
}

/**
 * Autenticação no token endpoint: no corpo quando o provedor a anuncia; senão,
 * client_secret_basic, o padrão da especificação para quem não anuncia nada.
 */
function clientAuthentication(secret: string): client.ClientAuth {
  const post = client.ClientSecretPost(secret);
  const basic = client.ClientSecretBasic(secret);
  return (server, metadata, body, headers) => {
    const methods = server.token_endpoint_auth_methods_supported;
    const chosen = methods?.includes("client_secret_post") ? post : basic;
    return chosen(server, metadata, body, headers);
  };
}

function own(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

/**
 * Papel pelo claim: um texto ou uma lista de textos. O nome inteiro é procurado antes do
 * caminho, porque há provedores que usam uma URL, com pontos, como nome do claim. Com os
 * dois valores, vale `admin` (ADR-007, item 2).
 */
export function roleFromClaims(claims: object, mapping: OidcRoleMapping): Role | null {
  const direct = own(claims, mapping.claim);
  const value = direct ?? mapping.claim.split(".").reduce<unknown>(own, claims);
  const values = Array.isArray(value) ? value : [value];
  if (values.includes(mapping.admin)) return "admin";
  if (values.includes(mapping.operator)) return "operator";
  return null;
}

/** Texto do claim, sem controles; null se vazio ou com `@` (a vitrine não guarda e-mail). */
function plainText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value
    .replace(/\p{Cc}/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
  return text === "" || text.includes("@") ? null : [...text].slice(0, 100).join("").trim();
}

export class OidcClient {
  private discovered: { at: number; configuration: Promise<client.Configuration> } | null = null;

  constructor(
    readonly config: OidcConfig,
    readonly redirectUri: string,
    private readonly fetch: SafeFetch,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Configuração do provedor, pela descoberta. Uma falha não fica guardada. */
  async configuration(): Promise<client.Configuration> {
    const at = this.now().getTime();
    if (!this.discovered || at - this.discovered.at > DISCOVERY_TTL_MS) {
      const entry = { at, configuration: this.discover() };
      this.discovered = entry;
      entry.configuration.catch(() => {
        if (this.discovered === entry) this.discovered = null;
      });
    }
    return this.discovered.configuration;
  }

  private async discover(): Promise<client.Configuration> {
    const issuer = new URL(this.config.issuer);
    const insecure = issuer.protocol === "http:";
    try {
      const found = await client.discovery(
        issuer,
        this.config.clientId,
        undefined,
        clientAuthentication(this.config.clientSecret),
        {
          [client.customFetch]: toFetchFunction(this.fetch, OIDC_LIMITS) as client.CustomFetch,
          execute: [
            // Sem isto, a biblioteca confia no TLS do token endpoint e não confere a assinatura.
            client.enableNonRepudiationChecks,
            // http: só chega aqui aceito pela configuração (host local, vitrine local).
            ...(insecure ? [client.allowInsecureRequests] : []),
          ],
        },
      );
      const server = found.serverMetadata();
      // A biblioteca abre exceção para emissores com vários inquilinos: aqui não há, porque
      // outro inquilino poderia dar a si mesmo o papel de admin.
      if (new URL(server.issuer).href !== issuer.href) {
        throw new OidcError("unavailable", "issuer");
      }
      const authorization = new URL(server.authorization_endpoint ?? "");
      if (authorization.protocol !== "https:" && !(insecure && authorization.protocol === "http:"))
        throw new OidcError("unavailable", "authorization_endpoint");
      return found;
    } catch (err) {
      const { reason, detail } = toOidcError(err);
      throw new OidcError("unavailable", detail ?? reason);
    }
  }

  /** Endereço de autorização e os valores que o navegador guarda até o retorno. */
  async start(): Promise<OidcAuthorization> {
    const configuration = await this.configuration();
    const state = client.randomState();
    const nonce = client.randomNonce();
    const codeVerifier = client.randomPKCECodeVerifier();
    const url = client.buildAuthorizationUrl(configuration, {
      redirect_uri: this.redirectUri,
      scope: this.config.scopes,
      state,
      nonce,
      code_challenge: await client.calculatePKCECodeChallenge(codeVerifier),
      code_challenge_method: "S256",
    });
    return { url: url.href, state, nonce, codeVerifier };
  }

  /** Troca o código do retorno e devolve a identidade do ID token conferido. */
  async finish(
    query: URLSearchParams,
    expected: Pick<OidcAuthorization, "state" | "nonce" | "codeVerifier">,
  ): Promise<OidcIdentity> {
    if (!constantTimeEqual(query.get("state") ?? "", expected.state)) throw new OidcError("state");
    const configuration = await this.configuration();
    // Só a query vem do pedido: o endereço é sempre o cadastrado no provedor.
    const callback = new URL(this.redirectUri);
    callback.search = query.toString();
    let claims: client.IDToken | undefined;
    try {
      const tokens = await client.authorizationCodeGrant(configuration, callback, {
        pkceCodeVerifier: expected.codeVerifier,
        expectedState: expected.state,
        expectedNonce: expected.nonce,
        idTokenExpected: true,
      });
      claims = tokens.claims();
    } catch (err) {
      throw toOidcError(err);
    }
    if (!claims?.sub || claims.sub.length > SUBJECT_MAX)
      throw new OidcError("invalid_token", "sub");
    return {
      issuer: claims.iss,
      subject: claims.sub,
      displayName: plainText(claims.name) ?? plainText(claims.preferred_username),
      preferredUsername: plainText(claims.preferred_username),
      hostedDomain: typeof claims.hd === "string" ? claims.hd.toLowerCase() : null,
      role: this.config.roles ? roleFromClaims(claims, this.config.roles) : null,
    };
  }
}
