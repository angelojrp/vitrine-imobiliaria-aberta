import { type Logger, pino } from "pino";
import type { LogLevel } from "./config.js";

/**
 * O erro de consulta do Drizzle leva os parâmetros na mensagem ("params: ...") e no
 * campo params: hash de senha, segredo cifrado, hash de token. O log guarda a consulta
 * (com os marcadores $1, $2...) e o erro do banco, nunca os valores.
 */
const QUERY_PARAMS = /\nparams: [\s\S]*?(?=; caused by: |\n\s+at |$)/g;
const OMITTED = "[omitido]";

type SerializedError = Record<string, unknown> & { cause?: unknown };

function scrub(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  const out: SerializedError = { ...(value as SerializedError) };
  for (const field of ["message", "stack"] as const) {
    const text = out[field];
    if (typeof text === "string") out[field] = text.replace(QUERY_PARAMS, `\nparams: ${OMITTED}`);
  }
  if ("params" in out) out.params = OMITTED;
  if (out.cause !== undefined) out.cause = scrub(out.cause);
  return out;
}

export interface SerializedLogError {
  type: string;
  message: string;
  stack: string;
  [key: string]: unknown;
}

function isQueryError(err: unknown): err is Error & { query: unknown; params: unknown } {
  return err instanceof Error && "query" in err && "params" in err;
}

/** Serializador de `err` do web, do worker e do cli: o padrão do pino, sem os parâmetros. */
export function serializeError(err: Error): SerializedLogError {
  const out = scrub(pino.stdSerializers.err(err)) as SerializedLogError;
  if (isQueryError(err)) {
    // O pino junta a mensagem da causa à do erro; refeita aqui, com a causa à parte
    // (o código SQLSTATE do banco continua no log).
    const cause = err.cause instanceof Error ? serializeError(err.cause) : null;
    out.message = `Failed query: ${String(err.query)}\nparams: ${OMITTED}${cause ? `: ${cause.message}` : ""}`;
    if (cause) out.cause = cause;
  }
  return out;
}

export const LOG_SERIALIZERS = { err: serializeError };

/** Logger JSON no stdout para o worker e o cli (o web usa o logger do Fastify). */
export function createLogger(name: string, level: LogLevel = "info"): Logger {
  return pino({ name, level, serializers: LOG_SERIALIZERS });
}
