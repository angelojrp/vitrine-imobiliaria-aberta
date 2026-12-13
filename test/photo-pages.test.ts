import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { accounts, auditLog, offerPhotos, offers, siteConnections } from "../src/db/schema.js";
import { readSite } from "../src/feed/read.js";
import { createDiskStorage, type PhotoStorage, photoFileName } from "../src/photos/storage.js";
import { createPhotoQueue } from "../src/queue/photo-queue.js";
import { PUBLIC_CSP, STATIC_CSP } from "../src/security/headers.js";
import { buildCopiedPhotos } from "../src/views/photos.js";
import { resetTestDatabase } from "./helpers/db.js";
import { type FixtureOffer, feedFixture, feedPage, mockFeed } from "./helpers/feed.js";
import { PUBLIC_URL } from "./helpers/panel-app.js";
import { copiedPhoto, feedPhoto, jpeg, mockPhotos } from "./helpers/photos.js";
import { connectSite, type SitesTestContext, sitesApp } from "./helpers/sites-app.js";

/** As fotos nas páginas públicas e a rota que as serve (ADR-011, item 8; #80). */

const ID = "0f9e8d7c-6b5a-4f3e-8d1c-000000000001";

let databaseUrl: string;
let ctx: SitesTestContext;
let dir: string;
let storage: PhotoStorage;

beforeAll(async () => {
  databaseUrl = await resetTestDatabase();
});

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "vitrine-fotos-"));
  storage = createDiskStorage(dir);
  ctx = await sitesApp(databaseUrl, { photos: { dir, maxBytes: 1024 ** 3 } });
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

const get = (url: string) => ctx.app.inject({ method: "GET", url });

describe("modelo de visão das fotos", () => {
  it("usa a menor versão com pelo menos 800 px e lista todas em ordem de largura", () => {
    const [photo] = buildCopiedPhotos([copiedPhoto(1)]);
    expect(photo).toMatchObject({ width: 800, height: 533, position: 1 });
    expect(photo?.url).toBe(`/fotos/${ID}-800.jpg`);
    expect(photo?.variants.map((v) => v.width)).toEqual([480, 800, 1200]);
    expect(photo?.srcset).toBe(
      `/fotos/${ID}-480.jpg 480w, /fotos/${ID}-800.jpg 800w, /fotos/${ID}-1200.jpg 1200w`,
    );
  });

  it("sem versão de 800 px, vale a maior; sem arquivo, a foto não aparece", () => {
    const small = { id: ID, position: 1, files: [{ width: 480, height: 320, bytes: 1 }] };
    const none = { id: ID, position: 2, files: [] };
    expect(buildCopiedPhotos([small, none])).toMatchObject([{ width: 480, position: 1 }]);
    expect(buildCopiedPhotos(null)).toEqual([]);
  });
});

