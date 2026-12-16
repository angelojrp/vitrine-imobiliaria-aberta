import { CARDS_TOOL_META, CARDS_URI, listCards, readCards } from "./cards.js";
import {
  CONTRACT_VERSION,
  checkArguments,
  INSTRUCTIONS,
  SEARCH_TOOL,
  type SearchArguments,
  type SearchResult,
  TOOL_NAME,
} from "./contract.js";

/**
 * Servidor MCP sem sessão, só com o que a busca e os cards precisam (ADR-015, item 2; ADR-016):
 * recebe o corpo e os cabeçalhos de um POST e devolve o status e o JSON da resposta. O HTTP fica
 * em src/routes/public/agents.ts.
 *
 * Atende duas gerações do protocolo no mesmo endereço:
 * - 2026-07-28: cada pedido traz a versão no `_meta` e repete versão, método e ferramenta em
 *   cabeçalhos, que precisam bater; `server/discover` no lugar do `initialize`;
 * - 2025-11-25 e 2025-06-18: começam pelo `initialize`, e os pedidos seguintes trazem a versão
 *   em `MCP-Protocol-Version`.
 *
 * Do `_meta`, só os campos do protocolo são lidos: identificador de pessoa, de conversa e
 * localização são ignorados e não vão para o log.
 */

export const MODERN_VERSION = "2026-07-28";
/** Da mais nova para a mais antiga: a primeira responde a quem pede uma desconhecida. */
export const LEGACY_VERSIONS = ["2025-11-25", "2025-06-18"] as const;
export const SUPPORTED_VERSIONS = [MODERN_VERSION, ...LEGACY_VERSIONS];

const META = "io.modelcontextprotocol";
const META_VERSION = `${META}/protocolVersion`;
const META_CAPABILITIES = `${META}/clientCapabilities`;

/** Por quanto tempo o cliente pode guardar a definição da ferramenta (2026-07-28). */
const DEFINITION_TTL_MS = 3_600_000;

export const ERROR = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  /** Da vitrine (faixa livre do MCP): recusas do HTTP e limite de pedidos. */
  refused: -32000,
  headerMismatch: -32020,
  unsupportedVersion: -32022,
  /** Só nas versões anteriores; a 2026-07-28 usa invalidParams. */
  resourceNotFound: -32002,
} as const;

type Json = Record<string, unknown>;
type RequestId = string | number;

export interface McpRequest {
  /** Corpo como chegou; undefined sem corpo. */
  body: string | undefined;
  /** Valor de um cabeçalho, pelo nome em minúsculas. */
  header: (name: string) => string | undefined;
}

export interface McpDependencies {
  /** Nome da vitrine (serverInfo). A versão informada é a do contrato, nunca a da instalação. */
  serverName: string;
  /** PUBLIC_URL, a origem das fotos que o componente dos cards carrega. */
  publicUrl: string;
  search: (args: SearchArguments) => Promise<SearchResult>;
  /** Conta uma chamada da ferramenta; devolve os segundos a esperar quando passou do limite. */
  countCall: () => number | null;
}

/** O que vai para o log além do que toda rota registra; nunca os filtros. */
export interface McpLog {
  /** Método conhecido, ou "outro": o texto do cliente não é repetido. */
  mcpMethod: string;
  status?: SearchResult["status"] | "invalid_arguments";
  coverage?: SearchResult["coverage"];
  offers?: number;
}

export interface McpReply {
  status: number;
  /** null responde sem corpo. */
  body: Json | null;
  retryAfter?: number;
  log: McpLog;
}

/** Erro JSON-RPC. Sem um id conhecido, o campo fica de fora, como o MCP define. */
export function errorBody(code: number, message: string, id?: RequestId, data?: unknown): Json {
  return {
    jsonrpc: "2.0",
    ...(id !== undefined ? { id } : {}),
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  };
}

class McpError extends Error {
  constructor(
    readonly httpStatus: number,
    readonly code: number,
    message: string,
    readonly data?: unknown,
    readonly retryAfter?: number,
  ) {
    super(message);
  }
}

const isObject = (value: unknown): value is Json =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isRequestId = (value: unknown): value is RequestId =>
  typeof value === "string" || Number.isInteger(value);

