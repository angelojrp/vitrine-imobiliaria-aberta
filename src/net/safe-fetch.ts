import type { LookupAddress } from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { Agent, type Dispatcher, request } from "undici";
import { isBlockedAddress, stripBrackets } from "./addresses.js";
import { acceptsSiteScheme } from "./site-url.js";

/**
 * Cliente HTTP seguro (ADR-001, item 6; ADR-008, item 9): o único caminho para falar
 * com um site de terceiros (metadados da instalação, troca do código, revogação e
 * leitura do feed).
 *
 * - Só `https:` (no modo local, também `http:` de um host local: site-url.ts), sem
 *   credenciais na URL e sem seguir redirecionamentos.
 * - O `lookup` do Agent resolve o nome, recusa endereços bloqueados e entrega ao
 *   socket só os endereços conferidos: validar e conectar no mesmo passo evita a
 *   troca de DNS entre a conferência e a conexão. IP literal na URL é conferido antes
 *   da requisição (o Node não chama o lookup para IP).
 * - Os adaptadores do operador têm um cliente à parte (`onlyOrigins`), que só fala com as
 *   origens de ADAPTER_ORIGINS. O cliente dos sites nunca ganha essa exceção.
 * - Prazo total, de conexão e de resposta; o corpo é lido em fluxo e a leitura para
 *   ao passar do limite.
 */

export type SafeFetchErrorCode =
  | "invalid_url"
  | "not_https"
  | "blocked_address"
  | "not_listed"
  | "redirect"
  | "timeout"
  | "too_large"
  | "network";

const MESSAGES: Record<SafeFetchErrorCode, string> = {
  invalid_url: "endereço inválido",
  not_https: "só https é aceito",
  blocked_address: "endereço privado ou reservado recusado",
  not_listed: "origem fora da lista de adaptadores",
  redirect: "redirecionamento recusado",
  timeout: "prazo vencido",
  too_large: "resposta acima do limite",
  network: "falha de rede",
};

/** Erro do cliente seguro. A mensagem nunca traz a URL, cabeçalhos ou corpo. */
export class SafeFetchError extends Error {
  constructor(readonly code: SafeFetchErrorCode) {
    super(MESSAGES[code]);
    this.name = "SafeFetchError";
  }
}

export interface SafeFetchLimits {
  /** Prazo total da requisição, em milissegundos. */
  timeoutMs: number;
  /** Tamanho máximo do corpo da resposta, em bytes. */
  maxBytes: number;
}

export interface SafeRequest extends SafeFetchLimits {
  url: string | URL;
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
}

export interface SafeResponse {
  status: number;
  headers: Headers;
  body: Buffer;
}

export type SafeFetch = (request: SafeRequest) => Promise<SafeResponse>;

/** Resolve um nome em endereços IP (padrão: dns.lookup com all: true). */
export type Resolver = (hostname: string) => Promise<LookupAddress[]>;

export interface SafeFetchOptions {
  /**
   * Modo local (FEED_ALLOW_PRIVATE): libera endereços privados e `http:` de hosts locais.
   * Só desenvolvimento, testes e avaliação (ADR-010).
   */
  allowPrivate?: boolean;
  /**
   * Só estas origens, e nenhuma outra: os adaptadores do operador (ADAPTER_ORIGINS, ADR-017,
   * item 3). Nelas, aceita `http:` e endereço privado. Sem isto, valem as regras dos sites.
   */
  onlyOrigins?: readonly string[];
  /** Dispatcher do undici; por padrão, um Agent com o lookup conferido. Testes passam um MockAgent. */
  dispatcher?: Dispatcher;
  /** Resolução de nomes; testes passam uma resolução fixa. */
  resolve?: Resolver;
  /** Prazo de conexão (padrão 5 s). */
  connectTimeoutMs?: number;
}

const BLOCKED_CODE = "ERR_SAFE_FETCH_BLOCKED";

const defaultResolve: Resolver = (hostname) => dnsLookup(hostname, { all: true, verbatim: true });

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void;

/**
 * `lookup` compatível com o do `net.connect`: resolve, recusa se algum endereço for
 * bloqueado e devolve só os endereços conferidos.
 */
export function safeLookup(resolve: Resolver, allowPrivate: boolean) {
  return (
    hostname: string,
    options: { all?: boolean | undefined; family?: number | string | undefined },
    callback: LookupCallback,
  ): void => {
    resolve(hostname).then(
      (resolved) => {
        const family = options.family === 6 || options.family === "IPv6" ? 6 : undefined;
        const wanted =
          options.family === 4 || options.family === "IPv4"
            ? resolved.filter((a) => a.family === 4)
            : family
              ? resolved.filter((a) => a.family === 6)
              : resolved;
        if (wanted.length === 0) {
          const err: NodeJS.ErrnoException = new Error("nome sem endereço");
          err.code = "ENOTFOUND";
          callback(err, "");
          return;
        }
        if (!allowPrivate && wanted.some((a) => isBlockedAddress(a.address))) {
          const err: NodeJS.ErrnoException = new Error(MESSAGES.blocked_address);
          err.code = BLOCKED_CODE;
          callback(err, "");
          return;
        }
        if (options.all) callback(null, wanted);
        else
          callback(null, (wanted[0] as LookupAddress).address, (wanted[0] as LookupAddress).family);
      },
      (err: NodeJS.ErrnoException) => callback(err, ""),
    );
  };
}

