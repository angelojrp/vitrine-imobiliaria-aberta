import type { FastifyInstance, FastifyReply } from "fastify";
import { PHOTO_FILE_NAME, type PhotoStorage, PhotoStorageError } from "../../photos/storage.js";
import { STATIC_CSP } from "../../security/headers.js";
import { PHOTO_URL_PREFIX } from "../../views/photos.js";

export interface PhotoRouteOptions {
  storage: PhotoStorage;
}

/** O nome nunca se repete (uuid e largura): o navegador pode guardar a foto para sempre. */
const PHOTO_CACHE = "public, max-age=31536000, immutable";

function notFound(reply: FastifyReply): FastifyReply {
  return reply
    .code(404)
    .header("Cache-Control", "no-store")
    .type("text/plain; charset=utf-8")
    .send("Foto não encontrada.");
}

/**
 * GET /fotos/<uuid>-<largura>.jpg (ADR-011, item 8): a cópia guardada pelo worker. O nome é
 * conferido antes de tocar no disco e a rota não consulta o banco: a foto retirada tem o
 * arquivo apagado. O `web` só lê a pasta.
 */
export async function photoRoutes(app: FastifyInstance, options: PhotoRouteOptions) {
  app.get<{ Params: { file: string } }>(`${PHOTO_URL_PREFIX}:file`, async (request, reply) => {
    const { file } = request.params;
    if (!PHOTO_FILE_NAME.test(file)) return notFound(reply);
    let photo: Awaited<ReturnType<PhotoStorage["open"]>>;
    try {
      photo = await options.storage.open(file);
    } catch (err) {
      if (!(err instanceof PhotoStorageError)) throw err;
      request.log.warn({ err }, "foto recusada pelo armazenamento");
      return notFound(reply);
    }
    if (!photo) return notFound(reply);
    return reply
      .header("Content-Security-Policy", STATIC_CSP)
      .header("Cache-Control", PHOTO_CACHE)
      .header("Content-Length", photo.size)
      .type("image/jpeg")
      .send(photo.stream);
  });
}