const KNOWN_METHODS = new Set([
  "initialize",
  "ping",
  "server/discover",
  "tools/list",
  "tools/call",
  "resources/list",
  "resources/templates/list",
  "resources/read",
  "notifications/initialized",
  "notifications/cancelled",
]);
const logMethod = (method: unknown) =>
  typeof method === "string" && KNOWN_METHODS.has(method) ? method : "outro";

// ── Versão do protocolo ──────────────────────────────────────────────────────────

const BASE64_VALUE = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/;

/** Valor de um cabeçalho que pode vir em base64 (2026-07-28, "Value Encoding"). */
function decodeHeader(value: string | undefined): string | undefined {
  const encoded = value === undefined ? null : BASE64_VALUE.exec(value);
  return encoded ? Buffer.from(encoded[1] as string, "base64").toString("utf8") : value;
}

function unsupported(requested: string): McpError {
  return new McpError(400, ERROR.unsupportedVersion, "Versão do protocolo não suportada.", {
    supported: SUPPORTED_VERSIONS,
    requested,
  });
}

const isLegacy = (version: string) => (LEGACY_VERSIONS as readonly string[]).includes(version);

function mismatch(name: string): McpError {
  return new McpError(
    400,
    ERROR.headerMismatch,
    `O cabeçalho ${name} falta ou não confere com o corpo do pedido.`,
  );
}

/** Confere a versão e os cabeçalhos; devolve true na 2026-07-28 e false nas anteriores. */
function isModernRequest(method: string, params: Json, request: McpRequest): boolean {
  const meta = isObject(params._meta) ? params._meta : {};
  const header = request.header("mcp-protocol-version");
  const declared = meta[META_VERSION];
  if (declared === undefined) {
    // O initialize escolhe a versão no próprio pedido.
    if (method === "initialize") return false;
    if (header === undefined) throw mismatch("MCP-Protocol-Version");
    if (isLegacy(header)) return false;
    if (header !== MODERN_VERSION) throw unsupported(header);
    throw new McpError(400, ERROR.invalidParams, `Falta ${META_VERSION} em params._meta.`);
  }
  if (typeof declared !== "string") {
    throw new McpError(400, ERROR.invalidParams, `${META_VERSION} precisa ser um texto.`);
  }
  if (header !== declared) throw mismatch("MCP-Protocol-Version");
  if (isLegacy(declared)) return false;
  if (declared !== MODERN_VERSION) throw unsupported(declared);
  if (!isObject(meta[META_CAPABILITIES])) {
    throw new McpError(400, ERROR.invalidParams, `Falta ${META_CAPABILITIES} em params._meta.`);
  }
  if (request.header("mcp-method") !== method) throw mismatch("Mcp-Method");
  // Mcp-Name repete o nome da ferramenta, ou o endereço do recurso.
  const named = method === "tools/call" ? "name" : method === "resources/read" ? "uri" : undefined;
  if (named && decodeHeader(request.header("mcp-name")) !== params[named]) {
    throw mismatch("Mcp-Name");
  }
  return true;
}

// ── Métodos ──────────────────────────────────────────────────────────────────────

/** As listas têm uma página só: um cursor nunca saiu daqui. */
function onePage(params: Json, list: Json): Json {
  if (typeof params.cursor === "string") {
    throw new McpError(200, ERROR.invalidParams, "Cursor inválido.");
  }
  return list;
}

function readResource(params: Json, modern: boolean, publicUrl: string): Json {
  if (typeof params.uri !== "string") {
    throw new McpError(200, ERROR.invalidParams, "Falta uri em params.");
  }
  if (params.uri !== CARDS_URI) {
    const code = modern ? ERROR.invalidParams : ERROR.resourceNotFound;
    throw new McpError(200, code, "Recurso não encontrado.");
  }
  return { contents: [readCards(publicUrl)] };
}

const CAPABILITIES = { tools: {}, resources: {} };

function initialize(params: Json, serverInfo: Json): Json {
  const requested = params.protocolVersion;
  if (typeof requested !== "string") {
    throw new McpError(200, ERROR.invalidParams, "Falta protocolVersion em params.");
  }
  return {
    protocolVersion: isLegacy(requested) ? requested : LEGACY_VERSIONS[0],
    capabilities: CAPABILITIES,
    serverInfo,
    instructions: INSTRUCTIONS,
  };
}

const text = (value: string) => [{ type: "text", text: value }];

