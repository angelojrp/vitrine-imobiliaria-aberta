import { randomBytes, type ScryptOptions, scrypt, timingSafeEqual } from "node:crypto";

/**
 * Hash de senha com scrypt do node:crypto (ADR-002, item 1). Os parâmetros ficam no
 * próprio hash (`scrypt$N$r$p$sal$hash`, sal e hash em base64url) para poderem ser
 * reforçados no futuro sem invalidar as senhas antigas.
 */

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;

/** N = 2^15, r = 8, p = 1: cerca de 32 MiB e algumas dezenas de ms por hash. */
const DEFAULT_PARAMS = { N: 32768, r: 8, p: 1 };
const SALT_BYTES = 16;
const HASH_BYTES = 32;
/** Teto de memória e de custo aceitos ao ler um hash gravado. */
const MAX_N = 1 << 20;
const MAX_MEM = 256 * 1024 * 1024;

function derive(password: string, salt: Buffer, params: typeof DEFAULT_PARAMS): Promise<Buffer> {
  const options: ScryptOptions = {
    N: params.N,
    r: params.r,
    p: params.p,
    maxmem: Math.max(MAX_MEM, 256 * params.N * params.r),
  };
  return new Promise((resolve, reject) => {
    scrypt(password.normalize("NFC"), salt, HASH_BYTES, options, (err, key) =>
      err ? reject(err) : resolve(key),
    );
  });
}

/** Tamanho em caracteres (pontos de código), como a pessoa conta. */
export function passwordLength(password: string): number {
  return [...password].length;
}

/** null se a senha atende o tamanho; senão, a mensagem para a tela. */
export function checkPasswordPolicy(password: string): string | null {
  const length = passwordLength(password);
  if (length < PASSWORD_MIN_LENGTH) {
    return `A senha precisa ter pelo menos ${PASSWORD_MIN_LENGTH} caracteres.`;
  }
  if (length > PASSWORD_MAX_LENGTH) {
    return `A senha pode ter no máximo ${PASSWORD_MAX_LENGTH} caracteres.`;
  }
  return null;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const hash = await derive(password, salt, DEFAULT_PARAMS);
  const { N, r, p } = DEFAULT_PARAMS;
  return ["scrypt", N, r, p, salt.toString("base64url"), hash.toString("base64url")].join("$");
}

interface ParsedHash {
  params: typeof DEFAULT_PARAMS;
  salt: Buffer;
  hash: Buffer;
}

function parseHash(stored: string): ParsedHash | null {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return null;
  const [, nText, rText, pText, saltText, hashText] = parts as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  const N = Number(nText);
  const r = Number(rText);
  const p = Number(pText);
  const validN = Number.isInteger(N) && N > 1 && N <= MAX_N && (N & (N - 1)) === 0;
  if (!validN || !Number.isInteger(r) || r < 1 || r > 32 || !Number.isInteger(p) || p < 1) {
    return null;
  }
  if (p > 16) return null;
  const salt = Buffer.from(saltText, "base64url");
  const hash = Buffer.from(hashText, "base64url");
  if (salt.length < SALT_BYTES || hash.length < 16) return null;
  return { params: { N, r, p }, salt, hash };
}

/** Confere a senha em tempo constante. Hash ilegível responde false. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parsed = parseHash(stored);
  if (!parsed) return false;
  const candidate = await derive(password, parsed.salt, parsed.params);
  if (candidate.length !== parsed.hash.length) return false;
  return timingSafeEqual(candidate, parsed.hash);
}

/** true quando o hash usa parâmetros mais fracos que os atuais (para reforçar na entrada). */
export function needsRehash(stored: string): boolean {
  const parsed = parseHash(stored);
  if (!parsed) return true;
  const { N, r, p } = parsed.params;
  return N < DEFAULT_PARAMS.N || r < DEFAULT_PARAMS.r || p < DEFAULT_PARAMS.p;
}

let dummyHash: Promise<string> | null = null;

/**
 * Gasta o mesmo tempo de uma verificação real quando a conta não existe ou não pode
 * entrar, para o tempo de resposta não revelar se o usuário existe.
 */
export async function verifyDummyPassword(password: string): Promise<void> {
  dummyHash ??= hashPassword(randomBytes(16).toString("base64url"));
  await verifyPassword(password, await dummyHash);
}
