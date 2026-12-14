import { eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { listAudit } from "../src/audit/log.js";
import {
  type AccountError,
  blockAccount,
  changeRole,
  createAccount,
  resetAccess,
  resetSecondFactor,
  unblockAccount,
} from "../src/auth/accounts.js";
import { roleFromClaims } from "../src/auth/oidc-client.js";
import { OIDC_TRANSACTION_MS, OidcTransactions } from "../src/auth/oidc-transaction.js";
import { TOTP_SETUP_MS } from "../src/auth/sessions.js";
import { panelRouteTable, routeAccess } from "../src/authz/guard.js";
import type { OidcConfig } from "../src/config.js";
import { accounts, auditLog, sessions } from "../src/db/schema.js";
import { linkLabel } from "../src/routes/panel/oidc.js";
import { resetTestDatabase } from "./helpers/db.js";
import { CLIENT_ID, CLIENT_SECRET, type IdpBehavior, ISSUER, MockIdp } from "./helpers/mock-idp.js";
import {
  activate,
  activeAccount,
  Browser,
  codeFor,
  csrfFrom,
  login,
  PASSWORD,
  type PanelTestContext,
  PUBLIC_URL,
  panelApp,
  secretFrom,
} from "./helpers/panel-app.js";

/** Entrada no painel pelo provedor de identidade (ADR-007), com um IdP simulado. */

const CONFIG: OidcConfig = {
  issuer: ISSUER,
  clientId: CLIENT_ID,
  clientSecret: CLIENT_SECRET,
  scopes: "openid email profile",
  label: "Entrar com Google",
  roles: null,
  allowedDomain: null,
  mfa: "totp",
};
const ROLES = { claim: "realm_access.roles", admin: "v-admin", operator: "v-operador" };

/** Claims de uma pessoa fictícia; o e-mail está aqui para conferir que não é guardado. */
const ANA = {
  sub: "sub-ana",
  name: "Ana Fictícia",
  preferred_username: "ana",
  email: "ana@example.com",
};
const withRoles = (...roles: string[]) => ({ ...ANA, realm_access: { roles } });

let databaseUrl: string;
let idp: MockIdp;
let ctx: PanelTestContext;
const opened: PanelTestContext[] = [];

async function open(config: Partial<OidcConfig> | null, same?: PanelTestContext) {
  const created = await panelApp(databaseUrl, {
    ...(config ? { oidc: { config: { ...CONFIG, ...config }, fetch: idp.fetch } } : {}),
    ...(same ? { same } : {}),
  });
  opened.push(created);
  ctx = created;
  return created;
}

beforeAll(async () => {
  databaseUrl = await resetTestDatabase();
});

beforeEach(async () => {
  idp = new MockIdp();
  await open({});
  const db = ctx.database.db;
  await db.delete(auditLog);
  await db.delete(sessions);
  await db.delete(accounts);
});

afterEach(async () => {
  for (const item of opened.splice(0)) await item.close();
});

/** Vai ao provedor pelo botão e volta; devolve a resposta do retorno. */
async function enter(browser: Browser, claims: object, behavior: IdpBehavior = {}) {
  const start = await browser.get("/painel/oidc/iniciar");
  expect(start.statusCode).toBe(302);
  return browser.get(
    idp.authorize(start.headers.location as string, claims as Record<string, unknown>, behavior),
  );
}

/** Endereço da página de passagem (cabeçalho Refresh). */
function passageUrl(response: { headers: Record<string, unknown> }): string {
  return String(response.headers.refresh).replace(/^0; url=/, "");
}

async function newAccount(username = "ana", role: "admin" | "operator" = "admin") {
  return createAccount(
    ctx.database.db,
    { username, role, requester: { kind: "cli" } },
    ctx.clock.now(),
    "oidc_link",
  );
}

/** Abre o link, vincula no provedor e devolve a resposta do retorno. */
async function link(browser: Browser, token: string, claims: object = ANA) {
  const path = `/painel/ativar/${token}`;
  const page = await browser.get(path);
  expect(page.statusCode).toBe(200);
  const passage = await browser.post(path, { _csrf: csrfFrom(page.body) });
  expect(passage.statusCode).toBe(200);
  return browser.get(idp.authorize(passageUrl(passage), claims as Record<string, unknown>));
}

/** Cadastra o TOTP na primeira entrada; devolve o segredo. */
async function registerCode(browser: Browser): Promise<string> {
  const page = await browser.get("/painel/entrar/cadastrar-codigo");
  expect(page.statusCode).toBe(200);
  const secret = secretFrom(page.body);
  const done = await browser.post("/painel/entrar/cadastrar-codigo", {
    _csrf: csrfFrom(page.body),
    code: codeFor(secret, ctx.clock.now()),
  });
  expect(done.statusCode).toBe(303);
  expect(done.headers.location).toBe("/painel");
  ctx.clock.advance(30_000);
  return secret;
}

async function accountRows() {
  return ctx.database.db.select().from(accounts).orderBy(accounts.username);
}

async function auditRows() {
  return (await listAudit(ctx.database.db, { limit: 200 })).rows.reverse();
}

async function lastFailure() {
  const rows = (await listAudit(ctx.database.db, { action: "auth.login_failed" })).rows;
  return rows[0];
}

/** A recusa não abre o painel, mostra só a mensagem genérica e deixa o motivo na auditoria. */
async function expectRefused(
  browser: Browser,
  response: Awaited<ReturnType<Browser["get"]>>,
  reason: string,
) {
  expect(response.statusCode).toBe(400);
  expect(response.body).toContain("Não foi possível entrar. Tente de novo");
  expect(response.headers.refresh).toBeUndefined();
  expect(browser.cookies.has("__Host-vitrine-sessao")).toBe(false);
  expect((await browser.get("/painel")).statusCode).toBe(303);
  expect(await lastFailure()).toMatchObject({
    actorKind: "anonymous",
    ip: browser.ip,
    details: { stage: "oidc", reason },
  });
}

describe("ida ao provedor", () => {
  it("usa PKCE S256, state e nonce, e guarda os três num cookie Lax assinado de 10 minutos", async () => {
    const browser = new Browser(ctx.app);
    const page = await browser.get("/painel/entrar");
    expect(page.body).toContain('href="/painel/oidc/iniciar">Entrar com Google</a>');
    expect(page.body).not.toContain('type="password"');
    expect(page.body).not.toContain("<script");

    const start = await browser.get("/painel/oidc/iniciar");
    const url = new URL(start.headers.location as string);
    expect(`${url.origin}${url.pathname}`).toBe(`${ISSUER}/auth`);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: CLIENT_ID,
      response_type: "code",
      scope: "openid email profile",
      redirect_uri: `${PUBLIC_URL}/painel/oidc/retorno`,
      code_challenge_method: "S256",
    });
    const cookie = start.cookies.find((c) => c.name === "__Host-vitrine-oidc");
    expect(cookie).toMatchObject({
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
      path: "/",
      maxAge: 600,
    });
    const second = new URL((await browser.get("/painel/oidc/iniciar")).headers.location as string);
    for (const name of ["state", "nonce", "code_challenge"]) {
      expect(url.searchParams.get(name)?.length).toBeGreaterThanOrEqual(43);
      expect(second.searchParams.get(name)).not.toBe(url.searchParams.get(name));
    }
  });

  it("os modos são exclusivos: no oidc não há rota de senha; no local, nenhuma do provedor", async () => {
    const urls = (app: PanelTestContext) =>
      panelRouteTable(app.app)
        .filter((route) => routeAccess(route.config).kind === "public")
        .filter((route) => route.method !== "HEAD")
        .map((route) => `${route.method} ${route.url}`)
        .sort();
    expect(urls(ctx)).toEqual([
      "GET /painel/ativar/:token",
      "GET /painel/entrar",
      "GET /painel/entrar/cadastrar-codigo",
      "GET /painel/entrar/codigo",
      "GET /painel/oidc/iniciar",
      "GET /painel/oidc/retorno",
      "POST /painel/ativar/:token",
      "POST /painel/entrar/cadastrar-codigo",
      "POST /painel/entrar/codigo",
    ]);
    const claim = await open({ roles: ROLES, mfa: "idp" });
    expect(urls(claim)).toEqual([
      "GET /painel/entrar",
      "GET /painel/oidc/iniciar",
      "GET /painel/oidc/retorno",
    ]);
    for (const route of panelRouteTable(claim.app)) {
      expect(["public", "authenticated", "permission"]).toContain(routeAccess(route.config).kind);
    }
    const local = await open(null);
    expect(urls(local).filter((url) => url.includes("oidc"))).toEqual([]);
  });

  it("provedor fora do ar: a entrada avisa, o web segue de pé e tenta de novo depois", async () => {
    idp.down = true;
    const browser = new Browser(ctx.app);
    const failed = await browser.get("/painel/oidc/iniciar");
    expect(failed.statusCode).toBe(503);
    expect(failed.body).toContain("O provedor de identidade não respondeu");
    expect((await browser.get("/painel/entrar")).statusCode).toBe(200);
    expect(ctx.logs.join("")).toContain("provedor OIDC indisponível");

    idp.down = false;
    const start = await browser.get("/painel/oidc/iniciar");
    expect(start.statusCode).toBe(302);
    // Cai entre a ida e a volta.
    const callback = idp.authorize(start.headers.location as string, ANA);
    idp.down = true;
    expect((await browser.get(callback)).statusCode).toBe(503);
    expect(await auditRows()).toEqual([]);
  });

  it("a descoberta fica em memória por uma hora", async () => {
    const browser = new Browser(ctx.app);
    const discoveries = () => idp.requests.filter((r) => r.includes(".well-known")).length;
    await browser.get("/painel/oidc/iniciar");
    await browser.get("/painel/oidc/iniciar");
    expect(discoveries()).toBe(1);
    ctx.clock.advance(60 * 60 * 1000 + 1);
    await browser.get("/painel/oidc/iniciar");
    expect(discoveries()).toBe(2);
  });

  it("recusa a descoberta com outro emissor ou com autorização fora de https", async () => {
    for (const metadata of [
      { issuer: "https://outro.test" },
      { authorization_endpoint: "http://idp.test/auth" },
      { authorization_endpoint: "javascript:alert(1)" },
    ]) {
      idp.metadata = metadata;
      expect((await new Browser(ctx.app).get("/painel/oidc/iniciar")).statusCode).toBe(503);
    }
  });

  it("as rotas do provedor têm limite por IP", async () => {
    for (const url of ["/painel/oidc/iniciar", "/painel/oidc/retorno"]) {
      const browser = new Browser(ctx.app, "203.0.113.77");
      for (let i = 0; i < 10; i++) expect((await browser.get(url)).statusCode).not.toBe(429);
      expect((await browser.get(url)).statusCode).toBe(429);
    }
  });
});

