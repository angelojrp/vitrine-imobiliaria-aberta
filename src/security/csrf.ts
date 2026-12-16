import { createHmac } from "node:crypto";
import { constantTimeEqual, type Keyring } from "../crypto/keyring.js";

/**
 * Token de formulário do painel (ADR-002, item 7): HMAC-SHA256 de um vínculo, com
 * chave derivada da chave mestra ativa por HKDF (`info` = `vitrine/csrf/v1`). O vínculo
 * é o hash da sessão (`session:<hash>`) ou, antes dela, o do cookie da tela de entrada
 * (`login:<hash>`) e o do link de ativação (`activation:<hash>`).
 */

export const CSRF_FIELD = "_csrf";
const CSRF_INFO = "vitrine/csrf/v1";

export class Csrf {
  private readonly key: Buffer;

  constructor(keyring: Keyring) {
    this.key = keyring.derive(CSRF_INFO);
  }

  token(binding: string): string {
    return createHmac("sha256", this.key).update(binding, "utf8").digest("base64url");
  }

  verify(binding: string, token: unknown): boolean {
    if (typeof token !== "string" || token.length === 0 || token.length > 100) return false;
    return constantTimeEqual(this.token(binding), token);
  }
}
