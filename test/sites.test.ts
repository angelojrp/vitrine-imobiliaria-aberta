import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { listAudit } from "../src/audit/log.js";
import { panelRouteTable, routeAccess } from "../src/authz/guard.js";
import { bearerToken, TokenRateLimiter } from "../src/connections/status.js";
import { Keyring } from "../src/crypto/keyring.js";
import { accounts, auditLog, sessions, siteConnections } from "../src/db/schema.js";
import {
  changeStatus,
  normalizeStatusMessage,
  SiteError,
  TRANSITIONS,
} from "../src/sites/moderation.js";
import {
  MAX_REVOCATION_ATTEMPTS,
  nextRevocationAt,
  REVOCATION_RETRY_DELAYS_MS,
  revocationTask,
  revokeSiteKey,
} from "../src/sites/revocation.js";
import {
  DEFAULT_STATUS_MESSAGES,
  isReadable,
  offersVisible,
  READABLE_STATUSES,
} from "../src/sites/states.js";
import { formatAge } from "../src/views/panel-sites.js";
import { resetTestDatabase } from "./helpers/db.js";
import { schemaErrors } from "./helpers/marketplace-schemas.js";
import { type ActiveAccount, activeAccount, csrfFrom } from "./helpers/panel-app.js";
import { connectSite, getStatus, type SitesTestContext, sitesApp } from "./helpers/sites-app.js";

let databaseUrl: string;
let ctx: SitesTestContext;

beforeAll(async () => {
  databaseUrl = await resetTestDatabase();
});

beforeEach(async () => {
  ctx = await sitesApp(databaseUrl);
  const db = ctx.database.db;
  await db.delete(auditLog);
  await db.delete(sessions);
  await db.delete(accounts);
  await db.delete(siteConnections);
});

afterEach(async () => {
  await ctx.close();
});

async function siteRow(id: string) {
  const [row] = await ctx.database.db
    .select()
    .from(siteConnections)
    .where(eq(siteConnections.id, id));
  return row;
}

async function siteAudit(id: string) {
  return (await listAudit(ctx.database.db, { targetType: "site", targetId: id, limit: 200 })).rows
    .slice()
    .reverse();
}

/** Abre a página do site e envia o formulário da ação com o CSRF dela. */
async function act(
  account: ActiveAccount,
  siteId: string,
  action: string,
  fields: Record<string, string> = {},
) {
  const page = await account.browser.get(`/painel/sites/${siteId}`);
  return account.browser.post(`/painel/sites/${siteId}/${action}`, {
    _csrf: csrfFrom(page.body),
    ...fields,
  });
}

const silentLog = { info: () => {}, warn: () => {} };

