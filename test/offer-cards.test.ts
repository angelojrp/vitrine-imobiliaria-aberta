import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { readCards } from "../src/agents/cards.js";
import type { SearchResult } from "../src/agents/contract.js";
import { FakeDocument, type FakeElement } from "./helpers/fake-dom.js";

/**
 * O componente dos cards (ADR-013): o script do próprio recurso roda aqui, contra um host
 * simulado que fala MCP Apps, com os exemplos publicados do contrato.
 */

const example = (name: string): SearchResult =>
  JSON.parse(
    readFileSync(
      new URL(`./fixtures/marketplace-v1/agent-search/examples/${name}`, import.meta.url),
      "utf8",
    ),
  );

const script = /<script>([\s\S]*)<\/script>/.exec(readCards("https://vitrine.test").text)?.[1];

interface Message {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number };
}

/** O texto do elemento, com o espaço rígido do formato de moeda como espaço comum. */
const text = (node: FakeElement | undefined) => node?.textContent.replaceAll("\u00a0", " ");

const settle = () => new Promise((resolve) => setImmediate(resolve));

/** Sobe o componente; `linkResult` é a resposta do host a ui/open-link. */
async function open(linkResult: Record<string, unknown> = {}) {
  const document = new FakeDocument();
  const sent: Message[] = [];
  let listener: (event: unknown) => void = () => {};
  const parent = {
    postMessage(message: Message & { jsonrpc: string }) {
      expect(message.jsonrpc).toBe("2.0");
      sent.push(message);
      if (message.method === "ui/initialize") {
        reply(message.id, { protocolVersion: "2026-01-26", hostContext: { theme: "dark" } });
      }
      if (message.method === "ui/open-link") reply(message.id, linkResult);
    },
  };
  const deliver = (data: Record<string, unknown>, source: unknown = parent) =>
    listener({ source, data: { jsonrpc: "2.0", ...data } });
  const reply = (id: number | undefined, result: unknown) =>
    queueMicrotask(() => deliver({ id, result }));
  const window = {
    parent,
    addEventListener: (_type: string, handler: (event: unknown) => void) => {
      listener = handler;
    },
  };
  class ResizeObserver {
    constructor(private readonly callback: () => void) {}
    observe() {
      this.callback();
    }
  }
  runInNewContext(script as string, { window, document, ResizeObserver, URL, Intl, Date });
  await settle();
  const show = (result: unknown) =>
    deliver({ method: "ui/notifications/tool-result", params: { structuredContent: result } });
  return { document, app: document.app, sent, deliver, show };
}

const cards = (app: FakeElement) => app.find((node) => node.getAttribute("class") === "offer");
const buttons = (app: FakeElement) => app.find((node) => node.getAttribute("class") === "open");

/** Ofertas do exemplo repetidas, com títulos diferentes. */
function many(count: number, total = count, offset = 0): SearchResult {
  const found = example("result-found.json");
  const [first] = found.offers;
  if (!first) throw new Error("exemplo sem ofertas");
  const offers = Array.from({ length: count }, (_, index) => ({
    ...first,
    title: `Oferta ${index + 1}`,
  }));
  return { ...found, offers, total, offset };
}

describe("ponte com o host", () => {
  it("apresenta-se como MCP Apps, avisa que começou e informa a altura", async () => {
    const { sent, document } = await open();
    expect(sent.map((message) => message.method)).toEqual([
      "ui/initialize",
      "ui/notifications/initialized",
      "ui/notifications/size-changed",
    ]);
    expect(sent[0]?.params).toMatchObject({
      protocolVersion: "2026-01-26",
      appInfo: { name: "vitrine-offer-cards" },
      appCapabilities: {},
    });
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
  });

  it("responde ao encerramento e ignora mensagem que não vem do host", async () => {
    const { app, sent, deliver } = await open();
    deliver({ id: 9, method: "ui/resource-teardown", params: {} });
    expect(sent.at(-1)).toMatchObject({ id: 9, result: {} });
    deliver({ id: 10, method: "outro/pedido" });
    expect(sent.at(-1)).toMatchObject({ id: 10, error: { code: -32601 } });
    deliver(
      {
        method: "ui/notifications/tool-result",
        params: { structuredContent: example("result-found.json") },
      },
      {},
    );
    expect(cards(app)).toHaveLength(0);
  });
});

