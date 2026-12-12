import * as oauth from "openid-client";
import { type SafeFetch, SafeFetchError, toFetchFunction } from "../net/safe-fetch.js";
import { DiscoveryError, discoverInstallation, type InstallationMetadata } from "./installation.js";

/**
 * Cliente OAuth da vitrine (ADR-008, item 10): openid-client 6 em modo oauth2, cliente
 * público (`client.None()`), PKCE S256, `state` e `iss`. Toda requisição da
 * biblioteca passa pelo cliente seguro (customFetch). Os erros saem daqui só com um
 * tipo e o código OAuth: nunca com o corpo da resposta, o código ou a chave, que a
 * biblioteca carrega nos próprios erros.
 */

export const SCOPE = "feed.read";

/** Troca do código e revogação: corpo pequeno e prazo curto. */
export const PROTOCOL_LIMITS = { timeoutMs: 10_000, maxBytes: 16 * 1024 };

/** Tamanho máximo da chave do feed (opaca) na especificação v1. */
export const MAX_ACCESS_TOKEN_LENGTH = 255;

export interface ClientIdentity {
  clientId: string;
  redirectUri: string;
}

function configuration(
  metadata: InstallationMetadata,
  clientId: string,
  safeFetch: SafeFetch,
): oauth.Configuration {
  const server: oauth.ServerMetadata = {
    issuer: metadata.issuer,
    authorization_endpoint: metadata.authorization_endpoint,
    token_endpoint: metadata.token_endpoint,
    revocation_endpoint: metadata.revocation_endpoint,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    // A instalação v1 sempre manda iss no retorno (RFC 9207); a biblioteca o exige.
    authorization_response_iss_parameter_supported: true,
  };
  const config = new oauth.Configuration(server, clientId, undefined, oauth.None());
  config[oauth.customFetch] = toFetchFunction(safeFetch, PROTOCOL_LIMITS);
  // A biblioteca recusa http: por conta própria. Um issuer http: só chega aqui aceito pelo
  // modo local (src/net/site-url.ts), e o cliente seguro confere de novo cada pedido.
  if (new URL(metadata.issuer).protocol === "http:") oauth.allowInsecureRequests(config);
  return config;
}

export interface AuthorizationRequest {
  /** Endereço de autorização na instalação, para o navegador do corretor. */
  url: string;
  state: string;
  codeVerifier: string;
}

/** Gera o state e o code_verifier (pela biblioteca) e monta o pedido de autorização. */
export async function buildAuthorizationRequest(
  metadata: InstallationMetadata,
  client: ClientIdentity,
  safeFetch: SafeFetch,
): Promise<AuthorizationRequest> {
  const config = configuration(metadata, client.clientId, safeFetch);
  const codeVerifier = oauth.randomPKCECodeVerifier();
  const state = oauth.randomState();
  const url = oauth.buildAuthorizationUrl(config, {
    redirect_uri: client.redirectUri,
    scope: SCOPE,
    code_challenge: await oauth.calculatePKCECodeChallenge(codeVerifier),
    code_challenge_method: "S256",
    state,
  });
  return { url: url.href, state, codeVerifier };
}

/**
 * - `invalid_grant`: código vencido, usado ou que não confere;
 * - `rejected`: outro erro OAuth da instalação no /oauth/token;
 * - `invalid_response`: resposta fora do contrato (inclusive a chave emitida);
 * - `unreachable`: rede, prazo, redirecionamento ou endereço bloqueado.
 */
export type ExchangeErrorKind = "invalid_grant" | "rejected" | "invalid_response" | "unreachable";

export class ExchangeError extends Error {
  constructor(
    readonly kind: ExchangeErrorKind,
    /** Código OAuth da instalação (`invalid_grant`...), só quando é um token simples. */
    readonly oauthError: string | null = null,
    /** Chave emitida numa resposta inválida: quem chama precisa revogá-la. */
    readonly issuedKey: string | null = null,
  ) {
    super(`troca do código recusada: ${kind}`);
    this.name = "ExchangeError";
  }
}

function hasSafeFetchError(err: unknown, depth = 0): boolean {
  if (err instanceof SafeFetchError) return true;
  if (!err || typeof err !== "object" || depth > 5) return false;
  return hasSafeFetchError((err as { cause?: unknown }).cause, depth + 1);
}

const OAUTH_ERROR_CODE = /^[\x20-\x21\x23-\x5b\x5d-\x7e]{1,64}$/;

