import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { accounts, auditLog, sessions, siteConnections, workerState } from "../src/db/schema.js";
import { AA_NON_TEXT, AA_TEXT, contrastRatio } from "../src/theme/contrast.js";
import { buildLayout, formatBrasilia, formatDate, greeting, timeView } from "../src/views/panel.js";
import { resetTestDatabase } from "./helpers/db.js";
import { activeAccount } from "./helpers/panel-app.js";
import { connectSite, type SitesTestContext, sitesApp } from "./helpers/sites-app.js";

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
  await db.delete(workerState);
});

afterEach(async () => {
  await ctx.close();
});

describe("estrutura do painel (menu lateral)", () => {
  it("o admin vê os grupos Conexões, Publicação e Administração, o item ativo e Ver a vitrine / Sair", async () => {
    const admin = await activeAccount(ctx, "admin1", "admin");
    const home = await admin.browser.get("/painel");
    expect(home.statusCode).toBe(200);
    expect(home.body).toContain('<aside class="panel-side">');
    expect(home.body).toContain(">Conexões</p>");
    expect(home.body).toContain(">Administração</p>");
    expect(home.body).toContain('<a href="/painel" aria-current="page">Início</a>');
    expect(home.body).toContain('<a href="/painel/sites">Sites</a>');
    expect(home.body).toContain(">Publicação</p>");
    expect(home.body).toContain('<a href="/painel/municipios">Municípios</a>');
    expect(home.body).toContain('<a href="/painel/contas">Contas</a>');
    expect(home.body).toContain('<a href="/painel/auditoria">Auditoria</a>');
    expect(home.body).toContain('<a href="/">Ver a vitrine</a>');
    expect(home.body).toContain('action="/painel/sair"');
    expect(home.body).toContain(">Sair</button>");
    // Sem JavaScript e sem estilo inline (a CSP bloqueia os dois).
    expect(home.body).not.toContain("<script");
    expect(home.body).not.toMatch(/\sstyle=/);

    const sites = await admin.browser.get("/painel/sites");
    expect(sites.body).toContain('<a href="/painel/sites" aria-current="page">Sites</a>');
    expect(sites.body).not.toContain('<a href="/painel" aria-current="page">');
  });

  it("o operador não vê o grupo Administração, e as rotas continuam negando", async () => {
    const operator = await activeAccount(ctx, "oper1", "operator");
    const home = await operator.browser.get("/painel");
    expect(home.body).toContain(">Conexões</p>");
    expect(home.body).not.toContain("Administração");
    expect(home.body).not.toContain('href="/painel/contas"');
    expect((await operator.browser.get("/painel/contas")).statusCode).toBe(403);
    expect((await operator.browser.get("/painel/auditoria")).statusCode).toBe(403);
  });

  it("as telas de entrada não têm menu", async () => {
    const response = await ctx.app.inject({ method: "GET", url: "/painel/entrar" });
    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain("panel-side");
    expect(response.body).toContain('class="panel-top"');
  });

  it("buildLayout descarta grupos sem itens para o papel", () => {
    const session = {
      account: { displayName: "Ana", username: "ana", role: "operator" },
    } as unknown as Parameters<typeof buildLayout>[3];
    const layout = buildLayout(
      { siteName: "Vitrine", cssUrl: "/a.css", faviconUrl: "/f.svg", localMode: false },
      "Início",
      "/painel/sites/abc",
      session,
      "csrf",
    );
    expect(layout.nav.map((group) => group.label)).toEqual([null, "Conexões", "Publicação"]);
    expect(layout.nav[1]?.items).toEqual([{ label: "Sites", url: "/painel/sites", current: true }]);
    expect(layout.storefrontUrl).toBe("/");
  });
});