describe("cards", () => {
  it("cada oferta mostra preço com unidade, custos, lugar, anunciante e o botão do seu site", async () => {
    const { app, show, sent } = await open();
    const found = example("result-found.json");
    show(found);
    const [first, second] = cards(app);
    expect(cards(app)).toHaveLength(2);
    expect(text(first)).toContain("Venda · Apartamento");
    expect(text(first)).toContain("R$ 680.000 (preço total)");
    expect(text(first)).toContain("Centro, Porto Seguro - BA");
    expect(text(first)).toContain("92,5 m² construídos");
    expect(text(first)).toContain("Aceita FGTS");
    expect(text(first)).toContain("Condomínio: R$ 650 por mês");
    expect(text(first)).toContain("IPTU: R$ 1.800 por ano");
    expect(text(first)).toContain("Disponibilidade confirmada em 01/12/2026");
    expect(text(first)).toContain("Anunciante: Imobiliária Exemplo · CRECI J-00000");
    expect(text(second)).toContain("R$ 545.000");
    expect(text(second)).toContain("Anunciante: Corretora Modelo");

    for (const [index, button] of buttons(app).entries()) {
      expect(button.textContent).toBe("Ver anúncio original");
      expect(button.getAttribute("aria-label")).toContain("Ver anúncio original:");
      expect(button.click()).toBe(false); // o host abre, e não a navegação do iframe
      expect(sent.at(-1)).toMatchObject({
        method: "ui/open-link",
        params: { url: found.offers[index]?.url },
      });
    }
  });

  it("não deduz foto, característica, custo, CRECI nem data que faltam", async () => {
    const { app, show } = await open();
    show(example("result-found.json"));
    const [, second] = cards(app);
    expect(second?.find((node) => node.tagName === "img")).toHaveLength(0);
    expect(text(second)).toContain("Condomínio: não informado");
    expect(text(second)).toContain("IPTU: não informado");
    for (const absent of ["vaga", "terreno", "CRECI", "Disponibilidade", "R$ 0"]) {
      expect(text(second)).not.toContain(absent);
    }
  });

  it("a foto que não carrega sai do card", async () => {
    const { app, show } = await open();
    show(example("result-found.json"));
    const images = () => app.find((node) => node.tagName === "img");
    expect(images()).toHaveLength(1);
    images()[0]?.dispatch("error");
    expect(images()).toHaveLength(0);
  });

  it("aluguel é por mês, e o texto do anúncio entra como texto", async () => {
    const { app, show } = await open();
    const found = many(1);
    const [offer] = found.offers;
    Object.assign(offer as object, {
      purpose: "rent",
      priceUnit: "month",
      price: 1100.5,
      title: "<img src=x onerror=alert(1)>",
      photo: null,
    });
    show(found);
    expect(text(app)).toContain("R$ 1.100,50 por mês");
    expect(text(app)).toContain("<img src=x onerror=alert(1)>");
    expect(app.find((node) => node.tagName === "img")).toHaveLength(0);
  });

  it("endereço fora da origem do site fica sem botão", async () => {
    const { app, show } = await open();
    for (const url of ["https://outro.test/imoveis/1", "javascript:alert(1)", "não é url"]) {
      const found = many(1);
      Object.assign(found.offers[0] as object, { url });
      show(found);
      expect(cards(app)).toHaveLength(1);
      expect(buttons(app)).toHaveLength(0);
    }
  });

  it("quando o host não abre o link, o endereço aparece para copiar", async () => {
    const { app, show } = await open({ isError: true });
    const found = example("result-found.json");
    show(found);
    buttons(app)[0]?.click();
    await settle();
    expect(text(app)).toContain(`Copie o endereço: ${found.offers[0]?.url}`);
  });

  it("mostra quatro e revela o resto pelo botão, com o foco na primeira nova", async () => {
    const { app, show, document } = await open();
    show(many(7));
    const hidden = () => cards(app).filter((card) => card.getAttribute("hidden") !== null);
    expect(cards(app)).toHaveLength(7);
    expect(hidden()).toHaveLength(3);
    const [more] = app.find((node) => node.tagName === "button");
    expect(more?.textContent).toBe("Mostrar mais 3 ofertas");
    more?.click();
    expect(hidden()).toHaveLength(0);
    expect(app.find((node) => node.tagName === "button")).toHaveLength(0);
    expect(document.activeElement).toBe(buttons(app)[4]);
  });

  it("diz que há mais ofertas, e pede para refinar depois da 50ª", async () => {
    const { app, show } = await open();
    show(many(2, 23));
    expect(text(app)).toContain("Ofertas 1 a 2 de 23. Para ver outras, peça na conversa.");
    show(many(5, 80, 45));
    expect(text(app)).toContain("Ofertas 46 a 50 de 80. Para ver outras, refine a busca.");
  });
});

describe("estados sem card", () => {
  it("a busca vazia e completa não mostra nada", async () => {
    const { app, show } = await open();
    show(example("result-found.json"));
    show(example("result-empty.json"));
    expect(app.children).toHaveLength(0);
  });

  it.each(["result-empty-partial.json", "result-needs-refinement.json", "result-unavailable.json"])(
    "%s: mostra só a mensagem da vitrine",
    async (name) => {
      const { app, show } = await open();
      const result = example(name);
      show(result);
      expect(cards(app)).toHaveLength(0);
      expect(text(app)).toBe(result.message);
    },
  );

  it("a busca parcial mostra a limitação acima dos cards", async () => {
    const { app, show } = await open();
    const result = example("result-found-partial.json");
    show(result);
    expect(app.children[0]?.getAttribute("role")).toBe("status");
    expect(app.children[0]?.textContent).toBe(result.message);
    expect(cards(app)).toHaveLength(1);
  });

  it("resultado sem o formato esperado não mostra nada", async () => {
    const { app, show } = await open();
    show(undefined);
    show({ status: "results" });
    expect(app.children).toHaveLength(0);
  });
});
