import { and, asc, eq, inArray, isNotNull, isNull, lte, notInArray, or, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  type ConnectionKind,
  offerPhotos,
  offers,
  type PhotoFile,
  siteConnections,
} from "../db/schema.js";
import type { SafeFetch } from "../net/safe-fetch.js";
import type { Tx } from "../offers/store.js";
import { BACKOFF_MAX_MS, backoffDelay } from "../queue/schedule.js";
import { offersVisible, VISIBLE_STATUSES } from "../sites/states.js";
import {
  type DownloadedVersion,
  downloadVersion,
  PHOTO_TIMEOUT_MS,
  type PhotoFailure,
} from "./download.js";
import { type PlannedPhoto, planPhotos } from "./plan.js";
import type { PhotoSpace, SpaceProblem } from "./space.js";
import { refreshPhotosReady } from "./state.js";
import { type PhotoStorage, PhotoStorageError, photoFileName } from "./storage.js";

/**
 * Cópia das fotos de um site (ADR-011, item 4): o worker reivindica o site por uma concessão
 * própria, separada da do feed, e copia as fotos vencidas num **turno** de até 5 minutos,
 * com 2 downloads ao mesmo tempo. Só conexões `approved`.
 *
 * - Depois de cada download, uma transação confere, com o site travado, se a conexão
 *   continua `approved`, se a oferta está ativa e se a foto ainda é dela. Se não, os
 *   arquivos são apagados em seguida: uma retirada no meio do download não deixa foto.
 * - Falha da foto (404, tipo, dimensões...): só ela espera, 1, 5 e 15 minutos. Falha do site
 *   (rede, prazo, 429, 5xx): todas esperam, e o turno acaba. As duas contam uma tentativa da
 *   foto; na quarta, ela desiste por ora, até uma passada completa terminar bem.
 * - Encerramento do worker e falta de espaço param o turno sem contar tentativa.
 *
 * O log e o banco guardam o id da oferta, a posição e o motivo, nunca o endereço da foto.
 */

/** Downloads simultâneos por site: a instalação pode gerar a versão no primeiro pedido. */
export const DOWNLOADS_PER_SITE = 2;

/** Duração de um turno: depois dela, o site cede a vez aos outros. */
export const MAX_TURN_MS = 5 * 60_000;

/** Esperas depois da primeira, da segunda e da terceira falha de uma foto. */
export const PHOTO_WAITS_MS: readonly number[] = [60_000, 5 * 60_000, 15 * 60_000];

/** Falhas até desistir da foto por ora. */
export const MAX_PHOTO_ATTEMPTS = PHOTO_WAITS_MS.length + 1;

/** Espera da foto cuja subpasta não aceitou a gravação. */
export const WRITE_WAIT_MS = 15 * 60_000;

/** Cobre uma foto inteira (até 3 versões em sequência) e a gravação dela. */
const LEASE_MS = 3 * PHOTO_TIMEOUT_MS + 60_000;

/** Fotos buscadas no banco de cada vez. */
const DUE_BATCH = 20;

export interface PhotoCopyDependencies {
  db: Db;
  safeFetch: SafeFetch;
  /** Cliente dos adaptadores (ADAPTER_ORIGINS), para as fotos que eles servem (ADR-017). */
  adapterFetch?: SafeFetch;
  storage: PhotoStorage;
  space: PhotoSpace;
  log: {
    info: (obj: object, msg: string) => void;
    warn: (obj: object, msg: string) => void;
    error: (obj: object, msg: string) => void;
  };
  now?: () => Date;
  /** Abortado no encerramento do worker. */
  signal?: AbortSignal;
}

/** Um site reivindicado: só este turno copia as fotos dele até `leaseUntil`. */
export interface PhotoClaim {
  siteId: string;
  leaseUntil: Date;
}

export interface PhotoTurnResult {
  copied: number;
  failed: number;
  /** Baixadas, mas a oferta, a foto ou a conexão mudou no meio. */
  discarded: number;
  /** Por que o turno parou sem ser por falta de fotos: falta de espaço ou erro de gravação. */
  halted: SpaceProblem | "storage" | null;
}

