import { escapeHtml } from "../seo/head.js";
import { safeThemeUrl } from "../theme/identity.js";

/**
 * Markdown restrito do termo de adesão (ADR-012, item 5): títulos, parágrafos, listas,
 * citação, negrito e links. Todo texto sai escapado, e nenhum HTML digitado vale como HTML:
 * as únicas tags da saída são as que este arquivo escreve.
 */

/** Link do texto: https, caminho da própria vitrine ou mailto. Outro esquema não vira link. */
function safeLink(url: string): string | null {
  if (/^mailto:[^\s@<>"'?&]+@[^\s@<>"'?&]+$/i.test(url)) return url;
  return safeThemeUrl(url);
}

const LINK = /\[([^[\]\n]+)\]\(([^()\s]+)\)/g;

function renderBold(text: string): string {
  const parts = text.split("**");
  // Número par de partes: sobrou um ** sem par, que continua como texto.
  const unpaired = parts.length % 2 === 0 ? parts.pop() : undefined;
  const html = parts
    .map((part, i) => {
      if (i % 2 === 0) return escapeHtml(part);
      return part === "" ? "****" : `<strong>${escapeHtml(part)}</strong>`;
    })
    .join("");
  return unpaired === undefined ? html : `${html}**${escapeHtml(unpaired)}`;
}

function renderInline(text: string): string {
  let html = "";
  let last = 0;
  for (const match of text.matchAll(LINK)) {
    const url = safeLink(match[2] ?? "");
    if (url === null) continue;
    html += renderBold(text.slice(last, match.index));
    html += `<a href="${escapeHtml(url)}">${renderBold(match[1] ?? "")}</a>`;
    last = match.index + match[0].length;
  }
  return html + renderBold(text.slice(last));
}

type Block =
  | { kind: "heading"; level: number; text: string }
  | { kind: "paragraph" | "quote"; lines: string[] }
  | { kind: "ul" | "ol"; start: number; items: string[][] };

function parseBlocks(source: string): Block[] {
  const blocks: Block[] = [];
  let open: Block | null = null;
  const start = (block: Block) => {
    blocks.push(block);
    open = block;
  };
  for (const raw of source.split("\n")) {
    const line = raw.trim();
    const current = open as Block | null;
    if (line === "") {
      // A linha em branco fecha o parágrafo e a citação; a lista continua no item seguinte.
      if (current?.kind === "paragraph" || current?.kind === "quote") open = null;
      else if (current && "items" in current) current.items.push([]);
      continue;
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      blocks.push({
        kind: "heading",
        level: heading[1]?.length ?? 1,
        text: (heading[2] ?? "").replace(/\s#+$/, ""),
      });
      open = null;
      continue;
    }
    if (line.startsWith(">")) {
      const text = line.slice(1).trim();
      if (current?.kind === "quote") current.lines.push(text);
      else start({ kind: "quote", lines: [text] });
      continue;
    }
    const item = /^(?:([-*])|(\d{1,4})[.)])\s+(.+)$/.exec(line);
    if (item) {
      const kind = item[1] ? "ul" : "ol";
      const text = item[3] ?? "";
      if (current?.kind === kind && "items" in current) {
        if (current.items.at(-1)?.length === 0) current.items.pop();
        current.items.push([text]);
      } else {
        start({ kind, start: item[2] ? Number(item[2]) : 1, items: [[text]] });
      }
      continue;
    }
    // Linha comum: continua o bloco aberto, ou o item da lista se não houve linha em branco.
    if (current && "items" in current && current.items.at(-1)?.length) {
      current.items.at(-1)?.push(line);
    } else if (current && "lines" in current) {
      current.lines.push(line);
    } else {
      start({ kind: "paragraph", lines: [line] });
    }
  }
  return blocks;
}

function renderBlock(block: Block): string {
  if ("text" in block) {
    // O h1 é o título da página: # vira h2, ## vira h3 e os demais, h4.
    const tag = `h${Math.min(block.level + 1, 4)}`;
    return `<${tag}>${renderInline(block.text)}</${tag}>`;
  }
  if ("lines" in block) {
    const html = `<p>${renderInline(block.lines.join(" "))}</p>`;
    return block.kind === "quote" ? `<blockquote>${html}</blockquote>` : html;
  }
  const items = block.items
    .filter((lines) => lines.length > 0)
    .map((lines) => `<li>${renderInline(lines.join(" "))}</li>`)
    .join("\n");
  const start = block.kind === "ol" && block.start !== 1 ? ` start="${block.start}"` : "";
  return `<${block.kind}${start}>\n${items}\n</${block.kind}>`;
}

/** HTML pronto e escapado do texto do termo. */
export function renderTermsHtml(source: string): string {
  return parseBlocks(source).map(renderBlock).join("\n");
}

/** Os textos do bloco, como renderBlock os entrega a renderInline. */
function inlineTexts(block: Block): string[] {
  if ("text" in block) return [block.text];
  if ("lines" in block) return [block.lines.join(" ")];
  return block.items.map((lines) => lines.join(" "));
}

/**
 * Campos do modelo por preencher: todo `[texto]` que não sai como link. `[NOME](a preencher)`
 * também é um campo, porque o renderizador não faz dele um link. Enquanto houver um, o termo
 * não é publicado.
 */
export function findPlaceholders(source: string): string[] {
  const text = parseBlocks(source)
    .flatMap(inlineTexts)
    .map((inline) =>
      inline.replace(LINK, (link, _label, url: string) => (safeLink(url) ? "" : link)),
    )
    .join("\n\n");
  const found = [...text.matchAll(/\[[^[\]]+\]/g)].map((m) => m[0].replace(/\s+/g, " "));
  return [...new Set(found)];
}
