import { createHash } from "node:crypto";

/**
 * O que copiar de cada oferta (ADR-011, itens 1, 2 e 6): quais fotos e, de cada uma, quais
 * versões reduzidas. Sai só do payload gravado; nenhum endereço é guardado fora dele.
 */

/** Maior largura copiada. A original nunca é baixada. */
export const MAX_PHOTO_WIDTH = 1600;

/** Larguras da foto principal (cartão, destaque da galeria e og:image) e das demais. */
const MAIN_WIDTHS: readonly number[] = [480, 800, 1200];
const OTHER_WIDTHS: readonly number[] = [480, 800];

export interface PhotoVersion {
  url: string;
  width: number;
  height: number;
}

export interface PlannedPhoto {
  /** SHA-256 do endereço da foto no feed: a identidade dela. */
  sourceHash: string;
  /** Lugar na galeria, a partir de 1, contando as fotos sem versão reduzida. */
  position: number;
  /** Versões a copiar, da menor para a maior. */
  versions: PhotoVersion[];
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

/** Versões reduzidas que servem, da menor para a maior, uma por largura. */
function usableVersions(photo: { url: string; variants?: unknown }): PhotoVersion[] {
  if (!Array.isArray(photo.variants)) return [];
  const byWidth = new Map<number, PhotoVersion>();
  for (const raw of photo.variants) {
    const { url, width, height } = (raw ?? {}) as Partial<PhotoVersion>;
    if (typeof url !== "string" || url === photo.url) continue;
    if (!isCount(width) || !isCount(height) || width > MAX_PHOTO_WIDTH) continue;
    if (!byWidth.has(width)) byWidth.set(width, { url, width, height });
  }
  return [...byWidth.values()].sort((a, b) => a.width - b.width);
}

/** Para cada largura pedida, a menor versão com pelo menos ela; sem nenhuma, a maior. */
function chooseVersions(usable: PhotoVersion[], widths: readonly number[]): PhotoVersion[] {
  const chosen = widths.map((width) => usable.find((v) => v.width >= width) ?? usable.at(-1));
  return [...new Set(chosen)].filter((version) => version !== undefined);
}

/**
 * Fotos a copiar de uma oferta, na ordem da galeria, até `max`. A principal é a primeira com
 * versão reduzida; a foto sem versão reduzida e o endereço repetido ficam de fora.
 */
export function planPhotos(photos: unknown, max: number): PlannedPhoto[] {
  if (!Array.isArray(photos)) return [];
  const gallery = photos
    .filter(
      (photo): photo is { url: string; position?: unknown; variants?: unknown } =>
        typeof (photo as { url?: unknown } | null)?.url === "string",
    )
    .map((photo, index) => ({
      photo,
      order: isCount(photo.position) ? photo.position : index + 1,
    }))
    .sort((a, b) => a.order - b.order);

  const planned = new Map<string, PlannedPhoto>();
  for (const [index, { photo }] of gallery.entries()) {
    if (planned.size >= max) break;
    const usable = usableVersions(photo);
    const sourceHash = createHash("sha256").update(photo.url).digest("hex");
    if (usable.length === 0 || planned.has(sourceHash)) continue;
    planned.set(sourceHash, {
      sourceHash,
      position: index + 1,
      versions: chooseVersions(usable, planned.size === 0 ? MAIN_WIDTHS : OTHER_WIDTHS),
    });
  }
  return [...planned.values()];
}
