import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import type { Offer } from "./convert.ts";
import { PHOTO_FILE } from "./photos.ts";

/**
 * O feed v2 por HTTP: a leitura completa paginada, que é tudo o que a vitrine pede a um
 * adaptador. `401` é só para a chave errada, porque ele **encerra** a conexão na vitrine;
 * qualquer problema do adaptador é `503`, que mantém as ofertas no ar.
 */

export const FEED_PATH = "/feed/v2/offers";

export interface ServerOptions {
  feedKey: string;
  advertiser: object;
  photosDir: string;
  /** Ofertas em ordem de id; null sem uma carga recente. */
  offers: () => readonly Offer[] | null;
  now?: () => Date;
}

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const sha256 = (text: string) => createHash("sha256").update(text).digest();

function sendJson(response: ServerResponse, status: number, body: unknown, headers = {}): void {
  response
    .writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...headers,
    })
    .end(JSON.stringify(body));
}

/**
 * O cursor é o id da última oferta entregue. Assim, uma carga nova no meio da leitura não
 * repete nem pula a oferta que existe nas duas.
 */
const encodeCursor = (id: string) => Buffer.from(id).toString("base64url");

function decodeCursor(raw: string): string | null {
  const id = Buffer.from(raw, "base64url").toString("utf8");
  return UUID.test(id) ? id : null;
}

export function createFeedServer(options: ServerOptions): Server {
  const expected = sha256(options.feedKey);
  const now = options.now ?? (() => new Date());

  const feed = (url: URL, authorization: string | undefined, response: ServerResponse) => {
    const key = /^Bearer +(\S+)$/i.exec(authorization ?? "")?.[1];
    if (key === undefined || !timingSafeEqual(sha256(key), expected)) {
      return sendJson(response, 401, { error: "unauthorized" }, { "www-authenticate": "Bearer" });
    }
    const rawLimit = url.searchParams.get("limit") ?? String(DEFAULT_LIMIT);
    const limit = /^\d{1,3}$/.test(rawLimit) ? Number(rawLimit) : 0;
    if (limit < 1 || limit > MAX_LIMIT)
      return sendJson(response, 400, { error: "invalid_request" });
    const rawCursor = url.searchParams.get("cursor");
    const after = rawCursor === null ? "" : decodeCursor(rawCursor);
    if (after === null) return sendJson(response, 400, { error: "invalid_cursor" });

    const offers = options.offers();
    if (!offers) return sendJson(response, 503, { error: "unavailable" }, { "retry-after": "300" });
    const first = offers.findIndex((offer) => offer.id > after);
    const page = first === -1 ? [] : offers.slice(first, first + limit);
    const last = page.at(-1);
    const more = last !== undefined && first + page.length < offers.length;
    return sendJson(response, 200, {
      version: "2.1",
      generatedAt: now().toISOString(),
      installationVersion: null,
      advertiser: options.advertiser,
      offers: page,
      nextCursor: more ? encodeCursor(last.id) : null,
    });
  };

  const photo = async (name: string, response: ServerResponse) => {
    const file = path.join(options.photosDir, name);
    const info = PHOTO_FILE.test(name) ? await stat(file).catch(() => null) : null;
    if (!info?.isFile()) return sendJson(response, 404, { error: "not_found" });
    response.writeHead(200, {
      "content-type": "image/jpeg",
      "content-length": info.size,
      "x-content-type-options": "nosniff",
    });
    createReadStream(file)
      .on("error", () => response.destroy())
      .pipe(response);
  };

  return createServer((request, response) => {
    // "//" e outros caminhos que não formam um endereço: um erro aqui derrubaria o processo.
    const base = "http://adaptador.invalid";
    const target = request.url ?? "/";
    if (!URL.canParse(target, base)) return sendJson(response, 400, { error: "invalid_request" });
    const url = new URL(target, base);
    if (request.method !== "GET") {
      return sendJson(response, 405, { error: "method_not_allowed" }, { allow: "GET" });
    }
    if (url.pathname === FEED_PATH) return feed(url, request.headers.authorization, response);
    if (url.pathname.startsWith("/photos/")) {
      return void photo(url.pathname.slice("/photos/".length), response);
    }
    // No ar, mesmo sem catálogo: reiniciar o contêiner não conserta o arquivo do CRM.
    if (url.pathname === "/healthz") {
      return sendJson(response, 200, { status: "ok", catalog: options.offers() !== null });
    }
    return sendJson(response, 404, { error: "not_found" });
  });
}