function toExchangeError(err: unknown, issuedKey: string | null): ExchangeError {
  if (err instanceof ExchangeError) return err;
  if (hasSafeFetchError(err)) return new ExchangeError("unreachable");
  if (err instanceof oauth.ResponseBodyError) {
    const code =
      typeof err.error === "string" && OAUTH_ERROR_CODE.test(err.error) ? err.error : null;
    return new ExchangeError(code === "invalid_grant" ? "invalid_grant" : "rejected", code);
  }
  return new ExchangeError("invalid_response", null, issuedKey);
}

/** access_token de uma resposta 200 do /oauth/token, antes de a biblioteca validá-la. */
function accessTokenOf(body: Buffer): string | null {
  try {
    const parsed: unknown = JSON.parse(body.toString("utf8"));
    const token = (parsed as { access_token?: unknown } | null)?.access_token;
    return typeof token === "string" && token.length > 0 ? token : null;
  } catch {
    return null;
  }
}

export interface CodeExchange {
  metadata: InstallationMetadata;
  client: ClientIdentity;
  /** URL do retorno com a query recebida (code, state, iss). */
  callbackUrl: URL;
  state: string;
  codeVerifier: string;
  /** Credencial que a instalação usa no endpoint de status (parâmetro de extensão). */
  connectionToken: string;
}

/**
 * Troca o código pela chave do feed. Confere a resposta (Bearer, escopo com
 * feed.read e chave de até 255 caracteres); se a chave veio fora do contrato, o erro
 * a carrega em `issuedKey` para quem chama revogá-la.
 */
export async function exchangeCode(exchange: CodeExchange, safeFetch: SafeFetch): Promise<string> {
  // Guarda a chave de uma resposta 200 antes da validação da biblioteca: se ela recusar
  // a resposta (token_type desconhecido, campo de tipo errado), a chave já foi emitida
  // e precisa ser revogada.
  let issued: string | null = null;
  const tokenEndpoint = new URL(exchange.metadata.token_endpoint).href;
  const recording: SafeFetch = async (request) => {
    const response = await safeFetch(request);
    if (
      request.method === "POST" &&
      new URL(request.url).href === tokenEndpoint &&
      response.status === 200
    ) {
      issued = accessTokenOf(response.body);
    }
    return response;
  };
  const config = configuration(exchange.metadata, exchange.client.clientId, recording);
  let tokens: oauth.TokenEndpointResponse;
  try {
    tokens = await oauth.authorizationCodeGrant(
      config,
      exchange.callbackUrl,
      { pkceCodeVerifier: exchange.codeVerifier, expectedState: exchange.state },
      { connection_token: exchange.connectionToken },
    );
  } catch (err) {
    throw toExchangeError(err, issued);
  }
  const key = typeof tokens.access_token === "string" ? tokens.access_token : "";
  const scopes = typeof tokens.scope === "string" ? tokens.scope.split(" ") : [];
  const valid =
    key.length > 0 &&
    key.length <= MAX_ACCESS_TOKEN_LENGTH &&
    String(tokens.token_type).toLowerCase() === "bearer" &&
    scopes.includes(SCOPE);
  if (!valid) throw new ExchangeError("invalid_response", null, key.length > 0 ? key : null);
  return key;
}

/** - `unreachable`: rede ou metadados fora do ar; `rejected`: a instalação recusou. */
export class RevocationError extends Error {
  constructor(readonly kind: "unreachable" | "rejected") {
    super(`revogação falhou: ${kind}`);
    this.name = "RevocationError";
  }
}

/**
 * Revoga a chave na instalação (RFC 7009): POST no revocation_endpoint com `token`,
 * `token_type_hint` e `client_id`, pelo cliente seguro. A instalação responde 200
 * também para chave desconhecida ou já revogada.
 */
export async function revokeKey(
  metadata: InstallationMetadata,
  clientId: string,
  key: string,
  safeFetch: SafeFetch,
): Promise<void> {
  const config = configuration(metadata, clientId, safeFetch);
  try {
    await oauth.tokenRevocation(config, key, { token_type_hint: "access_token" });
  } catch (err) {
    throw new RevocationError(hasSafeFetchError(err) ? "unreachable" : "rejected");
  }
}

/**
 * Revoga a chave buscando o revocation_endpoint nos metadados da instalação no
 * momento (ADR-008, item 6). Usada ao recusar ou encerrar uma conexão (#34).
 */
export async function revokeKeyAtOrigin(
  origin: string,
  clientId: string,
  key: string,
  safeFetch: SafeFetch,
  localMode = false,
): Promise<void> {
  let metadata: InstallationMetadata;
  try {
    metadata = await discoverInstallation(safeFetch, origin, localMode);
  } catch (err) {
    if (err instanceof DiscoveryError) throw new RevocationError("unreachable");
    throw err;
  }
  await revokeKey(metadata, clientId, key, safeFetch);
}