async function callTool(params: Json, deps: McpDependencies, log: McpLog): Promise<Json> {
  const wait = deps.countCall();
  if (wait !== null) {
    throw new McpError(
      429,
      ERROR.refused,
      "Muitas buscas. Tente de novo mais tarde.",
      undefined,
      wait,
    );
  }
  if (params.name !== TOOL_NAME) {
    throw new McpError(200, ERROR.invalidParams, "Ferramenta desconhecida.");
  }
  const raw = params.arguments ?? {};
  if (!isObject(raw)) {
    throw new McpError(200, ERROR.invalidParams, "arguments precisa ser um objeto.");
  }
  const checked = checkArguments(raw);
  if (!checked.ok) {
    log.status = "invalid_arguments";
    return { content: text(checked.message), isError: true };
  }
  const result = await deps.search(checked.args);
  log.status = result.status;
  log.coverage = result.coverage;
  log.offers = result.offers.length;
  return {
    content: text(JSON.stringify(result)),
    structuredContent: result,
    isError: result.status === "needs_refinement" || result.status === "unavailable",
  };
}

async function resultOf(
  method: string,
  params: Json,
  modern: boolean,
  deps: McpDependencies,
  log: McpLog,
): Promise<Json> {
  const serverInfo = { name: deps.serverName, version: CONTRACT_VERSION };
  // Na 2026-07-28, todo resultado diz que está completo e quem respondeu.
  const complete = (result: Json): Json =>
    modern
      ? { resultType: "complete", ...result, _meta: { [`${META}/serverInfo`]: serverInfo } }
      : result;
  const cacheable = (result: Json): Json =>
    complete(modern ? { ...result, ttlMs: DEFINITION_TTL_MS, cacheScope: "public" } : result);

  if (method === "tools/list") {
    // A definição é a do contrato; o `_meta` dos cards é acréscimo da vitrine.
    return cacheable(onePage(params, { tools: [{ ...SEARCH_TOOL, _meta: CARDS_TOOL_META }] }));
  }
  if (method === "tools/call") return complete(await callTool(params, deps, log));
  if (method === "resources/list") return cacheable(onePage(params, { resources: listCards() }));
  if (method === "resources/templates/list") {
    return cacheable(onePage(params, { resourceTemplates: [] }));
  }
  if (method === "resources/read") return cacheable(readResource(params, modern, deps.publicUrl));
  if (modern && method === "server/discover") {
    return cacheable({
      supportedVersions: SUPPORTED_VERSIONS,
      capabilities: CAPABILITIES,
      instructions: INSTRUCTIONS,
    });
  }
  if (!modern && method === "initialize") return initialize(params, serverInfo);
  if (!modern && method === "ping") return {};
  throw new McpError(modern ? 404 : 200, ERROR.methodNotFound, "Método não encontrado.");
}

// ── Mensagem ─────────────────────────────────────────────────────────────────────

/** Atende uma mensagem. Só lança em falha de programação: o erro do cliente vira resposta. */
export async function handleMcp(request: McpRequest, deps: McpDependencies): Promise<McpReply> {
  const log: McpLog = { mcpMethod: "outro" };
  const refuse = (status: number, code: number, message: string): McpReply => ({
    status,
    body: errorBody(code, message),
    log,
  });
  let message: unknown;
  try {
    message = JSON.parse(request.body ?? "");
  } catch {
    return refuse(400, ERROR.parse, "O corpo não é JSON.");
  }
  if (!isObject(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    return refuse(400, ERROR.invalidRequest, "O corpo precisa ser um pedido JSON-RPC 2.0.");
  }
  const { id, method } = message;
  log.mcpMethod = logMethod(method);
  // Notificação: nada a fazer, porque não há sessão nem pedido a cancelar.
  if (id === undefined) return { status: 202, body: null, log };
  if (!isRequestId(id)) {
    return refuse(400, ERROR.invalidRequest, "O id precisa ser um texto ou um inteiro.");
  }
  try {
    const params = message.params ?? {};
    if (!isObject(params)) {
      throw new McpError(400, ERROR.invalidParams, "params precisa ser um objeto.");
    }
    const modern = isModernRequest(method, params, request);
    const result = await resultOf(method, params, modern, deps, log);
    return { status: 200, body: { jsonrpc: "2.0", id, result }, log };
  } catch (err) {
    if (!(err instanceof McpError)) throw err;
    return {
      status: err.httpStatus,
      body: errorBody(err.code, err.message, id, err.data),
      ...(err.retryAfter !== undefined ? { retryAfter: err.retryAfter } : {}),
      log,
    };
  }
}
