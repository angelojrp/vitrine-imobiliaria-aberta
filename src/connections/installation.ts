import type { StoredInstallationMetadata } from "../db/schema.js";
import { type SafeFetch, SafeFetchError } from "../net/safe-fetch.js";
import { parseSiteUrl } from "../net/site-url.js";

/**
 * Metadados da instalação (RFC 8414, especificação v1): a vitrine os busca em
 * `<origem>/.well-known/oauth-authorization-server` pelo cliente seguro e confere o
 * esquema, o `issuer` e os endpoints antes de levar o corretor à instalação
 * (ADR-008, item 1).
 */

export type InstallationMetadata = StoredInstallationMetadata;

export const METADATA_PATH = "/.well-known/oauth-authorization-server";

/** Metadados da instalação: 16 KiB e 5 s, como os documentos da especificação. */
export const METADATA_LIMITS = { timeoutMs: 5000, maxBytes: 16 * 1024 };

export const PROTOCOL_VERSION = "1";

/**
 * Por que o site foi recusado (ADR-008, regra das mensagens em /conectar):
 * - `no_metadata`: sem metadados (404, corpo que não é JSON) ou sem o objeto
 *   imobiliaria_aberta: não usa a Imobiliária Aberta, ou usa uma versão antiga;
 * - `incompatible_protocol`: imobiliaria_aberta sem a versão "1" do protocolo;
 * - `outdated_feed`: o feed_endpoint é o do feed v1 (Imobiliária Aberta 0.8 e 0.9), que a
 *   vitrine não lê (ADR-009, item 1);
 * - `invalid_metadata`: issuer diferente da origem ou documento fora do esquema;
 * - `unreachable`: rede bloqueada, prazo vencido, redirecionamento ou endereço privado.
 */
export type DiscoveryErrorKind =
  | "no_metadata"
  | "incompatible_protocol"
  | "outdated_feed"
  | "invalid_metadata"
  | "unreachable";

export class DiscoveryError extends Error {
  constructor(readonly kind: DiscoveryErrorKind) {
    super(`instalação recusada: ${kind}`);
    this.name = "DiscoveryError";
  }
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function listContains(doc: JsonObject, field: string, expected: string, optional = false): boolean {
  const value = doc[field];
  if (value === undefined && optional) return true;
  return isStringList(value) && value.includes(expected);
}

/**
 * Endpoint com o esquema aceito (src/net/site-url.ts), na origem do issuer, sem credenciais
 * nem fragmento.
 */
function endpointOnIssuer(value: unknown, issuer: string, localMode: boolean): string | null {
  if (typeof value !== "string" || value.length > 2000) return null;
  const url = parseSiteUrl(value, localMode);
  if (!url || url.origin !== issuer || url.hash) return null;
  return url.href;
}

/** Final do endereço do feed v1, que a Imobiliária Aberta serviu até a 0.9. */
const FEED_V1_PATH = "/api/marketplace/v1/offers";

/**
 * Reconhece o endereço do feed v1. É só um reconhecimento da versão antiga: o endereço do
 * feed vem sempre dos metadados, e um caminho desconhecido é aceito e julgado pelo
 * `version` da primeira leitura (ADR-009, item 1).
 */
function isFeedV1(feedEndpoint: string): boolean {
  return new URL(feedEndpoint).pathname.replace(/\/+$/, "").endsWith(FEED_V1_PATH);
}

/**
 * Confere o documento de metadados contra a origem usada para buscá-lo. Ordem: a
 * presença do objeto imobiliaria_aberta, a versão do protocolo, o issuer e o resto do
 * esquema (uma versão futura pode mudar o esquema) e, por fim, a versão do feed.
 */
export function checkInstallationMetadata(
  doc: unknown,
  origin: string,
  localMode = false,
): InstallationMetadata {
  if (!isObject(doc) || !isObject(doc.imobiliaria_aberta)) {
    throw new DiscoveryError("no_metadata");
  }
  const extension = doc.imobiliaria_aberta;
  if (!isStringList(extension.protocol_versions)) throw new DiscoveryError("incompatible_protocol");
  if (!extension.protocol_versions.includes(PROTOCOL_VERSION)) {
    throw new DiscoveryError("incompatible_protocol");
  }

  if (doc.issuer !== origin) throw new DiscoveryError("invalid_metadata");
  const issuer = origin;
  const authorization = endpointOnIssuer(doc.authorization_endpoint, issuer, localMode);
  const token = endpointOnIssuer(doc.token_endpoint, issuer, localMode);
  const revocation = endpointOnIssuer(doc.revocation_endpoint, issuer, localMode);
  const feed = endpointOnIssuer(extension.feed_endpoint, issuer, localMode);
  const conforms =
    listContains(doc, "response_types_supported", "code") &&
    listContains(doc, "grant_types_supported", "authorization_code") &&
    listContains(doc, "scopes_supported", "feed.read") &&
    listContains(doc, "code_challenge_methods_supported", "S256") &&
    listContains(doc, "token_endpoint_auth_methods_supported", "none") &&
    listContains(doc, "revocation_endpoint_auth_methods_supported", "none", true) &&
    doc.authorization_response_iss_parameter_supported === true &&
    doc.client_id_metadata_document_supported === true;
  if (!authorization || !token || !revocation || !feed || !conforms) {
    throw new DiscoveryError("invalid_metadata");
  }
  if (isFeedV1(feed)) throw new DiscoveryError("outdated_feed");
  return {
    issuer,
    authorization_endpoint: authorization,
    token_endpoint: token,
    revocation_endpoint: revocation,
    feed_endpoint: feed,
  };
}

/** Busca e confere os metadados da instalação na origem informada. */
export async function discoverInstallation(
  safeFetch: SafeFetch,
  origin: string,
  localMode = false,
): Promise<InstallationMetadata> {
  let response: Awaited<ReturnType<SafeFetch>>;
  try {
    response = await safeFetch({
      url: `${origin}${METADATA_PATH}`,
      headers: { accept: "application/json" },
      ...METADATA_LIMITS,
    });
  } catch (err) {
    // Uma página HTML grande no lugar do documento é um site que não fala o protocolo.
    if (err instanceof SafeFetchError && err.code === "too_large") {
      throw new DiscoveryError("no_metadata");
    }
    throw new DiscoveryError("unreachable");
  }
  if (response.status >= 500) throw new DiscoveryError("unreachable");
  if (response.status !== 200) throw new DiscoveryError("no_metadata");
  let doc: unknown;
  try {
    doc = JSON.parse(response.body.toString("utf8"));
  } catch {
    throw new DiscoveryError("no_metadata");
  }
  return checkInstallationMetadata(doc, origin, localMode);
}
