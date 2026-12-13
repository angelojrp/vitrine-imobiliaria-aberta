import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { asc, eq, sql } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  accounts,
  auditLog,
  offerPhotos,
  offers,
  siteConnections,
  workerState,
} from "../src/db/schema.js";
import { readSite } from "../src/feed/read.js";
import { runHousekeeping } from "../src/housekeeping/index.js";
import { SafeFetchError } from "../src/net/safe-fetch.js";
import { visibleOffers } from "../src/offers/visibility.js";
import {
  checkStoredPhotos,
  lastPhotoCheck,
  ORPHAN_GRACE_MS,
  PHOTO_CHECK_INTERVAL_MS,
  PHOTO_CHECK_RETRY_MS,
  photoCheckTask,
} from "../src/photos/check.js";
import { deleteReleasedPhotos, RELEASED_BATCH } from "../src/photos/cleanup.js";
import {
  claimPhotoSites,
  copySitePhotos,
  MAX_PHOTO_ATTEMPTS,
  type PhotoCopyDependencies,
  WRITE_WAIT_MS,
} from "../src/photos/copy.js";
import { PHOTO_MAX_BYTES } from "../src/photos/download.js";
import { photoSpaceStatus, sitePhotoSummary } from "../src/photos/report.js";
import { createPhotoSpace, MIN_FREE_BYTES, storedPhotoBytes } from "../src/photos/space.js";
import { queueStoredOffers, syncOfferPhotos } from "../src/photos/state.js";
import { createDiskStorage, type PhotoStorage, photoFileName } from "../src/photos/storage.js";
import { createPhotoQueue } from "../src/queue/photo-queue.js";
import { changeStatus, deleteSite, requestReadNow } from "../src/sites/moderation.js";
import { resetTestDatabase } from "./helpers/db.js";
import { type FixtureOffer, feedFixture, feedPage, mockFeed } from "./helpers/feed.js";
import { activeAccount } from "./helpers/panel-app.js";
import { feedPhoto, jpeg, mockPhotos, type PhotoReply } from "./helpers/photos.js";
import {
  connectSite,
  type SitesTestContext,
  sitesApp,
  type TestSite,
} from "./helpers/sites-app.js";

const MINUTE = 60_000;
const CLI = { kind: "cli" } as const;

let databaseUrl: string;
let ctx: SitesTestContext;
let dir: string;
let storage: PhotoStorage;
let logs: { level: string; data: Record<string, unknown>; msg: string }[];

beforeAll(async () => {
  databaseUrl = await resetTestDatabase();
});

beforeEach(async () => {
  ctx = await sitesApp(databaseUrl);
  dir = await mkdtemp(path.join(tmpdir(), "vitrine-fotos-"));
  storage = createDiskStorage(dir);
  logs = [];
  const { db } = ctx.database;
  await db.delete(auditLog);
  await db.delete(accounts);
  await db.delete(siteConnections);
  await db.delete(offerPhotos);
});

afterEach(async () => {
  await ctx.close();
  await rm(dir, { recursive: true, force: true });
});

const push = (level: string) => (data: object, msg: string) => {
  logs.push({ level, data: data as Record<string, unknown>, msg });
};
const log = { info: push("info"), warn: push("warn"), error: push("error") };

function deps(overrides: Partial<PhotoCopyDependencies> = {}): PhotoCopyDependencies {
  return {
    db: ctx.database.db,
    safeFetch: ctx.safeFetch,
    storage,
    space: { check: async () => null, added: () => {} },
    log,
    now: ctx.clock.now,
    ...overrides,
  };
}

/** Um ciclo da fila: reivindica e espera os turnos terminarem. */
async function copyAll(overrides: Partial<PhotoCopyDependencies> = {}) {
  const queue = createPhotoQueue({ deps: deps(overrides) });
  await queue.fill();
  await queue.idle();
}

/** Uma oferta do feed fictício com estas fotos (nomes), na ordem. */
function offerWith(site: TestSite, names: string[], index = 0): FixtureOffer {
  const offer = feedFixture(site.origin).offers[index] as FixtureOffer;
  return { ...offer, photos: names.map((name, i) => feedPhoto(site.origin, name, i + 1)) };
}

async function read(site: TestSite, list: FixtureOffer[], maxPhotosPerOffer = 20) {
  mockFeed(ctx.agent, site.origin, { body: feedPage(site.origin, list, null) });
  const result = await readSite(
    {
      db: ctx.database.db,
      keyring: ctx.keyring,
      safeFetch: ctx.safeFetch,
      limits: { timeoutMs: 5000, maxResponseBytes: 5 * 1024 * 1024, maxOfferBytes: 256 * 1024 },
      readIntervalMs: 30 * MINUTE,
      maxPhotosPerOffer,
      log: { info: () => {}, warn: () => {} } as never,
      now: ctx.clock.now,
    },
    site.id,
  );
  expect(result.ok).toBe(true);
}

const approvedSite = () => connectSite(ctx, { approval: "auto" });

const act = (site: TestSite, action: Parameters<typeof changeStatus>[3]) =>
  changeStatus(ctx.database.db, CLI, site.id, action, undefined, ctx.clock.now());

async function visible(): Promise<string[]> {
  const rows = await visibleOffers(ctx.database.db, undefined, { now: ctx.clock.now() });
  return rows.map((row) => row.offerId);
}

/** As fotos do banco, na ordem da galeria. */
const photoRows = () =>
  ctx.database.db
    .select()
    .from(offerPhotos)
    .orderBy(asc(offerPhotos.position), asc(offerPhotos.id));

async function files(): Promise<string[]> {
  const names: string[] = [];
  for await (const { name } of storage.list()) names.push(name);
  return names.sort();
}

async function siteRow(site: TestSite) {
  const [row] = await ctx.database.db
    .select()
    .from(siteConnections)
    .where(eq(siteConnections.id, site.id));
  return row as NonNullable<typeof row>;
}

/** Uma resposta que só sai quando o teste deixa, e o aviso de que o pedido chegou. */
function gate() {
  let open = () => {};
  let arrive = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  const arrived = new Promise<void>((resolve) => {
    arrive = resolve;
  });
  return {
    open,
    arrived,
    reply: async () => {
      arrive();
      await opened;
      return undefined;
    },
  };
}

