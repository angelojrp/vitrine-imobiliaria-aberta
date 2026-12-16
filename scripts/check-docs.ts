/**
 * docs-check: confere a documentação do repositório.
 *
 * - Links relativos dos Markdown: o arquivo existe e a âncora (#...) existe no destino.
 * - Blueprints YAML (architecture/): os caminhos relativos citados (parent, handbook,
 *   decisions, file e qualquer valor ./ ou ../ terminado em .md, .yaml ou .yml) existem.
 * - Seções com `status: implemented`: os caminhos de `layout`, `expected`, `module`,
 *   `modules` e `entry` existem, exceto os itens marcados "(planned".
 * - Landing page (site/*.html): arquivos e âncoras das páginas, e os links para este
 *   repositório no GitHub, conferidos contra os arquivos locais. Outros endereços são
 *   conferidos pela rede em .github/workflows/pages.yml.
 *
 * Uso: tsx scripts/check-docs.ts [raiz]. Sai com código 1 se houver erro.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

const IGNORED_DIRS = new Set([".git", "node_modules", "dist", "coverage", ".claude"]);

function walk(dir: string, accept: (file: string) => boolean, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!IGNORED_DIRS.has(entry.name)) walk(path.join(dir, entry.name), accept, out);
    } else if (accept(entry.name)) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

// ── Markdown ─────────────────────────────────────────────────────────────────

/** Texto sem blocos de código e sem código inline, preservando as quebras de linha. */
function stripCode(markdown: string): string {
  return markdown
    .replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, (block) => block.replace(/[^\n]/g, " "))
    .replace(/`[^`\n]*`/g, (code) => " ".repeat(code.length));
}

/** Âncora no formato do GitHub para o texto de um título. */
export function githubSlug(heading: string): string {
  const text = heading
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/[`*_~]/g, "")
    .trim()
    .toLowerCase();
  return text.replace(/[^\p{L}\p{N}\s-]/gu, "").replace(/\s/g, "-");
}

const anchorCache = new Map<string, Set<string>>();

function anchorsOf(file: string): Set<string> {
  const cached = anchorCache.get(file);
  if (cached) return cached;
  const anchors = new Set<string>();
  const counts = new Map<string, number>();
  const text = readFileSync(file, "utf8").replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, "");
  for (const match of text.matchAll(/^#{1,6}\s+(.+?)\s*#*\s*$/gm)) {
    const base = githubSlug(match[1] ?? "");
    const n = counts.get(base) ?? 0;
    counts.set(base, n + 1);
    anchors.add(n === 0 ? base : `${base}-${n}`);
  }
  for (const match of text.matchAll(/<a\s+(?:id|name)="([^"]+)"/g)) anchors.add(match[1] ?? "");
  anchorCache.set(file, anchors);
  return anchors;
}

const LINK = /!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;

function checkMarkdown(file: string, root: string, errors: string[]): void {
  const text = stripCode(readFileSync(file, "utf8"));
  const rel = path.relative(root, file);
  for (const match of text.matchAll(LINK)) {
    const target = match[1] ?? "";
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//")) continue;
    const line = text.slice(0, match.index).split("\n").length;
    const [rawPath = "", anchor] = target.split("#", 2);
    const filePath = decodeURIComponent(rawPath);
    if (filePath.startsWith("/")) {
      errors.push(`${rel}:${line}: link absoluto não é verificável: ${target}`);
      continue;
    }
    const resolved = filePath === "" ? file : path.resolve(path.dirname(file), filePath);
    if (!existsSync(resolved)) {
      errors.push(`${rel}:${line}: link quebrado: ${target}`);
      continue;
    }
    if (anchor && resolved.endsWith(".md") && statSync(resolved).isFile()) {
      if (!anchorsOf(resolved).has(decodeURIComponent(anchor).toLowerCase())) {
        errors.push(`${rel}:${line}: âncora inexistente: ${target}`);
      }
    }
  }
}

// ── Blueprints ───────────────────────────────────────────────────────────────

const REFERENCE_KEYS = new Set(["parent", "handbook", "decisions", "file"]);
const IMPLEMENTED_PATH_KEYS = new Set(["layout", "expected", "module", "modules", "entry"]);

const DOC_FILE = /\.(md|ya?ml)$/;

/** Referência a outro documento: valor ./ ou ../, ou valor de parent, handbook, decisions e file. */
function isDocReference(key: string, value: string): boolean {
  if (!DOC_FILE.test(value) || /^[a-z][a-z0-9+.-]*:/i.test(value)) return false;
  return /^\.\.?\//.test(value) || REFERENCE_KEYS.has(key);
}

/** Caminhos no início de um item de layout ("src/web.ts — ...", "a.json / b.json — ..."). */
export function layoutPaths(item: string): string[] {
  if (item.includes("(planned")) return [];
  const head = item.split(" — ")[0] ?? "";
  return head
    .split(/\s+\/\s+|,\s+/)
    .map((p) => p.trim())
    .filter((p) => /^[\w.][\w./-]*$/.test(p));
}

