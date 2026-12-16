import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";

/**
 * Armazenamento das cópias das fotos (ADR-011, item 7): uma interface pequena (gravar,
 * abrir, apagar e listar) com a implementação em disco.
 *
 * - O nome é `<uuid v4>-<largura>.jpg`, sem relação com a oferta, o site ou o endereço da
 *   foto, e o arquivo fica na subpasta dos dois primeiros caracteres.
 * - O nome é conferido por uma expressão fixa antes de tocar no disco: nenhum caminho vem
 *   de fora, e uma subpasta ou um arquivo que seja um link simbólico é recusado.
 * - A gravação é atômica: arquivo temporário na mesma subpasta e `rename`. Quem lê vê o
 *   arquivo inteiro ou nenhum. O temporário que sobrar de uma queda aparece na listagem.
 */

const PHOTO_NAME = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";

/** Nome de uma versão copiada. */
export const PHOTO_FILE_NAME = new RegExp(`^${PHOTO_NAME}-[1-9][0-9]{0,4}\\.jpg$`);

/** Nome do arquivo temporário de uma gravação. */
const TEMP_FILE_NAME = new RegExp(`^${PHOTO_NAME}-[1-9][0-9]{0,4}\\.jpg\\.[0-9a-f]{16}\\.tmp$`);

const FOLDER_NAME = /^[0-9a-f]{2}$/;

/** Nome recusado ou subpasta que não é uma pasta de verdade. */
export class PhotoStorageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PhotoStorageError";
  }
}

export interface OpenedPhoto {
  size: number;
  /** Fecha o arquivo ao terminar ou ao ser destruído. */
  stream: Readable;
}

export interface StoredFile {
  name: string;
  size: number;
  modifiedAt: Date;
  /** Sobra de uma gravação interrompida: não é uma foto, só serve para apagar. */
  temporary: boolean;
}

export interface PhotoStorage {
  /** Grava o arquivo inteiro, por cima do que houver com o mesmo nome. */
  write(name: string, content: Uint8Array): Promise<void>;
  /** null quando o arquivo não existe. */
  open(name: string): Promise<OpenedPhoto | null>;
  /** Apaga uma foto ou a sobra de uma gravação; o que já não existe não é erro. */
  delete(name: string): Promise<void>;
  /**
   * Os arquivos guardados, todos ou os de uma subpasta (os dois primeiros caracteres do nome);
   * o que não tem nome de foto ou de sobra fica de fora.
   */
  list(folder?: string): AsyncIterable<StoredFile>;
}

/** Nome do arquivo de uma versão: o id da foto e a largura. */
export function photoFileName(id: string, width: number): string {
  const name = `${id}-${width}.jpg`;
  if (!PHOTO_FILE_NAME.test(name)) throw new PhotoStorageError("nome de foto inválido");
  return name;
}

function hasCode(err: unknown, ...codes: string[]): boolean {
  return codes.includes((err as NodeJS.ErrnoException | null)?.code ?? "");
}

/**
 * Confere se dá para gravar na pasta das fotos: cria e apaga um arquivo. A pasta não é
 * criada aqui: a que falta é um volume que não foi montado. Devolve o que falta, ou null.
 */
export async function storageProblem(root: string): Promise<string | null> {
  const probe = path.join(root, `.escrita-${randomBytes(8).toString("hex")}`);
  try {
    if (!(await stat(root)).isDirectory()) return "o caminho não é uma pasta";
    await (await open(probe, "wx", 0o600)).close();
    await unlink(probe);
    return null;
  } catch (err) {
    if (hasCode(err, "ENOENT")) {
      return "a pasta não existe; no Compose, atualize o compose.yaml, que a monta no worker";
    }
    if (hasCode(err, "EACCES", "EPERM", "EROFS")) {
      return "sem permissão de escrita; no Compose, o serviço media-init dá a pasta ao usuário da imagem";
    }
    throw err;
  }
}

/** Armazenamento num diretório local (MEDIA_DIR). */
export function createDiskStorage(root: string): PhotoStorage {
  const base = path.resolve(root);

  /** Caminho de um arquivo, só para um nome aceito numa subpasta que não seja um link. */
  async function pathOf(name: string, ...accepted: RegExp[]): Promise<string> {
    if (!accepted.some((pattern) => pattern.test(name))) {
      throw new PhotoStorageError("nome de arquivo recusado");
    }
    const folder = path.join(base, name.slice(0, 2));
    try {
      if (!(await lstat(folder)).isDirectory()) {
        throw new PhotoStorageError("a subpasta das fotos não é uma pasta");
      }
    } catch (err) {
      if (!hasCode(err, "ENOENT")) throw err;
    }
    return path.join(folder, name);
  }

  return {
    async write(name, content) {
      const target = await pathOf(name, PHOTO_FILE_NAME);
      await mkdir(path.dirname(target), { recursive: true });
      const temporary = `${target}.${randomBytes(8).toString("hex")}.tmp`;
      try {
        const handle = await open(temporary, "wx", 0o644);
        try {
          await handle.writeFile(content);
          // Sem isto, uma queda de energia pode deixar o nome definitivo num arquivo vazio.
          await handle.sync();
        } finally {
          await handle.close();
        }
        await rename(temporary, target);
      } catch (err) {
        await unlink(temporary).catch(() => {});
        throw err;
      }
    },

    async open(name) {
      const file = await pathOf(name, PHOTO_FILE_NAME);
      let handle: Awaited<ReturnType<typeof open>>;
      try {
        handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      } catch (err) {
        if (hasCode(err, "ENOENT")) return null;
        if (hasCode(err, "ELOOP")) throw new PhotoStorageError("o arquivo da foto é um link");
        throw err;
      }
      const stats = await handle.stat();
      if (!stats.isFile()) {
        await handle.close();
        return null;
      }
      return { size: stats.size, stream: handle.createReadStream() };
    },

    async delete(name) {
      const file = await pathOf(name, PHOTO_FILE_NAME, TEMP_FILE_NAME);
      try {
        await unlink(file);
      } catch (err) {
        if (!hasCode(err, "ENOENT")) throw err;
      }
    },

    async *list(only) {
      const folders = only === undefined ? await readdirEntries(base) : [];
      const names = folders.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
      if (only !== undefined) names.push(only);
      for (const folder of names) {
        if (!FOLDER_NAME.test(folder)) continue;
        for (const entry of await subfolderEntries(path.join(base, folder))) {
          const temporary = TEMP_FILE_NAME.test(entry.name);
          if (!entry.isFile() || !entry.name.startsWith(folder)) continue;
          if (!temporary && !PHOTO_FILE_NAME.test(entry.name)) continue;
          try {
            const stats = await lstat(path.join(base, folder, entry.name));
            yield { name: entry.name, size: stats.size, modifiedAt: stats.mtime, temporary };
          } catch (err) {
            // Apagado entre a listagem e a consulta.
            if (!hasCode(err, "ENOENT")) throw err;
          }
        }
      }
    },
  };
}

/** O conteúdo de uma subpasta de verdade; vazio se ela não existe ou é um link. */
async function subfolderEntries(folder: string) {
  try {
    if (!(await lstat(folder)).isDirectory()) return [];
    return await readdirEntries(folder);
  } catch (err) {
    if (hasCode(err, "ENOENT")) return [];
    throw err;
  }
}

/** O conteúdo de uma pasta; vazio se ela não existe. A pasta das fotos pode ser um link. */
async function readdirEntries(folder: string) {
  try {
    return await readdir(folder, { withFileTypes: true });
  } catch (err) {
    if (hasCode(err, "ENOENT")) return [];
    throw err;
  }
}
