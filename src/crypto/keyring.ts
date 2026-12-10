import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

/**
 * Cifragem dos segredos guardados no banco (ADR-001, item 5): AES-256-GCM do
 * node:crypto, nonce aleatório de 96 bits e AAD com o tipo e o id do dono do segredo
 * (`site:<id>`, `connection_request:<id>`). Formato gravado:
 *
 *   v1.<id-da-chave-mestra>.<nonce>.<texto-cifrado>.<tag>   (base64url)
 *
 * A chave mestra crua nunca cifra nada: cada finalidade usa uma chave derivada por
 * HKDF-SHA256 com `info` própria (blueprint de backend, feed_keys).
 */

/** Uma chave mestra de FEED_KEYS: id e 32 bytes. */
export interface MasterKey {
  id: string;
  key: Buffer;
}

const KEY_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const FORMAT = "v1";

/** info do HKDF da chave que cifra os segredos guardados no banco. */
const SECRETS_INFO = "vitrine/secrets/v1";

/** Erro de cifragem: nunca leva o texto, a chave ou o AAD na mensagem. */
export class CryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CryptoError";
  }
}

/**
 * Lê FEED_KEYS (`k2:<base64>,k1:<base64>`). A mensagem de erro diz o que está errado
 * e em qual posição, sem ecoar a chave.
 */
export function parseMasterKeys(raw: string): MasterKey[] {
  const keys: MasterKey[] = [];
  const entries = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  if (entries.length === 0) throw new CryptoError("nenhuma chave informada");
  entries.forEach((entry, index) => {
    const position = index + 1;
    const separator = entry.indexOf(":");
    if (separator < 0) throw new CryptoError(`chave ${position}: use o formato id:base64`);
    const id = entry.slice(0, separator);
    const encoded = entry.slice(separator + 1).trim();
    if (!KEY_ID_PATTERN.test(id)) {
      throw new CryptoError(`chave ${position}: id inválido (letras, números, _ e -, até 32)`);
    }
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
      throw new CryptoError(`chave ${position}: base64 inválido`);
    }
    const key = Buffer.from(encoded, "base64");
    if (key.length !== KEY_BYTES) {
      throw new CryptoError(`chave ${position}: precisa ter 32 bytes`);
    }
    if (keys.some((k) => k.id === id)) throw new CryptoError(`chave ${position}: id repetido`);
    keys.push({ id, key });
  });
  return keys;
}

/** Gera uma chave mestra nova no formato de FEED_KEYS (`id:base64`). */
export function generateMasterKey(id = "k1"): string {
  if (!KEY_ID_PATTERN.test(id)) throw new CryptoError("id inválido (letras, números, _ e -)");
  return `${id}:${randomBytes(KEY_BYTES).toString("base64")}`;
}

function deriveKey(master: Buffer, info: string, length = KEY_BYTES): Buffer {
  return Buffer.from(hkdfSync("sha256", master, Buffer.alloc(0), info, length));
}

/** Chaves mestras carregadas e a ativa (FEED_KEY_ACTIVE), com as derivações em cache. */
export class Keyring {
  readonly activeId: string;
  private readonly secretKeys = new Map<string, Buffer>();
  private readonly masters = new Map<string, Buffer>();

  constructor(keys: MasterKey[], activeId: string) {
    if (keys.length === 0) throw new CryptoError("nenhuma chave mestra");
    for (const { id, key } of keys) {
      if (key.length !== KEY_BYTES) throw new CryptoError(`chave ${id}: precisa ter 32 bytes`);
      this.masters.set(id, key);
      this.secretKeys.set(id, deriveKey(key, SECRETS_INFO));
    }
    if (!this.masters.has(activeId)) throw new CryptoError("a chave ativa não está na lista");
    this.activeId = activeId;
  }

  /** Cifra com a chave ativa. `aad` identifica o dono (`site:<id>`). */
  encrypt(plaintext: string, aad: string): string {
    const key = this.secretKeys.get(this.activeId) as Buffer;
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
    cipher.setAAD(Buffer.from(aad, "utf8"));
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [
      FORMAT,
      this.activeId,
      nonce.toString("base64url"),
      ciphertext.toString("base64url"),
      tag.toString("base64url"),
    ].join(".");
  }

  /** Decifra um texto no formato v1 com a chave mestra indicada nele. */
  decrypt(value: string, aad: string): string {
    const parts = value.split(".");
    if (parts.length !== 5 || parts[0] !== FORMAT) throw new CryptoError("formato desconhecido");
    const [, keyId, nonceText, ciphertextText, tagText] = parts as [
      string,
      string,
      string,
      string,
      string,
    ];
    const key = this.secretKeys.get(keyId);
    if (!key) throw new CryptoError("chave mestra do texto cifrado não está em FEED_KEYS");
    const nonce = Buffer.from(nonceText, "base64url");
    const tag = Buffer.from(tagText, "base64url");
    if (nonce.length !== NONCE_BYTES || tag.length !== TAG_BYTES) {
      throw new CryptoError("texto cifrado inválido");
    }
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
      decipher.setAAD(Buffer.from(aad, "utf8"));
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([
        decipher.update(Buffer.from(ciphertextText, "base64url")),
        decipher.final(),
      ]);
      return plaintext.toString("utf8");
    } catch {
      throw new CryptoError("não foi possível decifrar (chave, AAD ou texto alterado)");
    }
  }

  /** true se o texto cifrado não usa a chave ativa (usado pela rotação). */
  needsReencryption(value: string): boolean {
    return value.split(".")[1] !== this.activeId;
  }

  /**
   * Chave derivada da chave mestra ativa para outra finalidade (HKDF-SHA256, `info`
   * própria, como `vitrine/csrf/v1`). Nunca use a mesma `info` para duas finalidades.
   */
  derive(info: string, length = KEY_BYTES): Buffer {
    if (info === SECRETS_INFO) throw new CryptoError("info reservada");
    return deriveKey(this.masters.get(this.activeId) as Buffer, info, length);
  }
}

/** SHA-256 em hexadecimal (64 caracteres). */
export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Valor aleatório em base64url; 32 bytes geram 43 caracteres (256 bits). */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

/** Compara dois textos em tempo constante (o tamanho diferente responde false). */
export function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}
