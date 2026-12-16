/**
 * O pedaço do DOM que o componente dos cards usa, para rodá-lo sem navegador e sem dependência
 * nova. Não interpreta HTML: o que entra por `append` ou `textContent` é texto.
 */

type Listener = (event: { preventDefault: () => void }) => void;

export class FakeElement {
  children: FakeElement[] = [];
  readonly style = { padding: "", setProperty: (_name: string, _value: string) => {} };
  private parent: FakeElement | null = null;
  private text = "";
  private readonly attributes = new Map<string, string>();
  private readonly listeners = new Map<string, Listener>();

  constructor(
    readonly tagName: string,
    private readonly document: FakeDocument,
  ) {}

  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value));
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }

  append(...nodes: (FakeElement | string)[]) {
    for (const node of nodes) {
      const child = typeof node === "string" ? this.document.textNode(node) : node;
      child.parent = this;
      this.children.push(child);
    }
  }
  replaceChildren() {
    this.children = [];
    this.text = "";
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((node) => node !== this);
  }

  get textContent(): string {
    return this.text + this.children.map((child) => child.textContent).join("");
  }
  set textContent(value: string) {
    this.children = [];
    this.text = value;
  }

  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, listener);
  }
  /** Dispara o evento; devolve false quando a ação padrão foi impedida. */
  dispatch(type: string): boolean {
    let allowed = true;
    this.listeners.get(type)?.({
      preventDefault: () => {
        allowed = false;
      },
    });
    return allowed;
  }
  click() {
    return this.dispatch("click");
  }
  focus() {
    this.document.activeElement = this;
  }

  /** Este elemento e os descendentes que passam no teste, na ordem do documento. */
  find(test: (node: FakeElement) => boolean): FakeElement[] {
    const below = this.children.flatMap((child) => child.find(test));
    return test(this) ? [this, ...below] : below;
  }
  querySelector(tag: string) {
    return this.find((node) => node.tagName === tag)[0] ?? null;
  }
  getBoundingClientRect() {
    return { height: 0 };
  }
}

export class FakeDocument {
  activeElement: FakeElement | null = null;
  readonly documentElement = new FakeElement("html", this);
  readonly body = new FakeElement("body", this);
  readonly app = new FakeElement("main", this);

  createElement(tag: string) {
    return new FakeElement(tag, this);
  }
  textNode(text: string) {
    const node = new FakeElement("#text", this);
    node.textContent = text;
    return node;
  }
  getElementById(id: string) {
    return id === "app" ? this.app : null;
  }
}
