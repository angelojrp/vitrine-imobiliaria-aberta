import { describe, expect, it } from "vitest";
import { jpegSize } from "../src/photos/jpeg.js";
import { planPhotos } from "../src/photos/plan.js";
import { feedPhoto, jpeg } from "./helpers/photos.js";

const ORIGIN = "https://imobiliaria.test";

const widthsOf = (photos: unknown[], max = 20) =>
  planPhotos(photos, max).map(({ position, versions }) => [position, versions.map((v) => v.width)]);

describe("escolha das versões (ADR-011, item 1)", () => {
  it("480, 800 e 1200 na principal; 480 e 800 nas demais, na ordem da galeria", () => {
    const photos = [feedPhoto(ORIGIN, "b", 2), feedPhoto(ORIGIN, "a", 1)];
    expect(widthsOf(photos)).toEqual([
      [1, [480, 800, 1200]],
      [2, [480, 800]],
    ]);
    const [main] = planPhotos(photos, 20);
    expect(main?.versions[0]?.url).toBe(`${ORIGIN}/fotos/a-480.jpg`);
  });

  it.each([
    ["outras larguras: a menor que atende", [300, 640, 1024, 1500], [640, 1024, 1500]],
    ["sem largura que atenda: a maior, uma vez só", [160, 480], [480]],
    ["uma versão só", [1600], [1600]],
    ["acima de 1600 não serve", [700, 1920], [700]],
  ])("%s", (_name, offered, expected) => {
    expect(widthsOf([feedPhoto(ORIGIN, "a", 1, offered)])).toEqual([[1, expected]]);
  });

  it("a foto sem versão reduzida fica de fora, e a principal é a primeira que tem", () => {
    const { variants: _, ...without } = feedPhoto(ORIGIN, "a", 1);
    // O endereço da original não vale como versão reduzida.
    const url = `${ORIGIN}/fotos/d.jpg`;
    const original = { url, position: 4, variants: [{ url, width: 800, height: 533 }] };
    expect(
      widthsOf([
        without,
        { ...feedPhoto(ORIGIN, "b", 2), variants: [] },
        feedPhoto(ORIGIN, "c", 3),
        original,
        feedPhoto(ORIGIN, "e", 5, [1920]),
      ]),
    ).toEqual([[3, [480, 800, 1200]]]);
  });

  it("endereço repetido conta uma vez, e o limite por oferta conta só as que servem", () => {
    const photos = [1, 2, 3, 4].map((n) => feedPhoto(ORIGIN, `f${n}`, n));
    expect(widthsOf([photos[0], { ...photos[0], position: 2 }])).toHaveLength(1);
    expect(widthsOf([{ ...photos[0], variants: null }, ...photos.slice(1)], 2)).toEqual([
      [2, [480, 800, 1200]],
      [3, [480, 800]],
    ]);
  });

  it("payload antigo ou estranho não quebra", () => {
    for (const photos of [null, undefined, "x", [null, 1, {}, { url: 2 }]]) {
      expect(planPhotos(photos, 20)).toEqual([]);
    }
    const odd = {
      url: `${ORIGIN}/fotos/a.jpg`,
      variants: [null, { url: 1 }, { url: "u", width: 1.5, height: 1 }, { url: "u", width: 480 }],
    };
    expect(planPhotos([odd], 20)).toEqual([]);
  });
});

describe("dimensões do JPEG", () => {
  it("lê a largura e a altura, com segmentos e preenchimento antes do quadro", () => {
    expect(jpegSize(jpeg(800, 533))).toEqual({ width: 800, height: 533 });
    const padded = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xff]),
      jpeg(480, 320).subarray(2),
    ]);
    expect(jpegSize(padded)).toEqual({ width: 480, height: 320 });
    // Progressivo (SOF2) também é um quadro; DHT (C4) não é.
    const progressive = jpeg(480, 320);
    progressive[progressive.indexOf(Buffer.from([0xff, 0xc0])) + 1] = 0xc2;
    expect(jpegSize(progressive)).toEqual({ width: 480, height: 320 });
    progressive[progressive.indexOf(Buffer.from([0xff, 0xc2])) + 1] = 0xc4;
    expect(jpegSize(progressive)).toBeNull();
  });

  it.each([
    ["vazio", Buffer.alloc(0)],
    ["PNG", Buffer.from("89504e470d0a1a0a0000000d49484452", "hex")],
    ["HTML", Buffer.from("<!doctype html><p>erro</p>")],
    ["cortado antes do quadro", jpeg(800, 533).subarray(0, 8)],
    ["cortado no quadro", jpeg(800, 533).subarray(0, 14)],
    ["sem quadro", Buffer.from([0xff, 0xd8, 0xff, 0xd9, 0, 0])],
    ["segmento com tamanho inválido", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 1, 0, 0])],
    ["lixo entre os marcadores", Buffer.from([0xff, 0xd8, 0x00, 0xe0, 0, 4, 0, 0])],
    ["dimensão zero", jpeg(0, 533)],
  ])("%s não é um JPEG", (_name, content) => {
    expect(jpegSize(content)).toBeNull();
  });
});
