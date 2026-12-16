import type { ConnectionApproval } from "../config.js";
import { CryptoError, constantTimeEqual, type Keyring, randomToken } from "../crypto/keyring.js";
import type { Db } from "../db/client.js";
import type { ConnectionStatus } from "../db/schema.js";
import type { SafeFetch } from "../net/safe-fetch.js";
import type { Marketplace } from "./documents.js";
import { DiscoveryError, type DiscoveryErrorKind, discoverInstallation } from "./installation.js";
import {
  buildAuthorizationRequest,
  ExchangeError,
  exchangeCode,
  RevocationError,
  revokeKey,
} from "./oauth.js";
import { countOpenRequests, MAX_OPEN_REQUESTS, saveRequest, takeRequest } from "./requests.js";
import { normalizeSiteOrigin, type SiteInputError } from "./site-origin.js";
import { saveConnection } from "./store.js";

/**
 * Fluxo da conexão pelo protocolo de marketplace v1 (ADR-008, item 2): o início em
 * POST /conectar e o retorno em /conectar/retorno. As rotas cuidam do HTTP (cookie,
 * Origin, limites, páginas); aqui ficam as regras.
 */

export interface ConnectionFlowDependencies {
  db: Db;
  keyring: Keyring;
  safeFetch: SafeFetch;
  approval: ConnectionApproval;
  marketplace: Marketplace;
  /** Modo local (FEED_ALLOW_PRIVATE): aceita sites locais por `http:` (ADR-010). */
  localMode?: boolean;
  /** Avisos sem segredo (revogação que falhou). */
  warn: (details: Record<string, unknown>, message: string) => void;
  now?: () => Date;
}

/**
 * Falha do banco no fluxo, só com o código SQLSTATE: o erro do Drizzle traz a consulta
 * e os parâmetros na mensagem (inclusive o state), e o erro vai para o log.
 */
export class ConnectionStoreError extends Error {
  constructor(readonly sqlState: string | null) {
    super(`falha no banco na conexão de site (${sqlState ?? "sem código"})`);
    this.name = "ConnectionStoreError";
  }
}

async function guardDb<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (err) {
    if (err instanceof CryptoError) throw err;
    const code = (err as { cause?: { code?: unknown } }).cause?.code;
    throw new ConnectionStoreError(typeof code === "string" ? code : null);
  }
}

export type StartFailure =
  | SiteInputError
  | "terms_required"
  | "terms_outdated"
  | "too_many_requests"
  | DiscoveryErrorKind;

export type StartResult =
  | { ok: true; authorizationUrl: string; sessionToken: string; host: string }
  | { ok: false; failure: StartFailure; site: string | null };

export interface StartInput {
  site: string | undefined;
  /** Versão do termo aceita no formulário (o valor do checkbox). */
  terms: string | undefined;
  /** Cookie de um pedido anterior deste navegador, descartado ao abrir outro. */
  previousSessionToken: string | null;
}

/**
 * Início: reduz o endereço à origem, confere o aceite do termo e o teto de pedidos,
 * busca e confere os metadados da instalação e grava o pedido (state e code_verifier).
 */
export async function startConnection(
  deps: ConnectionFlowDependencies,
  input: StartInput,
): Promise<StartResult> {
  const now = deps.now?.() ?? new Date();
  const site = normalizeSiteOrigin(input.site, deps.localMode);
  if (typeof site === "string") return { ok: false, failure: site, site: input.site ?? null };
  const fail = (failure: StartFailure): StartResult => ({ ok: false, failure, site: site.origin });

  const terms = (input.terms ?? "").trim();
  if (terms === "") return fail("terms_required");
  if (terms !== deps.marketplace.terms.version) return fail("terms_outdated");

  if ((await guardDb(() => countOpenRequests(deps.db, now))) >= MAX_OPEN_REQUESTS) {
    return fail("too_many_requests");
  }

  let metadata: Awaited<ReturnType<typeof discoverInstallation>>;
  try {
    metadata = await discoverInstallation(deps.safeFetch, site.origin, deps.localMode);
  } catch (err) {
    if (err instanceof DiscoveryError) return fail(err.kind);
    throw err;
  }

  const authorization = await buildAuthorizationRequest(
    metadata,
    { clientId: deps.marketplace.clientId, redirectUri: deps.marketplace.redirectUri },
    deps.safeFetch,
  );
  const sessionToken = randomToken(32);
  await guardDb(() =>
    saveRequest(
      deps.db,
      deps.keyring,
      {
        sessionToken,
        state: authorization.state,
        codeVerifier: authorization.codeVerifier,
        siteOrigin: site.origin,
        metadata,
        termsVersion: terms,
        termsAcceptedAt: now,
      },
      input.previousSessionToken,
      now,
    ),
  );
  return { ok: true, authorizationUrl: authorization.url, sessionToken, host: site.host };
}

export type CompleteFailure =
  | "request_missing"
  | "state_mismatch"
  | "issuer_mismatch"
  | "access_denied"
  | "temporarily_unavailable"
  | "authorization_error"
  | "invalid_callback"
  | "invalid_grant"
  | "token_rejected"
  | "invalid_token_response"
  | "unreachable";

