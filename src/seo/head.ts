/**
 * Bloco de metadados do <head> das páginas públicas (ADR-004, blueprint `seo`): meta
 * description, canônica, robots, Open Graph e JSON-LD. A vitrine monta tudo e escapa cada
 * valor; o template só imprime o HTML pronto (`page.seo.headHtml`, ADR-006).
 */

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char);
}

export interface HeadInput {
  /** Título da página, sem o nome do site. */
  title: string;
  siteName: string;
  description: string;
  /** URL absoluta da canônica; null não emite a tag (páginas de status). */
  canonicalUrl: string | null;
  /** `noindex, follow` quando verdadeiro. */
  noindex: boolean;
  /** URL https da imagem do Open Graph, quando a página tem uma. */
  imageUrl: string | null;
  ogType: "website" | "article";
  /** Objeto schema.org; vira um <script type="application/ld+json">. */
  jsonLd: Record<string, unknown> | null;
}

/**
 * JSON-LD seguro dentro de <script>: `<`, `>` e `&` viram escapes unicode, e os
 * separadores de linha de U+2028 e U+2029 também. Nada do que vem do feed fecha a tag.
 */
export function jsonLdScript(data: Record<string, unknown>): string {
  const json = JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  return `<script type="application/ld+json">${json}</script>`;
}

/** Texto curto para meta description: espaços normalizados, até 160 caracteres. */
export function shortText(value: string, max = 160): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 3).trimEnd()}...` : flat;
}

export function renderHead(input: HeadInput): string {
  const description = escapeHtml(shortText(input.description));
  const title = escapeHtml(input.title);
  const lines = [`<meta name="description" content="${description}">`];
  if (input.noindex) lines.push('<meta name="robots" content="noindex, follow">');
  if (input.canonicalUrl) {
    lines.push(`<link rel="canonical" href="${escapeHtml(input.canonicalUrl)}">`);
  }
  lines.push(
    `<meta property="og:type" content="${input.ogType}">`,
    `<meta property="og:site_name" content="${escapeHtml(input.siteName)}">`,
    `<meta property="og:locale" content="pt_BR">`,
    `<meta property="og:title" content="${title}">`,
    `<meta property="og:description" content="${description}">`,
  );
  if (input.canonicalUrl) {
    lines.push(`<meta property="og:url" content="${escapeHtml(input.canonicalUrl)}">`);
  }
  if (input.imageUrl) {
    lines.push(`<meta property="og:image" content="${escapeHtml(input.imageUrl)}">`);
  }
  lines.push(
    `<meta name="twitter:card" content="${input.imageUrl ? "summary_large_image" : "summary"}">`,
  );
  if (input.jsonLd) lines.push(jsonLdScript(input.jsonLd));
  return lines.join("\n  ");
}
