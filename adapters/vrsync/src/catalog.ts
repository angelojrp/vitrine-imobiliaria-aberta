import { createHash } from "node:crypto";
import { mkdir, open, readFile, rename } from "node:fs/promises";
import path from "node:path";
import {
  type Converted,
  convert,
  type Draft,
  type Offer,
  type Photo,
  SKIP_LABELS,
} from "./convert.ts";
import { DownloadError, download } from "./download.ts";
import { deletePhoto, photoFile, photoKey, type StoredPhoto, storePhoto } from "./photos.ts";
import { parseVrsync } from "./vrsync.ts";

/**
 * O catálogo em memória e o que precisa sobreviver a um reinício (`state.json`): quando cada
 * oferta foi vista pela primeira vez, quando mudou e as fotos já prontas.
 *
 * Uma carga que falha não muda o catálogo: a vitrine trataria como retirada a oferta que não
 * viesse. Sem nenhuma carga boa há mais de `maxAgeMs`, o catálogo deixa de ser servido, e quem
 * decide o que fazer com as ofertas é a regra do site parado, na vitrine.
 */

export interface CatalogOptions {
  sourceUrl: string;
  siteUrl: string;
  listingUrlTemplate: string | null;
  /** Origem deste adaptador, como a vitrine o alcança: base do endereço das fotos. */
  adapterUrl: string;
  dataDir: string;
  maxPhotos: number;
  maxAgeMs: number;
  log: (message: string) => void;
  now?: () => Date;
  /** Trocado nos testes. */
  fetchSource?: () => Promise<Buffer>;
  fetchPhoto?: (url: string) => Promise<Buffer>;
}

interface State {
  offers: Record<string, { firstSeen: string; hash: string; updatedAt: string; lastSeen: string }>;
  photos: Record<string, StoredPhoto & { lastSeen: string }>;
  /** Fotos que não deram certo, com a espera até a próxima tentativa. */
  failures: Record<string, { attempts: number; nextAt: string }>;
}

const DAY_MS = 86_400_000;

/** A vitrine pode ainda não ter relido o feed: a foto que saiu fica mais alguns dias. */
const PHOTO_GRACE_MS = 7 * DAY_MS;

/** A oferta que some e volta logo depois mantém a data da publicação. */
const OFFER_MEMORY_MS = 30 * DAY_MS;

/** Teto das fotos novas por carga; as que faltam entram na próxima. */
const PHOTOS_BUDGET_MS = 15 * 60_000;
const PHOTO_CONCURRENCY = 4;

/** Espera da foto que falhou: 30 minutos, dobrando até um dia. */
const photoWait = (attempts: number) => Math.min(DAY_MS, 30 * 60_000 * 2 ** (attempts - 1));

const SOURCE_LIMITS = { maxBytes: 200 * 1024 * 1024, timeoutMs: 120_000, publicOnly: false };
const PHOTO_LIMITS = { maxBytes: 10 * 1024 * 1024, timeoutMs: 20_000, publicOnly: true };

/**
 * Espera até a próxima carga. Depois de uma falha, ela vem antes: em 5 minutos, ou em 1 se
 * ainda não há nada para servir.
 */
export function nextRefreshMs(loaded: boolean, serving: boolean, refreshMs: number): number {
  return loaded ? refreshMs : Math.min(refreshMs, (serving ? 5 : 1) * 60_000);
}

/** Motivo da falha sem o endereço, que pode ter uma chave do CRM. */
export function failureReason(err: unknown): string {
  if (err instanceof DownloadError) return err.message;
  const { code, name } = (err ?? {}) as { code?: unknown; name?: unknown };
  return typeof code === "string" ? code : typeof name === "string" ? name : "erro";
}

export class Catalog {
  private offers: Offer[] = [];
  private loadedAt: Date | null = null;
  private state: State | null = null;
  private loading: Promise<boolean> | null = null;
  private readonly options: CatalogOptions;
  private readonly now: () => Date;

  constructor(options: CatalogOptions) {
    this.options = options;
    this.now = options.now ?? (() => new Date());
  }

  get photosDir(): string {
    return path.join(this.options.dataDir, "photos");
  }

  /** As ofertas em ordem de id, ou null se não há uma carga recente. */
  current(): readonly Offer[] | null {
    if (!this.loadedAt) return null;
    return this.now().getTime() - this.loadedAt.getTime() <= this.options.maxAgeMs
      ? this.offers
      : null;
  }

