import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { deleteExpiredRequests, saveRequest } from "../src/connections/requests.js";
import { Keyring } from "../src/crypto/keyring.js";
import { createDatabase, type Database } from "../src/db/client.js";
import { checkMarketplaceRegion } from "../src/places/region.js";
import {
  HEARTBEAT_MAX_AGE_MS,
  isWorkerHealthy,
  latestHeartbeat,
  writeHeartbeat,
} from "../src/queue/heartbeat.js";
import { startWorkerLoop } from "../src/queue/worker-loop.js";
import { resetTestDatabase } from "./helpers/db.js";

describe("worker", () => {
  let database: Database;
  const log = { info: () => {}, error: () => {} };

  beforeAll(async () => {
    database = createDatabase(await resetTestDatabase(), { max: 2 });
  });

  beforeEach(async () => {
    await database.sql`delete from worker_state`;
  });

  afterAll(async () => {
    await database?.close();
  });

  it("sem batimento, o worker não está saudável", async () => {
    expect(await latestHeartbeat(database.db)).toBeNull();
    expect(await isWorkerHealthy(database.db)).toBe(false);
  });

  it("batimento recente é saudável; antigo não", async () => {
    const now = new Date();
    await writeHeartbeat(database.db, "w1", new Date(now.getTime() - HEARTBEAT_MAX_AGE_MS - 1000));
    expect(await isWorkerHealthy(database.db, now)).toBe(false);
    await writeHeartbeat(database.db, "w1", now);
    expect(await isWorkerHealthy(database.db, now)).toBe(true);
    const [row] = await database.sql<{ n: number }[]>`select count(*)::int as n from worker_state`;
    expect(row?.n).toBe(1);
  });

  it("o laço grava o batimento e para quando pedido", async () => {
    const loop = startWorkerLoop({ db: database.db, workerId: "laco", intervalMs: 10, log });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await loop.stop();
    expect(await isWorkerHealthy(database.db)).toBe(true);
  });

  it("um erro no ciclo é registrado e não derruba o laço", async () => {
    const errors: unknown[] = [];
    const broken = createDatabase("postgres://ninguem:x@127.0.0.1:1/nada", { max: 1 });
    const loop = startWorkerLoop({
      db: broken.db,
      workerId: "quebrado",
      intervalMs: 10,
      log: { info: () => {}, error: (obj) => errors.push(obj) },
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    await loop.stop();
    await broken.close();
    expect(errors.length).toBeGreaterThan(0);
  });

  it("o ciclo apaga os pedidos de conexão vencidos", async () => {
    await database.sql`delete from connection_requests`;
    const keyring = new Keyring([{ id: "k1", key: randomBytes(32) }], "k1");
    const metadata = {
      issuer: "https://imobiliaria.test",
      authorization_endpoint: "https://imobiliaria.test/oauth/authorize",
      token_endpoint: "https://imobiliaria.test/oauth/token",
      revocation_endpoint: "https://imobiliaria.test/oauth/revoke",
      feed_endpoint: "https://imobiliaria.test/api/marketplace/v2/offers",
    };
    const request = (sessionToken: string) => ({
      sessionToken,
      state: "state-ficticio",
      codeVerifier: "verificador-ficticio",
      siteOrigin: "https://imobiliaria.test",
      metadata,
      termsVersion: "1",
      termsAcceptedAt: new Date(),
    });
    const old = new Date(Date.now() - 11 * 60 * 1000);
    await saveRequest(database.db, keyring, request("sessao-antiga"), null, old);
    await saveRequest(database.db, keyring, request("sessao-nova"), null);

    const loop = startWorkerLoop({
      db: database.db,
      workerId: "w-limpeza",
      intervalMs: 60_000,
      log,
      tasks: [async () => void (await deleteExpiredRequests(database.db))],
    });
    await loop.stop();
    const rows = await database.sql<{ n: number }[]>`
      select count(*)::int as n from connection_requests`;
    expect(rows[0]?.n).toBe(1);
  });

  it("confere a região do marketplace contra a tabela do IBGE", async () => {
    expect(
      await checkMarketplaceRegion(database.db, {
        regionStates: ["BA", "SE"],
        regionCities: [2927408],
      }),
    ).toEqual([]);
    expect(
      await checkMarketplaceRegion(database.db, {
        regionStates: ["BA", "XX"],
        regionCities: [2927408, 9999999],
      }),
    ).toEqual([
      "MARKETPLACE_REGION_STATES: UF fora da tabela do IBGE (posição 2)",
      "MARKETPLACE_REGION_CITIES: município fora da tabela do IBGE (posição 2)",
    ]);
  });
});
