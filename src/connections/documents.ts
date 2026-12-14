import type { MarketplaceConfig } from "../config.js";
import type { ThemeLegal } from "../theme/identity.js";
import { PROTOCOL_VERSION } from "./installation.js";
import { SCOPE } from "./oauth.js";

/**
 * O que a vitrine publica como marketplace do protocolo v1 (ADR-008, item 3): o
 * documento de metadados do cliente e a descoberta. Os dois são validados nos testes
 * contra os JSON Schemas da especificação (test/fixtures/marketplace-v1/).
 */

export const CLIENT_METADATA_PATH = "/oauth/client.json";
export const DISCOVERY_PATH = "/.well-known/imobiliaria-aberta";
export const CONNECT_PATH = "/conectar";
export const CALLBACK_PATH = "/conectar/retorno";
export const STATUS_PATH = "/api/conexoes/status";
/** webhook_endpoint: onde a instalação faz o POST do aviso de mudança (ADR-009, item 3). */
export const NOTICE_PATH = "/api/conexoes/avisos";

/** client_id da vitrine: o endereço do documento de metadados do cliente (ADR-008, item 1). */
export function clientIdFor(publicUrl: string): string {
  return `${publicUrl}${CLIENT_METADATA_PATH}`;
}

/** Capacidades que a vitrine implementa: a leitura do feed e o aviso de mudança. */
export const CAPABILITIES = ["feed.read", "feed.notify"];

/**
 * Capacidade da busca por agentes de IA (ADR-012, item 1), só com AGENT_SEARCH_ENABLED.
 * Declará-la obriga a cumprir o contrato inteiro da busca, e a instalação só manda a marca
 * `shareWithAgents` a quem a declarava no último consentimento do corretor.
 */
export const AGENT_SEARCH_CAPABILITY = "agents.search";

export interface Marketplace {
  publicUrl: string;
  clientId: string;
  redirectUri: string;
  name: string;
  policyUri: string;
  logoUri: string | null;
  terms: { url: string; version: string };
  region: { states: string[]; cities: number[] };
  /** Declara agents.search no documento do cliente. */
  agentSearch: boolean;
  /** Endereço público do assistente, informado pelo operador; só vale com agents.search. */
  assistantUri: string | null;
}

export type MarketplaceAvailability =
  | { available: true; marketplace: Marketplace }
  | { available: false; missing: string[] };

/** Resolve uma URL do tema (https ou caminho relativo) contra PUBLIC_URL. */
function absolute(publicUrl: string, url: string): string {
  return new URL(url, `${publicUrl}/`).href;
}

export interface MarketplaceSources {
  publicUrl: string;
  marketplace: MarketplaceConfig;
  /** Nome da vitrine no theme.json (padrão do client_name). */
  siteName: string;
  /** URL do logo já resolvida pelo tema (caminho relativo), ou null. */
  logoUrl: string | null;
  legal: ThemeLegal;
  /** AGENT_SEARCH_ENABLED; desligada por padrão. */
  agentSearch?: boolean;
  /** AGENT_SEARCH_ASSISTANT_URI; sem ela, nenhum endereço é declarado. */
  assistantUri?: string | null;
}

/**
 * A conexão de sites só fica disponível com a política de privacidade (policy_uri é
 * obrigatória no documento do cliente) e o termo de adesão com versão.
 */
export function resolveMarketplace(sources: MarketplaceSources): MarketplaceAvailability {
  const { publicUrl, legal } = sources;
  const missing: string[] = [];
  if (!legal.privacyUrl) missing.push("política de privacidade (legal.privacyUrl)");
  if (!legal.adhesionTermsUrl) missing.push("termo de adesão (legal.adhesionTermsUrl)");
  if (!legal.adhesionTermsVersion) {
    missing.push("versão do termo de adesão (legal.adhesionTermsVersion)");
  }
  if (!legal.privacyUrl || !legal.adhesionTermsUrl || !legal.adhesionTermsVersion) {
    return { available: false, missing };
  }
  return {
    available: true,
    marketplace: {
      publicUrl,
      clientId: clientIdFor(publicUrl),
      redirectUri: `${publicUrl}${CALLBACK_PATH}`,
      name: sources.marketplace.name ?? sources.siteName,
      policyUri: absolute(publicUrl, legal.privacyUrl),
      logoUri: sources.logoUrl?.startsWith("/") ? absolute(publicUrl, sources.logoUrl) : null,
      terms: { url: legal.adhesionTermsUrl, version: legal.adhesionTermsVersion },
      region: {
        states: sources.marketplace.regionStates,
        cities: sources.marketplace.regionCities,
      },
      agentSearch: sources.agentSearch ?? false,
      assistantUri: sources.assistantUri ?? null,
    },
  };
}

/** Documento de metadados do cliente, publicado no endereço do client_id. */
export function buildClientMetadata(marketplace: Marketplace): Record<string, unknown> {
  const region: Record<string, unknown> = {};
  if (marketplace.region.states.length > 0) region.states = marketplace.region.states;
  if (marketplace.region.cities.length > 0) region.cities = marketplace.region.cities;
  return {
    client_id: marketplace.clientId,
    client_name: marketplace.name,
    client_uri: marketplace.publicUrl,
    policy_uri: marketplace.policyUri,
    ...(marketplace.logoUri ? { logo_uri: marketplace.logoUri } : {}),
    redirect_uris: [marketplace.redirectUri],
    scope: SCOPE,
    grant_types: ["authorization_code"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    imobiliaria_aberta: {
      protocol_versions: [PROTOCOL_VERSION],
      capabilities: marketplace.agentSearch
        ? [...CAPABILITIES, AGENT_SEARCH_CAPABILITY]
        : CAPABILITIES,
      connection_status_endpoint: `${marketplace.publicUrl}${STATUS_PATH}`,
      webhook_endpoint: `${marketplace.publicUrl}${NOTICE_PATH}`,
      ...(marketplace.agentSearch && marketplace.assistantUri
        ? { assistant_uri: marketplace.assistantUri }
        : {}),
      ...(Object.keys(region).length > 0 ? { region } : {}),
    },
  };
}

/** Descoberta do marketplace, para o início da conexão pelo painel da instalação. */
export function buildDiscovery(marketplace: Marketplace): Record<string, unknown> {
  return {
    client_id: marketplace.clientId,
    connect_uri: `${marketplace.publicUrl}${CONNECT_PATH}`,
    protocol_versions: [PROTOCOL_VERSION],
  };
}
