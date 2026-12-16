import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  checkPasswordPolicy,
  hashPassword,
  needsRehash,
  verifyDummyPassword,
  verifyPassword,
} from "../src/auth/password.js";
import { qrDataUri, qrSvg } from "../src/auth/qr.js";
import { delayAfterFailures, isThrottled, retryAfter } from "../src/auth/throttle.js";
import {
  base32Decode,
  base32Encode,
  formatSecret,
  generateTotpSecret,
  hotp,
  normalizeCode,
  otpauthUri,
  totpAt,
  totpStep,
  verifyTotp,
} from "../src/auth/totp.js";
import { isPanelPath, routeAccess } from "../src/authz/guard.js";
import {
  hasPermission,
  isPermission,
  PERMISSIONS,
  ROLE_PERMISSIONS,
} from "../src/authz/permissions.js";
import { Keyring } from "../src/crypto/keyring.js";
import { Csrf } from "../src/security/csrf.js";
import { PANEL_CSP } from "../src/security/headers.js";

describe("TOTP (RFC 6238)", () => {
  // Apêndice B da RFC 6238: semente ASCII "12345678901234567890" (SHA-1), 8 dígitos.
  const seed = Buffer.from("12345678901234567890", "ascii");
  const vectors: [number, string][] = [
    [59, "94287082"],
    [1111111109, "07081804"],
    [1111111111, "14050471"],
    [1234567890, "89005924"],
    [2000000000, "69279037"],
    [20000000000, "65353130"],
  ];

  it.each(vectors)("t = %i gera %s", (seconds, expected) => {
    expect(totpAt(seed, new Date(seconds * 1000), 8)).toBe(expected);
  });

  it("vetores SHA-256 e SHA-512 do apêndice B", () => {
    const seed256 = Buffer.from("12345678901234567890123456789012", "ascii");
    const seed512 = Buffer.from(
      "1234567890123456789012345678901234567890123456789012345678901234",
      "ascii",
    );
    expect(totpAt(seed256, new Date(59_000), 8, "sha256")).toBe("46119246");
    expect(totpAt(seed512, new Date(59_000), 8, "sha512")).toBe("90693936");
  });

  it("HOTP da RFC 4226 (apêndice D)", () => {
    expect([0, 1, 2, 9].map((c) => hotp(seed, c))).toEqual([
      "755224",
      "287082",
      "359152",
      "520489",
    ]);
  });

  it("base32 segue a RFC 4648 e volta igual", () => {
    expect(base32Encode(Buffer.from("foobar"))).toBe("MZXW6YTBOI");
    expect(base32Decode("MZXW6YTBOI").toString()).toBe("foobar");
    expect(base32Decode("mzxw 6ytb oi======").toString()).toBe("foobar");
    expect(() => base32Decode("ABC1")).toThrow();
    const secret = generateTotpSecret();
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(base32Decode(secret)).toHaveLength(20);
  });

  it("aceita um passo para cada lado e recusa além disso", () => {
    const secret = generateTotpSecret();
    const key = base32Decode(secret);
    const now = new Date("2026-12-10T12:00:10Z");
    const step = totpStep(now);
    expect(verifyTotp(secret, totpAt(key, now), now, null)).toBe(step);
    expect(verifyTotp(secret, hotp(key, step - 1), now, null)).toBe(step - 1);
    expect(verifyTotp(secret, hotp(key, step + 1), now, null)).toBe(step + 1);
    expect(verifyTotp(secret, hotp(key, step - 2), now, null)).toBeNull();
    expect(verifyTotp(secret, hotp(key, step + 2), now, null)).toBeNull();
  });

  it("recusa código de passo já usado ou anterior", () => {
    const secret = generateTotpSecret();
    const now = new Date("2026-12-10T12:00:10Z");
    const code = totpAt(base32Decode(secret), now);
    const step = verifyTotp(secret, code, now, null) as number;
    expect(verifyTotp(secret, code, now, step)).toBeNull();
    expect(verifyTotp(secret, code, now, step + 5)).toBeNull();
  });

  it("aceita espaços no código e recusa formato errado", () => {
    const secret = generateTotpSecret();
    const now = new Date("2026-12-10T12:00:10Z");
    const code = totpAt(base32Decode(secret), now);
    expect(verifyTotp(secret, `${code.slice(0, 3)} ${code.slice(3)}`, now, null)).not.toBeNull();
    expect(normalizeCode("12-34 56")).toBe("123456");
    expect(verifyTotp(secret, "12345", now, null)).toBeNull();
    expect(verifyTotp(secret, "abcdef", now, null)).toBeNull();
  });

  it("monta a URI otpauth e formata o segredo", () => {
    const uri = new URL(otpauthUri("Vitrine Exemplo", "ana.silva", "JBSWY3DPEHPK3PXP"));
    expect(uri.protocol).toBe("otpauth:");
    expect(uri.host).toBe("totp");
    expect(decodeURIComponent(uri.pathname)).toBe("/Vitrine Exemplo:ana.silva");
    expect(uri.searchParams.get("secret")).toBe("JBSWY3DPEHPK3PXP");
    expect(uri.searchParams.get("digits")).toBe("6");
    expect(uri.searchParams.get("period")).toBe("30");
    expect(formatSecret("JBSWY3DPEHPK3PXP")).toBe("JBSW Y3DP EHPK 3PXP");
  });
});