describe("estreia", () => {
  it("a oferta só aparece depois de todas as fotos, e o pedido não leva a chave do feed", async () => {
    const site = await approvedSite();
    const requests = mockPhotos(ctx.agent, site.origin);
    const offer = offerWith(site, ["a", "b"]);
    await read(site, [offer]);
    expect(await visible()).toEqual([]);
    expect((await photoRows()).map((r) => r.status)).toEqual(["pending", "pending"]);

    await copyAll();
    expect(await visible()).toEqual([offer.id]);
    const rows = await photoRows();
    expect(rows.map((r) => [r.status, r.files.map((f) => f.width), r.attempts])).toEqual([
      ["copied", [480, 800, 1200], 0],
      ["copied", [480, 800], 0],
    ]);
    expect(await files()).toEqual(
      rows.flatMap((r) => r.files.map((f) => `${r.id}-${f.width}.jpg`)).sort(),
    );
    expect(await storedPhotoBytes(ctx.database.db)).toBe(5 * jpeg(480, 320).length);

    expect(requests.map((r) => r.path).sort()).toEqual(
      ["a-1200", "a-480", "a-800", "b-480", "b-800"].map((name) => `/fotos/${name}.jpg`),
    );
    for (const { headers } of requests) {
      const names = Object.keys(headers).map((name) => name.toLowerCase());
      expect(names).not.toContain("authorization");
      expect(JSON.stringify(headers)).not.toContain(site.key);
    }
    // O site fica livre para o próximo turno.
    expect((await siteRow(site)).photosLeaseUntil).toEqual(ctx.clock.now());
  });

  it("sem foto com versão reduzida, aparece na gravação", async () => {
    const site = await approvedSite();
    const [sale, rent] = feedFixture(site.origin).offers as [FixtureOffer, FixtureOffer];
    const old = { ...sale, photos: [{ ...feedPhoto(site.origin, "a", 1), variants: undefined }] };
    await read(site, [old, { ...rent, photos: [] }]);
    expect((await visible()).sort()).toEqual([sale.id, rent.id].sort());
    expect(await photoRows()).toEqual([]);
  });

  it("um site pendente ou suspenso não é copiado; ao aprovar, a cópia começa", async () => {
    const site = await connectSite(ctx);
    const requests = mockPhotos(ctx.agent, site.origin);
    const offer = offerWith(site, ["a"]);
    await read(site, [offer]);
    await copyAll();
    await act(site, "approve");
    await act(site, "suspend");
    await copyAll();
    expect(requests).toEqual([]);

    await act(site, "reactivate");
    await copyAll();
    expect(await visible()).toEqual([offer.id]);
  });

  it("as ofertas gravadas antes desta versão entram na fila a partir do payload", async () => {
    const site = await approvedSite();
    mockPhotos(ctx.agent, site.origin);
    const withPhotos = offerWith(site, ["a"]);
    const without = { ...offerWith(site, [], 1) };
    await read(site, [withPhotos, without]);
    // Como a versão anterior deixou: sem fotos registradas e sem nada pronto.
    const { db } = ctx.database;
    await db.delete(offerPhotos);
    await db.update(offers).set({ photosReadyAt: null, photosSettled: false });
    expect(await visible()).toEqual([]);

    expect(await queueStoredOffers(db, 20, ctx.clock.now())).toBe(2);
    expect(await visible()).toEqual([without.id]);
    await copyAll();
    expect((await visible()).sort()).toEqual([withPhotos.id, without.id].sort());
    expect(await queueStoredOffers(db, 20, ctx.clock.now())).toBe(0);
  });
});

describe("oferta já publicada", () => {
  async function published(names: string[]) {
    const site = await approvedSite();
    const requests = mockPhotos(ctx.agent, site.origin);
    await read(site, [offerWith(site, names)]);
    await copyAll();
    expect(await visible()).toHaveLength(1);
    requests.length = 0;
    ctx.clock.advance(MINUTE);
    return { site, requests };
  }

  it("mudar o preço não esconde a oferta nem baixa nada de novo", async () => {
    const { site, requests } = await published(["a", "b"]);
    const before = await photoRows();
    await read(site, [{ ...offerWith(site, ["a", "b"]), priceCents: 1 }]);
    expect(await visible()).toHaveLength(1);
    await copyAll();
    expect(requests).toEqual([]);
    expect(await photoRows()).toEqual(before);
  });

  it("ganhar foto não a esconde; perder foto a solta na hora e apaga o arquivo depois", async () => {
    const { site, requests } = await published(["a"]);
    await read(site, [offerWith(site, ["a", "b"])]);
    expect(await visible()).toHaveLength(1);
    await copyAll();
    expect(requests.map((r) => r.path).sort()).toEqual(["/fotos/b-480.jpg", "/fotos/b-800.jpg"]);

    ctx.clock.advance(MINUTE);
    await read(site, [offerWith(site, ["a"])]);
    expect(await visible()).toHaveLength(1);
    expect((await photoRows()).filter((r) => r.offerId === null)).toHaveLength(1);
    expect(await files()).toHaveLength(5);
    expect(await deleteReleasedPhotos(ctx.database.db, storage, log)).toBe(1);
    expect(await files()).toHaveLength(3);
    expect(await photoRows()).toHaveLength(1);
  });

  it("uma oferta sem foto que ganha a primeira continua no ar", async () => {
    const site = await approvedSite();
    await read(site, [offerWith(site, [])]);
    expect(await visible()).toHaveLength(1);
    await read(site, [offerWith(site, ["a"])]);
    expect(await visible()).toHaveLength(1);
  });

  it("trocar todas as fotos a esconde até a primeira nova ser copiada", async () => {
    const site = await approvedSite();
    let broken = "";
    mockPhotos(ctx.agent, site.origin, (url) =>
      broken && url.includes(broken) ? { status: 404 } : undefined,
    );
    await read(site, [offerWith(site, ["a", "b"])]);
    await copyAll();
    broken = "/c-";
    await read(site, [offerWith(site, ["c", "d"])]);
    expect(await visible()).toEqual([]);
    await copyAll();
    // A "c" ainda espera uma nova tentativa: a "d" basta, porque não é mais a estreia.
    expect((await photoRows()).filter((r) => r.offerId).map((r) => r.status)).toEqual([
      "pending",
      "copied",
    ]);
    expect(await visible()).toHaveLength(1);
  });

  it("a foto que vira principal continua no ar enquanto a versão de 1200 é baixada", async () => {
    const { site, requests } = await published(["a", "b"]);
    const [, second] = await photoRows();
    await read(site, [offerWith(site, ["b", "a"])]);
    const promoted = (await photoRows()).find((r) => r.id === second?.id);
    expect(promoted).toMatchObject({ position: 1, status: "copied" });
    expect(await visible()).toHaveLength(1);
    await copyAll();
    expect(requests.map((r) => r.path)).toEqual(["/fotos/b-1200.jpg"]);
    const done = (await photoRows()).find((r) => r.id === second?.id);
    expect(done?.files.map((f) => f.width)).toEqual([480, 800, 1200]);
    expect(done?.nextAttemptAt).toBeNull();
  });

  it("um marcador que volta ao feed espera as fotos, como na estreia", async () => {
    const { site } = await published(["a"]);
    await read(site, []);
    expect((await photoRows()).every((r) => r.offerId === null)).toBe(true);
    await read(site, [offerWith(site, ["a"])]);
    expect(await visible()).toEqual([]);
    await copyAll();
    expect(await visible()).toHaveLength(1);
  });

  it("um PHOTOS_MAX_PER_OFFER menor solta o excesso, mesmo sem a oferta mudar", async () => {
    const { site } = await published(["a", "b", "c"]);
    await read(site, [offerWith(site, ["a", "b", "c"])], 1);
    expect((await photoRows()).filter((r) => r.offerId).map((r) => r.position)).toEqual([1]);
    expect(await visible()).toHaveLength(1);
  });
});

