import { randomUUID } from "node:crypto";
import { and, asc, eq, isNull, lt, or } from "drizzle-orm";
import { recordAudit } from "../audit/log.js";
import { constantTimeEqual, randomToken, sha256Hex } from "../crypto/keyring.js";
import type { Db } from "../db/client.js";
import { API_SCOPES, type ApiScope, accounts, apiKeys, MAX_API_KEY_NAME } from "../db/schema.js";

/**
 * Chaves da API de leitura (ADR-014): criação, revogação e conferência. A chave existe em
 * claro só na resposta que a criou; o banco guarda o SHA-256. Revogar apaga a linha, e a
 * conferência lê o banco a cada pedido: a chave revogada não vale na requisição seguinte.
 *
 * Quem cria e revoga confere a permissão `api_keys:manage`.
 */

/** O prefixo identifica a chave num vazamento (varredura de segredos); o resto tem 256 bits. */
const KEY_PREFIX = "vitrine_api_";
export const API_KEY_FORMAT = /^vitrine_api_[A-Za-z0-9_-]{43}$/;

/** Intervalo mínimo entre duas gravações do último uso. */
const LAST_USED_PRECISION_MS = 60_000;

export type ApiKeyErrorCode = "invalid_name" | "invalid_scopes" | "name_taken";

export class ApiKeyError extends Error {
  constructor(readonly code: ApiKeyErrorCode) {
    super(`chave da API recusada: ${code}`);
    this.name = "ApiKeyError";
  }
}

/** A conta do painel que pede a mudança. */
export interface ApiKeyRequester {
  kind: "account";
  accountId: string;
  ip: string | null;
}

export interface ApiKeySummary {
  id: string;
  name: string;
  scopes: ApiScope[];
  createdAt: Date;
  /** null se a conta que a criou sumiu. */
  createdBy: string | null;
  lastUsedAt: Date | null;
}

const CONTROL = /\p{Cc}/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeName(raw: string): string {
  const name = raw.trim().replace(/ +/g, " ");
  // Em caracteres, como o CHECK do banco.
  if (name === "" || [...name].length > MAX_API_KEY_NAME) throw new ApiKeyError("invalid_name");
  if (CONTROL.test(name) || !name.isWellFormed()) throw new ApiKeyError("invalid_name");
  return name;
}

export interface CreatedApiKey {
  id: string;
  name: string;
  scopes: ApiScope[];
  /** A chave em claro: mostrada uma vez, nunca gravada. */
  key: string;
}

export async function createApiKey(
  db: Db,
  requester: ApiKeyRequester,
  input: { name: string; scopes: readonly string[] },
  now = new Date(),
): Promise<CreatedApiKey> {
  const name = normalizeName(input.name);
  const scopes = API_SCOPES.filter((scope) => input.scopes.includes(scope));
  if (scopes.length === 0 || scopes.length !== input.scopes.length) {
    throw new ApiKeyError("invalid_scopes");
  }
  const id = randomUUID();
  const key = `${KEY_PREFIX}${randomToken(32)}`;
  return db.transaction(async (tx) => {
    const inserted = await tx
      .insert(apiKeys)
      .values({
        id,
        name,
        scopes,
        keyHash: sha256Hex(key),
        createdAt: now,
        createdBy: requester.accountId,
      })
      .onConflictDoNothing({ target: apiKeys.name })
      .returning({ id: apiKeys.id });
    if (inserted.length === 0) throw new ApiKeyError("name_taken");
    await recordAudit(tx, {
      actor: requester,
      action: "api_key.created",
      target: { type: "api_key", id },
      details: { name, scopes },
      at: now,
    });
    return { id, name, scopes, key };
  });
}

/** Apaga a chave. Devolve o nome dela, ou null se não existe (ou já foi revogada). */
export async function revokeApiKey(
  db: Db,
  requester: ApiKeyRequester,
  id: string,
  now = new Date(),
): Promise<string | null> {
  if (!UUID.test(id)) return null;
  return db.transaction(async (tx) => {
    const [removed] = await tx
      .delete(apiKeys)
      .where(eq(apiKeys.id, id))
      .returning({ name: apiKeys.name, scopes: apiKeys.scopes, lastUsedAt: apiKeys.lastUsedAt });
    if (!removed) return null;
    await recordAudit(tx, {
      actor: requester,
      action: "api_key.revoked",
      target: { type: "api_key", id },
      details: {
        name: removed.name,
        scopes: removed.scopes,
        lastUsedAt: removed.lastUsedAt?.toISOString() ?? null,
      },
      at: now,
    });
    return removed.name;
  });
}

const SUMMARY = {
  id: apiKeys.id,
  name: apiKeys.name,
  scopes: apiKeys.scopes,
  createdAt: apiKeys.createdAt,
  createdBy: accounts.username,
  lastUsedAt: apiKeys.lastUsedAt,
};

/** As chaves em vigor, por nome. Nunca traz o hash. */
export async function listApiKeys(db: Db): Promise<ApiKeySummary[]> {
  return db
    .select(SUMMARY)
    .from(apiKeys)
    .leftJoin(accounts, eq(accounts.id, apiKeys.createdBy))
    .orderBy(asc(apiKeys.name));
}

export async function getApiKey(db: Db, id: string): Promise<ApiKeySummary | null> {
  if (!UUID.test(id)) return null;
  const [row] = await db
    .select(SUMMARY)
    .from(apiKeys)
    .leftJoin(accounts, eq(accounts.id, apiKeys.createdBy))
    .where(eq(apiKeys.id, id));
  return row ?? null;
}

/**
 * A chave em vigor com este valor; null se não existe. Registra o último uso, no máximo uma
 * vez por minuto.
 */
export async function useApiKey(
  db: Db,
  key: string,
  now = new Date(),
): Promise<{ id: string; scopes: ApiScope[] } | null> {
  const hash = sha256Hex(key);
  const [row] = await db
    .select({
      id: apiKeys.id,
      keyHash: apiKeys.keyHash,
      scopes: apiKeys.scopes,
      lastUsedAt: apiKeys.lastUsedAt,
    })
    .from(apiKeys)
    .where(eq(apiKeys.keyHash, hash));
  if (!row || !constantTimeEqual(row.keyHash, hash)) return null;
  const staleBefore = new Date(now.getTime() - LAST_USED_PRECISION_MS);
  if (row.lastUsedAt === null || row.lastUsedAt < staleBefore) {
    await db
      .update(apiKeys)
      .set({ lastUsedAt: now })
      .where(
        and(
          eq(apiKeys.id, row.id),
          or(isNull(apiKeys.lastUsedAt), lt(apiKeys.lastUsedAt, staleBefore)),
        ),
      );
  }
  return { id: row.id, scopes: row.scopes };
}