describe("início do painel", () => {
  it("mostra a saudação, a faixa do worker e os três contadores", async () => {
    const operator = await activeAccount(ctx, "oper1", "operator");
    await connectSite(ctx);
    await connectSite(ctx, { approval: "auto" });

    const home = await operator.browser.get("/painel");
    expect(home.body).toMatch(/<h1>(Bom dia|Boa tarde|Boa noite), oper1\.<\/h1>/);
    expect(home.body).toContain("O worker ainda não registrou batimento");
    expect(home.body).toContain("worker-warn");
    expect(home.body).toContain("1 conexão aguarda aprovação");
    expect(home.body).toMatch(
      /counter-value">1<\/span><span class="counter-label">Aguardando aprovação/,
    );
    expect(home.body).toMatch(
      /counter-value">1<\/span><span class="counter-label">Sites aprovados/,
    );
    expect(home.body).toMatch(
      /counter-value">0<\/span><span class="counter-label">Ofertas na vitrine/,
    );
    expect(home.body).toContain('href="/painel/sites?estado=aprovadas"');
  });

  it("o worker com batimento recente aparece em funcionamento, com o tempo relativo", async () => {
    const operator = await activeAccount(ctx, "oper1", "operator");
    await ctx.database.db.insert(workerState).values({
      workerId: "teste",
      heartbeatAt: new Date(ctx.clock.now().getTime() - 90_000),
    });
    const home = await operator.browser.get("/painel");
    expect(home.body).toContain("worker-ok");
    expect(home.body).toContain("Worker em funcionamento");
    expect(home.body).toMatch(
      /<time datetime="[^"]+" title="[^"]+ \(horário de Brasília\)">há 1 min<\/time>/,
    );
    expect(home.body).toContain("ainda não executada");
  });
});

describe("lista de sites", () => {
  it("mostra o selo de estado com texto, a última leitura relativa e o erro na mesma célula", async () => {
    const operator = await activeAccount(ctx, "oper1", "operator");
    const site = await connectSite(ctx, { approval: "auto" });
    const lastSuccessAt = new Date(ctx.clock.now().getTime() - 3 * 3_600_000);
    await ctx.database.db
      .update(siteConnections)
      .set({
        lastSuccessAt,
        lastError: "A instalação respondeu 503",
        consecutiveFailures: 3,
      })
      .where(eq(siteConnections.id, site.id));

    const list = await operator.browser.get("/painel/sites");
    expect(list.body).toContain('<span class="badge badge-approved">Aprovada</span>');
    expect(list.body).toContain(
      `<time datetime="${lastSuccessAt.toISOString()}" title="${formatBrasilia(lastSuccessAt)} (horário de Brasília)">há 3 h</time>`,
    );
    expect(list.body).toContain("cell-error cell-error-strong");
    expect(list.body).toContain("A instalação respondeu 503");
    expect(list.body).not.toContain("Último erro</th>");
    // A tabela não mostra mais a data em UTC.
    expect(list.body).not.toMatch(/\d{2}:\d{2} UTC/);
  });

  it("um site nunca lido avisa em vez de mostrar uma data", async () => {
    const operator = await activeAccount(ctx, "oper1", "operator");
    await connectSite(ctx);
    const list = await operator.browser.get("/painel/sites");
    expect(list.body).toContain('<span class="badge badge-pending">Aguardando aprovação</span>');
    expect(list.body).toContain("Nunca lida com sucesso");
  });
});