describe("falhas", () => {
  const original = (width: number) => jpeg(width * 2, width);

  it.each<[string, PhotoReply | Error, string]>([
    ["404", { status: 404 }, "http_404"],
    ["redirecionamento", { status: 302, headers: { location: "/x" } }, "redirect"],
    ["cabeçalho de outro tipo", { headers: { "content-type": "text/html" } }, "content_type"],
    ["conteúdo que não é JPEG", { body: "<!doctype html>" }, "not_jpeg"],
    ["a original no lugar da versão", { body: original(480) }, "dimensions"],
    ["acima de 2 MB", { body: jpeg(480, 320, PHOTO_MAX_BYTES) }, "too_large"],
    ["endereço privado", new SafeFetchError("blocked_address"), "blocked_address"],
  ])("da foto, %s: só ela espera, e as outras seguem", async (_name, reply, code) => {
    const site = await approvedSite();
    const bad = (url: string) => url.includes("/a-");
    mockPhotos(ctx.agent, site.origin, (url) =>
      bad(url) && !(reply instanceof Error) ? reply : undefined,
    );
    const safeFetch: PhotoCopyDependencies["safeFetch"] = async (request) => {
      if (reply instanceof Error && bad(String(request.url))) throw reply;
      return ctx.safeFetch(request);
    };
    await read(site, [offerWith(site, ["a", "b"])]);
    await copyAll({ safeFetch });
    const [a, b] = await photoRows();
    expect(a).toMatchObject({ status: "pending", attempts: 1, lastError: code, files: [] });
    expect(a?.nextAttemptAt).toEqual(new Date(ctx.clock.now().getTime() + MINUTE));
    expect(b?.status).toBe("copied");
    expect((await siteRow(site)).photosRetryAt).toBeNull();
    // A estreia espera o desfecho da "a".
    expect(await visible()).toEqual([]);
    expect(await files()).toHaveLength(2);
  });

  it("espera 1, 5 e 15 minutos, desiste na quarta e publica com as outras", async () => {
    const site = await approvedSite();
    const requests = mockPhotos(ctx.agent, site.origin, (url) =>
      url.includes("/a-") ? { status: 404 } : undefined,
    );
    const offer = offerWith(site, ["a", "b"]);
    await read(site, [offer]);
    await copyAll();
    for (const minutes of [1, 5, 15]) {
      expect(await visible()).toEqual([]);
      const before = requests.length;
      ctx.clock.advance(minutes * MINUTE - 1);
      await copyAll();
      expect(requests).toHaveLength(before);
      ctx.clock.advance(1);
      await copyAll();
      expect(requests).toHaveLength(before + 1);
    }
    const [a] = await photoRows();
    expect(a).toMatchObject({
      status: "failed",
      attempts: MAX_PHOTO_ATTEMPTS,
      nextAttemptAt: null,
    });
    expect(await visible()).toEqual([offer.id]);

    // O aviso tem a oferta, a posição e o motivo, nunca o endereço.
    const warnings = logs.filter((entry) => entry.msg === "foto não copiada");
    expect(warnings.at(-1)?.data).toEqual({
      siteId: site.id,
      offerId: offer.id,
      position: 1,
      reason: "http_404",
      attempts: 4,
      gaveUp: true,
    });
    expect(JSON.stringify(logs)).not.toContain("/fotos/");
  });

  it("se todas desistem, a oferta espera; a passada com sucesso as devolve à fila", async () => {
    const site = await approvedSite();
    let broken = true;
    mockPhotos(ctx.agent, site.origin, (url) =>
      broken || url.includes("/b-") ? { status: 404 } : undefined,
    );
    const offer = offerWith(site, ["a", "b"]);
    await read(site, [offer]);
    for (const minutes of [0, 1, 5, 15]) {
      ctx.clock.advance(minutes * MINUTE);
      await copyAll();
    }
    expect((await photoRows()).map((r) => r.status)).toEqual(["failed", "failed"]);
    expect(await visible()).toEqual([]);

    broken = false;
    ctx.clock.advance(MINUTE);
    await read(site, [offer]);
    expect((await photoRows()).map((r) => [r.status, r.attempts, r.lastError])).toEqual([
      ["pending", 0, "http_404"],
      ["pending", 0, "http_404"],
    ]);
    await copyAll();
    expect((await photoRows()).map((r) => r.lastError)).toEqual([null, "http_404"]);
    // Uma copiada basta: a espera da estreia já acabou.
    expect(await visible()).toEqual([offer.id]);
  });

  it.each<[string, PhotoReply, string]>([
    ["rede", { error: new Error("ECONNRESET") }, "network"],
    ["503", { status: 503 }, "http_503"],
  ])(
    "do site (%s): todas esperam, dobrando, e a seguinte começa por outra foto",
    async (_n, reply, code) => {
      const site = await approvedSite();
      let down = true;
      const requests = mockPhotos(ctx.agent, site.origin, async () => {
        if (!down) return undefined;
        // Só responde com as duas em andamento, para a queda pegar as duas.
        while (requests.length % 2 === 1) await new Promise((resolve) => setTimeout(resolve, 1));
        return reply;
      });
      await read(site, [offerWith(site, ["a", "b", "c", "d"])]);
      await copyAll();
      const start = ctx.clock.now().getTime();
      // As duas em andamento caem juntas: contam uma tentativa cada e uma falha do site.
      expect(requests).toHaveLength(2);
      const rows = await photoRows();
      expect(rows.map((r) => [r.attempts, r.lastError])).toEqual([
        [1, code],
        [1, code],
        [0, null],
        [0, null],
      ]);
      const failing = await siteRow(site);
      expect(failing.photosFailures).toBe(1);
      expect(failing.photosRetryAt).toEqual(new Date(start + MINUTE));

      await copyAll();
      expect(requests).toHaveLength(2);
      ctx.clock.advance(MINUTE);
      await copyAll();
      expect(
        requests
          .slice(2)
          .map((r) => r.path)
          .sort(),
      ).toEqual(["/fotos/c-480.jpg", "/fotos/d-480.jpg"]);
      expect((await siteRow(site)).photosRetryAt).toEqual(new Date(start + 3 * MINUTE));

      down = false;
      ctx.clock.advance(10 * MINUTE);
      await copyAll();
      expect(await siteRow(site)).toMatchObject({ photosFailures: 0, photosRetryAt: null });
      expect(await visible()).toHaveLength(1);
    },
  );

  it("na estreia, a passada não devolve à fila a foto que desistiu antes das outras", async () => {
    const site = await approvedSite();
    mockPhotos(ctx.agent, site.origin, (url) =>
      url.includes("/b-") ? { status: 404 } : undefined,
    );
    const { db } = ctx.database;
    const offer = offerWith(site, ["a", "b", "c"]);
    await read(site, [offer]);
    const [, , c] = await photoRows();
    const later = new Date(ctx.clock.now().getTime() + 60 * MINUTE);
    await db
      .update(offerPhotos)
      .set({ nextAttemptAt: later })
      .where(eq(offerPhotos.id, c?.id as string));
    for (const minutes of [0, 1, 5, 15]) {
      ctx.clock.advance(minutes * MINUTE);
      await copyAll();
    }
    await read(site, [offer]);
    expect((await photoRows()).map((r) => r.status)).toEqual(["copied", "failed", "pending"]);

    ctx.clock.advance(60 * MINUTE);
    await copyAll();
    expect(await visible()).toEqual([offer.id]);
    // Depois da estreia, ela volta como as outras.
    await read(site, [offer]);
    expect((await photoRows()).map((r) => r.status)).toEqual(["copied", "pending", "copied"]);
  });

  it("Ler agora e Reativar limpam a espera das fotos", async () => {
    const site = await approvedSite();
    const { db } = ctx.database;
    const wait = () =>
      db.update(siteConnections).set({
        photosFailures: 3,
        photosRetryAt: new Date(ctx.clock.now().getTime() + 60 * MINUTE),
      });
    await wait();
    await requestReadNow(db, CLI, site.id, ctx.clock.now());
    expect(await siteRow(site)).toMatchObject({ photosFailures: 0, photosRetryAt: null });
    await act(site, "suspend");
    await wait();
    await act(site, "reactivate");
    expect(await siteRow(site)).toMatchObject({ photosFailures: 0, photosRetryAt: null });
  });

  it("429 respeita o Retry-After maior que a espera", async () => {
    const site = await approvedSite();
    mockPhotos(ctx.agent, site.origin, () => ({ status: 429, headers: { "retry-after": "600" } }));
    await read(site, [offerWith(site, ["a"])]);
    await copyAll();
    expect((await siteRow(site)).photosRetryAt).toEqual(
      new Date(ctx.clock.now().getTime() + 10 * MINUTE),
    );
  });

  it("uma falha na versão que falta não tira a foto do ar", async () => {
    const site = await approvedSite();
    mockPhotos(ctx.agent, site.origin, (url) =>
      url.includes("/b-1200") ? { status: 404 } : undefined,
    );
    await read(site, [offerWith(site, ["a", "b"])]);
    await copyAll();
    await read(site, [offerWith(site, ["b", "a"])]);
    for (const minutes of [0, 1, 5, 15]) {
      ctx.clock.advance(minutes * MINUTE);
      await copyAll();
    }
    expect((await photoRows())[0]).toMatchObject({
      status: "copied",
      attempts: 4,
      nextAttemptAt: null,
      lastError: "http_404",
    });
    expect(await visible()).toHaveLength(1);

    // Gravar a oferta de novo (um aviso de mudança, uma página) não a devolve à fila...
    const { db } = ctx.database;
    const [offer] = await db.select().from(offers);
    const now = ctx.clock.now();
    await db.transaction((tx) =>
      syncOfferPhotos(
        tx,
        site.id,
        [{ id: offer?.id as string, payload: offer?.payload ?? {} }],
        20,
        now,
      ),
    );
    expect((await photoRows())[0]).toMatchObject({ attempts: 4, nextAttemptAt: null });
    // ...só a passada completa.
    await read(site, [offerWith(site, ["b", "a"])]);
    expect((await photoRows())[0]).toMatchObject({
      status: "copied",
      attempts: 0,
      nextAttemptAt: now,
    });
  });
});

