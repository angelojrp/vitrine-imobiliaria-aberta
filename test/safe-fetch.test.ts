import type { LookupAddress } from "node:dns";
import { MockAgent } from "undici";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isBlockedAddress, stripBrackets } from "../src/net/addresses.js";
import {
  createSafeFetch,
  type SafeFetchErrorCode,
  safeLookup,
  toFetchFunction,
} from "../src/net/safe-fetch.js";

const LIMITS = { timeoutMs: 2000, maxBytes: 1024 };

async function codeOf(promise: Promise<unknown>): Promise<SafeFetchErrorCode | "ok"> {
  try {
    await promise;
    return "ok";
  } catch (err) {
    return (err as { code: SafeFetchErrorCode }).code;
  }
}

describe("isBlockedAddress", () => {
  it.each([
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "255.255.255.255",
    "192.0.2.10",
    "198.18.0.1",
    "::1",
    "::",
    "::ffff:127.0.0.1",
    "::ffff:8.8.8.8",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
    "ff02::1",
    "64:ff9b::a00:1",
    "2001:db8::1",
    "2002:a00:1::1",
    "[::1]",
    "não é ip",
  ])("recusa %s", (address) => {
    expect(isBlockedAddress(address)).toBe(true);
  });

  it.each(["93.184.215.14", "8.8.8.8", "2606:4700::6810:84e5", "2001:4860:4860::8888"])(
    "aceita o endereço público %s",
    (address) => {
      expect(isBlockedAddress(address)).toBe(false);
    },
  );

  it("tira os colchetes do IPv6 literal", () => {
    expect(stripBrackets("[::1]")).toBe("::1");
    expect(stripBrackets("example.com")).toBe("example.com");
  });
});

describe("safeLookup", () => {
  const resolveTo =
    (...addresses: LookupAddress[]) =>
    async () =>
      addresses;

  function lookup(
    resolve: () => Promise<LookupAddress[]>,
    allowPrivate: boolean,
    options: { all?: boolean; family?: number | string },
  ): Promise<{ err: NodeJS.ErrnoException | null; address: unknown; family?: number }> {
    return new Promise((done) => {
      safeLookup(resolve, allowPrivate)("site.example.com", options, (err, address, family) =>
        done({ err, address, ...(family === undefined ? {} : { family }) }),
      );
    });
  }

  it("devolve só endereços conferidos, nos dois formatos", async () => {
    const resolve = resolveTo({ address: "93.184.215.14", family: 4 });
    expect(await lookup(resolve, false, { all: true })).toEqual({
      err: null,
      address: [{ address: "93.184.215.14", family: 4 }],
    });
    expect(await lookup(resolve, false, {})).toEqual({
      err: null,
      address: "93.184.215.14",
      family: 4,
    });
  });

  it("recusa se algum endereço resolvido for privado (troca de DNS)", async () => {
    const resolve = resolveTo(
      { address: "93.184.215.14", family: 4 },
      { address: "10.0.0.7", family: 4 },
    );
    const { err } = await lookup(resolve, false, { all: true });
    expect(err?.code).toBe("ERR_SAFE_FETCH_BLOCKED");
  });

  it("libera endereço privado só com allowPrivate", async () => {
    const resolve = resolveTo({ address: "10.0.0.7", family: 4 });
    expect((await lookup(resolve, true, {})).address).toBe("10.0.0.7");
  });

  it("filtra pela família pedida e falha sem endereço", async () => {
    const resolve = resolveTo(
      { address: "2606:4700::6810:84e5", family: 6 },
      { address: "93.184.215.14", family: 4 },
    );
    expect((await lookup(resolve, false, { family: 4 })).address).toBe("93.184.215.14");
    expect((await lookup(resolve, false, { family: "IPv6" })).address).toBe("2606:4700::6810:84e5");
    expect((await lookup(resolveTo(), false, {})).err?.code).toBe("ENOTFOUND");
    const failing = async () => {
      throw Object.assign(new Error("dns"), { code: "EAI_AGAIN" });
    };
    expect((await lookup(failing, false, {})).err?.code).toBe("EAI_AGAIN");
  });
});