describe("retorno conferido (state, nonce, emissor e token)", () => {
  let browser: Browser;
  beforeEach(async () => {
    // Com o papel no claim, qualquer retorno válido entraria: o que barra é a conferência.
    await open({ roles: ROLES, mfa: "idp" });
    browser = new Browser(ctx.app);
  });
  const claims = withRoles("v-admin");

  it("o retorno válido entra (controle dos testes abaixo)", async () => {
    const response = await enter(browser, claims);
    expect(response.statusCode).toBe(200);
    expect((await browser.get("/painel")).statusCode).toBe(200);
  });

  it("state errado ou ausente", async () => {
    for (const change of [
      (p: URLSearchParams) => p.set("state", "forjado"),
      (p: URLSearchParams) => p.delete("state"),
    ]) {
      const start = await browser.get("/painel/oidc/iniciar");
      const callback = new URL(idp.authorize(start.headers.location as string, claims), PUBLIC_URL);
      change(callback.searchParams);
      const response = await browser.get(`${callback.pathname}${callback.search}`);
      await expectRefused(browser, response, "state");
    }
    expect(idp.requests.filter((r) => r.includes("/token"))).toEqual([]);
  });

  it("sem o cookie, com o cookie de outro navegador, adulterado ou vencido", async () => {
    const victim = new Browser(ctx.app);
    const start = await browser.get("/painel/oidc/iniciar");
    const callback = idp.authorize(start.headers.location as string, claims);
    // O retorno do atacante aberto no navegador da vítima (login CSRF).
    expect((await victim.get(callback)).statusCode).toBe(400);
    await victim.get("/painel/oidc/iniciar");
    await expectRefused(victim, await victim.get(callback), "state");

    const name = "__Host-vitrine-oidc";
    const sealed = browser.cookies.get(name) as string;
    browser.cookies.set(name, `x${sealed}`);
    expect((await browser.get(callback)).statusCode).toBe(400);
    browser.cookies.set(name, sealed);
    ctx.clock.advance(OIDC_TRANSACTION_MS);
    const expired = await browser.get(callback);
    expect(expired.statusCode).toBe(400);
    expect(expired.body).toContain("A página expirou");
    expect(await accountRows()).toEqual([]);
  });

  it("o retorno é de uso único", async () => {
    const start = await browser.get("/painel/oidc/iniciar");
    const callback = idp.authorize(start.headers.location as string, claims);
    const sealed = browser.cookies.get("__Host-vitrine-oidc") as string;
    expect((await browser.get(callback)).statusCode).toBe(200);
    expect(browser.cookies.has("__Host-vitrine-oidc")).toBe(false);
    const other = new Browser(ctx.app);
    expect((await other.get(callback)).statusCode).toBe(400);
    // Mesmo com o cookie copiado, o provedor não troca o código duas vezes.
    other.cookies.set("__Host-vitrine-oidc", sealed);
    await expectRefused(other, await other.get(callback), "idp_error");
  });

  const past = Math.floor(Date.now() / 1000) - 3600;
  it.each<[string, IdpBehavior, string]>([
    ["nonce errado", { claims: { nonce: "outro" } }, "nonce"],
    ["nonce ausente", { claims: { nonce: undefined } }, "OAUTH_INVALID_RESPONSE"],
    ["emissor errado", { claims: { iss: "https://outro.test" } }, "iss"],
    ["público errado", { claims: { aud: "outro-cliente" } }, "aud"],
    ["token vencido", { claims: { iat: past - 300, exp: past } }, "exp"],
    ["sub ausente", { claims: { sub: undefined } }, "OAUTH_INVALID_RESPONSE"],
    ["sub longo demais", { claims: { sub: "x".repeat(256) } }, "sub"],
    ["assinatura de outra chave", { forgedSignature: true }, "OAUTH_INVALID_RESPONSE"],
    ["alg none", { alg: "none" }, ""],
    ["alg HS256", { alg: "HS256" }, ""],
    ["sem ID token", { withoutIdToken: true }, ""],
  ])("%s", async (_name, behavior, detail) => {
    await expectRefused(browser, await enter(browser, claims, behavior), "invalid_token");
    expect(await accountRows()).toEqual([]);
    const line = ctx.logs.find((l) => l.includes("invalid_token")) ?? "";
    expect(line).toContain(`"detail":"${detail}`);
  });

  it("iss do retorno (RFC 9207) diferente do emissor", async () => {
    const start = await browser.get("/painel/oidc/iniciar");
    const callback = idp.authorize(start.headers.location as string, claims);
    const response = await browser.get(
      `${callback}&iss=${encodeURIComponent("https://outro.test")}`,
    );
    await expectRefused(browser, response, "invalid_token");
  });

  it("erro do provedor: a pessoa cancelou ou o cliente está mal configurado", async () => {
    const start = await browser.get("/painel/oidc/iniciar");
    const state = new URL(start.headers.location as string).searchParams.get("state");
    const denied = await browser.get(
      `/painel/oidc/retorno?error=access_denied&error_description=texto+do+provedor&state=${state}`,
    );
    await expectRefused(browser, denied, "idp_error");
    expect(denied.body).not.toContain("texto do provedor");

    await expectRefused(
      browser,
      await enter(browser, claims, { tokenError: "invalid_client" }),
      "idp_error",
    );
    const logs = ctx.logs.join("");
    expect(logs).toContain('"detail":"access_denied"');
    expect(logs).toContain('"detail":"invalid_client"');
    expect(logs).not.toContain("texto do provedor");
  });

  it("client_secret_basic quando o provedor não anuncia client_secret_post", async () => {
    idp.metadata = { token_endpoint_auth_methods_supported: undefined };
    expect((await enter(browser, claims)).statusCode).toBe(200);
  });

  it("nenhum token, código, segredo, state ou e-mail aparece no log nem no banco", async () => {
    await enter(browser, claims);
    await enter(browser, claims, { claims: { nonce: "outro" } });
    const audit = JSON.stringify(await auditRows());
    const stored = JSON.stringify(await accountRows());
    const logs = ctx.logs.join("\n");
    expect(logs).toContain("/painel/oidc/retorno");
    expect(idp.issued.length).toBeGreaterThanOrEqual(6);
    for (const secret of [...idp.issued, CLIENT_SECRET, "ana@example.com", "state="]) {
      expect(logs).not.toContain(secret);
      expect(audit).not.toContain(secret);
      expect(stored).not.toContain(secret);
    }
  });
});