describe("senha (scrypt)", () => {
  it("grava os parâmetros no hash e confere em tempo constante", async () => {
    const hash = await hashPassword("senha-ficticia-longa");
    expect(hash).toMatch(/^scrypt\$32768\$8\$1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/);
    expect(await verifyPassword("senha-ficticia-longa", hash)).toBe(true);
    expect(await verifyPassword("senha-ficticia-longA", hash)).toBe(false);
    expect(needsRehash(hash)).toBe(false);
  });

  it("dois hashes da mesma senha diferem (sal aleatório)", async () => {
    const a = await hashPassword("senha-ficticia-longa");
    const b = await hashPassword("senha-ficticia-longa");
    expect(a).not.toBe(b);
  });

  it("lê hash com parâmetros mais fracos e pede para reforçar", async () => {
    const weak = "scrypt$1024$8$1$c2FsLWZpY3RpY2lvLTE2Yg$";
    expect(needsRehash(weak)).toBe(true);
    expect(await verifyPassword("x", weak)).toBe(false);
  });

  it("recusa hash ilegível ou com parâmetros fora do limite", async () => {
    for (const bad of [
      "",
      "bcrypt$x",
      "scrypt$3$8$1$c2FsdA$aGFzaA",
      "scrypt$4194304$8$1$c2FsLWZpY3RpY2lvLTE2Yg$aGFzaC1maWN0aWNpby0xNmI",
      "scrypt$1024$99$1$c2FsLWZpY3RpY2lvLTE2Yg$aGFzaC1maWN0aWNpby0xNmI",
      "scrypt$1024$8$99$c2FsLWZpY3RpY2lvLTE2Yg$aGFzaC1maWN0aWNpby0xNmI",
      "scrypt$1024$8$1$c2Fs$aGFzaC1maWN0aWNpby0xNmI",
    ]) {
      expect(await verifyPassword("x", bad)).toBe(false);
      expect(needsRehash(bad)).toBe(true);
    }
  });

  it("aplica o tamanho de 12 a 128 caracteres", () => {
    expect(checkPasswordPolicy("curta")).toContain("12");
    expect(checkPasswordPolicy("a".repeat(12))).toBeNull();
    expect(checkPasswordPolicy("ç".repeat(128))).toBeNull();
    expect(checkPasswordPolicy("a".repeat(129))).toContain("128");
  });

  it("a verificação falsa termina sem erro", async () => {
    await expect(verifyDummyPassword("qualquer")).resolves.toBeUndefined();
  });
});

describe("espera crescente por conta", () => {
  it("começa em 1 minuto na 5ª falha, dobra e para em 1 hora", () => {
    expect(delayAfterFailures(4)).toBe(0);
    expect(delayAfterFailures(5)).toBe(60_000);
    expect(delayAfterFailures(6)).toBe(120_000);
    expect(delayAfterFailures(10)).toBe(32 * 60_000);
    expect(delayAfterFailures(11)).toBe(60 * 60_000);
    expect(delayAfterFailures(500)).toBe(60 * 60_000);
  });

  it("calcula o momento da nova tentativa", () => {
    const now = new Date("2026-12-10T12:00:00Z");
    expect(retryAfter(3, now)).toBeNull();
    const until = retryAfter(5, now) as Date;
    expect(until.toISOString()).toBe("2026-12-10T12:01:00.000Z");
    expect(isThrottled(until, now)).toBe(true);
    expect(isThrottled(until, new Date(until.getTime() + 1))).toBe(false);
    expect(isThrottled(null, now)).toBe(false);
  });
});