describe("GET /fotos/:arquivo", () => {
  it("serve a cópia com cache longo e imutável, tipo fixo e a CSP isolada", async () => {
    const content = jpeg(800, 533);
    await storage.write(photoFileName(ID, 800), content);
    const response = await get(`/fotos/${ID}-800.jpg`);
    expect(response.statusCode).toBe(200);
    expect(response.rawPayload).toEqual(content);
    expect(response.headers["content-type"]).toBe("image/jpeg");
    expect(response.headers["content-length"]).toBe(String(content.length));
    expect(response.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(response.headers["content-security-policy"]).toBe(STATIC_CSP);
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("arquivo inexistente ou nome fora do padrão responde 404 sem cache", async () => {
    await writeFile(path.join(dir, "segredo.txt"), "não sai");
    for (const url of [
      `/fotos/${ID}-800.jpg`,
      "/fotos/segredo.txt",
      "/fotos/..%2Fsegredo.txt",
      `/fotos/${ID}-800.jpg.0123456789abcdef.tmp`,
    ]) {
      const response = await get(url);
      expect(response.statusCode, url).toBe(404);
      expect(response.headers["cache-control"], url).toBe("no-store");
      expect(response.body, url).not.toContain("não sai");
    }
  });

  it("recusa um link simbólico no lugar da foto", async () => {
    await writeFile(path.join(dir, "segredo.txt"), "não sai");
    await mkdir(path.join(dir, ID.slice(0, 2)));
    await symlink(path.join(dir, "segredo.txt"), path.join(dir, ID.slice(0, 2), `${ID}-800.jpg`));
    const response = await get(`/fotos/${ID}-800.jpg`);
    expect(response.statusCode).toBe(404);
    expect(response.body).not.toContain("não sai");
  });
});

describe("páginas com as fotos copiadas", () => {
  /** Lê um site aprovado com duas ofertas e copia as fotos como o worker. */
  async function published() {
    const site = await connectSite(ctx, { approval: "auto" });
    const [sale, rent] = feedFixture(site.origin).offers as [FixtureOffer, FixtureOffer];
    const gallery = ["a", "b", "c", "d"].map((name, i) => feedPhoto(site.origin, name, i + 1));
    mockFeed(ctx.agent, site.origin, {
      body: feedPage(
        site.origin,
        [
          { ...sale, photos: gallery },
          { ...rent, photos: [feedPhoto(site.origin, "e", 1)] },
        ],
        null,
      ),
    });
    mockPhotos(ctx.agent, site.origin);
    await readSite(
      {
        db: ctx.database.db,
        keyring: ctx.keyring,
        safeFetch: ctx.safeFetch,
        limits: { timeoutMs: 5000, maxResponseBytes: 5 * 1024 * 1024, maxOfferBytes: 256 * 1024 },
        readIntervalMs: 30 * 60_000,
        maxPhotosPerOffer: 20,
        log: { info: () => {}, warn: () => {} } as never,
        now: ctx.clock.now,
      },
      site.id,
    );
    const queue = createPhotoQueue({
      deps: {
        db: ctx.database.db,
        safeFetch: ctx.safeFetch,
        storage,
        space: { check: async () => null, added: () => {} },
        log: { info: () => {}, warn: () => {}, error: () => {} },
        now: ctx.clock.now,
      },
    });
    await queue.fill();
    await queue.idle();
    const rows = await ctx.database.db.select().from(offers);
    const slug = rows.find((row) => row.offerId === sale.id)?.slug as string;
    return { site, slug };
  }

  it("busca, início e oferta só citam fotos da vitrine, com srcset e sizes", async () => {
    const { site, slug } = await published();
    for (const url of ["/", "/busca", `/imovel/${slug}`]) {
      const response = await get(url);
      expect(response.statusCode, url).toBe(200);
      expect(response.headers["content-security-policy"], url).toBe(PUBLIC_CSP);
      // Nenhum endereço de foto do site, nem em atributo, nem nos metadados.
      expect(response.body, url).not.toContain(`${site.origin}/fotos/`);
      const images = response.body.match(/<img [^>]*src="\/fotos\/[^>]*>/g) ?? [];
      expect(images.length, url).toBeGreaterThan(0);
      for (const img of images) {
        expect(img, url).toContain('srcset="/fotos/');
        expect(img, url).toMatch(/ sizes="[^"]+"/);
        expect(img, url).toContain('loading="lazy"');
      }
      // Tudo o que a página cita existe na rota.
      const cited = new Set(response.body.match(/\/fotos\/[0-9a-f-]{36}-\d+\.jpg/g));
      for (const photo of cited) expect((await get(photo)).statusCode, photo).toBe(200);
    }
  });

  it("og:image e JSON-LD usam a maior cópia, em endereço absoluto", async () => {
    const { slug } = await published();
    const html = (await get(`/imovel/${slug}`)).body;
    const image = /<meta property="og:image" content="([^"]+)">/.exec(html)?.[1] ?? "";
    expect(image.startsWith(`${PUBLIC_URL}/fotos/`)).toBe(true);
    expect(image.endsWith("-1200.jpg")).toBe(true);
    const json = /<script type="application\/ld\+json">(.*?)<\/script>/s.exec(html)?.[1];
    const images = JSON.parse(json ?? "null").image as string[];
    expect(images).toHaveLength(4);
    expect(images[0]).toBe(image);
    // As demais fotos têm até 800 px.
    for (const other of images.slice(1)) expect(other.endsWith("-800.jpg")).toBe(true);
  });

  it("a galeria e o cartão declaram a largura de cada lugar", async () => {
    const { slug } = await published();
    const offer = (await get(`/imovel/${slug}`)).body;
    expect(offer).toContain('sizes="(min-width: 72rem) 47rem, 66vw"');
    expect(offer).toContain('sizes="(min-width: 72rem) 23rem, 33vw"');
    expect(offer).toContain("(min-width: 40rem) 50vw, 88vw");
    const home = (await get("/")).body;
    expect(home).toContain('sizes="(min-width: 60rem) 28rem, ');
    expect(home).toContain('<span class="badge offer-card-photos">4 fotos</span>');
  });
});
