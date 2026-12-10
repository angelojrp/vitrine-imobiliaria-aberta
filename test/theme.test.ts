import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BUILTIN_PUBLIC_TEMPLATES,
  createPublicEngine,
  templateRoots,
} from "../src/theme/engine.js";
import { loadTheme } from "../src/theme/identity.js";
import { buildPresentation } from "../src/theme/presentation.js";
import { buildHomeView } from "../src/views/home.js";

const presentation = buildPresentation(loadTheme(null));
const homeContext = {
  currentPath: "/",
  searchTextEnabled: true,
  site: presentation.site,
  home: presentation.home,
};

describe("motor Liquid público", () => {
  let themeDir: string;

  beforeEach(() => {
    themeDir = mkdtempSync(path.join(tmpdir(), "vitrine-tema-"));
    mkdirSync(path.join(themeDir, "templates"));
  });

  afterEach(() => rmSync(themeDir, { recursive: true, force: true }));

  it("escapa a saída por padrão", async () => {
    const engine = createPublicEngine({ themeDir: null });
    const html = await engine.parseAndRender("{{ nome }}", { nome: '<script>alert("x")</script>' });
    expect(html).toBe("&lt;script&gt;alert(&#34;x&#34;)&lt;/script&gt;");
  });

  it("procura primeiro no tema e depois nos embutidos", async () => {
    expect(templateRoots(themeDir)).toEqual([
      path.join(themeDir, "templates"),
      BUILTIN_PUBLIC_TEMPLATES,
    ]);
    writeFileSync(
      path.join(themeDir, "templates", "home.liquid"),
      "{% layout 'layout' %}{% block content %}<p>Tema próprio</p>{% endblock %}",
    );
    const engine = createPublicEngine({ themeDir, cache: false });
    const html = await engine.renderFile("home", buildHomeView(homeContext));
    expect(html).toContain("<p>Tema próprio</p>");
    // O layout não foi sobrescrito: vem do tema embutido.
    expect(html).toContain('<html lang="pt-BR">');
  });

  it("ignora THEME_DIR sem a pasta templates", () => {
    rmSync(path.join(themeDir, "templates"), { recursive: true });
    expect(templateRoots(themeDir)).toEqual([BUILTIN_PUBLIC_TEMPLATES]);
  });

  it("não inclui arquivos fora da lista de diretórios", async () => {
    writeFileSync(path.join(themeDir, "segredo.liquid"), "SEGREDO");
    const engine = createPublicEngine({ themeDir, cache: false });
    await expect(engine.parseAndRender("{% include '../segredo' %}")).rejects.toThrow();
    await expect(
      engine.parseAndRender(`{% include '${path.join(themeDir, "segredo")}' %}`),
    ).rejects.toThrow();
    await expect(engine.parseAndRender("{% render '../segredo' %}")).rejects.toThrow();
  });

  it("não expõe propriedades herdadas dos objetos", async () => {
    const engine = createPublicEngine({ themeDir: null });
    const html = await engine.parseAndRender("[{{ obj.constructor }}][{{ obj.toString }}]", {
      obj: {},
    });
    expect(html).toBe("[][]");
  });

  it("renderiza o início com lista de municípios escapada", async () => {
    const engine = createPublicEngine({ themeDir: null });
    const data = buildHomeView(homeContext);
    data.home.cities.push({ name: "<b>Cidade</b>", state: "SP", url: "/sp/cidade", offerCount: 2 });
    const html = await engine.renderFile("home", data);
    expect(html).toContain("&lt;b&gt;Cidade&lt;/b&gt; - SP</a> (2)");
    expect(html).not.toContain("Ainda não há ofertas");
  });

  it("ignora os templates do tema quando themeTemplates é falso", () => {
    const engine = createPublicEngine({ themeDir, themeTemplates: false });
    expect(engine.options.root).toEqual([BUILTIN_PUBLIC_TEMPLATES]);
  });

  it("mostra o campo de texto só com a busca textual ligada", async () => {
    const engine = createPublicEngine({ themeDir: null });
    const on = await engine.renderFile("home", buildHomeView(homeContext));
    expect(on).toContain('name="q"');
    const off = await engine.renderFile(
      "home",
      buildHomeView({ ...homeContext, searchTextEnabled: false }),
    );
    expect(off).not.toContain('name="q"');
    expect(off).toContain('href="/busca"');
  });
});
