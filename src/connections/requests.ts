import { randomUUID } from "node:crypto";
import { count, eq, gt, lte } from "drizzle-orm";
import { type Keyring, sha256Hex } from "../crypto/keyring.js";
import type { Db } from "../db/client.js";
import { connectionRequests } from "../db/schema.js";
import type { InstallationMetadata } from "./installation.js";

/**
 * Pedidos de conexão em aberto (ADR-008, item 2). O cookie do navegador leva 256 bits
 * aleatórios; o banco guarda só o SHA-256 dele, o state e o code_verifier cifrado
 * (AAD `connection_request:<id>`). O pedido vale 10 minutos e é de uso único.
 */

export const REQUEST_TTL_MS = 10 * 60 * 1000;

/**
 * Teto de pedidos abertos ao mesmo tempo: cada pedido fez a vitrine buscar um site. O
 * limite por IP (10 a cada 10 minutos) vem antes; o teto só segura um abuso espalhado
 * por muitos IPs, por isso é folgado.
 */
export const MAX_OPEN_REQUESTS = 1000;

export interface NewConnectionRequest {
  sessionToken: string;
  state: string;
  codeVerifier: string;
  siteOrigin: string;
  metadata: InstallationMetadata;
  termsVersion: string;
  termsAcceptedAt: Date;
}

export interface OpenConnectionRequest {
  state: string;
  codeVerifier: string;
  siteOrigin: string;
  metadata: InstallationMetadata;
  termsVersion: string;
  termsAcceptedAt: Date;
}

export async function countOpenRequests(db: Db, now = new Date()): Promise<number> {
  const [row] = await db
    .select({ total: count() })
    .from(connectionRequests)
    .where(gt(connectionRequests.expiresAt, now));
  return row?.total ?? 0;
}

/**
 * Grava o pedido. Um navegador tem um pedido aberto por vez: o pedido da sessão
 * anterior (cookie que ele ainda tinha) é descartado.
 */
export async function saveRequest(
  db: Db,
  keyring: Keyring,
  request: NewConnectionRequest,
  previousSessionToken: string | null,
  now = new Date(),
): Promise<void> {
  const id = randomUUID();
  await db.transaction(async (tx) => {
    if (previousSessionToken) {
      await tx
        .delete(connectionRequests)
        .where(eq(connectionRequests.sessionHash, sha256Hex(previousSessionToken)));
    }
    await tx.insert(connectionRequests).values({
      id,
      sessionHash: sha256Hex(request.sessionToken),
      state: request.state,
      codeVerifierCiphertext: keyring.encrypt(request.codeVerifier, `connection_request:${id}`),
      siteOrigin: request.siteOrigin,
      installationMetadata: request.metadata,
      termsVersion: request.termsVersion,
      termsAcceptedAt: request.termsAcceptedAt,
      createdAt: now,
      expiresAt: new Date(now.getTime() + REQUEST_TTL_MS),
    });
  });
}

/**
 * Retira o pedido da sessão (apaga e devolve, numa operação): o pedido é descartado
 * no retorno qualquer que seja o resultado. Pedido vencido conta como inexistente.
 */
export async function takeRequest(
  db: Db,
  keyring: Keyring,
  sessionToken: string,
  now = new Date(),
): Promise<OpenConnectionRequest | null> {
  const [row] = await db
    .delete(connectionRequests)
    .where(eq(connectionRequests.sessionHash, sha256Hex(sessionToken)))
    .returning();
  if (!row || row.expiresAt.getTime() <= now.getTime()) return null;
  return {
    state: row.state,
    codeVerifier: keyring.decrypt(row.codeVerifierCiphertext, `connection_request:${row.id}`),
    siteOrigin: row.siteOrigin,
    metadata: row.installationMetadata,
    termsVersion: row.termsVersion,
    termsAcceptedAt: row.termsAcceptedAt,
  };
}

/** Apaga os pedidos vencidos (worker, a cada ciclo). Devolve quantos apagou. */
export async function deleteExpiredRequests(db: Db, now = new Date()): Promise<number> {
  const rows = await db
    .delete(connectionRequests)
    .where(lte(connectionRequests.expiresAt, now))
    .returning({ id: connectionRequests.id });
  return rows.length;
}
