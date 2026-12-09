import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";

const config = {
  logLevel: "silent" as const,
  themeDir: null,
  searchTextEnabled: true,
  publicUrlIsHttps: false,
};

describe("buildApp", () => {
  it("/healthz responde 503 quando o banco não responde", async () => {
    const app = await buildApp({ config, checkDatabase: async () => false });
    const response = await app.inject({ method: "GET", url: "/healthz" });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ status: "degraded", database: "unavailable" });
    await app.close();
  });

  it("sem https em PUBLIC_URL, não envia HSTS", async () => {
    const app = await buildApp({ config, checkDatabase: async () => true });
    const response = await app.inject({ method: "GET", url: "/" });
    expect(response.headers["strict-transport-security"]).toBeUndefined();
    await app.close();
  });

  it("erro inesperado responde 500 sem detalhes internos", async () => {
    const app = await buildApp({ config, checkDatabase: async () => true });
    app.get("/falha", async () => {
      throw new Error("detalhe interno /srv/segredo");
    });
    const response = await app.inject({ method: "GET", url: "/falha" });
    expect(response.statusCode).toBe(500);
    expect(response.headers["content-type"]).toContain("text/html");
    expect(response.body).toContain("Erro inesperado");
    expect(response.body).not.toContain("/srv/segredo");
    await app.close();
  });

  it("erro do cliente mantém o status 4xx sem detalhes", async () => {
    const app = await buildApp({ config, checkDatabase: async () => true });
    app.get("/ruim", async () => {
      throw Object.assign(new Error("detalhe"), { statusCode: 400 });
    });
    const response = await app.inject({ method: "GET", url: "/ruim" });
    expect(response.statusCode).toBe(400);
    expect(response.body).toBe("Requisição inválida.");
    await app.close();
  });
});