describe("o que muda durante o download", () => {
  async function downloading() {
    const site = await approvedSite();
    const door = gate();
    const requests = mockPhotos(ctx.agent, site.origin, door.reply);
    await read(site, [offerWith(site, ["a"])]);
    const queue = createPhotoQueue({ deps: deps() });
    await queue.fill();
    await door.arrived;
    return { site, door, requests, queue };
  }

  it("a foto que vira principal continua na fila pela versão de 1200", async () => {
    const site = await approvedSite();
    const door = gate();
    mockPhotos(ctx.agent, site.origin, (url) => (url.includes("/b-") ? door.reply() : undefined));
    await read(site, [offerWith(site, ["a", "b"])]);
    const queue = createPhotoQueue({ deps: deps() });
    await queue.fill();
    await door.arrived;
    await read(site, [offerWith(site, ["b", "a"])]);
    door.open();
    await queue.idle();
    await copyAll();
    expect((await photoRows())[0]).toMatchObject({
      files: [{ width: 480 }, { width: 800 }, { width: 1200 }],
      nextAttemptAt: null,
    });
  });

  it("oferta retirada: nenhum arquivo fica", async () => {
    const { site, door, queue } = await downloading();
    await read(site, []);
    door.open();
    await queue.idle();
    expect(await files()).toEqual([]);
    expect(await photoRows()).toMatchObject([{ offerId: null, status: "pending", files: [] }]);
    expect(await deleteReleasedPhotos(ctx.database.db, storage, log)).toBe(1);
    expect(await photoRows()).toEqual([]);
  });

  it.each(["end", "suspend"] as const)("conexão em %s: nenhum arquivo fica", async (action) => {
    const { site, door, queue } = await downloading();
    await act(site, action);
    door.open();
    await queue.idle();
    expect(await files()).toEqual([]);
    expect((await photoRows())[0]?.files).toEqual([]);
    expect(await visible()).toEqual([]);
  });

  it("site encerrado e removido: nenhum arquivo fica", async () => {
    const { site, door, queue } = await downloading();
    await act(site, "end");
    const { db } = ctx.database;
    await db.update(siteConnections).set({ revocationPending: false });
    await deleteSite(db, CLI, site.id, ctx.clock.now());
    door.open();
    await queue.idle();
    expect(await files()).toEqual([]);
  });

  it("falha depois da retirada não grava nada", async () => {
    const site = await approvedSite();
    const door = gate();
    mockPhotos(ctx.agent, site.origin, async () => {
      await door.reply();
      return { status: 404 };
    });
    await read(site, [offerWith(site, ["a"])]);
    const queue = createPhotoQueue({ deps: deps() });
    await queue.fill();
    await door.arrived;
    await read(site, []);
    door.open();
    await queue.idle();
    expect(await photoRows()).toMatchObject([{ offerId: null, attempts: 0, lastError: null }]);
  });

  it("encerrar o worker abandona o download na hora, sem contar tentativa", async () => {
    const { site, door, queue } = await downloading();
    await queue.stop();
    expect(await photoRows()).toMatchObject([{ status: "pending", attempts: 0, lastError: null }]);
    expect(await files()).toEqual([]);
    // O site fica livre: outro worker continua de onde parou.
    expect((await siteRow(site)).photosLeaseUntil).toEqual(ctx.clock.now());
    door.open();
    await copyAll();
    expect(await visible()).toHaveLength(1);
  });

  it("encerrar a conexão de uma oferta publicada apaga as fotos no ciclo seguinte", async () => {
    const site = await approvedSite();
    mockPhotos(ctx.agent, site.origin);
    await read(site, [offerWith(site, ["a"])]);
    await copyAll();
    expect(await files()).toHaveLength(3);
    await act(site, "end");
    await deleteReleasedPhotos(ctx.database.db, storage, log);
    expect(await files()).toEqual([]);
    expect(await photoRows()).toEqual([]);
  });
});

