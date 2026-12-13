import { defineConfig } from "vitest/config";

// Metas de cobertura (#3): 70% no geral e 90% nos módulos sensíveis
// (cifragem, SSRF, leitura do feed, cópia das fotos, autenticação e autorização), à medida que existirem.
const SENSITIVE = { lines: 90, functions: 90, statements: 90, branches: 85 };

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Os testes de integração compartilham um banco; rodar os arquivos em série evita
    // interferência entre eles.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      // Entradas dos processos: cobertas pelo teste de fumaça do Compose, não pelo Vitest.
      exclude: ["src/web.ts", "src/worker.ts", "src/cli.ts"],
      reporter: ["text", "lcov"],
      thresholds: {
        lines: 70,
        functions: 70,
        statements: 70,
        branches: 70,
        "src/crypto/**": SENSITIVE,
        "src/net/**": SENSITIVE,
        "src/feed/**": SENSITIVE,
        "src/auth/**": SENSITIVE,
        "src/authz/**": SENSITIVE,
        "src/sites/**": SENSITIVE,
        "src/photos/**": SENSITIVE,
      },
    },
  },
});
