import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";

const PATH = "/.well-known/openai-apps-challenge";

const config = {
  logLevel: "silent" as const,
  themeDir: null,
  searchTextEnabled: true,
  publicUrlIsHttps: true,
};

describe("verificação do domínio do plugin", () => {
  it("com OPENAI_APPS_CHALLENGE_TOKEN, responde só o texto, sem depender da busca ligada", async () => {
    const app = await buildApp({
      config: { ...config, openaiAppsChallengeToken: "desafio-ficticio_123" },
      checkDatabase: async () => true,
    });
    const response = await app.inject({ method: "GET", url: PATH });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("text/plain; charset=utf-8");
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body).toBe("desafio-ficticio_123");
    await app.close();
  });

  it("sem a variável, o endereço não existe", async () => {
    const app = await buildApp({ config, checkDatabase: async () => true });
    const response = await app.inject({ method: "GET", url: PATH });
    expect(response.statusCode).toBe(404);
    await app.close();
  });

  it("endereço do assistente com a busca desligada: avisa na inicialização", async () => {
    const logs: string[] = [];
    const app = await buildApp({
      config: {
        ...config,
        logLevel: "warn",
        agentSearchAssistantUri: "https://assistente.example.com/vitrine",
      },
      checkDatabase: async () => true,
      logStream: { write: (line: string) => void logs.push(line) },
    });
    expect(logs.filter((line) => line.includes("AGENT_SEARCH_ASSISTANT_URI"))).toHaveLength(1);
    await app.close();
  });
});