  /** Carrega o arquivo. Nunca lança: uma falha vai para o log e mantém o catálogo. */
  refresh(): Promise<boolean> {
    this.loading ??= this.load()
      .then(
        () => true,
        (err: unknown) => {
          const reason = err instanceof Error && err.name === "VrsyncError" ? err.message : null;
          this.options.log(`carga sem sucesso, catálogo mantido: ${reason ?? failureReason(err)}`);
          return false;
        },
      )
      .finally(() => {
        this.loading = null;
      });
    return this.loading;
  }

  private async load(): Promise<void> {
    const { options } = this;
    const source = options.fetchSource ?? (() => download(options.sourceUrl, SOURCE_LIMITS));
    const document = parseVrsync(decodeXml(await source()));
    const converted = convert(document, { ...options, now: this.now() });
    this.logSkipped(converted);
    if (converted.publishDateUnreadable) {
      options.log("PublishDate ausente ou ilegível: vale a data desta carga");
    }
    // Um arquivo vazio é quase sempre um erro do CRM, e tiraria tudo do ar.
    if (converted.drafts.length === 0) throw new DownloadError("nenhuma oferta aproveitada");

    this.state ??= await this.readState();
    const { state } = this;
    const now = this.now();
    const images = new Set(converted.drafts.flatMap((draft) => draft.images));
    // Preço e retirada não esperam as fotos novas. Só a primeira carga de todas espera, para as
    // ofertas não estrearem sem foto.
    if (Object.keys(state.photos).length > 0) this.publish(state, converted, now);
    await this.preparePhotos(state, images, now);
    this.publish(state, converted, now);
    await this.forget(state, now);
    await this.writeState(state);
    options.log(`catálogo carregado: ${this.offers.length} ofertas`);
  }

  private publish(state: State, { drafts }: Converted, now: Date): void {
    this.offers = drafts
      .map((draft) => this.finish(state, draft, now))
      .sort((a, b) => (a.id < b.id ? -1 : 1));
    this.loadedAt = now;
  }

  private logSkipped({ skipped }: Converted): void {
    for (const [reason, group] of Map.groupBy(skipped, (item) => item.reason)) {
      const ids = group.slice(0, 10).map((item) => JSON.stringify(item.listingId));
      this.options.log(
        `${group.length} anúncios fora (${SKIP_LABELS[reason]}): ${ids.join(", ")}${group.length > 10 ? "..." : ""}`,
      );
    }
  }

  private async preparePhotos(state: State, urls: ReadonlySet<string>, now: Date): Promise<void> {
    const fetchPhoto = this.options.fetchPhoto ?? ((url: string) => download(url, PHOTO_LIMITS));
    const missing: string[] = [];
    for (const url of urls) {
      const known = state.photos[photoKey(url)];
      if (known) known.lastSeen = now.toISOString();
      else if (!(Date.parse(state.failures[photoKey(url)]?.nextAt ?? "") > now.getTime())) {
        missing.push(url);
      }
    }
    // As que nunca falharam primeiro: um servidor travado não impede as outras de entrar.
    const attempts = (url: string) => state.failures[photoKey(url)]?.attempts ?? 0;
    missing.sort((a, b) => attempts(a) - attempts(b));
    const keys = new Set([...urls].map(photoKey));
    for (const key of Object.keys(state.failures)) {
      if (!keys.has(key)) delete state.failures[key];
    }
    const deadline = Date.now() + PHOTOS_BUDGET_MS;
    const failures = new Map<string, number>();
    const lane = async () => {
      for (;;) {
        const url = Date.now() < deadline ? missing.shift() : undefined;
        if (url === undefined) return;
        const key = photoKey(url);
        try {
          const photo = await storePhoto(this.photosDir, key, await fetchPhoto(url));
          state.photos[key] = { ...photo, lastSeen: now.toISOString() };
          delete state.failures[key];
        } catch (err) {
          const reason = failureReason(err);
          const tries = attempts(url) + 1;
          const nextAt = new Date(now.getTime() + photoWait(tries)).toISOString();
          state.failures[key] = { attempts: tries, nextAt };
          failures.set(reason, (failures.get(reason) ?? 0) + 1);
        }
      }
    };
    await Promise.all(Array.from({ length: PHOTO_CONCURRENCY }, lane));
    for (const [reason, total] of failures) {
      this.options.log(
        `${total} fotos não aproveitadas (${reason}); nova tentativa depois de uma espera`,
      );
    }
    if (missing.length > 0) {
      this.options.log(`${missing.length} fotos ficam para a próxima carga`);
    }
  }

