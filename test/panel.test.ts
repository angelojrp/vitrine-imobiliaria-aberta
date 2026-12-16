import { scryptSync } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { listAudit, recordAudit } from "../src/audit/log.js";
import {
  AccountError,
  blockAccount,
  changeRole,
  confirmActivation,
  createAccount,
  findAccountByUsername,
  findActivation,
  getAccount,
  resetAccess,
  setActivationPassword,
  unblockAccount,
} from "../src/auth/accounts.js";
import { attemptCode, attemptPassword } from "../src/auth/login.js";
import { loadSession, SESSION_IDLE_MS } from "../src/auth/sessions.js";
import { panelRouteTable, routeAccess } from "../src/authz/guard.js";
import { saveConnection } from "../src/connections/store.js";
import { accounts, auditLog, sessions, workerState } from "../src/db/schema.js";
import { housekeepingTask, runHousekeeping } from "../src/housekeeping/index.js";
import { resetTestDatabase } from "./helpers/db.js";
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
  tokenFromLink,
} from "./helpers/panel-app.js";

/** Prazos de retenção das ofertas (#5), com os padrões do ADR-003. */
const RETENTION = {
  tombstoneRetentionDays: 180,
  readLogRetentionDays: 30,
  siteStaleRetireAfterMs: 30 * 24 * 60 * 60 * 1000,
};

let databaseUrl: string;
let ctx: PanelTestContext;

beforeAll(async () => {
  databaseUrl = await resetTestDatabase();
});

beforeEach(async () => {
  ctx = await panelApp(databaseUrl);
  const db = ctx.database.db;
  await db.delete(auditLog);
  await db.delete(sessions);
  await db.delete(accounts);
});

afterEach(async () => {
  await ctx.close();
});

async function auditActions(): Promise<string[]> {
  const page = await listAudit(ctx.database.db, { limit: 200 });
  return page.rows.map((row) => row.action).reverse();
}

describe("criar o admin, ativar e entrar (critério 1)", () => {
  it("create-admin gera o link; a pessoa define a senha, cadastra o TOTP e entra", async () => {
    const created = await createAccount(
      ctx.database.db,
      { username: "Ana.Admin", role: "admin", requester: { kind: "cli" } },
      ctx.clock.now(),
    );
    expect(created.username).toBe("ana.admin");
    expect(created.activationToken).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const browser = new Browser(ctx.app);
    const path = `/painel/ativar/${created.activationToken}`;
    const page = await browser.get(path);
    expect(page.statusCode).toBe(200);
    expect(page.headers["referrer-policy"]).toBe("same-origin");
    expect(page.headers["cache-control"]).toBe("no-store");
    expect(page.body).toContain("ana.admin");

    // Senha curta e confirmação diferente são recusadas.
    const short = await browser.post(path, {
      _csrf: csrfFrom(page.body),
      password: "curta",
      password_confirmation: "curta",
    });
    expect(short.statusCode).toBe(400);
    const mismatch = await browser.post(path, {
      _csrf: csrfFrom(page.body),
      password: PASSWORD,
      password_confirmation: `${PASSWORD}x`,
    });
    expect(mismatch.statusCode).toBe(400);

    const setup = await browser.post(path, {
      _csrf: csrfFrom(page.body),
      password: PASSWORD,
      password_confirmation: PASSWORD,
    });
    expect(setup.statusCode).toBe(200);
    expect(setup.body).toContain('src="data:image/svg+xml;base64,');
    const secret = /Segredo: <code>([A-Z2-7 ]+)<\/code>/.exec(setup.body)?.[1]?.replace(/ /g, "");
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);

    const wrong = await browser.post(`${path}/codigo`, {
      _csrf: csrfFrom(setup.body),
      code: "000000",
    });
    expect(wrong.statusCode).toBe(400);
    const done = await browser.post(`${path}/codigo`, {
      _csrf: csrfFrom(setup.body),
      code: codeFor(secret as string, ctx.clock.now()),
    });
    expect(done.statusCode).toBe(200);
    expect(done.body).toContain("Conta ativada");

    // O link é de uso único.
    expect((await browser.get(path)).statusCode).toBe(404);

    // O segredo do TOTP fica cifrado, nunca em claro.
    const [row] = await ctx.database.db.select().from(accounts).where(eq(accounts.id, created.id));
    expect(row?.status).toBe("active");
    expect(row?.totpSecretCiphertext).toMatch(/^v1\.k1\./);
    expect(row?.totpSecretCiphertext).not.toContain(secret as string);
    expect(row?.passwordHash).toMatch(/^scrypt\$/);

    ctx.clock.advance(30_000);
    const entered = await login(ctx, browser, "ana.admin", PASSWORD, secret as string);
    expect(entered.statusCode).toBe(303);
    expect(entered.headers.location).toBe("/painel");
    const sessionCookie = entered.cookies.find((c) => c.name === "__Host-vitrine-sessao");
    expect(sessionCookie).toMatchObject({
      httpOnly: true,
      secure: true,
      sameSite: "Strict",
      path: "/",
    });

    const home = await browser.get("/painel");
    expect(home.statusCode).toBe(200);
    expect(home.body).toContain("Contas");
    expect(home.body).toContain("Auditoria");
    expect(home.headers["content-security-policy"]).toContain("img-src 'self' data:");
    expect(home.headers["cache-control"]).toBe("no-store");

    expect(await auditActions()).toEqual(["account.created", "account.activated", "auth.login"]);
    const [createdRow] = (await listAudit(ctx.database.db, { action: "account.created" })).rows;
    expect(createdRow).toMatchObject({ actorKind: "cli", ip: null });
  });

  it("link vencido, inválido ou de conta já ativa responde 404", async () => {
    const created = await createAccount(
      ctx.database.db,
      { username: "bia", role: "operator", requester: { kind: "cli" } },
      ctx.clock.now(),
    );
    const browser = new Browser(ctx.app);
    expect((await browser.get("/painel/ativar/curto")).statusCode).toBe(404);
    expect((await browser.get(`/painel/ativar/${"A".repeat(43)}`)).statusCode).toBe(404);
    ctx.clock.advance(24 * 60 * 60 * 1000 + 1);
    expect((await browser.get(`/painel/ativar/${created.activationToken}`)).statusCode).toBe(404);
  });

  it("ativação sem o token de CSRF é recusada", async () => {
    const created = await createAccount(
      ctx.database.db,
      { username: "caio", role: "operator", requester: { kind: "cli" } },
      ctx.clock.now(),
    );
    const browser = new Browser(ctx.app);
    const path = `/painel/ativar/${created.activationToken}`;
    const response = await browser.post(path, {
      _csrf: "forjado",
      password: PASSWORD,
      password_confirmation: PASSWORD,
    });
    expect(response.statusCode).toBe(403);
    const other = await browser.post(
      path,
      { password: PASSWORD },
      { origin: "https://ataque.test" },
    );
    expect(other.statusCode).toBe(403);
  });

  it("o link de ativação e a senha não aparecem no log", async () => {
    const created = await createAccount(
      ctx.database.db,
      { username: "davi", role: "operator", requester: { kind: "cli" } },
      ctx.clock.now(),
    );
    const browser = new Browser(ctx.app);
    const secret = await activate(ctx, browser, created.activationToken, PASSWORD);
    ctx.clock.advance(30_000);
    await login(ctx, browser, "davi", PASSWORD, secret);
    const logs = ctx.logs.join("\n");
    expect(logs).toContain("/painel/ativar/:token");
    expect(logs).not.toContain(created.activationToken);
    expect(logs).not.toContain(PASSWORD);
    expect(logs).not.toContain(secret);
  });
});

