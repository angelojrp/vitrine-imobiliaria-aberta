import { randomBytes } from "node:crypto";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { buildApp } from "../../src/app.js";
import { createAccount } from "../../src/auth/accounts.js";
import { base32Decode, totpAt } from "../../src/auth/totp.js";
import type { OidcConfig } from "../../src/config.js";
import { Keyring } from "../../src/crypto/keyring.js";
import { createDatabase, type Database } from "../../src/db/client.js";
import type { Role } from "../../src/db/schema.js";
import type { SafeFetch } from "../../src/net/safe-fetch.js";

export const PUBLIC_URL = "https://vitrine.test";

/** Relógio controlado pelos testes (TOTP, expiração da sessão e do link). */
export class Clock {
  constructor(public current = new Date("2026-12-10T12:00:00Z")) {}
  now = () => new Date(this.current);
  advance(ms: number) {
    this.current = new Date(this.current.getTime() + ms);
  }
}

export interface PanelTestContext {
  app: FastifyInstance;
  database: Database;
  keyring: Keyring;
  clock: Clock;
  logs: string[];
  close: () => Promise<void>;
}

export async function panelApp(
  databaseUrl: string,
  options: {
    https?: boolean;
    /** Modo oidc (ADR-007), com o provedor simulado de mock-idp.ts. */
    oidc?: { config: OidcConfig; fetch: SafeFetch };
    /** A mesma instalação, noutro modo: mesma chave mestra e mesmo relógio. */
    same?: Pick<PanelTestContext, "keyring" | "clock">;
  } = {},
): Promise<PanelTestContext> {
  const database = createDatabase(databaseUrl, { max: 4 });
  const keyring = options.same?.keyring ?? new Keyring([{ id: "k1", key: randomBytes(32) }], "k1");
  const clock = options.same?.clock ?? new Clock();
  const logs: string[] = [];
  const app = await buildApp({
    config: {
      logLevel: "debug",
      themeDir: null,
      searchTextEnabled: true,
      publicUrlIsHttps: options.https ?? true,
    },
    checkDatabase: async () => true,
    logStream: { write: (line: string) => void logs.push(line) },
    panel: {
      db: database.db,
      keyring,
      publicUrl: PUBLIC_URL,
      now: clock.now,
      oidc: options.oidc ?? null,
    },
  });
  return {
    app,
    database,
    keyring,
    clock,
    logs,
    close: async () => {
      await app.close();
      await database.close();
    },
  };
}

/** Valor do campo _csrf do primeiro formulário (ou do formulário com a ação dada). */
export function csrfFrom(html: string, action?: string): string {
  const source = action ? (html.split(`action="${action}"`)[1] ?? "") : html;
  const match = /name="_csrf" value="([^"]+)"/.exec(source);
  if (!match?.[1]) throw new Error(`página sem _csrf${action ? ` para ${action}` : ""}`);
  return match[1];
}

/** Navegador mínimo: guarda os cookies, manda Origin nos POSTs e um IP fixo. */
export class Browser {
  readonly cookies = new Map<string, string>();

  constructor(
    private readonly app: FastifyInstance,
    readonly ip = `198.51.100.${Math.floor(Math.random() * 200) + 1}`,
  ) {}

  private store(response: LightMyRequestResponse) {
    for (const cookie of response.cookies) {
      const expired =
        cookie.value === "" ||
        (cookie.maxAge !== undefined && cookie.maxAge <= 0) ||
        (cookie.expires !== undefined && cookie.expires.getTime() < Date.now());
      if (expired) this.cookies.delete(cookie.name);
      else this.cookies.set(cookie.name, cookie.value);
    }
  }