/** Procura um código de erro na cadeia de causas (o undici embrulha o erro do socket). */
function findCode(err: unknown, depth = 0): string | undefined {
  if (!err || typeof err !== "object" || depth > 5) return undefined;
  const { code, cause, errors } = err as { code?: unknown; cause?: unknown; errors?: unknown };
  if (code === BLOCKED_CODE) return BLOCKED_CODE;
  if (Array.isArray(errors)) {
    for (const inner of errors)
      if (findCode(inner, depth + 1) === BLOCKED_CODE) return BLOCKED_CODE;
  }
  const nested = findCode(cause, depth + 1);
  if (nested === BLOCKED_CODE) return nested;
  return typeof code === "string" ? code : nested;
}

const TIMEOUT_CODES = new Set([
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "ETIMEDOUT",
]);

function toSafeError(err: unknown, signal: AbortSignal): SafeFetchError {
  if (err instanceof SafeFetchError) return err;
  const code = findCode(err);
  if (code === BLOCKED_CODE) return new SafeFetchError("blocked_address");
  if (signal.aborted || (code && TIMEOUT_CODES.has(code))) return new SafeFetchError("timeout");
  return new SafeFetchError("network");
}

function parseTarget(raw: string | URL, localMode: boolean): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SafeFetchError("invalid_url");
  }
  if (!acceptsSiteScheme(url, localMode)) throw new SafeFetchError("not_https");
  if (url.username || url.password || !url.hostname) throw new SafeFetchError("invalid_url");
  return url;
}

/** Endereço numa das origens listadas. A lista é do operador: o esquema e o IP são os dela. */
function parseListedTarget(raw: string | URL, origins: ReadonlySet<string>): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SafeFetchError("invalid_url");
  }
  if (url.username || url.password) throw new SafeFetchError("invalid_url");
  if (!origins.has(url.origin)) throw new SafeFetchError("not_listed");
  return url;
}

function toHeaders(raw: Record<string, string | string[] | undefined>): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
  }
  return headers;
}

async function readLimited(
  body: Dispatcher.ResponseData["body"],
  maxBytes: number,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of body) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buffer.length;
    if (total > maxBytes) {
      body.destroy();
      throw new SafeFetchError("too_large");
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

/** Cria o cliente seguro. Um só por processo: o Agent mantém as conexões. */
export function createSafeFetch(options: SafeFetchOptions = {}): SafeFetch {
  const onlyOrigins = options.onlyOrigins ? new Set(options.onlyOrigins) : null;
  const allowPrivate = onlyOrigins !== null || (options.allowPrivate ?? false);
  const connectTimeout = options.connectTimeoutMs ?? 5000;
  const dispatcher =
    options.dispatcher ??
    new Agent({
      connect: {
        lookup: safeLookup(options.resolve ?? defaultResolve, allowPrivate),
        timeout: connectTimeout,
      },
      connectTimeout,
    });

  return async (req) => {
    const url = onlyOrigins
      ? parseListedTarget(req.url, onlyOrigins)
      : parseTarget(req.url, allowPrivate);
    const host = stripBrackets(url.hostname);
    if (isIP(host) !== 0 && !allowPrivate && isBlockedAddress(host)) {
      throw new SafeFetchError("blocked_address");
    }

    const signal = AbortSignal.timeout(req.timeoutMs);
    try {
      const response = await request(url, {
        dispatcher,
        method: req.method ?? "GET",
        headers: req.headers ?? {},
        body: req.body ?? null,
        signal,
        headersTimeout: req.timeoutMs,
        bodyTimeout: req.timeoutMs,
      });
      if (response.statusCode >= 300 && response.statusCode < 400) {
        response.body.destroy();
        throw new SafeFetchError("redirect");
      }
      const declared = Number(response.headers["content-length"]);
      if (Number.isFinite(declared) && declared > req.maxBytes) {
        response.body.destroy();
        throw new SafeFetchError("too_large");
      }
      const body = await readLimited(response.body, req.maxBytes);
      return { status: response.statusCode, headers: toHeaders(response.headers), body };
    } catch (err) {
      throw toSafeError(err, signal);
    }
  };
}

/** Status sem corpo, que o construtor de Response recusa com corpo. */
const NULL_BODY_STATUS = new Set([101, 204, 205, 304]);

/**
 * Adapta o cliente seguro à assinatura do `fetch` (customFetch do openid-client): a
 * biblioteca nunca usa o `fetch` global (ADR-008, item 10).
 */
export function toFetchFunction(safeFetch: SafeFetch, limits: SafeFetchLimits) {
  return async (
    url: string,
    init: { method?: string; headers?: Record<string, string>; body?: unknown },
  ): Promise<Response> => {
    const method = (init.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "POST") throw new SafeFetchError("network");
    const body =
      init.body === undefined || init.body === null
        ? undefined
        : init.body instanceof URLSearchParams
          ? init.body.toString()
          : typeof init.body === "string"
            ? init.body
            : undefined;
    if (init.body !== undefined && init.body !== null && body === undefined) {
      throw new SafeFetchError("network");
    }
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(init.headers ?? {})) headers[name] = value;
    const result = await safeFetch({
      url,
      method,
      headers,
      ...(body === undefined ? {} : { body }),
      ...limits,
    });
    return new Response(NULL_BODY_STATUS.has(result.status) ? null : new Uint8Array(result.body), {
      status: result.status,
      headers: result.headers,
    });
  };
}
