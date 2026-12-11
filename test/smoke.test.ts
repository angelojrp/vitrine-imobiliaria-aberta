import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { createDatabase, type Database, pingDatabase } from "../src/db/client.js";
import { resetTestDatabase } from "./helpers/db.js";

/** Teste de fumaça: banco migrado do zero, aplicação montada, início e saúde respondem. */
describe("fumaça", () => {
  let database: Database;
  let app: FastifyInstance;

  beforeAll(async () => {
    const url = await resetTestDatabase();
    database = createDatabase(url, { max: 2 });
    app = await buildApp({
      config: {
        logLevel: "silent",
        themeDir: null,
        searchTextEnabled: true,
        publicUrlIsHttps: true,
      },
      checkDatabase: () => pingDatabase(database.sql),
    });
  });

  afterAll(async () => {
    await app?.close();
    await database?.close();
  });

  it("a primeira migração cria unaccent e pg_trgm", async () => {
    const rows = await database.sql<{ extname: string }[]>`
      select extname from pg_extension where extname in ('unaccent', 'pg_trgm') order by extname`;
    expect(rows.map((r) => r.extname)).toEqual(["pg_trgm", "unaccent"]);
    const [row] = await database.sql<{ v: string }[]>`select unaccent('São João') as v`;
    expect(row?.v).toBe("Sao Joao");
  });

  it("carrega as UFs e os municípios do IBGE", async () => {
    const [counts] = await database.sql<{ states: number; municipalities: number }[]>`
      select (select count(*)::int from states) as states,
             (select count(*)::int from municipalities) as municipalities`;
    expect(counts?.states).toBe(27);
    expect(counts?.municipalities).toBeGreaterThan(5500);
    const [campinas] = await database.sql<{ name: string; state: string; slug: string }[]>`
      select name, state, slug from municipalities where code = 3509502`;
    expect(campinas).toEqual({ name: "Campinas", state: "SP", slug: "campinas" });
  });

  it("GET / renderiza a página inicial com os cabeçalhos de segurança", async () => {
    const response = await app.inject({ method: "GET", url: "/" });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(response.body).toContain('<h1 id="inicio-titulo">Imóveis da região</h1>');
    expect(response.body).toContain('<html lang="pt-BR">');
    expect(response.headers["content-security-policy"]).toContain("script-src 'self'");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["strict-transport-security"]).toContain("max-age=");
  });

  it("GET /healthz informa banco disponível", async () => {
    const response = await app.inject({ method: "GET", url: "/healthz" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ok", database: "ok" });
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it("rota inexistente responde 404 sem detalhes", async () => {
    const response = await app.inject({ method: "GET", url: "/nao-existe" });
    expect(response.statusCode).toBe(404);
    expect(response.headers["content-type"]).toContain("text/html");
    expect(response.body).toContain("<h1>Página não encontrada</h1>");
  });
});
