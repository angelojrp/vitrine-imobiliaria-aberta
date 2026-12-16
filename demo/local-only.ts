/**
 * Carregado com `node --import` em cada serviço da demonstração (#108). Os painéis abrem
 * sem senha, então a demonstração só responde a quem a abre por um endereço desta máquina:
 * um túnel ou um proxy que a publique recebe 403.
 */
import http, { type IncomingMessage, type ServerResponse } from "node:http";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** true quando o cabeçalho Host é desta máquina, em qualquer porta. */
export function isLocalHost(host: string | undefined): boolean {
  if (!host) return false;
  try {
    return LOCAL_HOSTS.has(new URL(`http://${host}`).hostname);
  } catch {
    return false;
  }
}

/** Trata o pedido antes da aplicação; true quando já respondeu. */
export type Handler = (request: IncomingMessage, response: ServerResponse) => boolean;

/** Recusa o pedido que não chega por um endereço desta máquina. */
const refusePublicHost: Handler = (request, response) => {
  if (isLocalHost(request.headers.host)) return false;
  response
    .writeHead(403, { "content-type": "text/plain; charset=utf-8" })
    .end("Esta demonstração só funciona em localhost, na máquina em que está rodando.\n");
  return true;
};

/** Na frente da aplicação, em ordem: a recusa é sempre a primeira. */
const handlers: Handler[] = [refusePublicHost];

/** Acrescenta um tratamento, que só vê pedidos já aceitos pela recusa. */
export function intercept(handle: Handler): void {
  handlers.push(handle);
}

// Vale para todo servidor HTTP deste processo.
const emit = http.Server.prototype.emit;
http.Server.prototype.emit = function (this: http.Server, ...args: unknown[]) {
  const [event, request, response] = args;
  if (
    event === "request" &&
    handlers.some((handle) => handle(request as IncomingMessage, response as ServerResponse))
  ) {
    return true;
  }
  return Reflect.apply(emit, this, args);
} as typeof emit;
