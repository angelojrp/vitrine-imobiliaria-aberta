import {
  claimPhotoSites,
  copySitePhotos,
  type PhotoClaim,
  type PhotoCopyDependencies,
  type PhotoTurnResult,
} from "../photos/copy.js";
import { type ClaimPool, createClaimPool } from "./pool.js";

/**
 * Fila da cópia das fotos no worker (ADR-011, item 4): separada da fila do feed, com até 4
 * sites ao mesmo tempo. A fila é a própria `offer_photos`: o pool reivindica os sites
 * aprovados com fotos vencidas, e cada um é atendido por um turno (src/photos/copy.ts).
 *
 * No encerramento, os downloads em andamento são abandonados: nada foi gravado ainda, e as
 * fotos continuam na fila sem contar tentativa.
 */

/** Sites copiados ao mesmo tempo por worker. */
export const PHOTO_SITES_PER_WORKER = 4;

const HALT_MESSAGES: Readonly<Record<NonNullable<PhotoTurnResult["halted"]>, string>> = {
  limit: "cópia das fotos parada: o limite de PHOTOS_MAX_BYTES foi atingido",
  disk: "cópia das fotos parada: menos de 2 GB livres no disco",
  storage: "cópia das fotos parada: não deu para gravar em MEDIA_DIR",
};

export interface PhotoQueueOptions {
  deps: Omit<PhotoCopyDependencies, "signal">;
  /** Chamado ao fim de cada turno (testes). */
  onTurn?: (claim: PhotoClaim, result: PhotoTurnResult) => void;
}

export type PhotoQueue = ClaimPool;

export function createPhotoQueue(options: PhotoQueueOptions): PhotoQueue {
  const { log } = options.deps;
  const shutdown = new AbortController();
  const deps: PhotoCopyDependencies = { ...options.deps, signal: shutdown.signal };
  const now = deps.now ?? (() => new Date());
  let halted: PhotoTurnResult["halted"] = null;

  const pool = createClaimPool<PhotoClaim>({
    concurrency: PHOTO_SITES_PER_WORKER,
    claim: (free) => claimPhotoSites(deps.db, free, now()),
    serve: async (claim) => {
      try {
        const result = await copySitePhotos(deps, claim);
        // Só na mudança, para não repetir o aviso a cada ciclo.
        if (result.halted && result.halted !== halted) log.warn({}, HALT_MESSAGES[result.halted]);
        if (result.halted === null && halted !== null) log.info({}, "cópia das fotos retomada");
        halted = result.halted;
        options.onTurn?.(claim, result);
        // Um turno que não andou espera o ciclo, para não repetir a reivindicação à toa.
        return result.halted === null && result.copied + result.failed + result.discarded > 0;
      } catch (err) {
        log.error({ err, siteId: claim.siteId }, "falha inesperada na cópia das fotos");
        return false;
      }
    },
    onClaimError: (err) => log.error({ err }, "falha ao reivindicar sites com fotos a copiar"),
  });
  return {
    ...pool,
    stop: async () => {
      shutdown.abort();
      await pool.stop();
    },
  };
}