  private cookieHeader(): Record<string, string> {
    if (this.cookies.size === 0) return {};
    return {
      cookie: [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; "),
    };
  }

  async get(url: string) {
    const response = await this.app.inject({
      method: "GET",
      url,
      headers: this.cookieHeader(),
      remoteAddress: this.ip,
    });
    this.store(response);
    return response;
  }

  async post(
    url: string,
    fields: Record<string, string>,
    options: { origin?: string | null } = {},
  ) {
    const headers: Record<string, string> = {
      ...this.cookieHeader(),
      "content-type": "application/x-www-form-urlencoded",
    };
    if (options.origin !== null) headers.origin = options.origin ?? PUBLIC_URL;
    const response = await this.app.inject({
      method: "POST",
      url,
      headers,
      payload: new URLSearchParams(fields).toString(),
      remoteAddress: this.ip,
    });
    this.store(response);
    return response;
  }
}

/** Segredo base32 mostrado na tela de cadastro do TOTP. */
export function secretFrom(html: string): string {
  const match = /Segredo: <code>([A-Z2-7 ]+)<\/code>/.exec(html);
  if (!match?.[1]) throw new Error("página sem segredo do TOTP");
  return match[1].replace(/ /g, "");
}

export function codeFor(secret: string, at: Date): string {
  return totpAt(base32Decode(secret), at);
}

export function tokenFromLink(link: string): string {
  const token = link.split("/painel/ativar/")[1];
  if (!token) throw new Error("link sem token");
  return token;
}

/** Ativa a conta pelo link: senha e código. Devolve o segredo do TOTP. */
export async function activate(
  ctx: PanelTestContext,
  browser: Browser,
  token: string,
  password: string,
): Promise<string> {
  const path = `/painel/ativar/${token}`;
  const form = await browser.get(path);
  if (form.statusCode !== 200) throw new Error(`ativação: ${form.statusCode}`);
  const setup = await browser.post(path, {
    _csrf: csrfFrom(form.body),
    password,
    password_confirmation: password,
  });
  if (setup.statusCode !== 200) throw new Error(`senha da ativação: ${setup.statusCode}`);
  const secret = secretFrom(setup.body);
  const done = await browser.post(`${path}/codigo`, {
    _csrf: csrfFrom(setup.body),
    code: codeFor(secret, ctx.clock.now()),
  });
  if (done.statusCode !== 200) throw new Error(`código da ativação: ${done.statusCode}`);
  return secret;
}

/** Entra com senha e código; devolve a resposta do código (303 para /painel). */
export async function login(
  ctx: PanelTestContext,
  browser: Browser,
  username: string,
  password: string,
  secret: string,
) {
  const form = await browser.get("/painel/entrar");
  const step = await browser.post("/painel/entrar", {
    _csrf: csrfFrom(form.body),
    username,
    password,
  });
  if (step.statusCode !== 200) return step;
  return browser.post("/painel/entrar/codigo", {
    _csrf: csrfFrom(step.body),
    code: codeFor(secret, ctx.clock.now()),
  });
}

export const PASSWORD = "senha-ficticia-longa-1";

export interface ActiveAccount {
  id: string;
  username: string;
  secret: string;
  browser: Browser;
}

/**
 * Cria (pelo CLI), ativa e loga uma conta. Avança o relógio um passo do TOTP depois,
 * para o próximo código não ser o mesmo.
 */
export async function activeAccount(
  ctx: PanelTestContext,
  username: string,
  role: Role,
): Promise<ActiveAccount> {
  const created = await createAccount(
    ctx.database.db,
    {
      username,
      role,
      requester: { kind: "cli" },
    },
    ctx.clock.now(),
  );
  const browser = new Browser(ctx.app);
  const secret = await activate(ctx, browser, created.activationToken, PASSWORD);
  ctx.clock.advance(30_000);
  const response = await login(ctx, browser, username, PASSWORD, secret);
  if (response.statusCode !== 303)
    throw new Error(`entrada de ${username}: ${response.statusCode}`);
  ctx.clock.advance(30_000);
  return { id: created.id, username, secret, browser };
}
