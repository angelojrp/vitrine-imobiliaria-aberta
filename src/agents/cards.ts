import { readFileSync } from "node:fs";

/**
 * O componente que mostra as ofertas em cards na conversa (ADR-016), pela extensão MCP Apps: um
 * recurso `ui://`, ligado à ferramenta por `_meta`. Quem não tem o componente ignora o `_meta` e
 * segue com o texto e o `structuredContent`, que não mudam.
 */

/** Os hosts guardam o componente pelo endereço: uma mudança que quebre pede `v2`. */
export const CARDS_URI = "ui://vitrine/offer-cards-v1.html";
export const CARDS_MIME_TYPE = "text/html;profile=mcp-app";

const HTML = readFileSync(
  new URL("../../templates/agent/offer-cards.html", import.meta.url),
  "utf8",
);

const RESOURCE = {
  uri: CARDS_URI,
  name: "offer-cards",
  title: "Ofertas em cards",
  mimeType: CARDS_MIME_TYPE,
};

/** `_meta` da ferramenta: o padrão do MCP Apps e o nome que o ChatGPT também aceita. */
export const CARDS_TOOL_META = {
  ui: { resourceUri: CARDS_URI },
  "openai/outputTemplate": CARDS_URI,
};

export const listCards = () => [RESOURCE];

/**
 * O recurso lido. O componente só busca fora dele as fotos, que são as cópias da própria
 * vitrine; não faz `fetch` nem abre iframe. `domain` é a origem pedida para publicar o plugin.
 */
export function readCards(publicUrl: string) {
  return {
    uri: CARDS_URI,
    mimeType: CARDS_MIME_TYPE,
    text: HTML,
    _meta: {
      ui: {
        csp: { connectDomains: [], resourceDomains: [publicUrl] },
        ...(publicUrl.startsWith("https://") ? { domain: publicUrl } : {}),
        // Sem borda do host: a busca vazia não deixa uma moldura em branco.
        prefersBorder: false,
      },
    },
  };
}
