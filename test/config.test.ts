import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";

const base = {
  DATABASE_URL: "postgres://vitrine:senha-ficticia@db.test:5432/vitrine",
  PUBLIC_URL: "https://vitrine.example.com",
};

function problemsOf(env: Record<string, string>): string[] {
  try {
    loadConfig(env);
  } catch (err) {
    if (err instanceof ConfigError) return err.problems;
    throw err;
  }
  return [];
}

describe("loadConfig", () => {
  it("aplica os padrões", () => {
    expect(loadConfig(base)).toEqual({
      databaseUrl: base.DATABASE_URL,
      publicUrl: "https://vitrine.example.com",
      publicUrlIsHttps: true,
      port: 3000,
      logLevel: "info",
      themeDir: null,
      searchTextEnabled: true,
    });
  });

  it("lê as variáveis opcionais", () => {
    const config = loadConfig({
      ...base,
      PORT: "8080",
      LOG_LEVEL: "debug",
      THEME_DIR: "/theme",
      SEARCH_TEXT_ENABLED: "false",
    });
    expect(config).toMatchObject({
      port: 8080,
      logLevel: "debug",
      themeDir: "/theme",
      searchTextEnabled: false,
    });
  });

  it("usa info quando LOG_LEVEL não é informado", () => {
    expect(loadConfig(base).logLevel).toBe("info");
  });

  it("recusa LOG_LEVEL desconhecido com mensagem clara", () => {
    const env = { ...base, LOG_LEVEL: "verboso" };
    expect(problemsOf(env)).toEqual(["LOG_LEVEL: valor inválido"]);
    expect(() => loadConfig(env)).toThrow(/LOG_LEVEL: valor inválido/);
    expect(() => loadConfig(env)).not.toThrow(/verboso/);
  });

  it("aceita os níveis de LOG_LEVEL documentados", () => {
    const levels = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;
    for (const level of levels) {
      expect(loadConfig({ ...base, LOG_LEVEL: level }).logLevel).toBe(level);
    }
  });

  it("recusa PORT fora da faixa de 1 a 65535", () => {
    expect(problemsOf({ ...base, PORT: "0" })).toEqual(["PORT: valor inválido"]);
    expect(problemsOf({ ...base, PORT: "65536" })).toEqual(["PORT: valor inválido"]);
  });

  it("aceita PORT nos limites da faixa", () => {
    expect(loadConfig({ ...base, PORT: "1" }).port).toBe(1);
    expect(loadConfig({ ...base, PORT: "65535" }).port).toBe(65535);
  });

  it("trata variável vazia como ausente", () => {
    expect(problemsOf({ ...base, DATABASE_URL: "" })).toEqual(["DATABASE_URL: obrigatória"]);
    expect(loadConfig({ ...base, THEME_DIR: "" }).themeDir).toBeNull();
  });

  it("diz quais variáveis faltam", () => {
    expect(problemsOf({})).toEqual(["DATABASE_URL: obrigatória", "PUBLIC_URL: obrigatória"]);
  });

  it("recusa valores inválidos sem ecoar o valor", () => {
    const problems = problemsOf({ ...base, PORT: "porta-secreta", SEARCH_TEXT_ENABLED: "talvez" });
    expect(problems.map((p) => p.split(":")[0])).toEqual(["PORT", "SEARCH_TEXT_ENABLED"]);
    expect(problems.join()).not.toContain("porta-secreta");
  });

  it("não ecoa a DATABASE_URL inválida", () => {
    const problems = problemsOf({ ...base, DATABASE_URL: "mysql://u:segredo@db.test/x" });
    expect(problems).toEqual(["DATABASE_URL: use postgres://"]);
    expect(problemsOf({ ...base, DATABASE_URL: "não é url" })).toEqual([
      "DATABASE_URL: não é uma URL válida",
    ]);
  });

  it("exige https:// fora de hosts locais", () => {
    expect(problemsOf({ ...base, PUBLIC_URL: "http://vitrine.example.com" })[0]).toMatch(
      /^PUBLIC_URL: use https:\/\//,
    );
    expect(problemsOf({ ...base, PUBLIC_URL: "ftp://vitrine.example.com" })).toEqual([
      "PUBLIC_URL: use https://",
    ]);
    expect(problemsOf({ ...base, PUBLIC_URL: "vitrine" })).toEqual([
      "PUBLIC_URL: não é uma URL válida",
    ]);
    for (const url of ["http://localhost:3000", "http://127.0.0.1", "http://vitrine.test"]) {
      expect(loadConfig({ ...base, PUBLIC_URL: url }).publicUrlIsHttps).toBe(false);
    }
  });

  it("aceita só a origem em PUBLIC_URL", () => {
    expect(problemsOf({ ...base, PUBLIC_URL: "https://vitrine.example.com/caminho" })).toHaveLength(
      1,
    );
    expect(loadConfig({ ...base, PUBLIC_URL: "https://vitrine.example.com/" }).publicUrl).toBe(
      "https://vitrine.example.com",
    );
  });
});
