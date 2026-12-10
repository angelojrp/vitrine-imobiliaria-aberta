import postgres from "postgres";
import { runMigrations } from "../../src/db/migrate.js";

/**
 * Banco de testes, separado do banco de desenvolvimento. `make test` aponta
 * TEST_DATABASE_URL para o serviço db-test; no CI, para o serviço postgres:18 do job.
 */
export function testDatabaseUrl(): string {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) {
    throw new Error(
      "TEST_DATABASE_URL não definida: rode os testes com `make test` (sobe o db-test).",
    );
  }
  return url;
}

/** Apaga tudo do banco de testes e aplica as migrações do zero. */
export async function resetTestDatabase(): Promise<string> {
  const url = testDatabaseUrl();
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try {
    await sql`drop schema if exists drizzle cascade`;
    await sql`drop schema if exists public cascade`;
    await sql`create schema public`;
  } finally {
    await sql.end({ timeout: 5 });
  }
  await runMigrations(url);
  return url;
}