describe("GET /api/conexoes/status", () => {
  it("responde no esquema connection-status-v1 em todos os estados", async () => {
    const operator = await activeAccount(ctx, "oper1", "operator");
    const site = await connectSite(ctx);
    const auth = `Bearer ${site.connectionToken}`;

    const check = async (status: string, message?: string) => {
      const response = await getStatus(ctx, auth);
      expect(response.statusCode).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.headers["content-type"]).toMatch(/^application\/json/);
      const body = response.json();
      expect(schemaErrors("connection-status-v1", body)).toEqual([]);
      expect(body.status).toBe(status);
      expect(body).not.toHaveProperty("action_url");
      expect(body.message).toBe(
        message ?? DEFAULT_STATUS_MESSAGES[status as keyof typeof DEFAULT_STATUS_MESSAGES],
      );
      expect(new Date(body.updated_at).toISOString()).toBe(body.updated_at);
      return body;
    };

    const pending = await check("pending");
    expect(pending.updated_at).toBe((await siteRow(site.id))?.statusChangedAt.toISOString());

    ctx.clock.advance(60_000);
    expect((await act(operator, site.id, "aprovar")).statusCode).toBe(303);
    const approved = await check("approved");
    expect(approved.updated_at).not.toBe(pending.updated_at);

    expect(
      (await act(operator, site.id, "suspender", { message: "Fotos com marca d'água.\nCorrija." }))
        .statusCode,
    ).toBe(303);
    await check("suspended", "Fotos com marca d'água.\nCorrija.");

    expect((await act(operator, site.id, "reativar")).statusCode).toBe(303);
    await check("approved");

    expect(
      (await act(operator, site.id, "encerrar", { message: "x".repeat(500) })).statusCode,
    ).toBe(303);
    await check("ended", "x".repeat(500));

    const other = await connectSite(ctx);
    expect((await act(operator, other.id, "recusar")).statusCode).toBe(303);
    const rejected = await getStatus(ctx, `Bearer ${other.connectionToken}`);
    expect(rejected.json()).toMatchObject({
      status: "rejected",
      message: DEFAULT_STATUS_MESSAGES.rejected,
    });
    expect(schemaErrors("connection-status-v1", rejected.json())).toEqual([]);
  });

  it("token ausente, fora do formato ou desconhecido responde 401 sem distinguir", async () => {
    const site = await connectSite(ctx);
    const unknown = `Bearer ${"A".repeat(43)}`;
    for (const header of [
      null,
      "",
      "Basic dXN1YXJpbzpzZW5oYQ==",
      "Bearer",
      `Bearer ${site.connectionToken}x`,
      `Bearer ${site.connectionToken.slice(1)}`,
      `bearer  ${site.connectionToken} extra`,
      unknown,
    ]) {
      const response = await getStatus(ctx, header);
      expect(response.statusCode, String(header)).toBe(401);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.headers["www-authenticate"]).toBe('Bearer realm="vitrine"');
      expect(response.json()).toEqual({ error: "invalid_token" });
    }
    // O esquema do Bearer não diferencia maiúsculas.
    expect((await getStatus(ctx, `bearer ${site.connectionToken}`)).statusCode).toBe(200);
  });

  it("é só leitura: consultar não muda a conexão nem grava auditoria", async () => {
    const site = await connectSite(ctx);
    const before = await siteRow(site.id);
    const auditBefore = await siteAudit(site.id);
    for (let i = 0; i < 3; i++) {
      expect((await getStatus(ctx, `Bearer ${site.connectionToken}`)).statusCode).toBe(200);
    }
    expect(await siteRow(site.id)).toEqual(before);
    expect(await siteAudit(site.id)).toEqual(auditBefore);
  });

  it("depois de reconectar, o token antigo deixa de valer", async () => {
    const site = await connectSite(ctx);
    const again = await connectSite(ctx, { origin: site.origin });
    expect(again.id).toBe(site.id);
    expect((await getStatus(ctx, `Bearer ${site.connectionToken}`)).statusCode).toBe(401);
    expect((await getStatus(ctx, `Bearer ${again.connectionToken}`)).statusCode).toBe(200);
  });

  it("tem limite por token e por IP", async () => {
    const site = await connectSite(ctx);
    const auth = `Bearer ${site.connectionToken}`;
    for (let i = 0; i < 20; i++) {
      expect((await getStatus(ctx, auth, "203.0.113.10")).statusCode).toBe(200);
    }
    // De outro IP, o mesmo token também esgotou.
    const limited = await getStatus(ctx, auth, "203.0.113.11");
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toBe("60");

    // Por IP: 120 por minuto, contando tokens desconhecidos (um diferente a cada pedido).
    const statuses: number[] = [];
    for (let i = 0; i < 121; i++) {
      const unknown = `Bearer ${String(i).padStart(43, "B")}`;
      statuses.push((await getStatus(ctx, unknown, "203.0.113.12")).statusCode);
    }
    expect(statuses.slice(0, 120).every((status) => status === 401)).toBe(true);
    expect(statuses[120]).toBe(429);
  });

  it("o token não aparece no log nem na resposta, e o banco guarda só o hash", async () => {
    const site = await connectSite(ctx);
    const response = await getStatus(ctx, `Bearer ${site.connectionToken}`);
    expect(response.body).not.toContain(site.connectionToken);
    expect(ctx.logs.join("\n")).not.toContain(site.connectionToken);
    const row = await siteRow(site.id);
    expect(JSON.stringify(row)).not.toContain(site.connectionToken);
    expect(JSON.stringify(row)).not.toContain(site.key);
  });

  it("bearerToken e o limitador por token", () => {
    const token = "a".repeat(43);
    expect(bearerToken(`Bearer ${token}`)).toBe(token);
    expect(bearerToken(`BEARER   ${token}`)).toBe(token);
    expect(bearerToken(`Bearer ${token}=`)).toBeNull();
    expect(bearerToken(undefined)).toBeNull();

    const limiter = new TokenRateLimiter(2, 1000, 2);
    expect(limiter.allow("a", 0)).toBe(true);
    expect(limiter.allow("a", 1)).toBe(true);
    expect(limiter.allow("a", 2)).toBe(false);
    expect(limiter.allow("a", 1000)).toBe(true);
    // Cheio: limpa as janelas vencidas e, se ainda cheio, descarta a menos recente.
    expect(limiter.allow("b", 1001)).toBe(true);
    expect(limiter.allow("c", 1002)).toBe(true);
    expect(limiter.allow("a", 1003)).toBe(true);
  });

  it("muitos tokens novos não zeram o contador do token em uso", () => {
    const limiter = new TokenRateLimiter(3, 60_000, 100);
    let now = 0;
    for (let i = 0; i < 3; i++) expect(limiter.allow("abusado", now++)).toBe(true);
    for (let i = 0; i < 1000; i++) {
      limiter.allow(`aleatorio-${i}`, now++);
      // O token abusado continua pedindo e segue recusado.
      if (i % 50 === 0) expect(limiter.allow("abusado", now++)).toBe(false);
    }
    expect(limiter.allow("abusado", now)).toBe(false);
  });
});

