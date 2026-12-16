import { sql } from "drizzle-orm";
import type { MockAgent } from "undici";
import type { Db } from "../../src/db/client.js";
import type { CopiedPhoto } from "../../src/photos/gallery.js";

/** Fotos fictícias dos testes: JPEGs mínimos, gerados na hora, com as dimensões pedidas. */

/** JPEG só com o cabeçalho e o quadro: o bastante para a conferência da vitrine. */
export function jpeg(width: number, height: number, padding = 0): Buffer {
  const frame = Buffer.from([0xff, 0xc0, 0, 11, 8, 0, 0, 0, 0, 1, 1, 0x11, 0]);
  frame.writeUInt16BE(height, 5);
  frame.writeUInt16BE(width, 7);
  const jfif = Buffer.from([0xff, 0xe0, 0, 4, 0, 0]);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    jfif,
    frame,
    Buffer.alloc(padding),
    Buffer.from([0xff, 0xd9]),
  ]);
}

export interface PhotoReply {
  status?: number;
  body?: Buffer | string;
  headers?: Record<string, string>;
  /** Falha de rede em vez de resposta. */
  error?: Error;
}

export interface PhotoRequest {
  path: string;
  headers: Record<string, string>;
}

/** Endereço de uma versão: /fotos/<nome>-<largura>.jpg. */
const VERSION = /^\/fotos\/(.+)-(\d+)\.jpg$/;

/**
 * Responde todo pedido de foto do site com um JPEG da largura do endereço e a altura de uma
 * foto 3:2, ou com o que `reply` devolver. Guarda os pedidos, na ordem.
 */
export function mockPhotos(
  agent: MockAgent,
  origin: string,
  reply: (path: string) => PhotoReply | undefined | Promise<PhotoReply | undefined> = () =>
    undefined,
): PhotoRequest[] {
  const requests: PhotoRequest[] = [];
  agent
    .get(origin)
    .intercept({ path: (path) => path.startsWith("/fotos/"), method: "GET" })
    .reply(async (opts) => {
      requests.push({ path: opts.path, headers: opts.headers as Record<string, string> });
      const custom = await reply(opts.path);
      if (custom?.error) throw custom.error;
      const width = Number(VERSION.exec(opts.path)?.[2] ?? 0);
      return {
        statusCode: custom?.status ?? 200,
        data: custom?.body ?? jpeg(width, heightOf(width)),
        responseOptions: { headers: { "content-type": "image/jpeg", ...custom?.headers } },
      };
    })
    .persist();
  return requests;
}

const heightOf = (width: number) => Math.round((width * 2) / 3);

/** Foto do feed com as versões reduzidas da Imobiliária Aberta. */
export function feedPhoto(
  origin: string,
  name: string,
  position: number,
  widths: readonly number[] = [160, 480, 800, 1200, 1600],
): Record<string, unknown> {
  return {
    url: `${origin}/fotos/${name}.jpg`,
    position,
    width: 2048,
    height: 1365,
    variants: widths.map((width) => ({
      url: `${origin}/fotos/${name}-${width}.jpg`,
      width,
      height: heightOf(width),
    })),
  };
}

/** As versões que o worker guardaria: três larguras na principal e duas nas demais. */
const COPIED_FILES = [480, 800, 1200].map((width) => ({
  width,
  height: heightOf(width),
  bytes: 1,
}));

/** Uma foto copiada, como as consultas das páginas a entregam. */
export function copiedPhoto(position: number): CopiedPhoto {
  return {
    id: `0f9e8d7c-6b5a-4f3e-8d1c-${String(position).padStart(12, "0")}`,
    position,
    files: position === 1 ? COPIED_FILES : COPIED_FILES.slice(0, 2),
  };
}

/** Dá as fotos por copiadas, sem baixar: para os testes que só precisam da oferta no ar. */
export async function markPhotosCopied(db: Db): Promise<void> {
  await db.execute(sql`
    update offer_photos set status = 'copied', copied_at = now(), files = case
      when position = 1 then ${JSON.stringify(copiedPhoto(1).files)}::jsonb
      else ${JSON.stringify(copiedPhoto(2).files)}::jsonb end
    where offer_id is not null`);
  await db.execute(
    "update offers set photos_ready_at = now(), photos_settled = true where status = 'active' and photos_ready_at is null",
  );
}