/** Foto com algo a baixar agora: a pendente, ou a copiada com uma versão por baixar. */
function dueCondition(now: Date) {
  return and(
    isNotNull(offerPhotos.offerId),
    or(
      and(
        eq(offerPhotos.status, "pending"),
        or(isNull(offerPhotos.nextAttemptAt), lte(offerPhotos.nextAttemptAt, now)),
      ),
      and(eq(offerPhotos.status, "copied"), lte(offerPhotos.nextAttemptAt, now)),
    ),
  );
}

/**
 * Reivindica até `limit` sites com fotos a copiar, primeiro o atendido há mais tempo.
 * `SKIP LOCKED` deixa dois workers reivindicarem ao mesmo tempo sem pegar o mesmo site.
 */
export async function claimPhotoSites(db: Db, limit: number, now: Date): Promise<PhotoClaim[]> {
  if (limit <= 0) return [];
  return db.transaction(async (tx) => {
    const due = await tx
      .select({ id: siteConnections.id })
      .from(siteConnections)
      .where(
        and(
          inArray(siteConnections.status, [...VISIBLE_STATUSES]),
          or(isNull(siteConnections.photosLeaseUntil), lte(siteConnections.photosLeaseUntil, now)),
          or(isNull(siteConnections.photosRetryAt), lte(siteConnections.photosRetryAt, now)),
          sql`exists (select 1 from ${offerPhotos} where ${offerPhotos.siteId} = ${siteConnections.id} and ${dueCondition(now)})`,
        ),
      )
      .orderBy(sql`${siteConnections.photosLeaseUntil} asc nulls first`, asc(siteConnections.id))
      .limit(limit)
      .for("no key update", { skipLocked: true });
    if (due.length === 0) return [];
    const leaseUntil = new Date(now.getTime() + LEASE_MS);
    const ids = due.map((site) => site.id);
    await tx
      .update(siteConnections)
      .set({ photosLeaseUntil: leaseUntil })
      .where(inArray(siteConnections.id, ids));
    return ids.map((siteId) => ({ siteId, leaseUntil }));
  });
}

interface DuePhoto {
  id: string;
  /** Id interno da oferta. */
  offerId: string;
  /** Id da oferta no feed, para o aviso. */
  feedOfferId: string;
  sourceHash: string;
  position: number;
  files: PhotoFile[];
  photos: unknown;
  kind: ConnectionKind;
  feedEndpoint: string;
}

/** O que copiar de uma foto, segundo o payload; undefined se ela não tem mais o que copiar. */
function plannedPhoto(photos: unknown, sourceHash: string): PlannedPhoto | undefined {
  return planPhotos(photos, Number.POSITIVE_INFINITY).find(
    (planned) => planned.sourceHash === sourceHash,
  );
}

/** Erros ao gravar que podem ser só da subpasta da foto, e não do disco todo. */
function isFolderError(err: unknown): boolean {
  if (err instanceof PhotoStorageError) return true;
  const { code } = (err ?? {}) as NodeJS.ErrnoException;
  return ["EACCES", "EPERM", "EISDIR", "ENOTDIR"].includes(code ?? "");
}