describe("moderação no painel", () => {
  it("lista por estado, mostra o detalhe e esconde as ofertas de pending e suspended", async () => {
    const operator = await activeAccount(ctx, "oper1", "operator");
    const pending = await connectSite(ctx);
    const approved = await connectSite(ctx, { approval: "auto" });

    const home = await operator.browser.get("/painel");
    expect(home.body).toContain('href="/painel/sites"');
    expect(home.body).toContain("1 conexão aguarda");

    const list = await operator.browser.get("/painel/sites");
    expect(list.statusCode).toBe(200);
    expect(list.body).toContain(new URL(pending.origin).host);
    expect(list.body).toContain(new URL(approved.origin).host);
    expect(list.body).toContain('Aguardando aprovação <span class="tab-count">(1)</span>');
    expect(list.body).toContain('Aprovada <span class="tab-count">(1)</span>');

    const onlyPending = await operator.browser.get("/painel/sites?estado=pendentes");
    expect(onlyPending.body).toContain(new URL(pending.origin).host);
    expect(onlyPending.body).not.toContain(new URL(approved.origin).host);

    const detail = await operator.browser.get(`/painel/sites/${pending.id}`);
    expect(detail.statusCode).toBe(200);
    expect(detail.body).toContain(pending.origin);
    expect(detail.body).toContain("Guardadas, sem aparecer na vitrine");
    expect(detail.body).toContain("Versão 2026-12-10");
    expect(detail.body).toContain(`termina em <code>…${pending.key.slice(-4)}</code>`);
    expect(detail.body).not.toContain(pending.key);
    expect(detail.body).toContain(`/painel/sites/${pending.id}/aprovar`);
    expect(detail.body).toContain(`/painel/sites/${pending.id}/recusar`);
    expect(detail.body).not.toContain(`/painel/sites/${pending.id}/suspender`);
    // O operador não remove nem vê a auditoria.
    expect(detail.body).not.toContain("/remover");
    expect(detail.body).not.toContain("/painel/auditoria");

    const shown = await operator.browser.get(`/painel/sites/${approved.id}`);
    expect(shown.body).toContain("Exibidas");

    expect((await operator.browser.get("/painel/sites/nao-e-uuid")).statusCode).toBe(404);
    expect(
      (await operator.browser.get("/painel/sites/00000000-0000-4000-8000-000000000000")).statusCode,
    ).toBe(404);
  });

  it("aprovar, suspender e reativar: a chave segue valendo e cada ação é auditada", async () => {
    const operator = await activeAccount(ctx, "oper1", "operator");
    const site = await connectSite(ctx);

    const approve = await act(operator, site.id, "aprovar");
    expect(approve.statusCode).toBe(303);
    expect(approve.headers.location).toBe(`/painel/sites/${site.id}?feito=aprovada`);
    expect((await operator.browser.get(approve.headers.location as string)).body).toContain(
      "Conexão aprovada.",
    );
    ctx.clock.advance(60_000);
    expect((await act(operator, site.id, "suspender", { message: "  Revisão  " })).statusCode).toBe(
      303,
    );
    let row = await siteRow(site.id);
    expect(row).toMatchObject({ status: "suspended", statusMessage: "Revisão" });
    expect(row?.keyCiphertext).not.toBeNull();

    ctx.clock.advance(60_000);
    expect((await act(operator, site.id, "reativar")).statusCode).toBe(303);
    row = await siteRow(site.id);
    expect(row).toMatchObject({ status: "approved", statusMessage: null });
    // Reativar agenda leitura imediata.
    expect(row?.nextReadAt?.toISOString()).toBe(ctx.clock.now().toISOString());
    expect(site.installation.revocations).toHaveLength(0);

    const audit = await siteAudit(site.id);
    expect(audit.map((r) => r.action)).toEqual([
      "site.connected",
      "site.approved",
      "site.suspended",
      "site.reactivated",
    ]);
    for (const entry of audit.slice(1)) {
      expect(entry).toMatchObject({ actorKind: "account", actorAccountId: operator.id });
      expect(entry.ip).toBe(operator.browser.ip);
    }
    expect(audit[2]?.details).toMatchObject({
      previousStatus: "approved",
      status: "suspended",
      withMessage: true,
    });
  });

  it("recusar revoga a chave na instalação, apaga a cópia e para a leitura", async () => {
    const operator = await activeAccount(ctx, "oper1", "operator");
    const site = await connectSite(ctx);
    expect(site.installation.currentKeys.size).toBe(1);

    const response = await act(operator, site.id, "recusar", { message: "Site fora da região." });
    expect(response.statusCode).toBe(303);
    expect(response.headers.location).toBe(`/painel/sites/${site.id}?feito=recusada&revogacao=ok`);

    // A instalação recebeu a revogação (RFC 7009) com a chave e o client_id.
    expect(site.installation.revocations).toHaveLength(1);
    const revocation = site.installation.revocations[0];
    expect(revocation?.get("token")).toBe(site.key);
    expect(revocation?.get("token_type_hint")).toBe("access_token");
    expect(revocation?.get("client_id")).toBe("https://vitrine.test/oauth/client.json");
    expect(site.installation.currentKeys.size).toBe(0);

    const row = await siteRow(site.id);
    expect(row).toMatchObject({
      status: "rejected",
      statusMessage: "Site fora da região.",
      keyCiphertext: null,
      keyLast4: null,
      revocationPending: false,
      revocationAttempts: 1,
      nextReadAt: null,
      leaseUntil: null,
    });
    // A leitura seguinte não acontece: o estado não é lido e não há agendamento.
    expect(isReadable(row?.status ?? "pending")).toBe(false);

    const page = await operator.browser.get(response.headers.location as string);
    expect(page.body).toContain("A chave foi revogada");
    expect(page.body).toContain("Retiradas");
    expect(page.body).not.toContain(`/painel/sites/${site.id}/ler-agora`);

    expect((await siteAudit(site.id)).map((r) => r.action)).toEqual([
      "site.connected",
      "site.rejected",
      "site.key_revoked",
    ]);
    expect(ctx.logs.join("\n")).not.toContain(site.key);
  });

  it("encerrar com a instalação fora do ar: muda o estado e o worker revoga depois", async () => {
    const operator = await activeAccount(ctx, "oper1", "operator");
    const site = await connectSite(ctx, { approval: "auto" });
    site.installation.metadataReply = () => ({ statusCode: 503, data: "fora do ar" });

    const response = await act(operator, site.id, "encerrar");
    expect(response.statusCode).toBe(303);
    expect(response.headers.location).toBe(
      `/painel/sites/${site.id}?feito=encerrada&revogacao=pendente`,
    );
    let row = await siteRow(site.id);
    expect(row).toMatchObject({
      status: "ended",
      revocationPending: true,
      revocationAttempts: 1,
      nextReadAt: null,
    });
    expect(row?.keyCiphertext).not.toBeNull();
    const page = await operator.browser.get(`/painel/sites/${site.id}`);
    expect(page.body).toContain("revogação da chave na instalação está pendente");
    expect((await getStatus(ctx, `Bearer ${site.connectionToken}`)).json().status).toBe("ended");

    // Antes da espera, o worker não tenta.
    const task = revocationTask(ctx.revocation, silentLog, ctx.clock.now);
    await task();
    expect((await siteRow(site.id))?.revocationAttempts).toBe(1);

    // Vencida a espera e com a instalação de volta, o worker revoga.
    site.installation.metadataReply = null;
    ctx.clock.advance(REVOCATION_RETRY_DELAYS_MS[0]);
    await task();
    row = await siteRow(site.id);
    expect(row).toMatchObject({ revocationPending: false, keyCiphertext: null, keyLast4: null });
    expect(site.installation.revocations.map((p) => p.get("token"))).toEqual([site.key]);
    const audit = await siteAudit(site.id);
    expect(audit.at(-1)).toMatchObject({
      action: "site.key_revoked",
      actorKind: "system",
      ip: null,
    });
  });

  it("depois de todas as tentativas, a vitrine desiste, apaga a chave e avisa", async () => {
    const operator = await activeAccount(ctx, "oper1", "operator");
    const site = await connectSite(ctx);
    site.installation.metadataReply = () => ({ statusCode: 500, data: "erro" });
    expect((await act(operator, site.id, "recusar")).statusCode).toBe(303);

    const task = revocationTask(ctx.revocation, silentLog, ctx.clock.now);
    const start = ctx.clock.now().getTime();
    for (const delay of REVOCATION_RETRY_DELAYS_MS) {
      ctx.clock.current = new Date(start + delay);
      await task();
    }
    const row = await siteRow(site.id);
    expect(row).toMatchObject({
      revocationPending: false,
      keyCiphertext: null,
      revocationAttempts: MAX_REVOCATION_ATTEMPTS,
    });
    const audit = await siteAudit(site.id);
    expect(audit.at(-1)).toMatchObject({
      action: "site.revocation_failed",
      actorKind: "system",
      details: { reason: "unreachable", attempts: MAX_REVOCATION_ATTEMPTS },
    });
    // 12 horas depois, a sessão do operador venceu: entra de novo.
    const later = await activeAccount(ctx, "oper2", "operator");
    const page = await later.browser.get(`/painel/sites/${site.id}`);
    expect(page.body).toContain("não conseguiu revogar a chave");

    // A auditoria é podada (AUDIT_RETENTION_DAYS); o aviso vem da conexão e continua.
    expect((await siteRow(site.id))?.revocationFailedAt).not.toBeNull();
    await ctx.database.db.delete(auditLog);
    const pruned = await later.browser.get(`/painel/sites/${site.id}`);
    expect(pruned.body).toContain("não conseguiu revogar a chave");
    expect(pruned.body).toContain("Revogação sem sucesso");
  });

  it("o ciclo para de começar revogações quando o orçamento acaba; o resto fica para o próximo", async () => {
    const operator = await activeAccount(ctx, "oper1", "operator");
    const sites: Awaited<ReturnType<typeof connectSite>>[] = [];
    for (let i = 0; i < 3; i++) {
      const site = await connectSite(ctx);
      site.installation.metadataReply = () => ({ statusCode: 503, data: "fora" });
      expect((await act(operator, site.id, "encerrar")).statusCode).toBe(303);
      sites.push(site);
    }
    ctx.clock.advance(REVOCATION_RETRY_DELAYS_MS[0]);

    // Cada leitura do relógio avança 20 s, como se cada tentativa esperasse o prazo.
    let elapsed = 0;
    const slowClock = () => new Date(ctx.clock.now().getTime() + elapsed++ * 20_000);
    await revocationTask(ctx.revocation, silentLog, slowClock, 30_000)();
    const attempts = async () =>
      Promise.all(sites.map(async (site) => (await siteRow(site.id))?.revocationAttempts));
    // A primeira começa com 20 s gastos; antes da segunda, 40 s: passou dos 30 s.
    expect((await attempts()).filter((n) => n === 2)).toHaveLength(1);

    await revocationTask(ctx.revocation, silentLog, ctx.clock.now)();
    expect(await attempts()).toEqual([2, 2, 2]);
  });

  it("chave que não decifra (chave mestra perdida): desiste na hora e audita", async () => {
    const site = await connectSite(ctx);
    const other = new Keyring([{ id: "k1", key: randomBytes(32) }], "k1");
    await ctx.database.db
      .update(siteConnections)
      .set({ keyCiphertext: other.encrypt(site.key, `site:${site.id}`) })
      .where(eq(siteConnections.id, site.id));
    const change = await changeStatus(ctx.database.db, { kind: "cli" }, site.id, "end", "");
    expect(change.revoke).toBe(true);
    const outcome = await revokeSiteKey(ctx.revocation, site.id, 0, { kind: "cli" });
    expect(outcome).toEqual({ result: "gave_up", reason: "undecryptable" });
    expect(site.installation.revocations).toHaveLength(0);
    expect(await siteRow(site.id)).toMatchObject({ keyCiphertext: null, revocationPending: false });
    expect((await siteAudit(site.id)).at(-1)).toMatchObject({
      action: "site.revocation_failed",
      details: { reason: "undecryptable", attempts: 1 },
    });
    // Nada mais a revogar.
    expect(await revokeSiteKey(ctx.revocation, site.id, 1, { kind: "cli" })).toEqual({
      result: "skipped",
    });
  });

  it("revogação ao mesmo tempo no painel e no worker só acontece uma vez", async () => {
    const operator = await activeAccount(ctx, "oper1", "operator");
    const site = await connectSite(ctx);
    site.installation.metadataReply = () => ({ statusCode: 503, data: "fora" });
    await act(operator, site.id, "recusar");
    site.installation.metadataReply = null;
    const results = await Promise.all([
      revokeSiteKey(ctx.revocation, site.id, 1, { kind: "system" }, ctx.clock.now()),
      revokeSiteKey(ctx.revocation, site.id, 1, { kind: "system" }, ctx.clock.now()),
    ]);
    expect(results.map((r) => r.result).sort()).toEqual(["revoked", "skipped"]);
    expect(site.installation.revocations.filter((p) => p.get("token") === site.key)).toHaveLength(
      1,
    );
  });

  it("uma reconexão durante a revogação pendente não perde a chave nova", async () => {
    const operator = await activeAccount(ctx, "oper1", "operator");
    const site = await connectSite(ctx);
    site.installation.metadataReply = () => ({ statusCode: 503, data: "fora" });
    await act(operator, site.id, "recusar");
    // O corretor autoriza de novo: chave nova, volta para pending, sem pendência.
    const again = await connectSite(ctx, { origin: site.origin });
    const row = await siteRow(site.id);
    expect(row).toMatchObject({ status: "pending", revocationPending: false });
    expect(ctx.keyring.decrypt(row?.keyCiphertext as string, `site:${site.id}`)).toBe(again.key);
    site.installation.metadataReply = null;
    const outcome = await revokeSiteKey(ctx.revocation, site.id, 1, { kind: "system" });
    expect(outcome.result).toBe("skipped");
    expect((await siteRow(site.id))?.keyCiphertext).not.toBeNull();
  });

  it("ações fora do estado respondem 409; mensagem longa demais, 400", async () => {
    const operator = await activeAccount(ctx, "oper1", "operator");
    const site = await connectSite(ctx);
    for (const action of ["suspender", "reativar"]) {
      const response = await act(operator, site.id, action);
      expect(response.statusCode, action).toBe(409);
      expect(response.body).toContain("esta ação não vale mais");
    }
    const long = await act(operator, site.id, "recusar", { message: "x".repeat(501) });
    expect(long.statusCode).toBe(400);
    expect(long.body).toContain("até 500 caracteres");
    expect((await siteRow(site.id))?.status).toBe("pending");

    await act(operator, site.id, "recusar");
    for (const action of ["aprovar", "recusar", "encerrar", "ler-agora", "reativar"]) {
      expect((await act(operator, site.id, action)).statusCode, action).toBe(409);
    }
    const missing = await operator.browser.post(
      "/painel/sites/00000000-0000-4000-8000-000000000000/aprovar",
      { _csrf: csrfFrom((await operator.browser.get("/painel/sites")).body) },
    );
    expect(missing.statusCode).toBe(404);
  });

  it("ler agora agenda a leitura e respeita a concessão", async () => {
    const operator = await activeAccount(ctx, "oper1", "operator");
    const site = await connectSite(ctx);
    ctx.clock.advance(30 * 60_000);
    const response = await act(operator, site.id, "ler-agora");
    expect(response.statusCode).toBe(303);
    expect((await siteRow(site.id))?.nextReadAt?.toISOString()).toBe(ctx.clock.now().toISOString());

    await ctx.database.db
      .update(siteConnections)
      .set({ leaseUntil: new Date(ctx.clock.now().getTime() + 60_000) })
      .where(eq(siteConnections.id, site.id));
    const leased = await act(operator, site.id, "ler-agora");
    expect(leased.statusCode).toBe(409);
    expect(leased.body).toContain("está sendo lido agora");
    expect(
      (await siteAudit(site.id)).filter((r) => r.action === "site.read_requested"),
    ).toHaveLength(1);
  });

  it("remover: só o admin, só de conexão encerrada, com confirmação e sem revogação pendente", async () => {
    const operator = await activeAccount(ctx, "oper1", "operator");
    const admin = await activeAccount(ctx, "admin1", "admin");
    const site = await connectSite(ctx);

    // Conexão ativa: nem o admin remove.
    expect((await admin.browser.get(`/painel/sites/${site.id}/remover`)).statusCode).toBe(409);
    expect((await act(admin, site.id, "remover")).statusCode).toBe(409);

    site.installation.metadataReply = () => ({ statusCode: 503, data: "fora" });
    await act(operator, site.id, "encerrar");
    // Revogação pendente: a chave ainda é necessária.
    const blocked = await act(admin, site.id, "remover");
    expect(blocked.statusCode).toBe(409);
    expect(blocked.body).toContain("revogação da chave ainda está pendente");

    site.installation.metadataReply = null;
    await revokeSiteKey(ctx.revocation, site.id, 1, { kind: "system" });

    // O operador não tem sites:delete.
    expect((await operator.browser.get(`/painel/sites/${site.id}/remover`)).statusCode).toBe(403);
    expect((await act(operator, site.id, "remover")).statusCode).toBe(403);
    expect(await siteRow(site.id)).toBeDefined();

    const detail = await admin.browser.get(`/painel/sites/${site.id}`);
    expect(detail.body).toContain(`href="/painel/sites/${site.id}/remover"`);
    const confirm = await admin.browser.get(`/painel/sites/${site.id}/remover`);
    expect(confirm.statusCode).toBe(200);
    expect(confirm.body).toContain("Remover o registro de");
    const removed = await admin.browser.post(`/painel/sites/${site.id}/remover`, {
      _csrf: csrfFrom(confirm.body, `/painel/sites/${site.id}/remover`),
    });
    expect(removed.statusCode).toBe(303);
    expect(removed.headers.location).toBe("/painel/sites?removido=1");
    expect(await siteRow(site.id)).toBeUndefined();
    expect((await getStatus(ctx, `Bearer ${site.connectionToken}`)).statusCode).toBe(401);

    const audit = await siteAudit(site.id);
    expect(audit.at(-1)).toMatchObject({
      action: "site.deleted",
      actorAccountId: admin.id,
      details: { host: new URL(site.origin).host, status: "ended" },
    });
  });

  it("um operador sem a permissão não executa a ação (servidor confere)", async () => {
    // O mapa de papéis é fixo: o operador tem todas as sites:* menos sites:delete.
    const operator = await activeAccount(ctx, "oper1", "operator");
    const site = await connectSite(ctx);
    await act(operator, site.id, "recusar");
    const response = await act(operator, site.id, "remover");
    expect(response.statusCode).toBe(403);
    expect((await siteAudit(site.id)).map((r) => r.action)).not.toContain("site.deleted");

    // Sem sessão: 303 para a entrada, sem efeito.
    const anonymous = await ctx.app.inject({
      method: "POST",
      url: `/painel/sites/${site.id}/aprovar`,
      headers: { origin: "https://vitrine.test" },
    });
    expect(anonymous.statusCode).toBe(303);
    expect(anonymous.headers.location).toBe("/painel/entrar");

    // POST sem CSRF: recusado.
    const noCsrf = await operator.browser.post(`/painel/sites/${site.id}/encerrar`, {});
    expect(noCsrf.statusCode).toBe(403);
  });

  it("cada rota de sites declara a permissão do ADR-008", () => {
    const routes = panelRouteTable(ctx.app);
    const access = Object.fromEntries(
      routes.map((route) => [`${route.method} ${route.url}`, routeAccess(route.config)]),
    );
    const expected: Record<string, string> = {
      "GET /painel/sites": "sites:read",
      "GET /painel/sites/:id": "sites:read",
      "POST /painel/sites/:id/aprovar": "sites:approve",
      "POST /painel/sites/:id/recusar": "sites:approve",
      "POST /painel/sites/:id/suspender": "sites:suspend",
      "POST /painel/sites/:id/reativar": "sites:suspend",
      "POST /painel/sites/:id/encerrar": "sites:end",
      "POST /painel/sites/:id/ler-agora": "sites:read_now",
      "GET /painel/sites/:id/remover": "sites:delete",
      "POST /painel/sites/:id/remover": "sites:delete",
    };
    for (const [route, permission] of Object.entries(expected)) {
      expect(access[route], route).toEqual({ kind: "permission", permission });
    }
  });
});

