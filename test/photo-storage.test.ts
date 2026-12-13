import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createDiskStorage,
  PHOTO_FILE_NAME,
  type PhotoStorage,
  PhotoStorageError,
  photoFileName,
  type StoredFile,
  storageProblem,
} from "../src/photos/storage.js";

let root: string;
let outside: string;
let storage: PhotoStorage;

const ID = "ab12cd34-0000-4000-8000-000000000001";
const NAME = `${ID}-480.jpg`;
const TEMP = `${NAME}.0123456789abcdef.tmp`;
const CONTENT = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "fotos-"));
  outside = await mkdtemp(path.join(tmpdir(), "fora-"));
  storage = createDiskStorage(root);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

async function listed(source: PhotoStorage = storage): Promise<StoredFile[]> {
  const files: StoredFile[] = [];
  for await (const file of source.list()) files.push(file);
  return files.sort((a, b) => a.name.localeCompare(b.name));
}

async function content(name: string): Promise<Buffer | null> {
  const photo = await storage.open(name);
  if (!photo) return null;
  const data = await buffer(photo.stream);
  expect(photo.size).toBe(data.length);
  return data;
}

describe("armazenamento das fotos em disco", () => {
  it("o nome vem do id da foto e da largura", () => {
    const id = randomUUID();
    expect(photoFileName(id, 1200)).toBe(`${id}-1200.jpg`);
    expect(photoFileName(id, 1200)).toMatch(PHOTO_FILE_NAME);
    for (const [badId, width] of [
      ["../../etc", 480],
      [id.toUpperCase(), 480],
      [ID, 0],
      [ID, 1.5],
      [ID, 100_000],
    ] as const) {
      expect(() => photoFileName(badId, width)).toThrow(PhotoStorageError);
    }
  });

  it("grava na subpasta, abre, regrava, lista e apaga", async () => {
    await storage.write(NAME, CONTENT);
    expect(await readFile(path.join(root, "ab", NAME))).toEqual(CONTENT);
    expect(await content(NAME)).toEqual(CONTENT);
    await storage.write(NAME, Buffer.from("novo"));
    expect(await content(NAME)).toEqual(Buffer.from("novo"));
    // Nenhum temporário sobra de uma gravação que deu certo.
    expect(await readdir(path.join(root, "ab"))).toEqual([NAME]);
    expect(await listed()).toEqual([
      { name: NAME, size: 4, modifiedAt: expect.any(Date), temporary: false },
    ]);

    await storage.delete(NAME);
    await storage.delete(NAME);
    expect(await content(NAME)).toBeNull();
    expect(await listed()).toEqual([]);
  });

  it("arquivo e pasta que não existem: abrir dá null e listar não traz nada", async () => {
    const absent = createDiskStorage(path.join(root, "nao-existe"));
    expect(await absent.open(NAME)).toBeNull();
    expect(await listed(absent)).toEqual([]);
    await absent.delete(NAME);
  });

  it("recusa nome que sairia do diretório ou que não é de foto", async () => {
    await writeFile(path.join(outside, "segredo.txt"), "fora");
    const names = [
      `../${NAME}`,
      `ab/${NAME}`,
      `..%2F${NAME}`,
      path.join(outside, "segredo.txt"),
      "..",
      "",
      `${NAME}\n`,
      `${ID}-480.png`,
      `${ID}-0480.jpg`,
      "foto.jpg",
    ];
    for (const name of names) {
      await expect(storage.write(name, CONTENT)).rejects.toThrow(PhotoStorageError);
      await expect(storage.open(name)).rejects.toThrow(PhotoStorageError);
      await expect(storage.delete(name)).rejects.toThrow(PhotoStorageError);
    }
    expect(await readdir(root)).toEqual([]);
    expect(await readdir(outside)).toEqual(["segredo.txt"]);
  });

  it("recusa subpasta ou arquivo que seja um link simbólico para fora", async () => {
    await writeFile(path.join(outside, NAME), "fora");
    await symlink(outside, path.join(root, "ab"));
    await expect(storage.write(NAME, CONTENT)).rejects.toThrow(PhotoStorageError);
    await expect(storage.open(NAME)).rejects.toThrow(PhotoStorageError);
    await expect(storage.delete(NAME)).rejects.toThrow(PhotoStorageError);
    expect(await listed()).toEqual([]);
    expect(await readFile(path.join(outside, NAME), "utf8")).toBe("fora");

    await rm(path.join(root, "ab"));
    await mkdir(path.join(root, "ab"));
    await symlink(path.join(outside, NAME), path.join(root, "ab", NAME));
    await expect(storage.open(NAME)).rejects.toThrow(PhotoStorageError);
    expect(await listed()).toEqual([]);
    // A gravação troca o link pelo arquivo, sem escrever no alvo dele.
    await storage.write(NAME, CONTENT);
    expect(await content(NAME)).toEqual(CONTENT);
    expect(await readFile(path.join(outside, NAME), "utf8")).toBe("fora");
  });

  it("lista a sobra de uma gravação interrompida, para apagar, e ignora o resto", async () => {
    await mkdir(path.join(root, "ab"));
    await mkdir(path.join(root, "lost+found"));
    await writeFile(path.join(root, "leia-me.txt"), "x");
    await writeFile(path.join(root, "ab", "outro.txt"), "x");
    // Nome de foto na subpasta errada não é do armazenamento.
    await writeFile(path.join(root, "ab", `ff${NAME.slice(2)}`), "x");
    await writeFile(path.join(root, "ab", TEMP), "metade");
    const old = new Date("2026-12-01T00:00:00.000Z");
    await utimes(path.join(root, "ab", TEMP), old, old);

    expect(await listed()).toEqual([{ name: TEMP, size: 6, modifiedAt: old, temporary: true }]);
    await expect(storage.open(TEMP)).rejects.toThrow(PhotoStorageError);
    await storage.delete(TEMP);
    expect(await listed()).toEqual([]);
  });

  it("a gravação que falha não deixa temporário", async () => {
    // Uma pasta no lugar do arquivo faz o rename falhar.
    await mkdir(path.join(root, "ab", NAME), { recursive: true });
    await expect(storage.write(NAME, CONTENT)).rejects.toThrow();
    expect(await readdir(path.join(root, "ab"))).toEqual([NAME]);
    expect(await storage.open(NAME)).toBeNull();
  });
});

describe("pasta das fotos no início do worker", () => {
  it("aceita a pasta em que dá para gravar, sem deixar nada nela", async () => {
    expect(await storageProblem(root)).toBeNull();
    expect(await readdir(root)).toEqual([]);
  });

  it("diz o que falta: pasta que não existe, que não é pasta ou sem permissão", async () => {
    expect(await storageProblem(path.join(root, "nada"))).toContain("a pasta não existe");
    await writeFile(path.join(root, "arquivo"), "");
    expect(await storageProblem(path.join(root, "arquivo"))).toContain("não é uma pasta");
    const locked = path.join(root, "fechada");
    await mkdir(locked, { mode: 0o500 });
    expect(await storageProblem(locked)).toContain("sem permissão de escrita");
  });
});