describe("autorização por papel (critério 2)", () => {
  it("operador não acessa contas, auditoria nem ações de admin", async () => {
    const admin = await activeAccount(ctx, "admin1", "admin");
    const operator = await activeAccount(ctx, "oper1", "operator");

    const home = await operator.browser.get("/painel");
    expect(home.statusCode).toBe(200);
    expect(home.body).not.toContain('href="/painel/contas"');
    expect(home.body).not.toContain('href="/painel/auditoria"');

    expect((await operator.browser.get("/painel/contas")).statusCode).toBe(403);
    expect((await operator.browser.get(`/painel/contas/${admin.id}`)).statusCode).toBe(403);
    expect((await operator.browser.get("/painel/auditoria")).statusCode).toBe(403);
    const csrf = csrfFrom(home.body);
    for (const action of ["bloquear", "papel", "redefinir", "desbloquear"]) {
      const response = await operator.browser.post(`/painel/contas/${admin.id}/${action}`, {
        _csrf: csrf,
        role: "operator",
      });
      expect(response.statusCode).toBe(403);
    }
    const create = await operator.browser.post("/painel/contas", {
      _csrf: csrf,
      username: "intrusa",
      role: "admin",
    });
    expect(create.statusCode).toBe(403);
    const [still] = await ctx.database.db.select().from(accounts).where(eq(accounts.id, admin.id));
    expect(still?.status).toBe("active");

    expect((await admin.browser.get("/painel/contas")).statusCode).toBe(200);
    expect((await admin.browser.get("/painel/auditoria")).statusCode).toBe(200);
  });

  it("toda rota registrada sob /painel declara um acesso válido", () => {
    const routes = panelRouteTable(ctx.app);
    const declared = new Set(routes.map((route) => `${route.method} ${route.url}`));
    for (const expected of [
      "GET /painel",
      "GET /painel/entrar",
      "POST /painel/entrar",
      "POST /painel/entrar/codigo",
      "POST /painel/sair",
      "GET /painel/ativar/:token",
      "POST /painel/ativar/:token",
      "POST /painel/ativar/:token/codigo",
      "GET /painel/contas",
      "POST /painel/contas",
      "GET /painel/contas/:id",
      "POST /painel/contas/:id/bloquear",
      "POST /painel/contas/:id/desbloquear",
      "POST /painel/contas/:id/papel",
      "POST /painel/contas/:id/redefinir",
      "GET /painel/auditoria",
      "GET /painel/termo",
      "POST /painel/termo",
      "GET /painel/termo/publicar",
      "POST /painel/termo/publicar",
      "GET /painel/termo/versoes/:version",
      "GET /painel/municipios",
      "POST /painel/municipios/limite",
      "GET /painel/municipios/modo",
      "POST /painel/municipios/modo",
      "GET /painel/municipios/:code/liberar",
      "POST /painel/municipios/:code/liberar",
      "GET /painel/municipios/:code/fechar",
      "POST /painel/municipios/:code/fechar",
      "GET /painel/sites/adaptador",
      "POST /painel/sites/adaptador",
      "GET /painel/sites/:id/adaptador",
      "POST /painel/sites/:id/adaptador",
      "GET /painel/chaves-da-api",
      "POST /painel/chaves-da-api",
      "GET /painel/chaves-da-api/:id/revogar",
      "POST /painel/chaves-da-api/:id/revogar",
    ]) {
      expect(declared, expected).toContain(expected);
    }
    for (const route of routes) {
      expect(["public", "authenticated", "permission"], `${route.method} ${route.url}`).toContain(
        routeAccess(route.config).kind,
      );
    }
    // Só entrar, código e ativar são públicas.
    const publicRoutes = routes
      .filter((route) => routeAccess(route.config).kind === "public")
      .map((route) => route.url);
    expect(new Set(publicRoutes)).toEqual(
      new Set([
        "/painel/entrar",
        "/painel/entrar/codigo",
        "/painel/ativar/:token",
        "/painel/ativar/:token/codigo",
      ]),
    );
  });

  it("uma rota nova do painel sem declaração aparece na lista e é negada", async () => {
    const probe = await panelApp(databaseUrl);
    try {
      await probe.app.register(async (child) => {
        child.get("/painel/esquecida", async () => "conteúdo secreto");
        child.get("/painel/declarada", { config: { permission: "sites:read" } }, async () => "ok");
        child.get(
          "/painel/dupla",
          { config: { permission: "sites:read", public: true } },
          async () => "conteúdo secreto",
        );
      });
      await probe.app.ready();
      const kinds = Object.fromEntries(
        panelRouteTable(probe.app).map((r) => [r.url, routeAccess(r.config).kind]),
      );
      // É isto que reprova o teste acima quando alguém esquece a declaração.
      expect(kinds["/painel/esquecida"]).toBe("undeclared");
      expect(kinds["/painel/dupla"]).toBe("invalid");
      expect(kinds["/painel/declarada"]).toBe("permission");

      // E, em execução, a rota sem declaração é negada por padrão, mesmo sem sessão.
      for (const url of ["/painel/esquecida", "/painel/dupla"]) {
        const response = await probe.app.inject({ method: "GET", url });
        expect(response.statusCode).toBe(403);
        expect(response.body).not.toContain("conteúdo secreto");
      }
      expect(probe.logs.join("\n")).toContain("rota do painel sem declaração de acesso");
    } finally {
      await probe.close();
    }
  });

  it("visitante sem sessão é levado à entrada; POST sem sessão também", async () => {
    const browser = new Browser(ctx.app);
    const home = await browser.get("/painel");
    expect(home.statusCode).toBe(303);
    expect(home.headers.location).toBe("/painel/entrar");
    expect((await browser.get("/painel/contas")).statusCode).toBe(303);
    const post = await browser.post("/painel/contas", { username: "x", role: "admin" });
    expect(post.statusCode).toBe(303);
  });

  it("POST do painel sem Origin certo ou sem CSRF é recusado", async () => {
    const admin = await activeAccount(ctx, "admin1", "admin");
    const page = await admin.browser.get("/painel/contas");
    const csrf = csrfFrom(page.body, "/painel/contas");
    const fields = { _csrf: csrf, username: "nova", role: "operator" };
    expect(
      (await admin.browser.post("/painel/contas", fields, { origin: "https://ataque.test" }))
        .statusCode,
    ).toBe(403);
    expect((await admin.browser.post("/painel/contas", fields, { origin: null })).statusCode).toBe(
      403,
    );
    expect(
      (await admin.browser.post("/painel/contas", { ...fields, _csrf: "forjado" })).statusCode,
    ).toBe(403);
    expect(
      (await admin.browser.post("/painel/contas", { username: "nova", role: "operator" }))
        .statusCode,
    ).toBe(403);
    const ok = await admin.browser.post("/painel/contas", fields);
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toContain(`${PUBLIC_URL}/painel/ativar/`);
  });

  it("a ativação recusa POST com Origin: null ou de outra origem (o guard não é afrouxado)", async () => {
    const created = await createAccount(
      ctx.database.db,
      { username: "Ana.Admin", role: "admin", requester: { kind: "cli" } },
      ctx.clock.now(),
    );
    const browser = new Browser(ctx.app);
    const path = `/painel/ativar/${created.activationToken}`;
    const page = await browser.get(path);
    const fields = {
      _csrf: csrfFrom(page.body),
      password: PASSWORD,
      password_confirmation: PASSWORD,
    };
    expect((await browser.post(path, fields, { origin: null })).statusCode).toBe(403);
    expect((await browser.post(path, fields, { origin: "https://ataque.test" })).statusCode).toBe(
      403,
    );
    expect((await browser.post(`${path}/codigo`, fields, { origin: null })).statusCode).toBe(403);
  });

  it("o papel é lido do banco a cada requisição: rebaixar vale na hora", async () => {
    await activeAccount(ctx, "admin1", "admin");
    const other = await activeAccount(ctx, "admin2", "admin");
    expect((await other.browser.get("/painel/contas")).statusCode).toBe(200);
    // Muda o papel direto no banco, sem encerrar a sessão: a próxima requisição já vê.
    await ctx.database.db
      .update(accounts)
      .set({ role: "operator" })
      .where(eq(accounts.id, other.id));
    expect((await other.browser.get("/painel/contas")).statusCode).toBe(403);
  });
});