describe("createSafeFetch", () => {
  let agent: MockAgent;

  beforeEach(() => {
    agent = new MockAgent();
    agent.disableNetConnect();
  });

  afterEach(async () => {
    await agent.close();
  });

  it("recusa http, URL inválida e credenciais na URL", async () => {
    const safeFetch = createSafeFetch({ dispatcher: agent });
    expect(await codeOf(safeFetch({ url: "http://site.example.com/", ...LIMITS }))).toBe(
      "not_https",
    );
    expect(await codeOf(safeFetch({ url: "não é url", ...LIMITS }))).toBe("invalid_url");
    expect(await codeOf(safeFetch({ url: "https://u:s@site.example.com/", ...LIMITS }))).toBe(
      "invalid_url",
    );
  });

  it.each([
    "https://127.0.0.1/",
    "https://10.0.0.1:8443/",
    "https://[::1]/",
    "https://[::ffff:7f00:1]/",
    "https://169.254.169.254/",
  ])("recusa o IP literal privado %s antes de conectar", async (url) => {
    const safeFetch = createSafeFetch({ dispatcher: agent });
    expect(await codeOf(safeFetch({ url, ...LIMITS }))).toBe("blocked_address");
  });

  it("recusa nome que resolve para endereço privado (pelo Agent real)", async () => {
    const safeFetch = createSafeFetch({
      resolve: async () => [{ address: "192.168.0.10", family: 4 }],
    });
    expect(await codeOf(safeFetch({ url: "https://interno.example.com/", ...LIMITS }))).toBe(
      "blocked_address",
    );
    const v6 = createSafeFetch({ resolve: async () => [{ address: "fd00::5", family: 6 }] });
    expect(await codeOf(v6({ url: "https://interno.example.com/", ...LIMITS }))).toBe(
      "blocked_address",
    );
  });

  it("falha de DNS vira falha de rede", async () => {
    const safeFetch = createSafeFetch({
      resolve: async () => {
        throw Object.assign(new Error("dns"), { code: "ENOTFOUND" });
      },
    });
    expect(await codeOf(safeFetch({ url: "https://nao-existe.example.com/", ...LIMITS }))).toBe(
      "network",
    );
  });

  it("não segue redirecionamento", async () => {
    agent
      .get("https://site.example.com")
      .intercept({ path: "/doc" })
      .reply(302, "", { headers: { location: "https://169.254.169.254/" } });
    const safeFetch = createSafeFetch({ dispatcher: agent });
    expect(await codeOf(safeFetch({ url: "https://site.example.com/doc", ...LIMITS }))).toBe(
      "redirect",
    );
  });

  it("recusa resposta acima do limite (declarada ou em fluxo)", async () => {
    const pool = agent.get("https://site.example.com");
    pool
      .intercept({ path: "/grande" })
      .reply(200, "x".repeat(2048), { headers: { "content-length": "2048" } });
    pool.intercept({ path: "/fluxo" }).reply(200, "y".repeat(4096));
    const safeFetch = createSafeFetch({ dispatcher: agent });
    expect(await codeOf(safeFetch({ url: "https://site.example.com/grande", ...LIMITS }))).toBe(
      "too_large",
    );
    expect(await codeOf(safeFetch({ url: "https://site.example.com/fluxo", ...LIMITS }))).toBe(
      "too_large",
    );
  });

  it("respeita o prazo", async () => {
    agent.get("https://site.example.com").intercept({ path: "/lento" }).reply(200, "ok").delay(500);
    const safeFetch = createSafeFetch({ dispatcher: agent });
    expect(
      await codeOf(
        safeFetch({ url: "https://site.example.com/lento", timeoutMs: 50, maxBytes: 1024 }),
      ),
    ).toBe("timeout");
  });

  it("erro de conexão vira falha de rede", async () => {
    agent
      .get("https://site.example.com")
      .intercept({ path: "/erro" })
      .replyWithError(new Error("conexão recusada"));
    const safeFetch = createSafeFetch({ dispatcher: agent });
    expect(await codeOf(safeFetch({ url: "https://site.example.com/erro", ...LIMITS }))).toBe(
      "network",
    );
  });

  it("devolve status, cabeçalhos e corpo", async () => {
    agent
      .get("https://site.example.com")
      .intercept({ path: "/doc", method: "POST", body: "a=1" })
      .reply(201, '{"ok":true}', { headers: { "content-type": "application/json" } });
    const safeFetch = createSafeFetch({ dispatcher: agent });
    const response = await safeFetch({
      url: "https://site.example.com/doc",
      method: "POST",
      body: "a=1",
      ...LIMITS,
    });
    expect(response.status).toBe(201);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(JSON.parse(response.body.toString())).toEqual({ ok: true });
  });
});

describe("toFetchFunction", () => {
  it("adapta o cliente seguro à assinatura do fetch", async () => {
    const calls: unknown[] = [];
    const fetchFn = toFetchFunction(async (request) => {
      calls.push(request);
      return {
        status: request.method === "POST" ? 200 : 204,
        headers: new Headers({ "content-type": "application/json" }),
        body: Buffer.from(request.method === "POST" ? '{"a":1}' : ""),
      };
    }, LIMITS);
    const post = await fetchFn("https://site.example.com/token", {
      method: "POST",
      headers: { accept: "application/json" },
      body: new URLSearchParams({ code: "c" }),
    });
    expect(await post.json()).toEqual({ a: 1 });
    const empty = await fetchFn("https://site.example.com/x", {});
    expect(empty.status).toBe(204);
    expect(calls[0]).toMatchObject({ method: "POST", body: "code=c", ...LIMITS });
    await expect(fetchFn("https://site.example.com/x", { method: "PUT" })).rejects.toThrow();
    await expect(
      fetchFn("https://site.example.com/x", { method: "POST", body: new Uint8Array(1) }),
    ).rejects.toThrow();
  });
});
