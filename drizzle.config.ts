import { defineConfig } from "drizzle-kit";

// Só gera migrações (drizzle-kit generate); não conecta no banco.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
});