class PhotoTurn {
  readonly result: PhotoTurnResult = { copied: 0, failed: 0, discarded: 0, halted: null };
  private readonly now: () => Date;
  private readonly endsAt: number;
  private leaseUntil: Date;
  private queue: DuePhoto[] = [];
  /** Já entregues: cada foto é tentada uma vez por turno. */
  private readonly taken = new Set<string>();
  private stopped = false;
  /** O site já falhou neste turno: a outra foto em andamento não dobra a espera de novo. */
  private siteFailed = false;
  /** Gravações que falharam em seguida. */
  private writeFailures = 0;
  private taking: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly deps: PhotoCopyDependencies,
    private readonly siteId: string,
    leaseUntil: Date,
  ) {
    this.now = deps.now ?? (() => new Date());
    this.leaseUntil = leaseUntil;
    this.endsAt = this.now().getTime() + MAX_TURN_MS;
  }

  async run(): Promise<PhotoTurnResult> {
    const lanes = Array.from({ length: DOWNLOADS_PER_SITE }, () => this.lane());
    // Um erro inesperado para o turno, mas só depois de a outra foto terminar.
    const ended = await Promise.allSettled(lanes);
    await this.release();
    const broken = ended.find((lane) => lane.status === "rejected");
    if (broken) throw broken.reason;
    return this.result;
  }

  private async lane(): Promise<void> {
    try {
      for (;;) {
        const photo = await this.take();
        if (!photo) return;
        await this.copy(photo);
      }
    } finally {
      // Sem mais fotos, parada ou erro: a outra termina a dela e também para.
      this.stopped = true;
    }
  }

  /** Uma por vez: as duas usam a mesma concessão e a mesma lista. */
  private take(): Promise<DuePhoto | null> {
    const next = this.taking.then(() => this.takeNext());
    this.taking = next.catch(() => {});
    return next;
  }

  private async takeNext(): Promise<DuePhoto | null> {
    const { deps } = this;
    if (this.stopped || deps.signal?.aborted || this.now().getTime() >= this.endsAt) return null;
    const problem = await deps.space.check();
    if (problem) {
      this.result.halted = problem;
      return null;
    }
    if (!(await this.renew())) return null;
    if (this.queue.length === 0) this.queue = await this.loadDue();
    // A outra foto pode ter falhado durante as consultas acima.
    const photo = this.stopped ? undefined : this.queue.shift();
    if (!photo) return null;
    this.taken.add(photo.id);
    return photo;
  }

  /** Renova a concessão; false se outro worker a assumiu ou a conexão saiu de `approved`. */
  private async renew(): Promise<boolean> {
    const until = new Date(this.now().getTime() + LEASE_MS);
    const renewed = await this.deps.db
      .update(siteConnections)
      .set({ photosLeaseUntil: until })
      .where(
        and(
          eq(siteConnections.id, this.siteId),
          eq(siteConnections.photosLeaseUntil, this.leaseUntil),
          inArray(siteConnections.status, [...VISIBLE_STATUSES]),
        ),
      )
      .returning({ id: siteConnections.id });
    if (renewed.length === 0) return false;
    this.leaseUntil = until;
    return true;
  }

  /** Libera o site, se a concessão ainda for deste turno. */
  private async release(): Promise<void> {
    await this.deps.db
      .update(siteConnections)
      .set({ photosLeaseUntil: this.now() })
      .where(
        and(
          eq(siteConnections.id, this.siteId),
          eq(siteConnections.photosLeaseUntil, this.leaseUntil),
        ),
      );
  }

  /** Oferta por oferta, primeiro as que ainda não apareceram, para saírem logo. */
  private async loadDue(): Promise<DuePhoto[]> {
    return this.deps.db
      .select({
        id: offerPhotos.id,
        offerId: offers.id,
        feedOfferId: offers.offerId,
        sourceHash: offerPhotos.sourceHash,
        position: offerPhotos.position,
        files: offerPhotos.files,
        photos: sql<unknown>`${offers.payload}->'photos'`,
        kind: siteConnections.kind,
        feedEndpoint: siteConnections.feedEndpoint,
      })
      .from(offerPhotos)
      .innerJoin(offers, eq(offers.id, offerPhotos.offerId))
      .innerJoin(siteConnections, eq(siteConnections.id, offerPhotos.siteId))
      .where(
        and(
          eq(offerPhotos.siteId, this.siteId),
          eq(offers.status, "active"),
          dueCondition(this.now()),
          this.taken.size > 0 ? notInArray(offerPhotos.id, [...this.taken]) : undefined,
        ),
      )
      .orderBy(
        sql`${offers.photosReadyAt} is not null`,
        asc(offers.firstSeenAt),
        asc(offers.id),
        asc(offerPhotos.position),
      )
      .limit(DUE_BATCH);
  }

  /**
   * O cliente dos adaptadores só para o endereço na origem do adaptador **deste** site; o
   * resto, inclusive a foto de um adaptador que está na internet, segue a regra dos sites.
   */
  private fetchFor(photo: DuePhoto, url: string): SafeFetch {
    const { safeFetch, adapterFetch } = this.deps;
    const ofAdapter =
      photo.kind === "adapter" && new URL(url).origin === new URL(photo.feedEndpoint).origin;
    return ofAdapter && adapterFetch ? adapterFetch : safeFetch;
  }

  /** Copia uma foto: todas as versões que faltam, ou nenhuma. */
  private async copy(photo: DuePhoto): Promise<void> {
    const planned = plannedPhoto(photo.photos, photo.sourceHash);
    if (!planned) {
      return this.fail(photo, { code: "no_variant", scope: "photo", retryAfterMs: null });
    }
    const copied = new Set(photo.files.map((file) => file.width));
    const versions: DownloadedVersion[] = [];
    for (const version of planned.versions) {
      if (copied.has(version.width)) continue;
      const download = await this.unlessAborted(
        downloadVersion(this.fetchFor(photo, version.url), version, this.now),
      );
      if (!download) return;
      if (download.failure) return this.fail(photo, download.failure);
      versions.push(download.version);
    }
    if (!(await this.write(photo, versions))) return;
    await this.record(photo, versions);
  }

  /**
   * Espera o download ou o encerramento do worker, o que vier antes: ele não precisa
   * terminar, porque nada foi gravado ainda e a foto continua na fila.
   */
  private async unlessAborted<T>(work: Promise<T>): Promise<T | null> {
    const { signal } = this.deps;
    if (!signal) return work;
    work.catch(() => {});
    let abort = () => {};
    const aborted = new Promise<null>((resolve) => {
      abort = () => resolve(null);
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    });
    try {
      return await Promise.race([work, aborted]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  /**
   * Grava os arquivos. Um erro do disco não é culpa da foto: nenhuma tentativa é contada, e o
   * turno para. Se o erro pode ser só da subpasta dela (o dono errado depois de uma
   * restauração, por exemplo), ela espera, para não travar as outras, e o turno só para na
   * segunda falha seguida.
   */
  private async write(photo: DuePhoto, versions: DownloadedVersion[]): Promise<boolean> {
    try {
      for (const { width, content } of versions) {
        await this.deps.storage.write(photoFileName(photo.id, width), content);
      }
      this.writeFailures = 0;
      return true;
    } catch (err) {
      this.writeFailures += 1;
      const ofFolder = isFolderError(err);
      if (!ofFolder || this.writeFailures > 1) {
        this.stopped = true;
        this.result.halted = "storage";
      }
      this.deps.log.error({ err, siteId: this.siteId }, "falha ao gravar a foto no disco");
      await this.remove(photo.id, versions).catch(() => {});
      if (ofFolder) await this.postpone(photo);
      return false;
    }
  }

  /** Adia a foto sem contar tentativa. */
  private async postpone(photo: DuePhoto): Promise<void> {
    const nextAttemptAt = new Date(this.now().getTime() + WRITE_WAIT_MS);
    await this.deps.db.transaction(async (tx) => {
      if (!(await this.lockPhoto(tx, photo))) return;
      await tx.update(offerPhotos).set({ nextAttemptAt }).where(eq(offerPhotos.id, photo.id));
    });
  }

  private async remove(id: string, versions: DownloadedVersion[]): Promise<void> {
    for (const { width } of versions) await this.deps.storage.delete(photoFileName(id, width));
  }

  /**
   * Trava o site e confere se a foto ainda serve: conexão `approved`, oferta ativa e foto
   * ligada a ela. A trava do site separa esta gravação de uma retirada.
   */
  private async lockPhoto(tx: Tx, photo: DuePhoto) {
    const [site] = await tx
      .select({
        status: siteConnections.status,
        photosFailures: siteConnections.photosFailures,
        photosRetryAt: siteConnections.photosRetryAt,
      })
      .from(siteConnections)
      .where(eq(siteConnections.id, this.siteId))
      .for("no key update");
    if (!site || !offersVisible(site.status)) return null;
    const [row] = await tx
      .select({
        status: offerPhotos.status,
        attempts: offerPhotos.attempts,
        files: offerPhotos.files,
        photos: sql<unknown>`${offers.payload}->'photos'`,
      })
      .from(offerPhotos)
      .innerJoin(offers, eq(offers.id, offerPhotos.offerId))
      .where(
        and(
          eq(offerPhotos.id, photo.id),
          eq(offerPhotos.offerId, photo.offerId),
          eq(offers.status, "active"),
        ),
      );
    return row ? { site, row } : null;
  }

  private async record(photo: DuePhoto, versions: DownloadedVersion[]): Promise<void> {
    const now = this.now();
    const stored = await this.deps.db.transaction(async (tx) => {
      const locked = await this.lockPhoto(tx, photo);
      if (!locked) return false;
      const { site, row } = locked;
      const added = versions.map(({ width, height, bytes }) => ({ width, height, bytes }));
      const widths = new Set(added.map((file) => file.width));
      const files = [...row.files.filter((file) => !widths.has(file.width)), ...added];
      // Durante o download, a foto pode ter virado a principal, ou a conferência do disco
      // (check.ts) pode ter dado uma versão por perdida: a que falta fica para o próximo turno.
      const planned = plannedPhoto(row.photos, photo.sourceHash)?.versions ?? [];
      const incomplete = planned.some(({ width }) => !files.some((f) => f.width === width));
      await tx
        .update(offerPhotos)
        .set({
          status: "copied",
          attempts: 0,
          nextAttemptAt: incomplete ? now : null,
          lastError: null,
          files: files.sort((a, b) => a.width - b.width),
          copiedAt: now,
        })
        .where(eq(offerPhotos.id, photo.id));
      if (site.photosFailures > 0 && !this.siteFailed) {
        await tx
          .update(siteConnections)
          .set({ photosFailures: 0, photosRetryAt: null })
          .where(eq(siteConnections.id, this.siteId));
      }
      await refreshPhotosReady(tx, [photo.offerId], now);
      return true;
    });
    if (!stored) {
      // A concessão ainda é deste turno, então ninguém gravou a mesma foto nesse meio tempo.
      await this.remove(photo.id, versions);
      this.result.discarded += 1;
      return;
    }
    this.result.copied += 1;
    this.deps.space.added(versions.reduce((sum, version) => sum + version.bytes, 0));
  }

  private async fail(photo: DuePhoto, failure: PhotoFailure): Promise<void> {
    const now = this.now();
    const ofSite = failure.scope === "site";
    // Antes da transação, para a outra foto em andamento não somar a mesma queda.
    const firstOfSite = ofSite && !this.siteFailed;
    if (ofSite) {
      this.siteFailed = true;
      this.stopped = true;
    }
    const attempts = await this.deps.db.transaction(async (tx) => {
      const locked = await this.lockPhoto(tx, photo);
      if (!locked) return null;
      const { site, row } = locked;
      let waitFrom = now.getTime();
      if (ofSite) {
        const failures = site.photosFailures + (firstOfSite ? 1 : 0);
        const wait = Math.max(backoffDelay(failures, BACKOFF_MAX_MS), failure.retryAfterMs ?? 0);
        waitFrom = Math.max(now.getTime() + wait, site.photosRetryAt?.getTime() ?? 0);
        await tx
          .update(siteConnections)
          .set({ photosFailures: failures, photosRetryAt: new Date(waitFrom) })
          .where(eq(siteConnections.id, this.siteId));
      }
      const count = row.attempts + 1;
      const wait = PHOTO_WAITS_MS[count - 1];
      await tx
        .update(offerPhotos)
        .set({
          // Uma foto já copiada, com uma versão por baixar, continua no ar.
          status: row.status === "pending" && wait === undefined ? "failed" : row.status,
          attempts: count,
          // Depois da espera do site, a foto ainda tem a dela: a tentativa seguinte começa
          // por outra.
          nextAttemptAt: wait === undefined ? null : new Date(waitFrom + wait),
          lastError: failure.code,
        })
        .where(eq(offerPhotos.id, photo.id));
      if (wait === undefined) await refreshPhotosReady(tx, [photo.offerId], now);
      return count;
    });
    if (attempts === null) {
      this.result.discarded += 1;
      return;
    }
    this.result.failed += 1;
    this.deps.log.warn(
      {
        siteId: this.siteId,
        offerId: photo.feedOfferId,
        position: photo.position,
        reason: failure.code,
        attempts,
        gaveUp: attempts >= MAX_PHOTO_ATTEMPTS,
      },
      "foto não copiada",
    );
  }
}

/** Faz um turno de cópia num site reivindicado. */
export async function copySitePhotos(
  deps: PhotoCopyDependencies,
  claim: PhotoClaim,
): Promise<PhotoTurnResult> {
  const result = await new PhotoTurn(deps, claim.siteId, claim.leaseUntil).run();
  if (result.copied + result.failed + result.discarded > 0) {
    deps.log.info({ siteId: claim.siteId, ...result }, "fotos copiadas");
  }
  return result;
}