describe("fila", () => {
  it("no máximo 2 downloads ao mesmo tempo por site", async () => {
    const site = await approvedSite();
    let current = 0;
    let peak = 0;
    const requests = mockPhotos(ctx.agent, site.origin, async () => {
      current += 1;
      peak = Math.max(peak, current);
      await new Promise((resolve) => setTimeout(resolve, 5));
      current -= 1;
      return undefined;
    });
    await read(site, [offerWith(site, ["a", "b", "c", "d", "e", "f"])]);
    await copyAll();
    expect(requests).toHaveLength(13);
    expect(peak).toBe(2);
  });

  it("um site por worker: a concessão vale para dois, e vencida ela é retomada", async () => {
    const site = await approvedSite();
    mockPhotos(ctx.agent, site.origin);
    await read(site, [offerWith(site, ["a"])]);
    const { db } = ctx.database;
    const [claim] = await claimPhotoSites(db, 4, ctx.clock.now());
    expect(claim?.siteId).toBe(site.id);
    expect(await claimPhotoSites(db, 4, ctx.clock.now())).toEqual([]);
    expect(await claimPhotoSites(db, 0, ctx.clock.now())).toEqual([]);
    // Não usa a concessão do feed, e o site continua podendo ser lido.
    expect((await siteRow(site)).leaseUntil).toBeNull();

    ctx.clock.advance(10 * MINUTE);
    const [other] = await claimPhotoSites(db, 4, ctx.clock.now());
    expect(other?.siteId).toBe(site.id);
    // O primeiro perdeu a concessão: para sem baixar nada e sem liberar a do outro.
    expect(await copySitePhotos(deps(), claim as never)).toMatchObject({ copied: 0 });
    expect((await siteRow(site)).photosLeaseUntil).toEqual(other?.leaseUntil);
    expect(await copySitePhotos(deps(), other as never)).toMatchObject({ copied: 1 });
  });

  it("o turno acaba em 5 minutos e cede a vez ao site que espera há mais tempo", async () => {
    const [big, small] = [await approvedSite(), await approvedSite()];
    mockPhotos(ctx.agent, big.origin, () => void ctx.clock.advance(3 * MINUTE));
    mockPhotos(ctx.agent, small.origin);
    await read(big, [offerWith(big, ["a", "b", "c", "d", "e", "f"])]);
    const [claim] = await claimPhotoSites(ctx.database.db, 1, ctx.clock.now());
    const turn = await copySitePhotos(deps(), claim as never);
    expect(turn.copied).toBeLessThan(6);
    await read(small, [offerWith(small, ["a"])]);
    const [next] = await claimPhotoSites(ctx.database.db, 1, ctx.clock.now());
    expect(next?.siteId).toBe(small.id);
  });

  it("as ofertas que ainda não apareceram vêm primeiro", async () => {
    const site = await approvedSite();
    const requests = mockPhotos(ctx.agent, site.origin);
    const first = offerWith(site, ["a"]);
    await read(site, [first]);
    await copyAll();
    requests.length = 0;
    ctx.clock.advance(MINUTE);
    const second = offerWith(site, ["z"], 1);
    await read(site, [offerWith(site, ["a", "b", "c"]), second]);
    await copyAll();
    expect(requests.slice(0, 2).some((r) => r.path.startsWith("/fotos/z-"))).toBe(true);
  });

  it("erro inesperado é registrado e não repete na hora", async () => {
    const site = await approvedSite();
    await read(site, [offerWith(site, ["a"])]);
    const safeFetch = vi.fn(async () => {
      throw new TypeError("defeito");
    });
    await copyAll({ safeFetch });
    expect(safeFetch).toHaveBeenCalledTimes(1);
    expect(logs.map((entry) => entry.msg)).toEqual(["falha inesperada na cópia das fotos"]);
    expect((await photoRows())[0]?.attempts).toBe(0);
  });
});

