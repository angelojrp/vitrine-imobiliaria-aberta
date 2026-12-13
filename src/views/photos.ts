import type { CopiedPhoto } from "../photos/gallery.js";
import { photoFileName } from "../photos/storage.js";

/**
 * Fotos dos modelos de visão (API do tema 1.5, ADR-011, item 8): sempre as cópias, servidas
 * pela própria vitrine em /fotos/. O endereço no site do corretor não chega ao template.
 */

/** Caminho público das cópias (src/routes/public/photos.ts). */
export const PHOTO_URL_PREFIX = "/fotos/";

/** `url`, `width` e `height` são os da versão escolhida para esta largura. */
const DEFAULT_WIDTH = 800;

export interface PhotoVariantView {
  url: string;
  width: number;
  height: number;
}

export interface PhotoImageView {
  url: string;
  width: number;
  height: number;
  /** Versões guardadas, da menor para a maior. */
  variants: PhotoVariantView[];
  /** As mesmas versões, prontas para o atributo `srcset`. */
  srcset: string;
}

export interface CopiedPhotoView extends PhotoImageView {
  position: number;
}

/** Fotos a mostrar, na ordem da galeria; a foto sem versão guardada fica de fora. */
export function buildCopiedPhotos(photos: readonly CopiedPhoto[] | null): CopiedPhotoView[] {
  return (photos ?? []).flatMap(({ id, position, files }) => {
    const variants = [...files]
      .sort((a, b) => a.width - b.width)
      .map(({ width, height }) => ({
        url: `${PHOTO_URL_PREFIX}${photoFileName(id, width)}`,
        width,
        height,
      }));
    // A menor com pelo menos 800 px; sem nenhuma, a maior.
    const chosen = variants.find((v) => v.width >= DEFAULT_WIDTH) ?? variants.at(-1);
    if (!chosen) return [];
    return [
      {
        ...chosen,
        variants,
        srcset: variants.map((v) => `${v.url} ${v.width}w`).join(", "),
        position,
      },
    ];
  });
}
