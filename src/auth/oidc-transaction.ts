import { createHmac } from "node:crypto";
import { constantTimeEqual, type Keyring } from "../crypto/keyring.js";
import type { OidcAuthorization } from "./oidc-client.js";

/**
 * O que o navegador guarda entre a ida ao provedor e o retorno (ADR-007, item 4): `state`,
 * `nonce` e verificador PKCE, num cookie assinado com HMAC-SHA256 (chave por HKDF, `info` =
 * `vitrine/oidc/v1`) que vale 10 minutos. Na ativação, leva também o hash do link, que não
 * serve para abrir a página do link.
 */

export const OIDC_TRANSACTION_MS = 10 * 60 * 1000;
const OIDC_INFO = "vitrine/oidc/v1";
/** O cookie inteiro tem cerca de 500 caracteres. */
const MAX_LENGTH = 2048;

export interface OidcTransaction
  extends Pick<OidcAuthorization, "state" | "nonce" | "codeVerifier"> {
  /** SHA-256 do link de ativação que está sendo vinculado; null numa entrada. */
  activation: string | null;
}

export class OidcTransactions {
  private readonly key: Buffer;

  constructor(keyring: Keyring) {
    this.key = keyring.derive(OIDC_INFO);
  }

  private sign(payload: string): string {
    return createHmac("sha256", this.key).update(payload, "utf8").digest("base64url");
  }

  seal(transaction: OidcTransaction, now: Date): string {
    const { state, nonce, codeVerifier, activation } = transaction;
    const expiresAt = now.getTime() + OIDC_TRANSACTION_MS;
    const payload = Buffer.from(
      JSON.stringify({ state, nonce, codeVerifier, activation, expiresAt }),
    ).toString("base64url");
    return `${payload}.${this.sign(payload)}`;
  }

  /** null se faltar, estiver vencido ou não tiver a assinatura desta vitrine. */
  open(value: string | undefined, now: Date): OidcTransaction | null {
    if (!value || value.length > MAX_LENGTH) return null;
    const [payload = "", signature = "", ...rest] = value.split(".");
    if (rest.length > 0 || !constantTimeEqual(this.sign(payload), signature)) return null;
    // Com a assinatura certa, o conteúdo é o que seal() gravou.
    const { expiresAt, ...transaction } = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8"),
    ) as OidcTransaction & { expiresAt: number };
    return expiresAt > now.getTime() ? transaction : null;
  }
}
