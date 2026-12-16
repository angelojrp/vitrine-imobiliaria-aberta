import { createHash } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";

/**
 * As fotos. A vitrine só copia versões reduzidas em JPEG, com as dimensões informadas no feed,
 * e o VRSync só traz a original, sem dimensões. Por isso o adaptador baixa cada foto uma vez,
 * gera as versões e as serve.
 */

/** Larguras que a vitrine usa (ADR-011): 1200 na foto principal, 480 e 800 em todas. */
const WIDTHS: readonly number[] = [480, 800, 1200];

/** Contra imagens que cabem no limite de bytes e não cabem na memória depois de abertas. */
const MAX_PIXELS = 50_000_000;

export interface StoredPhoto {
  width: number;
  height: number;
  variants: { width: number; height: number }[];
}

/** Nome da foto: do endereço dela no CRM, que muda quando a imagem muda (regra do VRSync). */
export function photoKey(url: string): string {
  return createHash("sha256").update(url).digest("hex").slice(0, 32);
}

export const PHOTO_FILE = /^([0-9a-f]{32})-(\d{1,4})\.jpg$/;

export const photoFile = (key: string, width: number) => `${key}-${width}.jpg`;

export async function storePhoto(dir: string, key: string, original: Buffer): Promise<StoredPhoto> {
  const open = () => sharp(original, { limitInputPixels: MAX_PIXELS });
  // As dimensões já com a orientação da câmera aplicada.
  const { width, height } = (await open().metadata()).autoOrient;
  const widths = WIDTHS.filter((target) => target <= width);
  // Menor que a menor versão: serve a foto inteira, regravada.
  if (widths.length === 0) widths.push(width);
  await mkdir(dir, { recursive: true });
  const variants: StoredPhoto["variants"] = [];
  for (const target of widths) {
    // Os metadados da foto, que podem ter o GPS, não passam para a versão.
    const { data, info } = await open()
      .autoOrient()
      .flatten({ background: "#ffffff" })
      .resize({ width: target })
      .jpeg({ quality: 80 })
      .toBuffer({ resolveWithObject: true });
    const file = path.join(dir, photoFile(key, target));
    await writeFile(`${file}.tmp`, data);
    await rename(`${file}.tmp`, file);
    variants.push({ width: info.width, height: info.height });
  }
  return { width, height, variants };
}

export async function deletePhoto(dir: string, key: string, photo: StoredPhoto): Promise<void> {
  for (const { width } of photo.variants) {
    await rm(path.join(dir, photoFile(key, width)), { force: true });
  }
}