describe("espaço", () => {
  async function waiting() {
    const site = await approvedSite();
    const requests = mockPhotos(ctx.agent, site.origin);
    await read(site, [offerWith(site, ["a"])]);
    return requests;
  }
  const space = (maxBytes: number, free: () => number) =>
    createPhotoSpace({
      db: ctx.database.db,
      dir,
      maxBytes,
      now: ctx.clock.now,
      freeBytes: async () => free(),
    });

  it("com o limite atingido ou o disco cheio, nada é baixado nem conta tentativa", async () => {
    const requests = await waiting();
    let free = MIN_FREE_BYTES - 1;
    const low = space(1024 ** 3, () => free);
    const queue = createPhotoQueue({ deps: deps({ space: low }) });
    for (let cycle = 0; cycle < 2; cycle++) {
      await queue.fill();
      await queue.idle();
    }
    expect(requests).toEqual([]);
    expect((await photoRows())[0]).toMatchObject({ attempts: 0, status: "pending" });
    expect(logs.filter((entry) => entry.level === "warn")).toHaveLength(1);

    await copyAll({ space: space(0, () => Number.POSITIVE_INFINITY) });
    expect(requests).toEqual([]);

    // A conta é refeita em 1 minuto, e a cópia volta sozinha.
    free = MIN_FREE_BYTES * 2;
    ctx.clock.advance(MINUTE);
    await queue.fill();
    await queue.idle();
    expect(await visible()).toHaveLength(1);
    expect(logs.map((entry) => entry.msg)).toContain("cópia das fotos retomada");
  });

  it("soma o que acabou de gravar, sem esperar a conta seguinte", async () => {
    const counted = space(100, () => MIN_FREE_BYTES + 100);
    expect(await counted.check()).toBeNull();
    counted.added(100);
    expect(await counted.check()).toBe("limit");
    const disk = space(1000, () => MIN_FREE_BYTES + 100);
    expect(await disk.check()).toBeNull();
    disk.added(101);
    expect(await disk.check()).toBe("disk");
  });

  it("um erro ao gravar para o turno, sem culpar a foto e sem deixar arquivo", async () => {
    await waiting();
    let writes = 0;
    const full: PhotoStorage = {
      ...storage,
      write: async (name, content) => {
        writes += 1;
        if (writes === 2) throw Object.assign(new Error("sem espaço"), { code: "ENOSPC" });
        return storage.write(name, content);
      },
    };
    await copyAll({ storage: full });
    expect(await files()).toEqual([]);
    expect((await photoRows())[0]).toMatchObject({ attempts: 0, status: "pending" });
    expect(logs.some((entry) => entry.level === "error")).toBe(true);
  });

  /** Um armazenamento que não grava nas subpastas destas fotos. */
  const denying = (denied: (name: string) => boolean): PhotoStorage => ({
    ...storage,
    write: async (name, content) => {
      if (denied(name)) throw Object.assign(new Error("sem permissão"), { code: "EACCES" });
      return storage.write(name, content);
    },
  });

  it("uma subpasta sem permissão adia só a foto dela, sem contar tentativa", async () => {
    const site = await approvedSite();
    mockPhotos(ctx.agent, site.origin);
    await read(site, [offerWith(site, ["a", "b", "c"])]);
    const [a] = await photoRows();
    await copyAll({ storage: denying((name) => name.startsWith(a?.id as string)) });
    expect(await photoRows()).toMatchObject([
      {
        status: "pending",
        attempts: 0,
        nextAttemptAt: new Date(ctx.clock.now().getTime() + WRITE_WAIT_MS),
      },
      { status: "copied" },
      { status: "copied" },
    ]);
    ctx.clock.advance(WRITE_WAIT_MS);
    await copyAll();
    expect(await visible()).toHaveLength(1);
  });

  it("se nenhuma subpasta aceita, o turno para na segunda falha", async () => {
    const site = await approvedSite();
    mockPhotos(ctx.agent, site.origin);
    await read(site, [offerWith(site, ["a", "b", "c", "d"])]);
    await copyAll({ storage: denying(() => true) });
    const rows = await photoRows();
    expect(rows.filter((row) => row.nextAttemptAt !== null).length).toBeLessThan(4);
    expect(rows.every((row) => row.attempts === 0 && row.status === "pending")).toBe(true);
    expect(logs.some((entry) => entry.msg.includes("MEDIA_DIR"))).toBe(true);
  });

  it("um lote inteiro que não dá para apagar não trava os seguintes", async () => {
    const { db } = ctx.database;
    const released = Array.from({ length: RELEASED_BATCH + 1 }, () => ({
      id: randomUUID(),
      siteId: randomUUID(),
      sourceHash: "0".repeat(64),
      position: 1,
      status: "copied" as const,
      files: [{ width: 480, height: 320, bytes: 1 }],
    }));
    await db.insert(offerPhotos).values(released);
    const last = released
      .map((row) => row.id)
      .sort()
      .at(-1) as string;
    const failing: PhotoStorage = {
      ...storage,
      delete: async (name) => {
        if (!name.startsWith(last)) throw new Error("sem permissão");
      },
    };
    expect(await deleteReleasedPhotos(db, failing, log)).toBe(1);
    expect((await photoRows()).some((row) => row.id === last)).toBe(false);
    expect(logs.at(-2)).toMatchObject({ level: "error", data: { left: RELEASED_BATCH } });
  });

  it("um arquivo que não dá para apagar fica para o ciclo seguinte, sem travar os outros", async () => {
    const site = await approvedSite();
    mockPhotos(ctx.agent, site.origin);
    await read(site, [offerWith(site, ["a", "b"])]);
    await copyAll();
    await act(site, "end");
    const [stuck] = await photoRows();
    const failing: PhotoStorage = {
      ...storage,
      delete: async (name) => {
        if (stuck && name.startsWith(stuck.id)) throw new Error("ocupado");
        return storage.delete(name);
      },
    };
    expect(await deleteReleasedPhotos(ctx.database.db, failing, log)).toBe(1);
    expect((await photoRows()).map((r) => r.id)).toEqual([stuck?.id]);
    expect(await deleteReleasedPhotos(ctx.database.db, storage, log)).toBe(1);
    expect(await files()).toEqual([]);
  });
});