  private finish(state: State, draft: Draft, now: Date): Offer {
    const photos = draft.images.flatMap((url): Omit<Photo, "position">[] => {
      const key = photoKey(url);
      const photo = state.photos[key];
      if (!photo) return [];
      const at = (name: string) => `${this.options.adapterUrl}/photos/${name}`;
      return [
        {
          url: at(`${key}.jpg`),
          width: photo.width,
          height: photo.height,
          variants: photo.variants.map(({ width, height }) => ({
            url: at(photoFile(key, width)),
            width,
            height,
          })),
        },
      ];
    });
    const gallery = photos.map((photo, index) => ({ ...photo, position: index + 1 }));
    const { availabilityCheckedAt: _daily, ...content } = draft.offer;
    const hash = createHash("sha256")
      .update(JSON.stringify([content, gallery]))
      .digest("hex");
    const seen = state.offers[draft.offer.id];
    const firstSeen = seen?.firstSeen ?? now.toISOString();
    const updatedAt = seen?.hash === hash ? seen.updatedAt : now.toISOString();
    state.offers[draft.offer.id] = { firstSeen, hash, updatedAt, lastSeen: now.toISOString() };
    return {
      ...draft.offer,
      photos: gallery,
      publishedAt: draft.listDate ?? firstSeen,
      updatedAt: draft.lastUpdateDate ?? updatedAt,
    };
  }

  /** Esquece o que saiu do arquivo há tempo, com os arquivos das fotos. */
  private async forget(state: State, now: Date): Promise<void> {
    for (const [key, photo] of Object.entries(state.photos)) {
      if (now.getTime() - Date.parse(photo.lastSeen) <= PHOTO_GRACE_MS) continue;
      await deletePhoto(this.photosDir, key, photo);
      delete state.photos[key];
    }
    for (const [id, offer] of Object.entries(state.offers)) {
      if (now.getTime() - Date.parse(offer.lastSeen) > OFFER_MEMORY_MS) delete state.offers[id];
    }
  }

  private get stateFile(): string {
    return path.join(this.options.dataDir, "state.json");
  }

  /**
   * Sem o arquivo, ou com ele estragado, começa do zero: as datas recomeçam e as fotos são
   * baixadas de novo, o que é melhor do que parar. O estragado fica ao lado, para conferência.
   */
  private async readState(): Promise<State> {
    const empty = (): State => ({ offers: {}, photos: {}, failures: {} });
    let text: string;
    try {
      text = await readFile(this.stateFile, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return empty();
      throw err;
    }
    try {
      const { offers, photos, failures } = JSON.parse(text) as Partial<State>;
      if (offers && photos) return { offers, photos, failures: failures ?? {} };
    } catch {
      // Tratado abaixo, como a forma errada.
    }
    this.options.log("state.json estragado: guardado como state.json.bad, e o estado recomeça");
    await rename(this.stateFile, `${this.stateFile}.bad`);
    return empty();
  }

  private async writeState(state: State): Promise<void> {
    await mkdir(this.options.dataDir, { recursive: true });
    const file = await open(`${this.stateFile}.tmp`, "w");
    try {
      await file.writeFile(JSON.stringify(state));
      // Antes da troca do nome, para uma queda de energia não deixar o arquivo vazio.
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(`${this.stateFile}.tmp`, this.stateFile);
  }
}

/** UTF-8 ou a codificação declarada no começo do XML (muitos CRMs usam ISO-8859-1). */
export function decodeXml(body: Buffer): string {
  const declared = /^\s*<\?xml[^>]*\bencoding=["']([\w.-]+)["']/i.exec(
    body.subarray(0, 200).toString("latin1").replace(/^ï»¿/, ""),
  )?.[1];
  let decoder: InstanceType<typeof TextDecoder>;
  try {
    decoder = new TextDecoder(declared ?? "utf-8", { fatal: true });
  } catch {
    throw new DownloadError("codificação do XML desconhecida");
  }
  try {
    return decoder.decode(body);
  } catch {
    throw new DownloadError("o texto não está na codificação declarada no XML");
  }
}