describe("sem OIDC_ROLE_CLAIM: vínculo pelo link de ativação", () => {
  it("o link vincula a pessoa, ela cadastra o código e passa a entrar pelo provedor", async () => {
    const created = await newAccount();
    const browser = new Browser(ctx.app);
    const path = `/painel/ativar/${created.activationToken}`;
    const page = await browser.get(path);
    expect(page.body).toContain("Vincular com Google");
    expect(page.body).not.toContain('type="password"');
    expect(page.headers["referrer-policy"]).toBe("same-origin");

    // Sem CSRF ou de outra origem, não sai para o provedor.
    expect((await browser.post(path, { _csrf: "forjado" })).statusCode).toBe(403);
    const csrf = csrfFrom(page.body);
    const foreign = await browser.post(path, { _csrf: csrf }, { origin: "https://ataque.test" });
    expect(foreign.statusCode).toBe(403);
    expect(browser.cookies.has("__Host-vitrine-oidc")).toBe(false);

    const back = await link(browser, created.activationToken);
    // Página de passagem, não 302: o cookie SameSite=Strict não segue a cadeia do provedor.
    expect(back.statusCode).toBe(200);
    expect(passageUrl(back)).toBe("/painel/entrar/cadastrar-codigo");
    expect(back.headers["referrer-policy"]).toBe("no-referrer");
    expect(back.cookies.find((c) => c.name === "__Host-vitrine-sessao")).toMatchObject({
      sameSite: "Strict",
      httpOnly: true,
      secure: true,
      maxAge: TOTP_SETUP_MS / 1000,
    });
    // Sem o código, o painel continua fechado.
    expect((await browser.get("/painel")).statusCode).toBe(303);

    const secret = await registerCode(browser);
    expect((await browser.get("/painel")).statusCode).toBe(200);
    expect((await accountRows())[0]).toMatchObject({
      username: "ana",
      status: "active",
      role: "admin",
      roleSource: "panel",
      oidcIssuer: ISSUER,
      oidcSubject: "sub-ana",
      passwordHash: null,
    });
    expect((await browser.get(path)).statusCode).toBe(404);

    // Entrada seguinte: provedor e o código da vitrine.
    const again = new Browser(ctx.app);
    const returned = await enter(again, ANA);
    expect(passageUrl(returned)).toBe("/painel/entrar/codigo");
    expect((await again.get("/painel")).statusCode).toBe(303);
    const form = await again.get("/painel/entrar/codigo");
    const wrong = await again.post("/painel/entrar/codigo", {
      _csrf: csrfFrom(form.body),
      code: "000000",
    });
    expect(wrong.statusCode).toBe(400);
    const entered = await again.post("/painel/entrar/codigo", {
      _csrf: csrfFrom(form.body),
      code: codeFor(secret, ctx.clock.now()),
    });
    expect(entered.statusCode).toBe(303);
    expect((await again.get("/painel")).statusCode).toBe(200);
    expect((await again.get("/painel/entrar")).headers.location).toBe("/painel");

    const rows = await auditRows();
    expect(rows.map((row) => row.action)).toEqual([
      "account.created",
      "account.activated",
      "account.totp_registered",
      "auth.login",
      "auth.login_failed",
      "auth.login",
    ]);
    const who = { issuer: ISSUER, subject: "sub-ana" };
    expect(rows.filter((row) => row.action === "auth.login").map((row) => row.details)).toEqual([
      who,
      who,
    ]);

    // Sair encerra só a sessão da vitrine.
    const home = await again.get("/painel");
    const out = await again.post("/painel/sair", { _csrf: csrfFrom(home.body) });
    expect(out.headers.location).toBe("/painel/entrar");
    expect((await again.get("/painel")).statusCode).toBe(303);
  });

  it("sub desconhecido é recusado e auditado, mesmo com o e-mail ou o usuário de uma conta", async () => {
    const created = await newAccount();
    await link(new Browser(ctx.app), created.activationToken);
    const stranger = new Browser(ctx.app);
    await expectRefused(
      stranger,
      await enter(stranger, { ...ANA, sub: "sub-outra" }),
      "unknown_account",
    );
    expect((await lastFailure())?.details).toEqual({
      stage: "oidc",
      reason: "unknown_account",
      issuer: ISSUER,
      subject: "sub-outra",
    });
    expect(await accountRows()).toHaveLength(1);
  });

  it("conta bloqueada ou aguardando ativação não entra", async () => {
    const created = await newAccount("bia", "operator");
    const cli = { kind: "cli" } as const;
    await link(new Browser(ctx.app), created.activationToken);
    await blockAccount(ctx.database.db, cli, created.id, ctx.clock.now());
    const browser = new Browser(ctx.app);
    await expectRefused(browser, await enter(browser, ANA), "not_active");
    expect((await lastFailure())?.targetId).toBe(created.id);
    await unblockAccount(ctx.database.db, cli, created.id, ctx.clock.now());
    expect((await enter(browser, ANA)).statusCode).toBe(200);
  });

  it("uma pessoa já vinculada não ativa outra conta, e o link continua valendo", async () => {
    const first = await newAccount("ana");
    await link(new Browser(ctx.app), first.activationToken);
    const second = await newAccount("caio", "operator");
    const browser = new Browser(ctx.app);
    const refused = await link(browser, second.activationToken);
    expect(refused.statusCode).toBe(400);
    expect(refused.body).toContain("Não foi possível vincular a conta");
    expect((await lastFailure())?.details).toMatchObject({ reason: "already_linked" });
    const other = await link(browser, second.activationToken, { sub: "sub-caio" });
    expect(other.statusCode).toBe(200);
  });

  it("duas ativações ao mesmo tempo pela mesma pessoa: só uma vincula", async () => {
    const tokens = [await newAccount("ana"), await newAccount("caio")];
    const callbacks = await Promise.all(
      tokens.map(async ({ activationToken }) => {
        const browser = new Browser(ctx.app);
        const path = `/painel/ativar/${activationToken}`;
        const page = await browser.get(path);
        const passage = await browser.post(path, { _csrf: csrfFrom(page.body) });
        return { browser, url: idp.authorize(passageUrl(passage), ANA) };
      }),
    );
    const responses = await Promise.all(callbacks.map(({ browser, url }) => browser.get(url)));
    expect(responses.map((r) => r.statusCode).sort()).toEqual([200, 400]);
    expect((await accountRows()).filter((row) => row.oidcSubject)).toHaveLength(1);
  });

  it("o link que deixou de valer durante a ida ao provedor não vincula", async () => {
    const created = await newAccount();
    const browser = new Browser(ctx.app);
    const path = `/painel/ativar/${created.activationToken}`;
    const page = await browser.get(path);
    const passage = await browser.post(path, { _csrf: csrfFrom(page.body) });
    const callback = idp.authorize(passageUrl(passage), ANA);
    const cli = { kind: "cli" } as const;
    await resetAccess(ctx.database.db, cli, created.id, ctx.clock.now(), "oidc_link");
    const response = await browser.get(callback);
    expect(response.statusCode).toBe(404);
    expect(response.body).toContain("Link inválido ou vencido");
    expect((await accountRows())[0]).toMatchObject({ status: "pending", oidcSubject: null });
    const late = await browser.post(path, { _csrf: csrfFrom(page.body) });
    expect(late.statusCode).toBe(404);
    expect((await browser.get(path)).statusCode).toBe(404);
  });

  it("provedor fora do ar na ativação: o link continua valendo", async () => {
    const created = await newAccount();
    const browser = new Browser(ctx.app);
    const path = `/painel/ativar/${created.activationToken}`;
    const page = await browser.get(path);
    idp.down = true;
    const failed = await browser.post(path, { _csrf: csrfFrom(page.body) });
    expect(failed.statusCode).toBe(503);
    idp.down = false;
    expect((await link(browser, created.activationToken)).statusCode).toBe(200);
  });

  it("no painel, redefinir desfaz o vínculo e gera um link que vincula de novo", async () => {
    const admin = await newAccount("admin1");
    const adminBrowser = new Browser(ctx.app);
    await link(adminBrowser, admin.activationToken, { sub: "sub-admin" });
    await registerCode(adminBrowser);
    const list = await adminBrowser.get("/painel/contas");
    const createdPage = await adminBrowser.post("/painel/contas", {
      _csrf: csrfFrom(list.body, "/painel/contas"),
      username: "ana",
      role: "operator",
    });
    const tokenIn = (html: string) => /\/painel\/ativar\/([A-Za-z0-9_-]{43})/.exec(html)?.[1] ?? "";
    await link(new Browser(ctx.app), tokenIn(createdPage.body));
    const [ana] = (await accountRows()).filter((row) => row.username === "ana");
    const path = `/painel/contas/${ana?.id}`;
    const detail = await adminBrowser.get(path);
    expect(detail.body).toContain("<dt>Provedor</dt><dd>Vinculada</dd>");
    expect(detail.body).toContain("Desfaz o vínculo com o provedor");
    const reset = await adminBrowser.post(`${path}/redefinir`, {
      _csrf: csrfFrom(detail.body, `${path}/redefinir`),
    });
    expect(reset.statusCode).toBe(200);
    expect((await adminBrowser.get(path)).body).toContain("Não vinculada");
    const old = new Browser(ctx.app);
    await expectRefused(old, await enter(old, ANA), "unknown_account");
    const relinked = await link(old, tokenIn(reset.body), { sub: "sub-ana-nova" });
    expect(relinked.statusCode).toBe(200);
  });
});