describe("tentativas limitadas e auditadas (critério 3)", () => {
  it("5 senhas erradas criam a espera; a senha certa é recusada até ela passar", async () => {
    const admin = await activeAccount(ctx, "admin1", "admin");
    const attacker = new Browser(ctx.app);
    for (let i = 0; i < 5; i++) {
      const form = await attacker.get("/painel/entrar");
      const response = await attacker.post("/painel/entrar", {
        _csrf: csrfFrom(form.body),
        username: "admin1",
        password: `errada-${i}-ficticia`,
      });
      expect(response.statusCode).toBe(400);
      expect(response.body).toContain("Não foi possível entrar");
    }
    const [row] = await ctx.database.db.select().from(accounts).where(eq(accounts.id, admin.id));
    expect(row?.failedAttempts).toBe(5);
    expect(row?.retryAfter?.getTime()).toBe(ctx.clock.now().getTime() + 60_000);

    // Mesmo com a senha certa, a conta recusa durante a espera, com a mesma mensagem.
    const owner = new Browser(ctx.app);
    const blocked = await login(ctx, owner, "admin1", PASSWORD, admin.secret);
    expect(blocked.statusCode).toBe(400);
    expect(blocked.body).toContain("Não foi possível entrar");

    ctx.clock.advance(61_000);
    const entered = await login(ctx, owner, "admin1", PASSWORD, admin.secret);
    expect(entered.statusCode).toBe(303);
    const [after] = await ctx.database.db.select().from(accounts).where(eq(accounts.id, admin.id));
    expect(after?.failedAttempts).toBe(0);
    expect(after?.retryAfter).toBeNull();

    const failures = await listAudit(ctx.database.db, { action: "auth.login_failed" });
    expect(failures.rows).toHaveLength(5);
    expect(failures.rows[0]).toMatchObject({
      actorKind: "anonymous",
      targetType: "account",
      targetId: admin.id,
      ip: attacker.ip,
      details: { stage: "password", reason: "wrong_password" },
    });
    const throttled = await listAudit(ctx.database.db, { action: "auth.login_throttled" });
    expect(throttled.rows).toHaveLength(1);
  });

  it("código errado conta como falha e é auditado; o mesmo código não vale duas vezes", async () => {
    const admin = await activeAccount(ctx, "admin1", "admin");
    const browser = new Browser(ctx.app);
    const form = await browser.get("/painel/entrar");
    const step = await browser.post("/painel/entrar", {
      _csrf: csrfFrom(form.body),
      username: "admin1",
      password: PASSWORD,
    });
    expect(step.statusCode).toBe(200);
    const wrong = await browser.post("/painel/entrar/codigo", {
      _csrf: csrfFrom(step.body),
      code: "000000",
    });
    expect(wrong.statusCode).toBe(400);
    const code = codeFor(admin.secret, ctx.clock.now());
    const ok = await browser.post("/painel/entrar/codigo", { _csrf: csrfFrom(wrong.body), code });
    expect(ok.statusCode).toBe(303);

    // Outro navegador, mesma senha e o mesmo código (repetição): recusado.
    const replay = new Browser(ctx.app);
    const form2 = await replay.get("/painel/entrar");
    const step2 = await replay.post("/painel/entrar", {
      _csrf: csrfFrom(form2.body),
      username: "admin1",
      password: PASSWORD,
    });
    const again = await replay.post("/painel/entrar/codigo", { _csrf: csrfFrom(step2.body), code });
    expect(again.statusCode).toBe(400);

    const failures = await listAudit(ctx.database.db, { action: "auth.login_failed" });
    expect(failures.rows.map((r) => r.details)).toEqual([
      { stage: "totp", reason: "wrong_code" },
      { stage: "totp", reason: "wrong_code" },
    ]);
  });

  it("a etapa do código não dá acesso ao painel e vence em 5 minutos", async () => {
    await activeAccount(ctx, "admin1", "admin");
    const browser = new Browser(ctx.app);
    const form = await browser.get("/painel/entrar");
    const step = await browser.post("/painel/entrar", {
      _csrf: csrfFrom(form.body),
      username: "admin1",
      password: PASSWORD,
    });
    expect(step.statusCode).toBe(200);
    expect((await browser.get("/painel")).statusCode).toBe(303);
    ctx.clock.advance(5 * 60_000 + 1);
    const late = await browser.post("/painel/entrar/codigo", {
      _csrf: csrfFrom(step.body),
      code: "123456",
    });
    expect(late.statusCode).toBe(400);
    expect(late.body).toContain("expirou");
  });

  it("usuário inexistente, conta pendente e conta bloqueada recebem a mesma mensagem", async () => {
    await createAccount(
      ctx.database.db,
      { username: "pendente", role: "operator", requester: { kind: "cli" } },
      ctx.clock.now(),
    );
    const browser = new Browser(ctx.app);
    const bodies: string[] = [];
    for (const username of ["ninguem", "pendente"]) {
      const form = await browser.get("/painel/entrar");
      const response = await browser.post("/painel/entrar", {
        _csrf: csrfFrom(form.body),
        username,
        password: PASSWORD,
      });
      expect(response.statusCode).toBe(400);
      bodies.push(response.body.replace(/value="[^"]*"/g, ""));
    }
    expect(bodies[0]).toBe(bodies[1]);
    const failures = await listAudit(ctx.database.db, { action: "auth.login_failed" });
    expect(failures.rows.map((r) => r.details.reason).sort()).toEqual([
      "not_active",
      "unknown_account",
    ]);
    // O usuário digitado não vai para a auditoria.
    expect(JSON.stringify(failures.rows)).not.toContain("ninguem");
  });

  it("limite por IP: a 11ª tentativa em 15 minutos responde 429", async () => {
    const browser = new Browser(ctx.app);
    const form = await browser.get("/painel/entrar");
    const csrf = csrfFrom(form.body);
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      const response = await browser.post("/painel/entrar", {
        _csrf: csrf,
        username: "ninguem",
        password: "qualquer-senha-ficticia",
      });
      statuses.push(response.statusCode);
    }
    expect(statuses.slice(0, 10).every((s) => s === 400)).toBe(true);
    expect(statuses[10]).toBe(429);
  });

  it("entrada sem o cookie da tela ou com CSRF forjado é recusada", async () => {
    const browser = new Browser(ctx.app);
    const response = await browser.post("/painel/entrar", {
      _csrf: "forjado",
      username: "x",
      password: "y",
    });
    expect(response.statusCode).toBe(403);
    const cross = await browser.post(
      "/painel/entrar",
      { username: "x", password: "y" },
      { origin: "https://ataque.test" },
    );
    expect(cross.statusCode).toBe(403);
    expect(await auditActions()).toEqual([]);
  });
});