function checkYamlNode(
  node: unknown,
  ctx: { file: string; root: string; errors: string[]; key: string; implemented: boolean },
): void {
  const rel = path.relative(ctx.root, ctx.file);
  if (typeof node === "string") {
    if (isDocReference(ctx.key, node)) {
      if (!existsSync(path.resolve(path.dirname(ctx.file), node))) {
        ctx.errors.push(`${rel}: caminho inexistente em ${ctx.key}: ${node}`);
      }
    } else if (ctx.implemented && IMPLEMENTED_PATH_KEYS.has(ctx.key)) {
      for (const p of layoutPaths(node)) {
        if (!existsSync(path.resolve(ctx.root, p))) {
          ctx.errors.push(`${rel}: seção implemented cita caminho inexistente em ${ctx.key}: ${p}`);
        }
      }
    }
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) checkYamlNode(item, ctx);
    return;
  }
  if (node && typeof node === "object") {
    const record = node as Record<string, unknown>;
    const implemented = ctx.implemented || record.status === "implemented";
    for (const [key, value] of Object.entries(record)) {
      checkYamlNode(value, { ...ctx, key, implemented });
    }
  }
}

function checkBlueprint(file: string, root: string, errorList: string[]): void {
  let doc: unknown;
  try {
    doc = parseYaml(readFileSync(file, "utf8"));
  } catch (err) {
    errorList.push(`${path.relative(root, file)}: YAML inválido: ${(err as Error).message}`);
    return;
  }
  checkYamlNode(doc, { file, root, errors: errorList, key: "", implemented: false });
}

// ── Landing page ─────────────────────────────────────────────────────────────

const REPOSITORY = "https://github.com/angelojrp/vitrine-imobiliaria-aberta";

/** Arquivo local de um link para este repositório no GitHub; null se não aponta para um arquivo. */
function repositoryFile(url: string): string | null {
  if (url === REPOSITORY) return "README.md";
  const match = /^\/(?:blob|tree)\/develop\/(.+)$/.exec(url.slice(REPOSITORY.length));
  return url.startsWith(REPOSITORY) && match ? decodeURIComponent(match[1] ?? "") : null;
}

function checkPage(file: string, root: string, errors: string[]): void {
  const html = readFileSync(file, "utf8").replace(/<!--[\s\S]*?-->/g, (c) =>
    c.replace(/[^\n]/g, " "),
  );
  const rel = path.relative(root, file);
  for (const match of html.matchAll(/\s(?:href|src)="([^"]*)"/g)) {
    const target = match[1] ?? "";
    const line = html.slice(0, match.index).split("\n").length;
    const [address = "", anchor] = target.split("#", 2);
    let resolved: string;
    if (/^[a-z][a-z0-9+.-]*:/i.test(target)) {
      const local = repositoryFile(address);
      if (local === null) continue;
      resolved = path.resolve(root, local);
    } else if (address.startsWith("/")) {
      errors.push(`${rel}:${line}: caminho absoluto não funciona na subpasta do Pages: ${target}`);
      continue;
    } else {
      resolved = address === "" ? file : path.resolve(path.dirname(file), address);
      if (address.endsWith("/")) resolved = path.join(resolved, "index.html");
    }
    if (!existsSync(resolved)) {
      errors.push(`${rel}:${line}: link quebrado: ${target}`);
      continue;
    }
    if (anchor === undefined || !statSync(resolved).isFile()) continue;
    const found = resolved.endsWith(".md")
      ? anchorsOf(resolved).has(decodeURIComponent(anchor).toLowerCase())
      : readFileSync(resolved, "utf8").includes(` id="${anchor}"`);
    if (!found) errors.push(`${rel}:${line}: âncora inexistente: ${target}`);
  }
}

// ── Entrada ──────────────────────────────────────────────────────────────────

export function checkDocs(root: string): string[] {
  anchorCache.clear();
  const errorList: string[] = [];
  for (const file of walk(root, (name) => name.endsWith(".md"))) {
    checkMarkdown(file, root, errorList);
  }
  const architecture = path.join(root, "architecture");
  if (existsSync(architecture)) {
    for (const file of walk(architecture, (name) => /\.ya?ml$/.test(name))) {
      checkBlueprint(file, root, errorList);
    }
  }
  const site = path.join(root, "site");
  if (existsSync(site)) {
    for (const file of walk(site, (name) => name.endsWith(".html"))) {
      checkPage(file, root, errorList);
    }
  }
  return errorList;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const root = path.resolve(process.argv[2] ?? path.join(path.dirname(process.argv[1]), ".."));
  const problems = checkDocs(root);
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem);
    console.error(`\ndocs-check: ${problems.length} problema(s).`);
    process.exit(1);
  }
  console.log("docs-check: links, âncoras, landing page e caminhos dos blueprints em ordem.");
}