describe("modo CONNECTION_APPROVAL=auto", () => {
  it("a conexão nasce aprovada; o operador só suspende, recusa ou encerra", async () => {
    const auto = await sitesApp(databaseUrl, { approval: "auto" });
    try {
      const operator = await activeAccount(auto, "oper-auto", "operator");
      const site = await connectSite(auto, { approval: "auto" });
      expect((await siteRow(site.id))?.status).toBe("approved");
      const list = await operator.browser.get("/painel/sites");
      expect(list.body).toContain("Aprovação automática");
      const detail = await operator.browser.get(`/painel/sites/${site.id}`);
      expect(detail.body).not.toContain(`/painel/sites/${site.id}/aprovar`);
      expect(detail.body).toContain(`/painel/sites/${site.id}/suspender`);
      expect(detail.body).toContain(`/painel/sites/${site.id}/encerrar`);
    } finally {
      await auto.close();
    }
  });
});

describe("regras dos estados", () => {
  it("só approved exibe ofertas; pending, approved e suspended são lidos", () => {
    expect(offersVisible("approved")).toBe(true);
    for (const status of ["pending", "suspended", "rejected", "ended"] as const) {
      expect(offersVisible(status), status).toBe(false);
    }
    expect([...READABLE_STATUSES]).toEqual(["pending", "approved", "suspended"]);
    expect(TRANSITIONS.reject.from).toEqual(["pending"]);
    expect(TRANSITIONS.end.from).toEqual(["pending", "approved", "suspended"]);
    for (const message of Object.values(DEFAULT_STATUS_MESSAGES)) {
      expect(message.length).toBeLessThanOrEqual(500);
    }
  });

  it("a mensagem do operador é texto simples de até 500 caracteres", () => {
    expect(normalizeStatusMessage(undefined)).toBeNull();
    expect(normalizeStatusMessage("   ")).toBeNull();
    expect(normalizeStatusMessage(" a\r\nb ")).toBe("a\nb");
    expect(normalizeStatusMessage("<b>texto</b>")).toBe("<b>texto</b>");
    expect(normalizeStatusMessage("ç".repeat(500))).toHaveLength(500);
    expect(() => normalizeStatusMessage("x".repeat(501))).toThrow(SiteError);
    expect(() => normalizeStatusMessage("a\u0000b")).toThrow(SiteError);
  });

  it("CLI pode mudar o estado e entra na auditoria com ator cli", async () => {
    const site = await connectSite(ctx);
    const change = await changeStatus(
      ctx.database.db,
      { kind: "cli" },
      site.id,
      "approve",
      undefined,
    );
    expect(change).toMatchObject({ previous: "pending", status: "approved", revoke: false });
    expect((await siteAudit(site.id)).at(-1)).toMatchObject({ actorKind: "cli", ip: null });
  });

  it("espera das retentativas e idade do estado", () => {
    const at = new Date("2026-12-10T00:00:00Z");
    expect(nextRevocationAt(at, 0)).toEqual(at);
    expect(nextRevocationAt(at, 1).getTime() - at.getTime()).toBe(60_000);
    expect(nextRevocationAt(at, 99).getTime() - at.getTime()).toBe(12 * 3_600_000);
    const now = new Date("2026-12-13T00:30:00Z");
    expect(formatAge(new Date("2026-12-13T00:30:00Z"), now)).toBe("agora");
    expect(formatAge(new Date("2026-12-13T00:00:00Z"), now)).toBe("há 30 min");
    expect(formatAge(new Date("2026-12-12T22:30:00Z"), now)).toBe("há 2 h");
    expect(formatAge(new Date("2026-12-11T23:30:00Z"), now)).toBe("há 1 dia");
    expect(formatAge(at, now)).toBe("há 3 dias");
  });
});
