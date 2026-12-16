import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  CryptoError,
  constantTimeEqual,
  generateMasterKey,
  Keyring,
  parseMasterKeys,
  randomToken,
  sha256Hex,
} from "../src/crypto/keyring.js";

const k1 = { id: "k1", key: randomBytes(32) };
const k2 = { id: "k2", key: randomBytes(32) };

function messageOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    return (err as Error).message;
  }
  return "";
}

describe("parseMasterKeys", () => {
  it("lê várias chaves com id", () => {
    const raw = `k2:${k2.key.toString("base64")}, k1:${k1.key.toString("base64")}`;
    const keys = parseMasterKeys(raw);
    expect(keys.map((k) => k.id)).toEqual(["k2", "k1"]);
    expect(keys[1]?.key.equals(k1.key)).toBe(true);
  });

  it("aceita a saída de generateMasterKey", () => {
    const [key] = parseMasterKeys(generateMasterKey("principal"));
    expect(key?.id).toBe("principal");
    expect(key?.key).toHaveLength(32);
  });

  it("recusa formatos inválidos sem ecoar a chave", () => {
    const short = randomBytes(16).toString("base64");
    const cases: [string, RegExp][] = [
      ["", /nenhuma chave/],
      [short, /formato id:base64/],
      [`k1:${short}`, /32 bytes/],
      [`k 1:${k1.key.toString("base64")}`, /id inválido/],
      ["k1:não-é-base64!", /base64 inválido/],
      [`k1:${k1.key.toString("base64")},k1:${k2.key.toString("base64")}`, /id repetido/],
    ];
    for (const [raw, expected] of cases) {
      const message = messageOf(() => parseMasterKeys(raw));
      expect(message).toMatch(expected);
      expect(message).not.toContain(short);
      expect(message).not.toContain(k1.key.toString("base64"));
    }
  });

  it("recusa id inválido ao gerar", () => {
    expect(() => generateMasterKey("id com espaço")).toThrow(CryptoError);
  });
});

describe("Keyring", () => {
  it("cifra no formato v1 e decifra com o mesmo AAD", () => {
    const keyring = new Keyring([k1], "k1");
    const secret = "imobiliaria_aberta_feed_chave-ficticia";
    const ciphertext = keyring.encrypt(secret, "site:1");
    expect(ciphertext).toMatch(/^v1\.k1\.[\w-]{16}\.[\w-]+\.[\w-]{22}$/);
    expect(ciphertext).not.toContain(secret);
    expect(keyring.decrypt(ciphertext, "site:1")).toBe(secret);
  });

  it("usa nonce novo a cada cifragem", () => {
    const keyring = new Keyring([k1], "k1");
    expect(keyring.encrypt("x", "site:1")).not.toBe(keyring.encrypt("x", "site:1"));
  });

  it("recusa AAD de outro dono e texto alterado", () => {
    const keyring = new Keyring([k1], "k1");
    const ciphertext = keyring.encrypt("chave", "site:1");
    expect(() => keyring.decrypt(ciphertext, "site:2")).toThrow(CryptoError);
    const parts = ciphertext.split(".");
    parts[3] = Buffer.from("outra coisa").toString("base64url");
    expect(() => keyring.decrypt(parts.join("."), "site:1")).toThrow(CryptoError);
    expect(() => keyring.decrypt("v2.k1.a.b.c", "site:1")).toThrow(/formato/);
    expect(() => keyring.decrypt("v1.k1.YQ.YQ.YQ", "site:1")).toThrow(/inválido/);
  });

  it("decifra com chave antiga e cifra com a ativa (rotação)", () => {
    const old = new Keyring([k1], "k1");
    const ciphertext = old.encrypt("chave", "site:1");
    const rotated = new Keyring([k2, k1], "k2");
    expect(rotated.decrypt(ciphertext, "site:1")).toBe("chave");
    expect(rotated.needsReencryption(ciphertext)).toBe(true);
    expect(rotated.encrypt("chave", "site:1").startsWith("v1.k2.")).toBe(true);
    const withoutOld = new Keyring([k2], "k2");
    expect(() => withoutOld.decrypt(ciphertext, "site:1")).toThrow(/não está em FEED_KEYS/);
  });

  it("não cifra com a chave mestra crua e deriva por finalidade", () => {
    const keyring = new Keyring([k1], "k1");
    const csrf = keyring.derive("vitrine/csrf/v1");
    expect(csrf).toHaveLength(32);
    expect(csrf.equals(k1.key)).toBe(false);
    expect(keyring.derive("vitrine/outra/v1").equals(csrf)).toBe(false);
    expect(() => keyring.derive("vitrine/secrets/v1")).toThrow(/reservada/);
  });

  it("exige a chave ativa na lista e chaves de 32 bytes", () => {
    expect(() => new Keyring([k1], "k9")).toThrow(/ativa/);
    expect(() => new Keyring([], "k1")).toThrow(CryptoError);
    expect(() => new Keyring([{ id: "k1", key: randomBytes(8) }], "k1")).toThrow(/32 bytes/);
  });
});

describe("utilitários", () => {
  it("sha256Hex, randomToken e constantTimeEqual", () => {
    expect(sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    const token = randomToken(32);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(randomToken(32)).not.toBe(token);
    expect(constantTimeEqual("abc", "abc")).toBe(true);
    expect(constantTimeEqual("abc", "abd")).toBe(false);
    expect(constantTimeEqual("abc", "abcd")).toBe(false);
  });
});