export type CompleteResult =
  | { ok: true; site: string; host: string; status: ConnectionStatus; reconnected: boolean }
  | {
      ok: false;
      failure: CompleteFailure;
      /** Origem do site do pedido, para recomeçar com o endereço preenchido. */
      site: string | null;
      /** Código OAuth informado pela instalação (só formato de código). */
      oauthError: string | null;
    };

const CALLBACK_PARAMS = ["code", "state", "iss", "error"];
const OAUTH_ERROR_CODE = /^[a-z_]{1,64}$/;

const EXCHANGE_FAILURES: Record<ExchangeError["kind"], CompleteFailure> = {
  invalid_grant: "invalid_grant",
  rejected: "token_rejected",
  invalid_response: "invalid_token_response",
  unreachable: "unreachable",
};

/**
 * Retorno: retira o pedido da sessão (descartado qualquer que seja o resultado),
 * confere o state e o iss, trata o error, troca o código pela chave com um
 * connection_token novo e grava a conexão. Se a chave foi emitida e a conexão não
 * pôde ser gravada, a chave é revogada.
 */
export async function completeConnection(
  deps: ConnectionFlowDependencies,
  sessionToken: string | null,
  query: URLSearchParams,
): Promise<CompleteResult> {
  const now = deps.now?.() ?? new Date();
  let request: Awaited<ReturnType<typeof takeRequest>> = null;
  if (sessionToken) {
    try {
      request = await guardDb(() => takeRequest(deps.db, deps.keyring, sessionToken, now));
    } catch (err) {
      // Pedido cifrado com uma chave mestra retirada de FEED_KEYS: vale como vencido.
      if (!(err instanceof CryptoError)) throw err;
    }
  }
  if (!request) {
    return { ok: false, failure: "request_missing", site: null, oauthError: null };
  }
  const pending = request;
  const fail = (failure: CompleteFailure, oauthError: string | null = null): CompleteResult => ({
    ok: false,
    failure,
    site: pending.siteOrigin,
    oauthError,
  });

  if (CALLBACK_PARAMS.some((name) => query.getAll(name).length > 1)) {
    return fail("invalid_callback");
  }
  const state = query.get("state");
  if (!state || !constantTimeEqual(state, pending.state)) return fail("state_mismatch");
  if (query.get("iss") !== pending.metadata.issuer) return fail("issuer_mismatch");

  const error = query.get("error");
  if (error !== null) {
    if (error === "access_denied") return fail("access_denied", error);
    if (error === "temporarily_unavailable") return fail("temporarily_unavailable", error);
    return fail("authorization_error", OAUTH_ERROR_CODE.test(error) ? error : null);
  }
  if (!query.get("code")) return fail("invalid_callback");

  const client = {
    clientId: deps.marketplace.clientId,
    redirectUri: deps.marketplace.redirectUri,
  };
  const callbackUrl = new URL(deps.marketplace.redirectUri);
  for (const name of CALLBACK_PARAMS) {
    const value = query.get(name);
    if (value !== null) callbackUrl.searchParams.set(name, value);
  }
  const connectionToken = randomToken(32);

  let key: string;
  try {
    key = await exchangeCode(
      {
        metadata: pending.metadata,
        client,
        callbackUrl,
        state: pending.state,
        codeVerifier: pending.codeVerifier,
        connectionToken,
      },
      deps.safeFetch,
    );
  } catch (err) {
    if (!(err instanceof ExchangeError)) throw err;
    if (err.issuedKey) await revokeQuietly(deps, pending.metadata, err.issuedKey);
    return fail(EXCHANGE_FAILURES[err.kind], err.oauthError);
  }

  let saved: Awaited<ReturnType<typeof saveConnection>>;
  try {
    saved = await guardDb(() =>
      saveConnection(
        deps.db,
        deps.keyring,
        deps.approval,
        {
          origin: pending.siteOrigin,
          metadata: pending.metadata,
          key,
          connectionToken,
          termsVersion: pending.termsVersion,
          termsAcceptedAt: pending.termsAcceptedAt,
        },
        now,
      ),
    );
  } catch (err) {
    await revokeQuietly(deps, pending.metadata, key);
    throw err;
  }
  return {
    ok: true,
    site: pending.siteOrigin,
    host: new URL(pending.siteOrigin).host,
    status: saved.status,
    reconnected: saved.reconnected,
  };
}

/** Revoga uma chave emitida que a vitrine não vai usar; a falha só vai para o log. */
async function revokeQuietly(
  deps: ConnectionFlowDependencies,
  metadata: Parameters<typeof revokeKey>[0],
  key: string,
): Promise<void> {
  try {
    await revokeKey(metadata, deps.marketplace.clientId, key, deps.safeFetch);
  } catch (err) {
    const kind = err instanceof RevocationError ? err.kind : "erro inesperado";
    deps.warn({ site: metadata.issuer, kind }, "não foi possível revogar a chave emitida");
  }
}