describe("com OIDC_ROLE_CLAIM: a conta nasce na entrada e o papel vem do provedor", () => {
  beforeEach(async () => {
    await open({ roles: ROLES });
  });

  it("primeira entrada cria a conta, pede o cadastro do código e audita", async () => {
    const browser = new Browser(ctx.app);
    const back = await enter(browser, withRoles("outro", "v-operador"));
    expect(passageUrl(back)).toBe("/painel/entrar/cadastrar-codigo");
    await registerCode(browser);
    const home = await browser.get("/painel");
    expect(home.body).toContain("Ana Fictícia");
    expect(home.body).toContain("Operador");
    expect((await browser.get("/painel/contas")).statusCode).toBe(403);
    expect((await accountRows())[0]).toMatchObject({
      username: "ana",
      displayName: "Ana Fictícia",
      role: "operator",
      roleSource: "claim",
      status: "active",
    });
    expect((await auditRows())[0]).toMatchObject({
      action: "account.created",
      actorKind: "system",
      details: { username: "ana", role: "operator", issuer: ISSUER, subject: "sub-ana" },
    });
  });

  it("claim sem papel é recusado e auditado, sem criar a conta", async () => {
    for (const claims of [ANA, withRoles(), withRoles("outro"), { ...ANA, realm_access: "x" }]) {
      const browser = new Browser(ctx.app);
      await expectRefused(browser, await enter(browser, claims), "no_role");
    }
    expect(await accountRows()).toEqual([]);
  });

  it("o papel é sincronizado a cada entrada; perder o papel encerra as sessões abertas", async () => {
    const first = new Browser(ctx.app);
    await enter(first, withRoles("v-admin", "v-operador"));
    const secret = await registerCode(first);
    expect((await accountRows())[0]?.role).toBe("admin");
    expect((await first.get("/painel/contas")).statusCode).toBe(200);

    // Rebaixada no provedor: a entrada seguinte muda o papel e encerra a sessão antiga.
    const second = new Browser(ctx.app);
    await enter(second, { ...withRoles("v-operador"), name: "Ana Nova" });
    expect((await first.get("/painel")).statusCode).toBe(303);
    const form = await second.get("/painel/entrar/codigo");
    await second.post("/painel/entrar/codigo", {
      _csrf: csrfFrom(form.body),
      code: codeFor(secret, ctx.clock.now()),
    });
    expect((await second.get("/painel/contas")).statusCode).toBe(403);
    expect((await accountRows())[0]).toMatchObject({ role: "operator", displayName: "Ana Nova" });
    const changed = (await auditRows()).find((row) => row.action === "account.role_changed");
    expect(changed).toMatchObject({
      actorKind: "system",
      details: { from: "admin", to: "operator", source: "claim" },
    });

    const third = new Browser(ctx.app);
    await expectRefused(third, await enter(third, withRoles("outro")), "no_role");
    expect((await second.get("/painel")).statusCode).toBe(303);
    expect((await lastFailure())?.targetId).toBe((await accountRows())[0]?.id);
  });

  it("o bloqueio da vitrine prevalece sobre o papel do provedor", async () => {
    await enter(new Browser(ctx.app), withRoles("v-operador"));
    const [ana] = await accountRows();
    await blockAccount(ctx.database.db, { kind: "cli" }, ana?.id as string, ctx.clock.now());
    const browser = new Browser(ctx.app);
    await expectRefused(browser, await enter(browser, withRoles("v-admin")), "not_active");
    expect((await accountRows())[0]).toMatchObject({ status: "blocked", role: "operator" });
  });

  it("o nome de usuário do provedor nunca entra numa conta que já existe", async () => {
    const db = ctx.database.db;
    await createAccount(db, { username: "ana", role: "admin", requester: { kind: "cli" } });
    await enter(new Browser(ctx.app), withRoles("v-operador"));
    // Sem nome aproveitável (aqui, um e-mail), o usuário sai do sub.
    const byEmail = {
      ...withRoles("v-operador"),
      sub: "sub-b",
      preferred_username: "b@example.com",
      name: "b@example.com",
    };
    await enter(new Browser(ctx.app), byEmail);
    const rows = await accountRows();
    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.username)).toEqual([
      "ana",
      expect.stringMatching(/^ana-[0-9a-f]{8}$/),
      expect.stringMatching(/^idp-[0-9a-f]{16}$/),
    ]);
    expect(rows[0]).toMatchObject({ oidcSubject: null, status: "pending", role: "admin" });
    expect(JSON.stringify(rows)).not.toContain("b@example.com");
  });

  it("duas primeiras entradas ao mesmo tempo criam uma conta só", async () => {
    const starts = await Promise.all(
      [1, 2, 3].map(async () => {
        const browser = new Browser(ctx.app);
        const start = await browser.get("/painel/oidc/iniciar");
        const url = idp.authorize(start.headers.location as string, withRoles("v-admin"));
        return { browser, url };
      }),
    );
    const responses = await Promise.all(starts.map(({ browser, url }) => browser.get(url)));
    expect(responses.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    expect(await accountRows()).toHaveLength(1);
  });

  it("create-admin e conta nova pelo painel são recusados; o papel e o link, também", async () => {
    const db = ctx.database.db;
    const cli = { kind: "cli" } as const;
    const code = async (run: Promise<unknown>) =>
      run.then(
        () => null,
        (err: unknown) => (err as AccountError).code,
      );
    const input = { username: "novo", role: "admin", requester: cli };
    expect(await code(createAccount(db, input, new Date(), "oidc_claim"))).toBe("managed_by_idp");

    const browser = new Browser(ctx.app);
    await enter(browser, withRoles("v-admin"));
    await registerCode(browser);
    const other = new Browser(ctx.app);
    await enter(other, { ...withRoles("v-operador"), sub: "sub-bia", preferred_username: "bia" });
    const bia = (await accountRows()).find((row) => row.username === "bia");
    const id = bia?.id as string;
    expect(await code(changeRole(db, cli, id, "admin", new Date(), "oidc_claim"))).toBe(
      "managed_by_idp",
    );
    expect(await code(resetAccess(db, cli, id, new Date(), "oidc_claim"))).toBe("managed_by_idp");

    const list = await browser.get("/painel/contas");
    expect(list.body).not.toContain("Nova conta");
    expect(list.body).toContain("<td>Vinculada</td>");
    const csrf = csrfFrom(list.body);
    const create = await browser.post("/painel/contas", {
      _csrf: csrf,
      username: "x1y",
      role: "admin",
    });
    expect(create.statusCode).toBe(409);
    expect(create.body).toContain("vêm do provedor de identidade");
    const detail = await browser.get(`/painel/contas/${id}`);
    expect(detail.body).not.toContain("Mudar o papel");
    const role = await browser.post(`/painel/contas/${id}/papel`, { _csrf: csrf, role: "admin" });
    expect(role.statusCode).toBe(409);
    // Links de ativação não existem neste modo.
    expect((await browser.get(`/painel/ativar/${"A".repeat(43)}`)).statusCode).toBe(404);
  });

  it("redefinir o acesso apaga o código, encerra as sessões e não gera link", async () => {
    const browser = new Browser(ctx.app);
    await enter(browser, withRoles("v-admin"));
    await registerCode(browser);
    const person = new Browser(ctx.app);
    const bia = { ...withRoles("v-operador"), sub: "sub-bia", preferred_username: "bia" };
    await enter(person, bia);
    await registerCode(person);
    const id = (await accountRows()).find((row) => row.username === "bia")?.id as string;
    const path = `/painel/contas/${id}`;
    const detail = await browser.get(path);
    const reset = await browser.post(`${path}/redefinir`, {
      _csrf: csrfFrom(detail.body, `${path}/redefinir`),
    });
    expect(reset.headers.location).toBe(`${path}?feito=codigo`);
    expect((await browser.get(`${path}?feito=codigo`)).body).toContain("Código apagado");
    expect((await person.get("/painel")).statusCode).toBe(303);
    expect(passageUrl(await enter(person, bia))).toBe("/painel/entrar/cadastrar-codigo");

    // Pelo CLI, também desbloqueia; uma conta sem vínculo não tem o que redefinir.
    const db = ctx.database.db;
    const cli = { kind: "cli" } as const;
    await blockAccount(db, cli, id, ctx.clock.now());
    const blocked = await browser.post(`${path}/redefinir`, { _csrf: csrfFrom(detail.body) });
    expect(blocked.statusCode).toBe(409);
    await resetSecondFactor(db, cli, id, ctx.clock.now());
    expect((await enter(person, bia)).statusCode).toBe(200);
    const local = await createAccount(db, { username: "local", role: "operator", requester: cli });
    await expect(resetSecondFactor(db, cli, local.id)).rejects.toThrow("not_linked");
  });
});