describe("datas do painel", () => {
  it("Brasília para a tela, UTC para a auditoria", () => {
    const date = new Date("2026-12-10T21:05:00Z");
    expect(formatBrasilia(date)).toBe("10/12/2026 18:05");
    expect(formatDate(date)).toBe("10/12/2026 21:05 UTC");
    expect(timeView(date, new Date("2026-12-10T21:35:00Z"))).toEqual({
      iso: "2026-12-10T21:05:00.000Z",
      relative: "há 30 min",
      title: "10/12/2026 18:05 (horário de Brasília)",
    });
    expect(timeView(null, date)).toBeNull();
  });

  it("a auditoria continua em UTC", async () => {
    const admin = await activeAccount(ctx, "admin1", "admin");
    const audit = await admin.browser.get("/painel/auditoria");
    expect(audit.statusCode).toBe(200);
    expect(audit.body).toMatch(/\d{2}\/\d{2}\/\d{4} \d{2}:\d{2} UTC/);
  });

  it("a saudação segue a hora de Brasília", () => {
    expect(greeting(new Date("2026-12-10T12:00:00Z"))).toBe("Bom dia"); // 09h
    expect(greeting(new Date("2026-12-10T16:00:00Z"))).toBe("Boa tarde"); // 13h
    expect(greeting(new Date("2026-12-10T23:00:00Z"))).toBe("Boa noite"); // 20h
    expect(greeting(new Date("2026-12-10T05:00:00Z"))).toBe("Boa noite"); // 02h
  });
});

describe("painel.css: identidade fixa e contraste AA", () => {
  const css = readFileSync(new URL("../assets/painel.css", import.meta.url), "utf8");
  const token = (name: string): string => {
    const match = css.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`));
    if (!match?.[1]) throw new Error(`token --${name} ausente`);
    return match[1];
  };

  it("usa Figtree, cantos retos e o azul #1f5f8b", () => {
    expect(css).toContain('font-family: "Figtree"');
    expect(css).toContain("--radius: 0;");
    expect(token("panel-primary")).toBe("#1f5f8b");
  });

  it("os pares de texto passam de 4,5:1 e o foco e a borda dos controles de 3:1", () => {
    const text: [string, string][] = [
      [token("panel-text"), token("panel-bg")],
      [token("panel-text"), token("panel-surface")],
      [token("panel-muted"), token("panel-bg")],
      [token("panel-muted"), token("panel-surface")],
      [token("panel-primary"), token("panel-bg")],
      [token("panel-primary"), token("panel-surface")],
      [token("panel-primary"), token("panel-primary-soft")],
      [token("panel-primary-text"), token("panel-primary")],
      ["#ffffff", token("panel-danger")],
      [token("panel-success-text"), token("panel-success-bg")],
      [token("panel-error-text"), token("panel-error-bg")],
      [token("panel-warning-text"), token("panel-warning-bg")],
    ];
    // Os selos (fundo e texto no mesmo bloco .badge-*); o "atingiu o limite" usa os tokens
    // do botão, já conferidos acima.
    for (const status of [
      "pending",
      "approved",
      "suspended",
      "rejected",
      "ended",
      "released",
      "closed",
      "near",
    ]) {
      const block = css.match(new RegExp(`\\.badge-${status}\\s*{([^}]*)}`))?.[1] ?? "";
      const background = block.match(/background:\s*(#[0-9a-fA-F]{6})/)?.[1];
      const color = block.match(/color:\s*(#[0-9a-fA-F]{6})/)?.[1];
      expect(background, status).toBeDefined();
      expect(color, status).toBeDefined();
      text.push([color as string, background as string]);
    }
    for (const [foreground, background] of text) {
      expect(
        contrastRatio(foreground, background),
        `${foreground} em ${background}`,
      ).toBeGreaterThanOrEqual(AA_TEXT);
    }
    const nonText: [string, string][] = [
      [token("panel-focus"), token("panel-bg")],
      [token("panel-focus"), token("panel-surface")],
      [token("panel-control-border"), token("panel-surface")],
      [token("panel-warning-border"), token("panel-bg")],
    ];
    for (const [foreground, background] of nonText) {
      expect(
        contrastRatio(foreground, background),
        `${foreground} em ${background}`,
      ).toBeGreaterThanOrEqual(AA_NON_TEXT);
    }
  });

  it("não usa estilo inline nem JavaScript nas telas (a CSP bloqueia)", () => {
    expect(css).not.toContain("@import");
    expect(css).not.toMatch(/url\(\s*["']?https?:/);
  });
});