describe("painel", () => {
  it("mostra as contagens por site e a foto recusada, sem o endereço", async () => {
    const operator = await activeAccount(ctx, "oper1", "operator");
    const site = await approvedSite();
    mockPhotos(ctx.agent, site.origin, (url) =>
      url.includes("/b-") ? { status: 404 } : undefined,
    );
    const offer = offerWith(site, ["a", "b"]);
    const without = { ...feedPhoto(site.origin, "velha", 3), variants: [] };
    const wide = feedPhoto(site.origin, "larga", 4, [1920]);
    await read(site, [{ ...offer, photos: [...(offer.photos ?? []), without, wide] }]);
    await copyAll();

    expect(await sitePhotoSummary(ctx.database.db, site.id)).toEqual({
      copied: 1,
      pending: 1,
      failed: 0,
      withoutVariants: 2,
      waitingOffers: 1,
      outdatedFeed: false,
      usedBytes: await storedPhotoBytes(ctx.database.db),
    });
    const url = `/painel/sites/${site.id}`;
    const waiting = (await operator.browser.get(url)).body;
    expect(waiting).toContain("o site respondeu HTTP 404");
    expect(waiting).toContain("aguardando nova tentativa (1 de 4)");
    expect(waiting).toContain(`<code>${offer.id}</code>`);
    expect(waiting).not.toContain("/fotos/");

    for (const minutes of [1, 5, 15]) {
      ctx.clock.advance(minutes * MINUTE);
      await copyAll();
    }
    const failed = (await operator.browser.get(url)).body;
    expect(failed).toContain("volta à fila na próxima leitura completa");
    expect(failed).toContain("<dt>Com falha</dt><dd><strong>1</strong></dd>");

    ctx.clock.advance(MINUTE);
    await read(site, [offer]);
    expect((await operator.browser.get(url)).body).toContain("na fila de novo");
  });

  it("avisa que o site com o feed 2.0 precisa atualizar", async () => {
    const operator = await activeAccount(ctx, "oper2", "operator");
    const site = await approvedSite();
    const page = async () => (await operator.browser.get(`/painel/sites/${site.id}`)).body;
    await read(site, [offerWith(site, [])]);
    expect(await page()).not.toContain("não informa as fotos reduzidas");
    await ctx.database.db.update(offers).set({ feedVersion: "2.0" });
    expect(await page()).toContain("não informa as fotos reduzidas");
  });

  it("avisa do espaço a partir de 80% do limite, e quando a cópia parou", async () => {
    const site = await approvedSite();
    mockPhotos(ctx.agent, site.origin);
    await read(site, [offerWith(site, ["a"])]);
    await copyAll();
    const { db } = ctx.database;
    const used = await storedPhotoBytes(db);
    const status = (maxBytes: number, free = MIN_FREE_BYTES) =>
      photoSpaceStatus(db, { dir, maxBytes }, async () => free);
    expect(await status(used * 2)).toMatchObject({ usedBytes: used, warning: false });
    expect(await status(used * 1.25)).toMatchObject({ stopped: null, warning: true });
    expect(await status(used)).toMatchObject({ stopped: "limit", warning: true });
    expect(await status(used * 2, MIN_FREE_BYTES - 1)).toMatchObject({ stopped: "disk" });
    // Sem a pasta no web, vale só a conta do banco.
    expect(await photoSpaceStatus(db, { dir: `${dir}/nada`, maxBytes: used * 2 })).toMatchObject({
      stopped: null,
    });

    const other = await sitesApp(databaseUrl, { photos: { dir, maxBytes: used } });
    try {
      const operator = await activeAccount(other, "oper3", "operator");
      const home = (await operator.browser.get("/painel")).body;
      expect(home).toContain("A cópia das fotos parou: o limite foi atingido.");
    } finally {
      await other.close();
    }
  });
});

/** Um site aprovado com uma oferta publicada, de duas fotos (3 versões e 2 versões). */
async function published() {
  const site = await approvedSite();
  const requests = mockPhotos(ctx.agent, site.origin);
  await read(site, [offerWith(site, ["a", "b"])]);
  await copyAll();
  expect(await files()).toHaveLength(5);
  expect(await visible()).toHaveLength(1);
  return { site, requests };
}

const release = () => deleteReleasedPhotos(ctx.database.db, storage, log);

describe("retirada (ADR-003)", () => {
  async function expectDeleted() {
    expect(await release()).toBe(2);
    expect(await files()).toEqual([]);
    expect(await photoRows()).toEqual([]);
  }

  it("oferta que sai do feed perde as fotos no ciclo seguinte", async () => {
    const { site } = await published();
    await read(site, []);
    await expectDeleted();
  });

  it("conexão encerrada por 401 perde as fotos", async () => {
    const { site } = await published();
    ctx.clock.advance(MINUTE);
    mockFeed(ctx.agent, site.origin, { status: 401, body: "" });
    await readSite(
      {
        db: ctx.database.db,
        keyring: ctx.keyring,
        safeFetch: ctx.safeFetch,
        limits: { timeoutMs: 5000, maxResponseBytes: 1024, maxOfferBytes: 1024 },
        readIntervalMs: 30 * MINUTE,
        maxPhotosPerOffer: 20,
        log: { info: () => {}, warn: () => {} } as never,
        now: ctx.clock.now,
      },
      site.id,
    );
    expect((await siteRow(site)).status).toBe("ended");
    await expectDeleted();
  });

  it("conexão recusada solta as fotos que houver", async () => {
    const { site } = await published();
    // Só uma conexão pendente é recusada; as fotos ficam de quando ela já foi copiada.
    await ctx.database.db.update(siteConnections).set({ status: "pending" });
    await act(site, "reject");
    await expectDeleted();
  });

  it("site parado além de SITE_STALE_RETIRE_AFTER perde as fotos na limpeza", async () => {
    await published();
    ctx.clock.advance(40 * 24 * 60 * MINUTE);
    await runHousekeeping(
      ctx.database.db,
      {
        auditRetentionDays: 365,
        tombstoneRetentionDays: 180,
        readLogRetentionDays: 30,
        siteStaleRetireAfterMs: 30 * 24 * 60 * MINUTE,
        workerId: "teste",
      },
      ctx.clock.now(),
    );
    await expectDeleted();
  });

  it("o registro removido antes do ciclo ainda tem os arquivos apagados", async () => {
    const { site } = await published();
    await act(site, "end");
    const { db } = ctx.database;
    await db.update(siteConnections).set({ revocationPending: false });
    await deleteSite(db, CLI, site.id, ctx.clock.now());
    await expectDeleted();
  });

  it("site suspenso guarda as fotos, como as ofertas", async () => {
    const { site } = await published();
    await act(site, "suspend");
    expect(await release()).toBe(0);
    expect(await files()).toHaveLength(5);
  });
});