describe("OIDC_ALLOWED_DOMAIN", () => {
  it("recusa o token sem hd ou com outro domínio, mesmo que a conta exista", async () => {
    const created = await newAccount();
    await link(new Browser(ctx.app), created.activationToken);
    await open({ allowedDomain: "example.com" });
    for (const hd of [undefined, "outro.example", "example.com.ataque.test", ["example.com"]]) {
      const browser = new Browser(ctx.app);
      await expectRefused(browser, await enter(browser, { ...ANA, hd }), "wrong_domain");
    }
    const browser = new Browser(ctx.app);
    expect((await enter(browser, { ...ANA, hd: "Example.com" })).statusCode).toBe(200);
  });

  it("vale também na ativação: o link não vincula uma pessoa de fora do domínio", async () => {
    await open({ allowedDomain: "example.com" });
    const created = await newAccount();
    const browser = new Browser(ctx.app);
    expect((await link(browser, created.activationToken)).statusCode).toBe(400);
    expect((await accountRows())[0]).toMatchObject({ status: "pending", oidcSubject: null });
  });
});

describe("segundo fator (OIDC_MFA)", () => {
  it("idp: a vitrine não pede o código e abre o painel direto", async () => {
    await open({ mfa: "idp" });
    const created = await newAccount();
    const browser = new Browser(ctx.app);
    const back = await link(browser, created.activationToken);
    expect(passageUrl(back)).toBe("/painel");
    expect((await browser.get("/painel")).statusCode).toBe(200);
    expect((await auditRows()).at(-1)).toMatchObject({
      action: "auth.login",
      details: { issuer: ISSUER, subject: "sub-ana" },
    });
    expect((await browser.get("/painel/entrar/codigo")).statusCode).toBe(404);

    // Passar a exigir o código alcança quem já entrava sem ele.
    await open({ mfa: "totp" }, ctx);
    const later = new Browser(ctx.app);
    expect(passageUrl(await enter(later, ANA))).toBe("/painel/entrar/cadastrar-codigo");
    expect((await later.get("/painel")).statusCode).toBe(303);
  });

  it("totp: o cadastro confere o código, o CSRF e o prazo", async () => {
    const created = await newAccount();
    const browser = new Browser(ctx.app);
    await link(browser, created.activationToken);
    const path = "/painel/entrar/cadastrar-codigo";
    const page = await browser.get(path);
    const csrf = csrfFrom(page.body);
    const secret = secretFrom(page.body);
    const wrong = await browser.post(path, { _csrf: csrf, code: "000000" });
    expect(wrong.statusCode).toBe(400);
    expect(secretFrom(wrong.body)).toBe(secret);
    expect((await browser.post(path, { _csrf: "x", code: "000000" })).statusCode).toBe(403);
    const [session] = await ctx.database.db.select().from(sessions);
    expect(session?.totpSecretCiphertext).toMatch(/^v1\.k1\./);
    // A etapa de cadastro não serve na do código.
    expect((await browser.get("/painel/entrar/codigo")).statusCode).toBe(400);
    expect(
      (await browser.post("/painel/entrar/codigo", { _csrf: csrf, code: "000000" })).statusCode,
    ).toBe(400);
    ctx.clock.advance(TOTP_SETUP_MS);
    const late = { _csrf: csrf, code: codeFor(secret, ctx.clock.now()) };
    expect((await browser.post(path, late)).statusCode).toBe(400);
    expect((await browser.get(path)).statusCode).toBe(400);
    expect((await accountRows())[0]?.totpSecretCiphertext).toBeNull();
    expect(ctx.logs.join("")).not.toContain(secret);
  });

  it("totp: uma segunda aba não troca o código já cadastrado", async () => {
    const created = await newAccount();
    const first = new Browser(ctx.app);
    const second = new Browser(ctx.app);
    await link(first, created.activationToken);
    await enter(second, ANA);
    const path = "/painel/entrar/cadastrar-codigo";
    const late = await second.get(path);
    await registerCode(first);
    const before = (await accountRows())[0]?.totpSecretCiphertext;
    const refused = await second.post(path, {
      _csrf: csrfFrom(late.body),
      code: codeFor(secretFrom(late.body), ctx.clock.now()),
    });
    expect(refused.statusCode).toBe(400);
    expect((await accountRows())[0]?.totpSecretCiphertext).toBe(before);
    expect((await second.get("/painel")).statusCode).toBe(303);
  });

  it("a espera por conta vale para o código também no modo oidc", async () => {
    const created = await newAccount();
    const browser = new Browser(ctx.app);
    await link(browser, created.activationToken);
    const secret = await registerCode(browser);
    const attacker = new Browser(ctx.app);
    await enter(attacker, ANA);
    const form = await attacker.get("/painel/entrar/codigo");
    const csrf = csrfFrom(form.body);
    for (let i = 0; i < 5; i++) {
      await attacker.post("/painel/entrar/codigo", { _csrf: csrf, code: "000000" });
    }
    const code = codeFor(secret, ctx.clock.now());
    const throttled = await attacker.post("/painel/entrar/codigo", { _csrf: csrf, code });
    expect(throttled.statusCode).toBe(400);
    expect((await auditRows()).at(-1)?.action).toBe("auth.login_throttled");
  });
});

