import { type Logger, pino } from "pino";
import type { LogLevel } from "./config.js";

/** Logger JSON no stdout para o worker e o cli (o web usa o logger do Fastify). */
export function createLogger(name: string, level: LogLevel = "info"): Logger {
  return pino({ name, level });
}