describe("contas e o último admin (critério 4)", () => {
  it("o último admin ativo não pode ser bloqueado nem rebaixado", async () => {
    const admin = await activeAccount(ctx, "admin1", "admin");
    const db = ctx.database.db;
    // Pelo CLI (sem a regra "a si mesmo"), a regra do último admin vale do mesmo jeito.
    await expect(blockAccount(db, { kind: "cli" }, admin.id)).rejects.toMatchObject({
      code: "last_admin",
    });
    await expect(changeRole(db, { kind: "cli" }, admin.id, "operator")).rejects.toMatchObject({
      code: "last_admin",
    });

    // Pela tela, um admin não muda o próprio papel nem se bloqueia.
    const page = await admin.browser.get(`/painel/contas/${admin.id}`);
    expect(page.statusCode).toBe(200);
    expect(page.body).not.toContain(`/painel/contas/${admin.id}/bloquear`);
    const csrf = csrfFrom(page.body);
    const block = await admin.browser.post(`/painel/contas/${admin.id}/bloquear`, { _csrf: csrf });
    expect(block.statusCode).toBe(409);
    expect(block.body).toContain("própria conta");
    const demote = await admin.browser.post(`/painel/contas/${admin.id}/papel`, {
      _csrf: csrf,
      role: "operator",
    });
    expect(demote.statusCode).toBe(409);
    const [row] = await db.select().from(accounts).where(eq(accounts.id, admin.id));
    expect(row).toMatchObject({ status: "active", role: "admin" });
  });

  it("com dois admins, um bloqueia o outro; aí o restante vira o último", async () => {
    const first = await activeAccount(ctx, "admin1", "admin");
    const second = await activeAccount(ctx, "admin2", "admin");
    const page = await first.browser.get(`/painel/contas/${second.id}`);
    const blocked = await first.browser.post(`/painel/contas/${second.id}/bloquear`, {
      _csrf: csrfFrom(page.body),
    });
    expect(blocked.statusCode).toBe(303);
    expect(blocked.headers.location).toBe(`/painel/contas/${second.id}?feito=bloqueada`);
    // As sessões do bloqueado acabam na hora.
    expect((await second.browser.get("/painel")).statusCode).toBe(303);
    await expect(blockAccount(ctx.database.db, { kind: "cli" }, first.id)).rejects.toMatchObject({
      code: "last_admin",
    });
    // Desbloquear volta a conta ativada para active.
    await unblockAccount(ctx.database.db, { kind: "cli" }, second.id);
    const [row] = await ctx.database.db.select().from(accounts).where(eq(accounts.id, second.id));
    expect(row?.status).toBe("active");
  });

  it("mudar o papel encerra as sessões da conta e é auditado", async () => {
    const admin = await activeAccount(ctx, "admin1", "admin");
    const operator = await activeAccount(ctx, "oper1", "operator");
    const page = await admin.browser.get(`/painel/contas/${operator.id}`);
    const promoted = await admin.browser.post(`/painel/contas/${operator.id}/papel`, {
      _csrf: csrfFrom(page.body),
      role: "admin",
    });
    expect(promoted.statusCode).toBe(303);
    expect((await operator.browser.get("/painel")).statusCode).toBe(303);
    const audit = await listAudit(ctx.database.db, { action: "account.role_changed" });
    expect(audit.rows[0]).toMatchObject({
      actorKind: "account",
      actorAccountId: admin.id,
      details: { from: "operator", to: "admin" },
    });
    await expect(
      changeRole(ctx.database.db, { kind: "cli" }, operator.id, "admin"),
    ).rejects.toMatchObject({ code: "same_role" });
    await expect(
      changeRole(ctx.database.db, { kind: "cli" }, operator.id, "root"),
    ).rejects.toMatchObject({ code: "invalid_role" });
  });

  it("admin cria conta pelo painel; o link aparece uma vez e a pessoa ativa", async () => {
    const admin = await activeAccount(ctx, "admin1", "admin");
    const page = await admin.browser.get("/painel/contas");
    const csrf = csrfFrom(page.body, "/painel/contas");
    const duplicate = await admin.browser.post("/painel/contas", {
      _csrf: csrf,
      username: "admin1",
      role: "operator",
    });
    expect(duplicate.statusCode).toBe(409);
    const invalid = await admin.browser.post("/painel/contas", {
      _csrf: csrf,
      username: "a b",
      role: "operator",
    });
    expect(invalid.statusCode).toBe(400);
    const created = await admin.browser.post("/painel/contas", {
      _csrf: csrf,
      username: "nova.operadora",
      display_name: "Nova Operadora",
      role: "operator",
    });
    expect(created.statusCode).toBe(200);
    const link = /<code>(https:\/\/vitrine\.test\/painel\/ativar\/[A-Za-z0-9_-]{43})<\/code>/.exec(
      created.body,
    )?.[1];
    expect(link).toBeDefined();
    const list = await admin.browser.get("/painel/contas");
    expect(list.body).toContain("nova.operadora");
    expect(list.body).toContain("Aguardando ativação");
    expect(list.body).not.toContain(tokenFromLink(link as string));

    const person = new Browser(ctx.app);
    const secret = await activate(ctx, person, tokenFromLink(link as string), PASSWORD);
    ctx.clock.advance(30_000);
    expect((await login(ctx, person, "nova.operadora", PASSWORD, secret)).statusCode).toBe(303);
  });

  it("redefinir o acesso apaga senha e TOTP, encerra sessões e gera link novo", async () => {
    const admin = await activeAccount(ctx, "admin1", "admin");
    const operator = await activeAccount(ctx, "oper1", "operator");
    const page = await admin.browser.get(`/painel/contas/${operator.id}`);
    const reset = await admin.browser.post(`/painel/contas/${operator.id}/redefinir`, {
      _csrf: csrfFrom(page.body),
    });
    expect(reset.statusCode).toBe(200);
    expect(reset.body).toContain("foi redefinido");
    expect((await operator.browser.get("/painel")).statusCode).toBe(303);
    const [row] = await ctx.database.db.select().from(accounts).where(eq(accounts.id, operator.id));
    expect(row).toMatchObject({
      status: "pending",
      passwordHash: null,
      totpSecretCiphertext: null,
      activatedAt: null,
    });
    // A senha antiga não entra mais.
    const old = await login(ctx, new Browser(ctx.app), "oper1", PASSWORD, operator.secret);
    expect(old.statusCode).toBe(400);

    // Conta bloqueada não é redefinida pelo painel (desbloqueie antes).
    await blockAccount(ctx.database.db, { kind: "cli" }, operator.id);
    const page2 = await admin.browser.get(`/painel/contas/${operator.id}`);
    expect(page2.body).not.toContain("/redefinir");
    const refused = await admin.browser.post(`/painel/contas/${operator.id}/redefinir`, {
      _csrf: csrfFrom(page2.body),
    });
    expect(refused.statusCode).toBe(409);
    // Bloqueada e nunca ativada: desbloquear volta a pending.
    await unblockAccount(ctx.database.db, { kind: "cli" }, operator.id);
    const [again] = await ctx.database.db
      .select()
      .from(accounts)
      .where(eq(accounts.id, operator.id));
    expect(again?.status).toBe("pending");
  });

  it("reset-access pelo CLI desbloqueia e gera um link que funciona", async () => {
    const admin = await activeAccount(ctx, "admin1", "admin");
    const other = await activeAccount(ctx, "admin2", "admin");
    await blockAccount(ctx.database.db, { kind: "cli" }, other.id);
    const token = await resetAccess(ctx.database.db, { kind: "cli" }, other.id, ctx.clock.now());
    const browser = new Browser(ctx.app);
    const secret = await activate(ctx, browser, token, `${PASSWORD}-nova`);
    ctx.clock.advance(30_000);
    expect((await login(ctx, browser, "admin2", `${PASSWORD}-nova`, secret)).statusCode).toBe(303);
    const reset = await listAudit(ctx.database.db, { action: "account.access_reset" });
    expect(reset.rows[0]).toMatchObject({ actorKind: "cli", ip: null, targetId: other.id });
    expect(admin.id).not.toBe(other.id);
  });

  it("um link novo invalida o anterior", async () => {
    const created = await createAccount(
      ctx.database.db,
      { username: "eva", role: "operator", requester: { kind: "cli" } },
      ctx.clock.now(),
    );
    const second = await resetAccess(ctx.database.db, { kind: "cli" }, created.id, ctx.clock.now());
    const browser = new Browser(ctx.app);
    expect((await browser.get(`/painel/ativar/${created.activationToken}`)).statusCode).toBe(404);
    expect((await browser.get(`/painel/ativar/${second}`)).statusCode).toBe(200);
  });

  it("valida usuário, nome e papel na criação", async () => {
    const db = ctx.database.db;
    const cli = { kind: "cli" } as const;
    for (const [input, code] of [
      [{ username: "ab", role: "admin" }, "invalid_username"],
      [{ username: "-ana", role: "admin" }, "invalid_username"],
      [{ username: "ana", role: "root" }, "invalid_role"],
      [{ username: "ana", role: "admin", displayName: "x".repeat(101) }, "invalid_display_name"],
      [{ username: "ana", role: "admin", displayName: "linha\nnova" }, "invalid_display_name"],
      [{ username: "ana", role: "admin", displayName: 3 }, "invalid_display_name"],
    ] as const) {
      const error = await createAccount(db, { ...input, requester: cli }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(AccountError);
      expect((error as AccountError).code).toBe(code);
    }
  });
});

describe("corridas e casos de borda", () => {
  it("o mesmo código enviado duas vezes ao mesmo tempo só entra uma vez", async () => {
    const admin = await activeAccount(ctx, "admin1", "admin");
    const db = ctx.database.db;
    const pendings = await Promise.all(
      [0, 1].map(() =>
        attemptPassword(db, { username: "admin1", password: PASSWORD, ip: null }, ctx.clock.now()),
      ),
    );
    const loaded = await Promise.all(
      pendings.map((p) => loadSession(db, p.ok ? p.pendingToken : null, "totp", ctx.clock.now())),
    );
    const code = codeFor(admin.secret, ctx.clock.now());
    const results = await Promise.all(
      loaded.map((pending) =>
        attemptCode(
          db,
          ctx.keyring,
          { pending: pending as NonNullable<typeof pending>, code, ip: null },
          ctx.clock.now(),
        ),
      ),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
  });

  it("a ativação não conclui se a conta foi bloqueada ou o link já foi usado", async () => {
    const db = ctx.database.db;
    const created = await createAccount(
      db,
      { username: "fabi", role: "operator", requester: { kind: "cli" } },
      ctx.clock.now(),
    );
    const found = await findActivation(db, created.activationToken, ctx.clock.now());
    expect(found).not.toBeNull();
    const first = found as NonNullable<typeof found>;
    const secret = (await setActivationPassword(
      db,
      ctx.keyring,
      first,
      PASSWORD,
      ctx.clock.now(),
    )) as string;
    await expect(
      setActivationPassword(db, ctx.keyring, first, "curta", ctx.clock.now()),
    ).rejects.toThrow();
    const ready = (await findActivation(
      db,
      created.activationToken,
      ctx.clock.now(),
    )) as NonNullable<typeof found>;

    // Bloqueada no meio da ativação: o código certo não ativa, e o link continua sem uso.
    await db.update(accounts).set({ status: "blocked" }).where(eq(accounts.id, created.id));
    const code = codeFor(secret, ctx.clock.now());
    expect(await confirmActivation(db, ctx.keyring, ready, code, null, ctx.clock.now())).toBe(
      false,
    );
    await db.update(accounts).set({ status: "pending" }).where(eq(accounts.id, created.id));
    expect(await confirmActivation(db, ctx.keyring, ready, code, null, ctx.clock.now())).toBe(true);
    // Segunda confirmação com o mesmo link: já usado.
    expect(await confirmActivation(db, ctx.keyring, ready, code, null, ctx.clock.now())).toBe(
      false,
    );
  });

  it("a confirmação confere o segredo gravado agora, não o lido antes (duas abas)", async () => {
    const db = ctx.database.db;
    const created = await createAccount(
      db,
      { username: "hugo", role: "operator", requester: { kind: "cli" } },
      ctx.clock.now(),
    );
    const found = (await findActivation(
      db,
      created.activationToken,
      ctx.clock.now(),
    )) as NonNullable<Awaited<ReturnType<typeof findActivation>>>;
    // Aba 1 define a senha e mostra o segredo A; a confirmação dela carrega o link.
    const secretA = (await setActivationPassword(
      db,
      ctx.keyring,
      found,
      PASSWORD,
      ctx.clock.now(),
    )) as string;
    const loadedWithA = (await findActivation(
      db,
      created.activationToken,
      ctx.clock.now(),
    )) as NonNullable<typeof found>;
    // Aba 2 refaz a etapa da senha e troca o segredo para B.
    const secretB = (await setActivationPassword(
      db,
      ctx.keyring,
      found,
      PASSWORD,
      ctx.clock.now(),
    )) as string;
    expect(secretB).not.toBe(secretA);
    // O código de A não ativa a conta, mesmo com a Activation carregada antes da troca.
    const codeA = codeFor(secretA, ctx.clock.now());
    expect(
      await confirmActivation(db, ctx.keyring, loadedWithA, codeA, null, ctx.clock.now()),
    ).toBe(false);
    const [still] = await db.select().from(accounts).where(eq(accounts.id, created.id));
    expect(still?.status).toBe("pending");
    // O código de B, o segredo gravado, ativa.
    const codeB = codeFor(secretB, ctx.clock.now());
    expect(
      await confirmActivation(db, ctx.keyring, loadedWithA, codeB, null, ctx.clock.now()),
    ).toBe(true);
    // Depois de ativada, a etapa da senha não grava mais nada.
    expect(
      await setActivationPassword(db, ctx.keyring, found, PASSWORD, ctx.clock.now()),
    ).toBeNull();
    const [done] = await db.select().from(accounts).where(eq(accounts.id, created.id));
    expect(done?.status).toBe("active");
    expect(codeFor(secretB, ctx.clock.now())).toBe(codeB);
  });

  it("hash de senha com parâmetros antigos é refeito na entrada", async () => {
    const admin = await activeAccount(ctx, "admin1", "admin");
    const db = ctx.database.db;
    const salt = Buffer.from("sal-ficticio-16b");
    const derived = scryptSync(PASSWORD, salt, 32, { N: 1024 }).toString("base64url");
    const weak = ["scrypt", 1024, 8, 1, salt.toString("base64url"), derived].join("$");
    await db.update(accounts).set({ passwordHash: weak }).where(eq(accounts.id, admin.id));
    const result = await attemptPassword(
      db,
      { username: "admin1", password: PASSWORD, ip: null },
      ctx.clock.now(),
    );
    expect(result.ok).toBe(true);
    const [row] = await db.select().from(accounts).where(eq(accounts.id, admin.id));
    expect(row?.passwordHash?.startsWith("scrypt$32768$")).toBe(true);
  });

  it("busca a conta pelo usuário (CLI) e recusa formatos inválidos", async () => {
    const db = ctx.database.db;
    await createAccount(db, { username: "gil", role: "operator", requester: { kind: "cli" } });
    expect((await findAccountByUsername(db, " GIL "))?.username).toBe("gil");
    expect(await findAccountByUsername(db, "ninguem")).toBeNull();
    expect(await findAccountByUsername(db, "x")).toBeNull();
    expect(await findAccountByUsername(db, 42)).toBeNull();
    expect(await getAccount(db, "nao-e-uuid")).toBeNull();
  });
});

describe("sessão", () => {
  it("expira depois de 1 hora sem uso", async () => {
    const admin = await activeAccount(ctx, "admin1", "admin");
    ctx.clock.advance(SESSION_IDLE_MS + 1000);
    expect((await admin.browser.get("/painel")).statusCode).toBe(303);
  });

  it("expira em 12 horas mesmo em uso", async () => {
    const admin = await activeAccount(ctx, "admin1", "admin");
    for (let i = 0; i < 13; i++) {
      ctx.clock.advance(55 * 60_000);
      expect((await admin.browser.get("/painel")).statusCode).toBe(200);
    }
    ctx.clock.advance(10 * 60_000);
    expect((await admin.browser.get("/painel")).statusCode).toBe(303);
  });

  it("sair encerra a sessão, audita e limpa o cookie", async () => {
    const admin = await activeAccount(ctx, "admin1", "admin");
    const home = await admin.browser.get("/painel");
    const stolenCookie = admin.browser.cookies.get("__Host-vitrine-sessao");
    const out = await admin.browser.post("/painel/sair", { _csrf: csrfFrom(home.body) });
    expect(out.statusCode).toBe(303);
    expect(out.headers.location).toBe("/painel/entrar");
    expect(admin.browser.cookies.has("__Host-vitrine-sessao")).toBe(false);
    const replay = await ctx.app.inject({
      method: "GET",
      url: "/painel",
      headers: { cookie: `__Host-vitrine-sessao=${stolenCookie}` },
    });
    expect(replay.statusCode).toBe(303);
    expect(await auditActions()).toContain("auth.logout");
  });

  it("quem já está logado e abre a entrada vai para o painel", async () => {
    const admin = await activeAccount(ctx, "admin1", "admin");
    const response = await admin.browser.get("/painel/entrar");
    expect(response.statusCode).toBe(303);
    expect(response.headers.location).toBe("/painel");
  });

  it("sem https (desenvolvimento), o cookie perde o Secure e o prefixo", async () => {
    const dev = await panelApp(databaseUrl, { https: false });
    try {
      const response = await dev.app.inject({ method: "GET", url: "/painel/entrar" });
      const cookie = response.cookies.find((c) => c.name === "vitrine-entrada");
      expect(cookie).toBeDefined();
      expect(cookie?.secure).toBeFalsy();
    } finally {
      await dev.close();
    }
  });
});

describe("auditoria", () => {
  it("lista, filtra por ator, ação e alvo, e pagina", async () => {
    const admin = await activeAccount(ctx, "admin1", "admin");
    const db = ctx.database.db;
    for (let i = 0; i < 55; i++) {
      await recordAudit(db, {
        actor: { kind: "system" },
        action: "site.connected",
        target: { type: "site", id: `site-${i}` },
        details: { origin: `https://site${i}.example.com` },
      });
    }
    const page = await admin.browser.get("/painel/auditoria");
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain("<td>Site conectado</td>");
    expect(page.body).toContain("<td>Sistema</td>");
    expect(page.body).toContain("Registros mais antigos");
    const next = /href="(\/painel\/auditoria\?antes=\d+)"/.exec(page.body)?.[1];
    expect(next).toBeDefined();
    const older = await admin.browser.get(next as string);
    expect(older.statusCode).toBe(200);
    expect(older.body).toContain("<td>Entrada</td>");

    const byActor = await admin.browser.get(`/painel/auditoria?ator=${admin.id}`);
    expect(byActor.body).not.toContain("<td>Site conectado</td>");
    expect(byActor.body).toContain("<td>Entrada</td>");
    const byAction = await listAudit(db, { action: "site.connected", limit: 10 });
    expect(byAction.rows).toHaveLength(10);
    expect(byAction.nextBefore).not.toBeNull();
    const byTarget = await listAudit(db, { targetType: "site", targetId: "site-3" });
    expect(byTarget.rows).toHaveLength(1);
    expect((await listAudit(db, { actor: "system", limit: 200 })).rows).toHaveLength(55);
    expect((await listAudit(db, { actor: "lixo" })).rows).toHaveLength(0);
  });

  it("recusa segredo em details", async () => {
    await expect(
      recordAudit(ctx.database.db, {
        actor: { kind: "cli" },
        action: "account.created",
        details: { password: "x" },
      }),
    ).rejects.toThrow("campo proibido");
  });

  it("a conexão feita pelo corretor entra com ator system e sem IP", async () => {
    const saved = await saveConnection(
      ctx.database.db,
      ctx.keyring,
      "manual",
      {
        origin: "https://imobiliaria-audit.example.com",
        metadata: {
          issuer: "https://imobiliaria-audit.example.com",
          authorization_endpoint: "https://imobiliaria-audit.example.com/oauth/authorize",
          token_endpoint: "https://imobiliaria-audit.example.com/oauth/token",
          revocation_endpoint: "https://imobiliaria-audit.example.com/oauth/revoke",
          feed_endpoint: "https://imobiliaria-audit.example.com/api/marketplace/v2/offers",
        } as never,
        key: "chave-ficticia-do-feed-0001",
        connectionToken: "token-ficticio-de-conexao",
        termsVersion: "2026-12-10",
        termsAcceptedAt: ctx.clock.now(),
      },
      ctx.clock.now(),
    );
    const rows = (await listAudit(ctx.database.db, { targetType: "site", targetId: saved.id }))
      .rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorKind: "system",
      actorAccountId: null,
      ip: null,
      action: "site.connected",
      details: { origin: "https://imobiliaria-audit.example.com", status: "pending" },
    });
    expect(JSON.stringify(rows)).not.toContain("chave-ficticia");
  });
});