describe("troca de modo e emergência (ADR-007, item 5)", () => {
  const cli = { kind: "cli" } as const;

  it("AUTH_MODE=local e reset-access recuperam o acesso, e a volta ao oidc não pede outro link", async () => {
    const created = await newAccount();
    const browser = new Browser(ctx.app);
    await link(browser, created.activationToken);
    await registerCode(browser);

    // O provedor caiu: a conta não tem senha no modo local até o reset-access.
    idp.down = true;
    const local = await open(null, ctx);
    const denied = await login(local, new Browser(local.app), "ana", PASSWORD, "A".repeat(32));
    expect(denied.statusCode).toBe(400);
    const token = await resetAccess(local.database.db, cli, created.id, local.clock.now());
    const recovered = new Browser(local.app);
    const secret = await activate(local, recovered, token, PASSWORD);
    local.clock.advance(30_000);
    expect((await login(local, recovered, "ana", PASSWORD, secret)).statusCode).toBe(303);
    expect((await recovered.get("/painel/contas")).statusCode).toBe(200);
    local.clock.advance(30_000);

    // De volta: o mesmo vínculo, o código novo, e a senha da emergência some.
    idp.down = false;
    await open({}, local);
    const back = new Browser(ctx.app);
    expect(passageUrl(await enter(back, ANA))).toBe("/painel/entrar/codigo");
    const form = await back.get("/painel/entrar/codigo");
    const entered = await back.post("/painel/entrar/codigo", {
      _csrf: csrfFrom(form.body),
      code: codeFor(secret, ctx.clock.now()),
    });
    expect(entered.statusCode).toBe(303);
    expect((await accountRows())[0]).toMatchObject({ passwordHash: null, status: "active" });
  });

  it("conta do claim: a emergência também a recupera, e uma ativação pela metade não vale na volta", async () => {
    await open({ roles: ROLES });
    const browser = new Browser(ctx.app);
    await enter(browser, withRoles("v-admin"));
    await registerCode(browser);
    const id = (await accountRows())[0]?.id as string;

    const local = await open(null, ctx);
    const token = await resetAccess(local.database.db, cli, id, local.clock.now());
    const path = `/painel/ativar/${token}`;
    const page = await new Browser(local.app).get(path);
    // Para na senha: o segredo do TOTP fica gravado, mas não confirmado.
    await new Browser(local.app).post(path, {
      _csrf: csrfFrom(page.body),
      password: PASSWORD,
      password_confirmation: PASSWORD,
    });
    expect((await accountRows())[0]).toMatchObject({ status: "pending" });
    expect((await accountRows())[0]?.totpSecretCiphertext).not.toBeNull();

    await open({ roles: ROLES }, local);
    const back = new Browser(ctx.app);
    expect(passageUrl(await enter(back, withRoles("v-admin")))).toBe(
      "/painel/entrar/cadastrar-codigo",
    );
    expect(await accountRows()).toEqual([
      expect.objectContaining({
        id,
        status: "active",
        passwordHash: null,
        totpSecretCiphertext: null,
      }),
    ]);
  });

  it("de local para oidc: a conta em uso só entra depois de vinculada, e perde a senha", async () => {
    const local = await open(null);
    const admin = await activeAccount(local, "ana", "admin");
    await open({}, local);
    const browser = new Browser(ctx.app);
    await expectRefused(browser, await enter(browser, ANA), "unknown_account");
    const db = ctx.database.db;
    const token = await resetAccess(db, cli, admin.id, ctx.clock.now(), "oidc_link");
    await link(browser, token);
    await registerCode(browser);
    expect((await browser.get("/painel")).statusCode).toBe(200);
    expect((await accountRows())[0]).toMatchObject({ id: admin.id, passwordHash: null });
  });

  it("deixar de usar OIDC_ROLE_CLAIM devolve o papel ao painel", async () => {
    await open({ roles: ROLES, mfa: "idp" });
    await enter(new Browser(ctx.app), withRoles("v-operador"));
    await open({ mfa: "idp" }, ctx);
    const browser = new Browser(ctx.app);
    expect((await enter(browser, ANA)).statusCode).toBe(200);
    expect((await accountRows())[0]).toMatchObject({ role: "operator", roleSource: "panel" });
  });
});