describe("conferência do disco", () => {
  const check = (overrides: { storage?: PhotoStorage; signal?: AbortSignal } = {}) =>
    checkStoredPhotos({ db: ctx.database.db, storage, now: ctx.clock.now, ...overrides });

  const pathOf = (name: string) => path.join(dir, name.slice(0, 2), name);

  /** Grava um arquivo com a idade pedida, medida pelo relógio do teste. */
  async function put(name: string, ageMs: number) {
    await mkdir(path.dirname(pathOf(name)), { recursive: true });
    await writeFile(pathOf(name), "x");
    const modified = new Date(ctx.clock.now().getTime() - ageMs);
    await utimes(pathOf(name), modified, modified);
  }

  const age = async () => {
    for (const name of await files()) {
      const old = new Date(ctx.clock.now().getTime() - 2 * ORPHAN_GRACE_MS);
      await utimes(pathOf(name), old, old);
    }
  };

  it("apaga o arquivo sem registro e a sobra de gravação com mais de 1 hora", async () => {
    await published();
    await age();
    const registered = await files();
    const orphan = photoFileName(randomUUID(), 480);
    const recent = photoFileName(randomUUID(), 800);
    const leftover = `${registered[0]}.0123456789abcdef.tmp`;
    await put(orphan, ORPHAN_GRACE_MS + 1000);
    await put(recent, ORPHAN_GRACE_MS - 1000);
    await put(leftover, ORPHAN_GRACE_MS + 1000);

    expect(await check()).toEqual({ deleted: 2, requeued: 0, hidden: 0 });
    expect(await files()).toEqual([...registered, recent].sort());
    expect(await visible()).toHaveLength(1);
  });

  it("não mexe nas fotos soltas, que são do ciclo de retirada", async () => {
    const { site } = await published();
    await age();
    await act(site, "end");
    expect(await check()).toEqual({ deleted: 0, requeued: 0, hidden: 0 });
    expect(await files()).toHaveLength(5);
  });

  it("sem os arquivos, as fotos voltam à fila e a oferta espera a nova cópia", async () => {
    await published();
    // Restauração só do banco: a pasta das fotos está vazia.
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir);

    expect(await check()).toEqual({ deleted: 0, requeued: 2, hidden: 1 });
    expect(await visible()).toEqual([]);
    expect(await photoRows()).toMatchObject([
      { status: "pending", files: [], copiedAt: null, nextAttemptAt: null },
      { status: "pending", files: [] },
    ]);

    await copyAll();
    expect(await visible()).toHaveLength(1);
    expect(await files()).toHaveLength(5);
    expect(await check()).toEqual({ deleted: 0, requeued: 0, hidden: 0 });
  });

  it("com uma foto de pé, a oferta continua no ar", async () => {
    await published();
    const [, second] = await photoRows();
    for (const { width } of second?.files ?? []) {
      await storage.delete(photoFileName(second?.id as string, width));
    }
    expect(await check()).toEqual({ deleted: 0, requeued: 1, hidden: 0 });
    expect(await visible()).toHaveLength(1);
  });

  it("se só uma versão sumiu, a foto continua no ar e ela é baixada de novo", async () => {
    const { requests } = await published();
    const [first] = await photoRows();
    const name = photoFileName(first?.id as string, 800);
    await rm(pathOf(name));
    // Um link no lugar do arquivo também vale como ausente.
    const [, second] = await photoRows();
    const linked = photoFileName(second?.id as string, 480);
    await rm(pathOf(linked));
    await symlink("/etc/hostname", pathOf(linked));

    expect(await check()).toEqual({ deleted: 0, requeued: 2, hidden: 0 });
    expect(await visible()).toHaveLength(1);
    expect((await photoRows())[0]).toMatchObject({
      status: "copied",
      files: [{ width: 480 }, { width: 1200 }],
      nextAttemptAt: ctx.clock.now(),
    });

    const before = requests.length;
    await copyAll();
    expect(requests.length - before).toBe(2);
    expect(await files()).toHaveLength(5);
  });

  it("versão perdida durante o download de outra continua na fila", async () => {
    const { site } = await published();
    // "b" vira a principal e passa a precisar da versão de 1200.
    await read(site, [offerWith(site, ["b", "a"])]);
    const door = gate();
    const safeFetch: typeof ctx.safeFetch = async (request) => {
      await door.reply();
      return ctx.safeFetch(request);
    };
    const queue = createPhotoQueue({ deps: deps({ safeFetch }) });
    await queue.fill();
    await door.arrived;
    const [main] = await photoRows();
    await rm(pathOf(photoFileName(main?.id as string, 480)));
    expect(await check()).toMatchObject({ requeued: 1, hidden: 0 });
    door.open();
    await queue.idle();
    await copyAll();
    expect((await photoRows())[0]).toMatchObject({
      status: "copied",
      files: [{ width: 480 }, { width: 800 }, { width: 1200 }],
      nextAttemptAt: null,
    });
  });

  it("para sem terminar quando o worker encerra", async () => {
    await published();
    expect(await check({ signal: AbortSignal.abort() })).toBeNull();
  });

  it("o worker confere ao iniciar e uma vez por dia; depois de uma falha, em 1 hora", async () => {
    const { db } = ctx.database;
    await db.delete(workerState);
    let listings = 0;
    let broken = false;
    const counted: PhotoStorage = {
      ...storage,
      list: (folder) => {
        if (folder === "00") listings += 1;
        if (broken) throw new Error("disco fora");
        return storage.list(folder);
      },
    };
    const task = photoCheckTask({
      db,
      storage: counted,
      workerId: "teste",
      log,
      now: ctx.clock.now,
    });
    const cycle = async () => {
      await task.run();
      await task.idle();
    };
    expect(await lastPhotoCheck(db)).toBeNull();
    await cycle();
    await cycle();
    expect(listings).toBe(1);
    expect(await lastPhotoCheck(db)).toEqual(ctx.clock.now());

    const first = ctx.clock.now();
    broken = true;
    ctx.clock.advance(PHOTO_CHECK_INTERVAL_MS);
    await cycle();
    expect(listings).toBe(2);
    expect(await lastPhotoCheck(db)).toEqual(first);
    expect(logs.some((entry) => entry.level === "error")).toBe(true);

    broken = false;
    ctx.clock.advance(PHOTO_CHECK_RETRY_MS);
    await cycle();
    expect(listings).toBe(3);
    expect(await lastPhotoCheck(db)).toEqual(ctx.clock.now());

    await task.stop();
    ctx.clock.advance(PHOTO_CHECK_INTERVAL_MS);
    await cycle();
    expect(listings).toBe(3);
  });

  it("o painel mostra o espaço total, o de cada site e a última conferência", async () => {
    const { site } = await published();
    const { db } = ctx.database;
    await db.delete(workerState);
    const app = await sitesApp(databaseUrl, { photos: { dir, maxBytes: 1024 ** 3 } });
    try {
      const operator = await activeAccount(app, "oper4", "operator");
      // 5 versões de 1 MB, para o tamanho aparecer.
      await db.execute(sql`
        update offer_photos set files = (
          select jsonb_agg(file || '{"bytes": 1048576}'::jsonb) from jsonb_array_elements(files) as file)`);
      const get = async (url: string) => (await operator.browser.get(url)).body;
      const before = await get("/painel");
      expect(before).toContain("Espaço ocupado</dt><dd>5 MB de 1 GB");
      expect(before).toContain("ainda não executada");
      expect(before).not.toContain("perto do limite");

      await db
        .insert(workerState)
        .values({ workerId: "w", heartbeatAt: app.clock.now(), lastPhotoCheckAt: app.clock.now() });
      expect(await get("/painel")).toMatch(/Última conferência<\/dt><dd><time /);
      expect(await get(`/painel/sites/${site.id}`)).toContain("Espaço ocupado</dt><dd>5 MB");
    } finally {
      await app.close();
    }
  });
});
