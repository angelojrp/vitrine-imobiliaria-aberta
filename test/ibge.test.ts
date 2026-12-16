import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  buildMigrationSql,
  buildMunicipalityRows,
  parseCsv,
  toCsv,
} from "../scripts/ibge-localidades.js";
import { municipalitySlug, nameKey } from "../src/places/normalize.js";

describe("normalização de municípios", () => {
  it("remove acentos, pontuação e caixa", () => {
    expect(nameKey("São João d'Aliança")).toBe("sao joao dalianca");
    expect(nameKey("  Pau-d'Arco ")).toBe("pau darco");
    expect(nameKey("Embu das Artes")).toBe("embu das artes");
    expect(municipalitySlug("Alta Floresta D'Oeste")).toBe("alta-floresta-doeste");
  });
});

describe("linhas dos municípios", () => {
  it("sufixa com o código os slugs repetidos na mesma UF", () => {
    const rows = buildMunicipalityRows([
      { code: 2, name: "Santa Inês", state: "XX" },
      { code: 1, name: "Santa Ines", state: "XX" },
      { code: 3, name: "Santa Inês", state: "YY" },
    ]);
    expect(rows.map((r) => [r.code, r.slug])).toEqual([
      [1, "santa-ines-1"],
      [2, "santa-ines-2"],
      [3, "santa-ines"],
    ]);
  });

  it("mantém o slug já publicado", () => {
    const rows = buildMunicipalityRows(
      [
        { code: 1, name: "Nome Novo", state: "XX" },
        { code: 2, name: "Nome Antigo", state: "XX" },
      ],
      new Map([[1, "nome-antigo"]]),
    );
    expect(rows.map((r) => r.slug)).toEqual(["nome-antigo", "nome-antigo-2"]);
    expect(rows[0]?.name_key).toBe("nome novo");
  });

  it("os slugs versionados são únicos por UF", () => {
    const rows = parseCsv(readFileSync("data/ibge/municipalities.csv", "utf8"));
    const keys = rows.map((r) => `${r.state}/${r.slug}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(rows.every((r) => /^[a-z0-9]+(-[a-z0-9]+)*$/.test(r.slug ?? ""))).toBe(true);
  });
});

describe("CSV e SQL", () => {
  it("ida e volta do CSV com aspas e vírgulas", () => {
    const csv = toCsv(
      ["a", "b"],
      [
        ["x, y", 'diz "oi"'],
        [1, "z"],
      ],
    );
    expect(parseCsv(csv)).toEqual([
      { a: "x, y", b: 'diz "oi"' },
      { a: "1", b: "z" },
    ]);
  });

  it("escapa apóstrofos no SQL e não altera slug no upsert", () => {
    const sql = buildMigrationSql(
      [{ code: 11, abbr: "RO", name: "Rondônia" }],
      [{ code: 1, name: "D'Oeste", state: "RO", slug: "doeste", name_key: "doeste" }],
    );
    expect(sql).toContain("(1, 'D''Oeste', 'RO', 'doeste', 'doeste')");
    const upsert = sql.split("ON CONFLICT").at(-1) ?? "";
    expect(upsert).not.toContain('"slug" =');
  });
});
