import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { recordAudit } from "../audit/log.js";
import type { ConnectionApproval } from "../config.js";
import { type Keyring, sha256Hex } from "../crypto/keyring.js";
import type { Db } from "../db/client.js";
import { type ConnectionStatus, offers, siteConnections } from "../db/schema.js";
import { discardPendingNotices } from "../sites/notices.js";
import type { InstallationMetadata } from "./installation.js";
import { sameSiteOrigins } from "./site-origin.js";

/**
 * Gravação da conexão depois da troca do código (ADR-008, itens 4 e 5): uma conexão
 * por origem, criada ou reconectada numa transação. A chave do feed fica cifrada (AAD
 * `site:<id>`) com os quatro últimos caracteres à parte; o connection_token, só como
 * SHA-256.
 */

export interface ConnectionGrant {
  origin: string;
  metadata: InstallationMetadata;
  /** Chave do feed recebida no access_token. */
  key: string;
  /** connection_token gerado pela vitrine e enviado no /oauth/token. */
  connectionToken: string;
  termsVersion: string;
  termsAcceptedAt: Date;
}

export interface SavedConnection {
  id: string;
  status: ConnectionStatus;
  /** true quando a origem já tinha conexão (chave trocada). */
  reconnected: boolean;
}

/** Estado inicial de uma conexão nova (CONNECTION_APPROVAL). */
export function initialStatus(approval: ConnectionApproval): ConnectionStatus {
  return approval === "auto" ? "approved" : "pending";
}

/**
 * Estado depois de reconectar: pending, approved e suspended ficam como estão (a
 * decisão do operador vale); ended volta ao estado inicial; rejected volta sempre para
 * pending, para a recusa não ser desfeita sozinha (ADR-008, item 4).
 */
export function statusAfterReconnect(
  previous: ConnectionStatus,
  approval: ConnectionApproval,
): ConnectionStatus {
  switch (previous) {
    case "pending":
    case "approved":
    case "suspended":
      return previous;
    case "rejected":
      return "pending";
    case "ended":
      return initialStatus(approval);
  }
}

/** Chaves menores que isto não têm o final guardado: os 4 caracteres seriam boa parte dela. */
const MIN_KEY_FOR_HINT = 16;

/** Final da chave para exibição (`…abcd`); vazio para chave curta. */
export function keyHint(key: string): string {
  return key.length >= MIN_KEY_FOR_HINT ? key.slice(-4) : "";
}

export async function saveConnection(
  db: Db,
  keyring: Keyring,
  approval: ConnectionApproval,
  grant: ConnectionGrant,
  now = new Date(),
): Promise<SavedConnection> {
  const tokenHash = sha256Hex(grant.connectionToken);
  const credentials = (id: string) => ({
    // O consentimento do corretor substitui o cadastro do operador: a conexão que era de um
    // adaptador passa a ser do site (ADR-017, item 6).
    kind: "oauth" as const,
    authorizationNote: null,
    keyCiphertext: keyring.encrypt(grant.key, `site:${id}`),
    keyLast4: keyHint(grant.key),
    connectionTokenHash: tokenHash,
    feedEndpoint: grant.metadata.feed_endpoint,
    revocationEndpoint: grant.metadata.revocation_endpoint,
    revocationPending: false,
    revocationAttempts: 0,
    revocationFailedAt: null,
    termsVersion: grant.termsVersion,
    termsAcceptedAt: grant.termsAcceptedAt,
    // Só o feed lido com a chave nova diz se esta autorização vale para agentes (ADR-015, item 5).
    agentsAuthorized: null,
    // Primeira leitura logo depois da conexão (a leitura do feed é da #5).
    nextReadAt: now,
    retryAt: null,
    updatedAt: now,
  });

  return db.transaction(async (tx) => {
    // O adaptador do mesmo site pode estar na outra forma do endereço, com ou sem "www.": a
    // linha dele passa para a origem do site e segue como uma reconexão (ADR-017, item 6).
    const known = await tx
      .select({
        id: siteConnections.id,
        kind: siteConnections.kind,
        baseUrl: siteConnections.baseUrl,
      })
      .from(siteConnections)
      .where(inArray(siteConnections.baseUrl, sameSiteOrigins(grant.origin)))
      .for("update");
    const adapter = known.find((site) => site.kind === "adapter");
    if (adapter && known.length === 1 && adapter.baseUrl !== grant.origin) {
      await tx
        .update(siteConnections)
        .set({ baseUrl: grant.origin })
        .where(eq(siteConnections.id, adapter.id));
    }

    const id = randomUUID();
    const status = initialStatus(approval);
    const inserted = await tx
      .insert(siteConnections)
      .values({
        id,
        baseUrl: grant.origin,
        status,
        statusChangedAt: now,
        connectedAt: now,
        createdAt: now,
        ...credentials(id),
      })
      .onConflictDoNothing({ target: siteConnections.baseUrl })
      .returning({ id: siteConnections.id });
    if (inserted.length > 0) {
      // A conexão é feita pelo corretor, sem conta no painel: ator system, sem IP.
      await recordAudit(tx, {
        actor: { kind: "system" },
        action: "site.connected",
        target: { type: "site", id },
        details: { origin: grant.origin, status, termsVersion: grant.termsVersion },
        at: now,
      });
      return { id, status, reconnected: false };
    }

    // Reconexão: trava a linha, troca a chave e o connection_token e sobe key_version.
    // A chave anterior não é revogada aqui: ao emitir a nova para a mesma origem, a
    // instalação troca a chave da conexão e a anterior deixa de valer na hora
    // (especificação v1, "Token"). Por isso uma revogação pendente da chave anterior
    // também deixa de ser necessária.
    const [current] = await tx
      .select({
        id: siteConnections.id,
        status: siteConnections.status,
        kind: siteConnections.kind,
      })
      .from(siteConnections)
      .where(eq(siteConnections.baseUrl, grant.origin))
      .for("update");
    if (!current) throw new Error("conexão da origem sumiu durante a reconexão");
    const next = statusAfterReconnect(current.status, approval);
    const changed = next !== current.status;
    await tx
      .update(siteConnections)
      .set({
        ...credentials(current.id),
        keyVersion: sql`${siteConnections.keyVersion} + 1`,
        consecutiveFailures: 0,
        photosRetryAt: null,
        photosFailures: 0,
        reconnectedAt: now,
        ...(changed ? { status: next, statusChangedAt: now, statusMessage: null } : {}),
      })
      .where(eq(siteConnections.id, current.id));
    // A marca veio da autorização anterior: nada vai a agentes até a leitura com a chave nova
    // (ADR-015, item 5). As páginas não mudam.
    await tx
      .update(offers)
      .set({ shareWithAgents: false })
      .where(and(eq(offers.siteId, current.id), eq(offers.shareWithAgents, true)));
    // Os avisos da chave anterior não valem mais, e a passada já foi agendada (ADR-009).
    await discardPendingNotices(tx, current.id, "reconnected", now);
    await recordAudit(tx, {
      actor: { kind: "system" },
      action: "site.reconnected",
      target: { type: "site", id: current.id },
      details: {
        origin: grant.origin,
        previousStatus: current.status,
        status: next,
        termsVersion: grant.termsVersion,
        ...(current.kind === "adapter" ? { replacedAdapter: true } : {}),
      },
      at: now,
    });
    return { id: current.id, status: next, reconnected: true };
  });
}