describe("mapa de papéis e permissões", () => {
  it("é igual ao do blueprint de backend (ADR-002 revisto pelo ADR-008)", () => {
    const blueprint = parse(
      readFileSync(
        new URL("../architecture/blueprint/blueprint-backend.yaml", import.meta.url),
        "utf8",
      ),
    ) as { authorization: { roles: Record<string, string[]> } };
    const roles = blueprint.authorization.roles;
    expect(Object.keys(roles).sort()).toEqual(Object.keys(ROLE_PERMISSIONS).sort());
    for (const [role, permissions] of Object.entries(roles)) {
      expect([...ROLE_PERMISSIONS[role as keyof typeof ROLE_PERMISSIONS]].sort()).toEqual(
        [...permissions].sort(),
      );
    }
  });

  it("operador não tem sites:delete, accounts:manage, audit:read nem terms:manage", () => {
    expect(hasPermission("operator", "sites:approve")).toBe(true);
    expect(hasPermission("operator", "sites:delete")).toBe(false);
    expect(hasPermission("operator", "accounts:manage")).toBe(false);
    expect(hasPermission("operator", "audit:read")).toBe(false);
    expect(hasPermission("operator", "terms:manage")).toBe(false);
    for (const permission of PERMISSIONS) expect(hasPermission("admin", permission)).toBe(true);
  });

  it("não aceita as permissões retiradas pelo ADR-008", () => {
    for (const removed of ["sites:write", "sites:test", "sites:terms"]) {
      expect(isPermission(removed)).toBe(false);
    }
    expect(hasPermission("superuser" as never, "sites:read")).toBe(false);
  });
});

describe("declaração de acesso das rotas", () => {
  it("aceita só uma declaração válida", () => {
    expect(routeAccess({ permission: "audit:read" })).toEqual({
      kind: "permission",
      permission: "audit:read",
    });
    expect(routeAccess({ public: true })).toEqual({ kind: "public" });
    expect(routeAccess({ authenticated: true })).toEqual({ kind: "authenticated" });
    expect(routeAccess({})).toEqual({ kind: "undeclared" });
    expect(routeAccess(undefined)).toEqual({ kind: "undeclared" });
    expect(routeAccess({ permission: "sites:write" })).toEqual({ kind: "invalid" });
    expect(routeAccess({ public: false })).toEqual({ kind: "invalid" });
    expect(routeAccess({ authenticated: "sim" })).toEqual({ kind: "invalid" });
    expect(routeAccess({ public: true, permission: "audit:read" })).toEqual({ kind: "invalid" });
  });

  it("reconhece os caminhos do painel", () => {
    expect(isPanelPath("/painel")).toBe(true);
    expect(isPanelPath("/painel/contas/:id")).toBe(true);
    expect(isPanelPath("/painelx")).toBe(false);
    expect(isPanelPath("/conectar")).toBe(false);
  });
});

describe("CSRF", () => {
  const keyring = new Keyring([{ id: "k1", key: Buffer.alloc(32, 7) }], "k1");

  it("confere o token do vínculo e recusa outro vínculo ou chave", () => {
    const csrf = new Csrf(keyring);
    const token = csrf.token("session:abc");
    expect(csrf.verify("session:abc", token)).toBe(true);
    expect(csrf.verify("session:abd", token)).toBe(false);
    expect(csrf.verify("session:abc", undefined)).toBe(false);
    expect(csrf.verify("session:abc", "")).toBe(false);
    expect(csrf.verify("session:abc", "x".repeat(101))).toBe(false);
    const other = new Csrf(new Keyring([{ id: "k1", key: Buffer.alloc(32, 8) }], "k1"));
    expect(other.verify("session:abc", token)).toBe(false);
  });
});

describe("QR code", () => {
  it("gera SVG só com retângulo e caminho, sem script nem estilo", () => {
    const svg = qrSvg("otpauth://totp/Vitrine:ana?secret=JBSWY3DPEHPK3PXP");
    expect(svg.startsWith("<svg ")).toBe(true);
    expect(svg).toMatch(/<path d="(M\d+ \d+h\d+v1h-\d+z)+" fill="#000"\/>/);
    expect(svg).not.toMatch(/script|style|href/i);
    const uri = qrDataUri("teste");
    expect(uri.startsWith("data:image/svg+xml;base64,")).toBe(true);
    expect(PANEL_CSP).toContain("img-src 'self' data:");
    expect(PANEL_CSP).not.toContain("https:");
  });
});
