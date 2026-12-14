import { eq } from "drizzle-orm";
import { constantTimeEqual, sha256Hex } from "../crypto/keyring.js";
import type { Db } from "../db/client.js";
import { type ConnectionStatus, siteConnections } from "../db/schema.js";
import { AGENT_AUTHORIZATION_HINT, DEFAULT_STATUS_MESSAGES } from "../sites/states.js";

/**
 * Status da conexão informado à instalação (ADR-008, item 7; especificação v1,
 * "Status da conexão"). Só leitura: consultar não muda a conexão. A vitrine não
 * oferece action_url (não há conta de corretor onde ele possa agir).
 */

export interface ConnectionStatusDocument {
  status: ConnectionStatus;
  /** Quando o status mudou pela última vez (RFC 3339, UTC). */
  updated_at: string;
  /**
   * Mensagem do operador, ou o texto padrão do estado (com a orientação sobre a busca por
   * agentes, quando couber); texto simples, até 500.
   */
  message: string;
}

/**
 * O connection_token que a vitrine gera tem 256 bits em base64url (43 caracteres).
 * Outro formato nem chega ao banco.
 */
const CONNECTION_TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** Extrai o token de `Authorization: Bearer <token>`; null se faltar ou estiver fora do formato. */
export function bearerToken(header: string | undefined): string | null {
  if (typeof header !== "string") return null;
  const match = /^Bearer +([^\s]+) *$/i.exec(header);
  const token = match?.[1];
  return token && CONNECTION_TOKEN.test(token) ? token : null;
}

/**
 * Busca a conexão pelo SHA-256 do token e confere o hash em tempo constante. Token
 * desconhecido responde null, sem distinguir o motivo. Usado pelo status e pelo aviso de
 * mudança.
 */
export async function connectionByToken(db: Db, token: string) {
  const hash = sha256Hex(token);
  const [row] = await db
    .select({
      id: siteConnections.id,
      tokenHash: siteConnections.connectionTokenHash,
      status: siteConnections.status,
      statusChangedAt: siteConnections.statusChangedAt,
      statusMessage: siteConnections.statusMessage,
      keyVersion: siteConnections.keyVersion,
      agentsAuthorized: siteConnections.agentsAuthorized,
    })
    .from(siteConnections)
    .where(eq(siteConnections.connectionTokenHash, hash));
  return row && constantTimeEqual(row.tokenHash, hash) ? row : null;
}

type TokenConnection = NonNullable<Awaited<ReturnType<typeof connectionByToken>>>;

/**
 * O texto padrão do estado. Com a busca por agentes ligada, quem está ou pode vir a estar na
 * vitrine (aprovada ou em análise) e não autorizou agentes recebe o que fazer. Só `false`
 * conta: `null` é "ainda não se sabe", como logo depois de autorizar de novo (ADR-015, item 5).
 */
function defaultMessage(row: TokenConnection, agentSearch: boolean): string {
  const message = DEFAULT_STATUS_MESSAGES[row.status];
  const needsAuthorization =
    agentSearch &&
    row.agentsAuthorized === false &&
    (row.status === "approved" || row.status === "pending");
  return needsAuthorization ? `${message} ${AGENT_AUTHORIZATION_HINT}` : message;
}

/** O status da conexão dona do token; null para um token desconhecido. */
export async function connectionStatusFor(
  db: Db,
  token: string,
  options: { agentSearch?: boolean } = {},
): Promise<ConnectionStatusDocument | null> {
  const row = await connectionByToken(db, token);
  if (!row) return null;
  return {
    status: row.status,
    updated_at: row.statusChangedAt.toISOString(),
    message: row.statusMessage ?? defaultMessage(row, options.agentSearch ?? false),
  };
}

/**
 * Limite por token em memória: janela fixa, com teto de entradas para não crescer sem
 * limite (o limite por IP vem antes). A chave é o hash do token, nunca o token. Cheio,
 * o mapa descarta as janelas vencidas e depois a usada há mais tempo: um token usado
 * sem parar fica entre as recentes, e muitos tokens novos não zeram o seu contador.
 */
export class TokenRateLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
    private readonly maxEntries = 10_000,
  ) {}

  /** true se o pedido cabe no limite (e o conta). */
  allow(key: string, now = Date.now()): boolean {
    const current = this.windows.get(key);
    // Reinsere para manter a ordem do Map do menos ao mais recentemente usado.
    if (current) this.windows.delete(key);
    if (!current || now - current.start >= this.windowMs) {
      if (!current && this.windows.size >= this.maxEntries) this.evict(now);
      this.windows.set(key, { start: now, count: 1 });
      return true;
    }
    current.count++;
    this.windows.set(key, current);
    return current.count <= this.max;
  }

  /** Segundos até a janela desta chave virar, para o Retry-After; nunca menos de 1. */
  retryAfterSeconds(key: string, now = Date.now()): number {
    const start = this.windows.get(key)?.start ?? now;
    return Math.min(
      Math.ceil(this.windowMs / 1000),
      Math.max(1, Math.ceil((start + this.windowMs - now) / 1000)),
    );
  }

  private evict(now: number): void {
    for (const [key, window] of this.windows) {
      if (now - window.start >= this.windowMs) this.windows.delete(key);
    }
    while (this.windows.size >= this.maxEntries) {
      const oldest = this.windows.keys().next().value;
      if (oldest === undefined) break;
      this.windows.delete(oldest);
    }
  }
}