describe("limpeza (ADR-003)", () => {
  it("apaga auditoria além do prazo, sessões e links vencidos e grava a última limpeza", async () => {
    const admin = await activeAccount(ctx, "admin1", "admin");
    const db = ctx.database.db;
    const now = ctx.clock.now();
    await recordAudit(db, {
      actor: { kind: "system" },
      action: "site.connected",
      at: new Date(now.getTime() - 366 * 24 * 60 * 60 * 1000),
    });
    await createAccount(
      db,
      { username: "vencida", role: "operator", requester: { kind: "cli" } },
      now,
    );
    const later = new Date(now.getTime() + 13 * 60 * 60 * 1000);
    const later2 = new Date(later.getTime() + 12 * 60 * 60 * 1000);
    const result = await runHousekeeping(
      db,
      { ...RETENTION, auditRetentionDays: 365, workerId: "w-teste" },
      later2,
    );
    // O link vencido de "vencida" e o link já usado do admin (há mais de um dia).
    expect(result).toMatchObject({ ran: true, audit: 1, activationTokens: 2 });
    expect(result.sessions).toBeGreaterThanOrEqual(1);
    const left = await db.select().from(sessions).where(eq(sessions.accountId, admin.id));
    expect(left).toHaveLength(0);
    const [state] = await db.select().from(workerState).where(eq(workerState.workerId, "w-teste"));
    expect(state?.lastHousekeepingAt?.getTime()).toBe(later2.getTime());

    // A tarefa do worker respeita o intervalo de 1 hora.
    const logged: object[] = [];
    let clock = later2;
    const task = housekeepingTask(db, {
      ...RETENTION,
      auditRetentionDays: 365,
      workerId: "w-teste",
      log: { info: (obj) => void logged.push(obj) },
      now: () => clock,
    });
    await task();
    await task();
    expect(logged).toHaveLength(1);
    clock = new Date(clock.getTime() + 60 * 60 * 1000);
    await task();
    expect(logged).toHaveLength(2);
  });
});
