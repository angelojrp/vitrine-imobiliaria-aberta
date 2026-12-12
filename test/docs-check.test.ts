import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkDocs, githubSlug, layoutPaths } from "../scripts/check-docs.js";

describe("docs-check", () => {
  let root: string;

  const write = (file: string, content: string) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  };

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "vitrine-docs-"));
    write("docs/alvo.md", "# Alvo\n\n## 10. Checklist de segurança\n\n## Seção *(planned)*\n");
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("o repositório passa", () => {
    expect(checkDocs(process.cwd())).toEqual([]);
  });

  it("aceita links e âncoras válidos e ignora código e URLs externas", () => {
    write(
      "README.md",
      [
        "[ok](docs/alvo.md#10-checklist-de-segurança)",
        "[ok](docs/alvo.md#seção-planned)",
        "[externo](https://example.com/x.md)",
        "`[código](nao-existe.md)`",
        "```\n[bloco](nao-existe.md)\n```",
        "[local](#título)",
        "# Título",
      ].join("\n"),
    );
    expect(checkDocs(root)).toEqual([]);
  });

  it("falha com link quebrado e âncora inexistente", () => {
    write("README.md", "texto\n[quebrado](docs/nao-existe.md)\n[âncora](docs/alvo.md#nada)\n");
    expect(checkDocs(root)).toEqual([
      "README.md:2: link quebrado: docs/nao-existe.md",
      "README.md:3: âncora inexistente: docs/alvo.md#nada",
    ]);
  });

  it("confere as referências dos blueprints", () => {
    write(
      "architecture/blueprint/b.yaml",
      [
        "parent: ../index.yaml",
        "decisions:",
        "  - ../../docs/alvo.md",
        "  - ../../docs/sumiu.md",
      ].join("\n"),
    );
    write("architecture/index.yaml", "documents:\n  b:\n    file: blueprint/b.yaml\n");
    expect(checkDocs(root)).toEqual([
      "architecture/blueprint/b.yaml: caminho inexistente em decisions: ../../docs/sumiu.md",
    ]);
  });

  it("exige os caminhos das seções implemented, exceto os planned", () => {
    write("src/web.ts", "");
    write(
      "architecture/b.yaml",
      [
        "estrutura:",
        "  status: implemented",
        "  layout:",
        '    - "src/web.ts — entrada"',
        '    - "src/falta.ts — não existe"',
        '    - "src/crypto/ — (planned: #4) cifragem"',
        "futuro:",
        "  status: planned",
        "  layout:",
        '    - "src/outro.ts — ainda não existe"',
      ].join("\n"),
    );
    expect(checkDocs(root)).toEqual([
      "architecture/b.yaml: seção implemented cita caminho inexistente em layout: src/falta.ts",
    ]);
  });

  it("reporta YAML inválido", () => {
    write("architecture/ruim.yaml", "a: [\n");
    expect(checkDocs(root)[0]).toMatch(/^architecture\/ruim\.yaml: YAML inválido/);
  });

  it("extrai caminhos e âncoras", () => {
    expect(layoutPaths("package.json / package-lock.json — versões")).toEqual([
      "package.json",
      "package-lock.json",
    ]);
    expect(layoutPaths("biome.json, tsconfig.json — config")).toEqual([
      "biome.json",
      "tsconfig.json",
    ]);
    expect(githubSlug("4. Leitura do [feed](x.md) `v1`")).toBe("4-leitura-do-feed-v1");
  });

  it("confere os arquivos, as âncoras e os links da landing page para o repositório", () => {
    const repository = "https://github.com/angelojrp/vitrine-imobiliaria-aberta";
    write("README.md", "## Instalar\n");
    write("site/icons.svg", '<svg><symbol id="ok"/></svg>');
    write(
      "site/index.html",
      [
        '<main id="topo"><a href="#topo">ok</a><a href="./">ok</a>',
        '<use href="icons.svg#ok" /><a href="https://example.com/nada">fora da conferência</a>',
        `<a href="${repository}#instalar">ok</a><a href="${repository}/issues/1">ok</a>`,
        `<a href="${repository}/blob/develop/docs/alvo.md#alvo">ok</a>`,
        '<a href="#nada">a</a>',
        '<img src="nada.webp" />',
        '<use href="icons.svg#nada" />',
        `<a href="${repository}#nada">b</a>`,
        `<a href="${repository}/blob/develop/docs/nada.md">c</a>`,
        '<a href="/nada">d</a>',
      ].join("\n"),
    );
    expect(checkDocs(root)).toEqual([
      "site/index.html:5: âncora inexistente: #nada",
      "site/index.html:6: link quebrado: nada.webp",
      "site/index.html:7: âncora inexistente: icons.svg#nada",
      `site/index.html:8: âncora inexistente: ${repository}#nada`,
      `site/index.html:9: link quebrado: ${repository}/blob/develop/docs/nada.md`,
      "site/index.html:10: caminho absoluto não funciona na subpasta do Pages: /nada",
    ]);
  });
});
