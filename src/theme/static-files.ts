import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

/**
 * Estáticos do tema (`THEME_DIR/static`, servidos em /tema/) e da vitrine (`assets/`,
 * servidos em /assets/). Só as extensões da lista; caminhos com `..`, absolutos,
 * ocultos ou que escapam do diretório por link simbólico são recusados (ADR-006, item 3).
 */
export const STATIC_CONTENT_TYPES: Readonly<Record<string, string>> = {
  css: "text/css; charset=utf-8",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  svg: "image/svg+xml",
  woff2: "font/woff2",
};

export function extensionOf(relativePath: string): string {
  return path.posix.extname(relativePath).slice(1).toLowerCase();
}

/** Caminho relativo seguro: sem `..`, `.`, segmentos ocultos, barras invertidas ou NUL. */
export function isSafeRelativePath(relativePath: string): boolean {
  if (relativePath.length === 0 || relativePath.length > 200) return false;
  if (relativePath.startsWith("/") || /[\\\0]/.test(relativePath)) return false;
  return relativePath.split("/").every((segment) => segment.length > 0 && !segment.startsWith("."));
}

/** Diretório de estáticos com resolução segura e versão por conteúdo para o cache. */
export class StaticDir {
  private readonly realRoot: string | null;
  private readonly versions = new Map<string, string | null>();

  constructor(
    root: string | null,
    /** Extensões aceitas; por padrão, a lista do ADR-006. */
    private readonly allowed: ReadonlySet<string> = new Set(Object.keys(STATIC_CONTENT_TYPES)),
  ) {
    let real: string | null = null;
    if (root) {
      try {
        real = statSync(root).isDirectory() ? realpathSync(root) : null;
      } catch {
        real = null;
      }
    }
    this.realRoot = real;
  }

  get available(): boolean {
    return this.realRoot !== null;
  }

  /** Caminho absoluto do arquivo, ou null se recusado ou inexistente. */
  resolve(relativePath: string): string | null {
    if (!this.realRoot || !isSafeRelativePath(relativePath)) return null;
    if (!this.allowed.has(extensionOf(relativePath))) return null;
    let real: string;
    try {
      real = realpathSync(path.join(this.realRoot, relativePath));
      if (!statSync(real).isFile()) return null;
    } catch {
      return null;
    }
    return real.startsWith(this.realRoot + path.sep) ? real : null;
  }

  /** Versão curta do conteúdo (para `?v=`), ou null se o arquivo é recusado. */
  version(relativePath: string): string | null {
    if (this.versions.has(relativePath)) return this.versions.get(relativePath) ?? null;
    const file = this.resolve(relativePath);
    const version = file ? contentVersion(readFileSync(file)) : null;
    this.versions.set(relativePath, version);
    return version;
  }

  /** URL pública com versão, ou null se o arquivo é recusado. */
  url(prefix: string, relativePath: string): string | null {
    const version = this.version(relativePath);
    if (version === null) return null;
    const encoded = relativePath.split("/").map(encodeURIComponent).join("/");
    return `${prefix}${encoded}?v=${version}`;
  }
}

export function contentVersion(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex").slice(0, 12);
}
