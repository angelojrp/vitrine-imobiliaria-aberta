import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, pingDatabase } from "../src/db/client.js";
import { testDatabaseUrl } from "./helpers/db.js";

/**
 * O compose.yaml passa as credenciais em PGUSER, PGPASSWORD e PGDATABASE, com
 * DATABASE_URL sem elas, para que uma senha com /, #, % ou @ funcione sem codificação.
 */
describe("credenciais do banco fora da URL", () => {
  const role = "vitrine_credenciais_teste";
  const password = "fic/tí#cia%25@:?senha";
  let admin: postgres.Sql;
  let database: string;
  let hostUrl: string;

  beforeAll(async () => {
    const url = new URL(testDatabaseUrl());
    database = decodeURIComponent(url.pathname.slice(1));
    hostUrl = `postgres://${url.host}`;
    admin = postgres(testDatabaseUrl(), { max: 1, onnotice: () => {} });
    await admin.unsafe(`drop role if exists ${role}`);
    await admin.unsafe(`create role ${role} login password '${password.replaceAll("'", "''")}'`);
  });

  afterAll(async () => {
    await admin?.unsafe(`drop role if exists ${role}`);
    await admin?.end({ timeout: 5 });
  });

  it("conecta com a senha crua em PGPASSWORD", async () => {
    const saved = {
      PGUSER: process.env.PGUSER,
      PGPASSWORD: process.env.PGPASSWORD,
      PGDATABASE: process.env.PGDATABASE,
    };
    Object.assign(process.env, { PGUSER: role, PGPASSWORD: password, PGDATABASE: database });
    const db = createDatabase(hostUrl, { max: 1 });
    try {
      expect(await pingDatabase(db.sql)).toBe(true);
      const [row] = await db.sql<{ user: string; db: string }[]>`
        select current_user as user, current_database() as db`;
      expect(row).toEqual({ user: role, db: database });
    } finally {
      await db.close();
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
