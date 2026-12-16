import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Liquid } from "liquidjs";
import { registerFilters } from "./filters.js";

/** Templates públicos embutidos: o tema padrão e a referência para os temas. */
export const BUILTIN_PUBLIC_TEMPLATES = fileURLToPath(
  new URL("../../templates/public", import.meta.url),
);

export interface EngineOptions {
  /** Diretório do tema do operador (THEME_DIR) ou null. */
  themeDir: string | null;
  /**
   * Usa os templates do tema. Falso quando o tema é incompatível ou não declara
   * themeApi (ADR-006, item 1). Padrão: true.
   */
  themeTemplates?: boolean;
  /** Resolve o filtro `asset_url`; sem ele, o filtro devolve vazio. */
  themeAssetUrl?: (relativePath: string) => string | null;
  /** Cache dos templates compilados (desligue em testes que trocam arquivos). */
  cache?: boolean;
}

/**
 * Lista de diretórios em ordem de prioridade: primeiro THEME_DIR/templates, depois os
 * templates embutidos (ADR-001, item 2; ADR-006).
 */
export function templateRoots(themeDir: string | null): string[] {
  const roots: string[] = [];
  if (themeDir) {
    const themeTemplates = path.resolve(themeDir, "templates");
    if (existsSync(themeTemplates)) roots.push(themeTemplates);
  }
  roots.push(BUILTIN_PUBLIC_TEMPLATES);
  return roots;
}

/**
 * Motor Liquid das páginas públicas. Escapa toda saída por padrão; `include` e
 * `render` só resolvem nomes dentro da lista de diretórios (sem `..` nem caminho
 * absoluto); só propriedades próprias dos objetos são acessíveis. O painel tem o
 * próprio motor, sem os templates do tema.
 */
export function createPublicEngine(options: EngineOptions): Liquid {
  const roots = templateRoots(options.themeTemplates === false ? null : options.themeDir);
  const engine = new Liquid({
    root: roots,
    partials: roots,
    layouts: roots,
    extname: ".liquid",
    outputEscape: "escape",
    relativeReference: false,
    ownPropertyOnly: true,
    strictFilters: true,
    jsTruthy: false,
    cache: options.cache ?? true,
  });
  registerFilters(engine, options.themeAssetUrl ?? (() => null));
  return engine;
}
