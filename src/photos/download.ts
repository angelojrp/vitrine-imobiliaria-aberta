import type { PhotoFile } from "../db/schema.js";
import { type SafeFetch, SafeFetchError } from "../net/safe-fetch.js";
import { parseRetryAfter } from "../queue/schedule.js";
import { jpegSize } from "./jpeg.js";
import type { PhotoVersion } from "./plan.js";

/**
 * Download de uma versão reduzida pelo cliente seguro (ADR-011, item 4), com a conferência
 * do arquivo: tamanho, tipo (pelo cabeçalho e pelos bytes) e dimensões. A instalação pode
 * entregar a original no endereço da versão, e as dimensões a recusam. O pedido não leva a
 * chave do feed nem outro cabeçalho que identifique a vitrine.
 */

/** Limites de cada download. */
export const PHOTO_TIMEOUT_MS = 30_000;
export const PHOTO_MAX_BYTES = 2 * 1024 * 1024;

/** Diferença aceita na altura: o arredondamento muda de um software para outro. */
const HEIGHT_TOLERANCE = 1;

/**
 * Por que a foto não foi copiada: o código gravado em `last_error`. Os `http_` trazem o
 * status. Nunca o endereço.
 */
export type PhotoFailureCode =
  | SafeFetchError["code"]
  | `http_${number}`
  | "content_type"
  | "not_jpeg"
  | "dimensions"
  | "no_variant";

export interface PhotoFailure {
  code: PhotoFailureCode;
  /** `site`: o site todo espera. `photo`: só esta foto. */
  scope: "site" | "photo";
  retryAfterMs: number | null;
}

export interface DownloadedVersion extends PhotoFile {
  content: Buffer;
}

export type Download = { failure: PhotoFailure } | { failure: null; version: DownloadedVersion };

function failed(
  code: PhotoFailureCode,
  scope: PhotoFailure["scope"] = "photo",
  retryAfterMs: number | null = null,
): { failure: PhotoFailure } {
  return { failure: { code, scope, retryAfterMs } };
}

/** Falhas do cliente seguro que dizem que o site está fora do ar. */
const SITE_ERRORS: readonly SafeFetchError["code"][] = ["network", "timeout"];

export async function downloadVersion(
  safeFetch: SafeFetch,
  version: PhotoVersion,
  now: () => Date,
): Promise<Download> {
  let response: Awaited<ReturnType<SafeFetch>>;
  try {
    response = await safeFetch({
      url: version.url,
      method: "GET",
      headers: { accept: "image/jpeg" },
      timeoutMs: PHOTO_TIMEOUT_MS,
      maxBytes: PHOTO_MAX_BYTES,
    });
  } catch (err) {
    if (!(err instanceof SafeFetchError)) throw err;
    return failed(err.code, SITE_ERRORS.includes(err.code) ? "site" : "photo");
  }
  const { status, headers, body } = response;
  if (status === 429 || status >= 500) {
    return failed(`http_${status}`, "site", parseRetryAfter(headers.get("retry-after"), now()));
  }
  if (status !== 200) return failed(`http_${status}`);
  const type = headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "image/jpeg") return failed("content_type");
  const size = jpegSize(body);
  if (!size) return failed("not_jpeg");
  if (size.width !== version.width || Math.abs(size.height - version.height) > HEIGHT_TOLERANCE) {
    return failed("dimensions");
  }
  return { failure: null, version: { ...size, bytes: body.length, content: body } };
}
