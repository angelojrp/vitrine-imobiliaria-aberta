import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { TOOL_NAME } from "../src/agents/contract.js";

/**
 * Os modelos do pacote do plugin (docs/modelos/plugin/, #92) contra os limites do diretório
 * anotados no guia e contra o que a vitrine publica.
 */

const read = (name: string) =>
  readFileSync(new URL(`../docs/modelos/${name}`, import.meta.url), "utf8");

const manifestText = read("plugin/plugin.json");
const serversText = read("plugin/mcp.json");
const manifest = JSON.parse(manifestText);
const openai = manifest.extensions["com.openai"];

describe("modelos do plugin", () => {
  it("a ficha cabe nos limites do diretório", () => {
    const { interface: listing } = openai;
    expect(manifest.name).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    expect(listing.displayName.length).toBeLessThanOrEqual(30);
    expect(listing.shortDescription.length).toBeLessThanOrEqual(30);
    expect(listing.longDescription.length).toBeLessThanOrEqual(4000);
    expect(listing.defaultPrompt.length).toBeLessThanOrEqual(3);
    for (const prompt of listing.defaultPrompt) expect(prompt.length).toBeLessThanOrEqual(128);
  });

  it("traz 5 casos positivos e 3 negativos, só com a ferramenta que a vitrine tem", () => {
    const { positive, negative } = openai.review.test_cases;
    expect(positive).toHaveLength(5);
    expect(negative).toHaveLength(3);
    for (const item of positive) {
      expect(item.tools_triggered).toEqual([TOOL_NAME]);
      expect(item.expected_behavior).toBeTruthy();
    }
    for (const item of [...positive, ...negative]) {
      expect(item.description).toBeTruthy();
      expect(item.prompt).toBeTruthy();
    }
  });

  it("o servidor é /mcp da vitrine, sem autenticação e sem segredo no pacote", () => {
    const server = JSON.parse(serversText).mcpServers.vitrine;
    expect(server.url).toBe("[ENDEREÇO DA VITRINE]/mcp");
    expect(server.extensions["com.openai"].auth).toEqual({ type: "none" });
    expect(server).not.toHaveProperty("headers");
  });

  it("não se apresenta como plugin oficial do projeto", () => {
    expect(manifestText).not.toMatch(/oficial|Imobiliária Aberta/i);
  });

  it("todo campo a preencher está na tabela do guia", () => {
    const guide = readFileSync(
      new URL("../docs/operacao/publicar-plugin.md", import.meta.url),
      "utf8",
    );
    const fields = new Set(`${manifestText}${serversText}`.match(/\[\p{Lu}[\p{Lu} -]+\]/gu));
    expect(fields.size).toBeGreaterThan(0);
    for (const field of fields) expect(guide).toContain(`\`${field}\``);
    expect(guide).toContain("`nome-da-vitrine`");
  });
});