describe("partes puras", () => {
  it("roleFromClaims lê texto, lista, caminho e nome com pontos, só de propriedades próprias", () => {
    const map = (claim: string) => ({ claim, admin: "a", operator: "o" });
    expect(roleFromClaims({ groups: ["o", "a"] }, map("groups"))).toBe("admin");
    expect(roleFromClaims({ groups: "o" }, map("groups"))).toBe("operator");
    expect(roleFromClaims({ groups: "a o" }, map("groups"))).toBeNull();
    expect(roleFromClaims({ x: { y: ["o"] } }, map("x.y"))).toBe("operator");
    expect(roleFromClaims({ "https://example.com/r": ["a"] }, map("https://example.com/r"))).toBe(
      "admin",
    );
    expect(roleFromClaims({}, map("constructor.name"))).toBeNull();
    expect(roleFromClaims({ x: null }, map("x.y"))).toBeNull();
  });

  it("linkLabel aproveita o texto do botão", () => {
    expect(linkLabel("Entrar com Google")).toBe("Vincular com Google");
    expect(linkLabel("Acesso da equipe")).toBe("Vincular a conta: Acesso da equipe");
  });

  it("o cookie assinado por outra chave mestra não abre", async () => {
    const now = new Date();
    const other = await panelApp(databaseUrl);
    opened.push(other);
    const transaction = { state: "s", nonce: "n", codeVerifier: "v", activation: null };
    const sealed = new OidcTransactions(ctx.keyring).seal(transaction, now);
    expect(new OidcTransactions(ctx.keyring).open(sealed, now)).toEqual(transaction);
    expect(new OidcTransactions(other.keyring).open(sealed, now)).toBeNull();
    expect(new OidcTransactions(ctx.keyring).open(`${sealed}.x`, now)).toBeNull();
    expect(new OidcTransactions(ctx.keyring).open(undefined, now)).toBeNull();
  });

  it("o banco recusa vínculo pela metade e duas contas com a mesma pessoa", async () => {
    const db = ctx.database.db;
    const a = await newAccount("ana");
    const b = await newAccount("bia");
    const set = (id: string, values: object) =>
      db.update(accounts).set(values).where(eq(accounts.id, id));
    await expect(set(a.id, { oidcIssuer: ISSUER })).rejects.toThrow();
    await set(a.id, { oidcIssuer: ISSUER, oidcSubject: "s" });
    await expect(set(b.id, { oidcIssuer: ISSUER, oidcSubject: "s" })).rejects.toThrow();
    await set(b.id, { oidcIssuer: "https://outro.test", oidcSubject: "s" });
  });
});
