import { readFileSync } from "node:fs";
import { asc, eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  accounts,
  adhesionTermDraft,
  adhesionTerms,
  auditLog,
  connectionRequests,
  MAX_TERMS_LENGTH,
  sessions,
  siteConnections,
} from "../src/db/schema.js";
import { findPlaceholders, renderTermsHtml } from "../src/terms/markdown.js";
import { termsModel } from "../src/terms/model.js";
import { CurrentTerms, nextVersion, normalizeTermsBody } from "../src/terms/store.js";
import { loadTheme } from "../src/theme/identity.js";
import { buildPresentation } from "../src/theme/presentation.js";
import { buildAdhesionTermsView } from "../src/views/terms.js";
import {
  callback,
  connectionApp,
  postConnect,
  refreshTarget,
  sessionCookie,
  TERMS_VERSION,
  themeWithLegal,
} from "./helpers/connection-app.js";
import { resetTestDatabase } from "./helpers/db.js";
import { type ActiveAccount, activeAccount, csrfFrom, panelApp } from "./helpers/panel-app.js";
import { connectSite, type SitesTestContext, sitesApp } from "./helpers/sites-app.js";

describe("Markdown restrito do termo", () => {
  it("escapa HTML, atributos e entidades em todos os blocos", () => {
    const evil = `<script>alert(1)</script> <img src=x onerror="alert(1)"> & '`;
    const html = renderTermsHtml(
      [`# ${evil}`, "", evil, "", `- ${evil}`, "", `1. ${evil}`, "", `> **${evil}**`].join("\n"),
    );
    expect(html).not.toMatch(/<script|<img/);
    expect(html.match(/&lt;script&gt;alert\(1\)&lt;\/script&gt;/g)).toHaveLength(5);
    expect(html).toContain("onerror=&quot;alert(1)&quot;&gt; &amp; &#39;");
    // Só as tags que o renderizador escreve, e sem nenhum atributo.
    expect(html.replace(/<\/?(h2|p|ul|ol|li|blockquote|strong)>/g, "")).not.toContain("<");
  });

  it("só https, mailto e caminho da vitrine viram link", () => {
    expect(renderTermsHtml("[a **b**](https://example.com/x?a=1&b=2)")).toBe(
      '<p><a href="https://example.com/x?a=1&amp;b=2">a <strong>b</strong></a></p>',
    );
    expect(renderTermsHtml("[a](/privacidade)")).toBe('<p><a href="/privacidade">a</a></p>');
    expect(renderTermsHtml("[a](mailto:contato@vitrine.example.com)")).toContain(
      'href="mailto:contato@vitrine.example.com"',
    );
    for (const url of [
      "javascript:alert%281%29",
      "JavaScript:alert`1`",
      "data:text/html,<script>",
      "http://example.com",
      "//example.com",
      "vbscript:x",
      "https://u:p@example.com",
    ]) {
      expect(renderTermsHtml(`[a](${url})`), url).not.toContain("<a");
    }
    // Aspas no endereço não abrem atributo.
    expect(renderTermsHtml('[a](/x"onmouseover="alert`1`)')).not.toMatch(/"onmouseover="/);
    expect(renderTermsHtml("[<b>x</b>](/y)")).toBe('<p><a href="/y">&lt;b&gt;x&lt;/b&gt;</a></p>');
  });

  it("monta títulos, parágrafos, listas e citações", () => {
    expect(renderTermsHtml("# A\n## B\n### C\n###### D")).toBe(
      "<h2>A</h2>\n<h3>B</h3>\n<h4>C</h4>\n<h4>D</h4>",
    );
    expect(renderTermsHtml("uma\nduas\n\noutra")).toBe("<p>uma duas</p>\n<p>outra</p>");
    expect(renderTermsHtml("- a\n  continua\n- b\n\n- c\n\nfim")).toBe(
      "<ul>\n<li>a continua</li>\n<li>b</li>\n<li>c</li>\n</ul>\n<p>fim</p>",
    );
    expect(renderTermsHtml("1. a\n2. b\n\ntexto\n\n3. c")).toBe(
      '<ol>\n<li>a</li>\n<li>b</li>\n</ol>\n<p>texto</p>\n<ol start="3">\n<li>c</li>\n</ol>',
    );
    expect(renderTermsHtml("> a\n> b")).toBe("<blockquote><p>a b</p></blockquote>");
    expect(renderTermsHtml("um ** solto e **negrito**")).toContain("<strong>");
    expect(renderTermsHtml("5 ** 2")).toBe("<p>5 ** 2</p>");
    expect(renderTermsHtml("")).toBe("");
  });

  it("acha os campos por preencher e ignora os links", () => {
    expect(findPlaceholders("[NOME] e [NOME], [em até 2 dias] e [política](/privacidade)")).toEqual(
      ["[NOME]", "[em até 2 dias]"],
    );
    expect(findPlaceholders("Sem campos.")).toEqual([]);
    // O que parece link, mas não sai como link, ainda é um campo.
    expect(
      findPlaceholders("[NOME](pessoa jurídica), [CNPJ](a preencher) e [SITE](http://example.com)"),
    ).toEqual(["[NOME]", "[CNPJ]", "[SITE]"]);
    // O rótulo e o campo podem quebrar de linha no meio do parágrafo.
    expect(
      findPlaceholders("a [política\nde privacidade](/privacidade) de [NOME\nDA VITRINE]"),
    ).toEqual(["[NOME DA VITRINE]"]);
  });

  it("o modelo do projeto renderiza inteiro e ainda pede preenchimento", () => {
    const model = termsModel(null);
    const html = renderTermsHtml(model);
    expect(html).toContain("<h3>1. Objeto</h3>");
    expect(html).toContain('<a href="/privacidade">política de privacidade</a>');
    expect(html).not.toContain("**");
    expect(findPlaceholders(model)).toContain("[NOME DO OPERADOR]");
    expect(termsModel("https://vitrine.example.com/p")).toContain(
      "](https://vitrine.example.com/p)",
    );
    // A imagem precisa trazer o arquivo.
    const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    expect(read("Dockerfile")).toContain("COPY docs/modelos/termo-de-adesao.md");
    expect(read(".dockerignore")).toContain("!docs/modelos/termo-de-adesao.md");
  });
});

describe("versão e texto", () => {
  it("usa a data de Brasília e desvia dos valores já usados", () => {
    // 01:00 UTC ainda é o dia anterior em Brasília.
    const now = new Date("2026-12-14T01:00:00Z");
    expect(nextVersion(now, new Set())).toBe("2026-12-13");
    expect(nextVersion(now, new Set(["2026-12-13"]))).toBe("2026-12-13.2");
    expect(nextVersion(now, new Set(["2026-12-13", "2026-12-13.2"]))).toBe("2026-12-13.3");
  });

  it("normaliza as quebras de linha e tira os caracteres de controle", () => {
    expect(normalizeTermsBody("  a\r\nb\rc\u0000\u0007\td  ")).toBe("a\nb\nc\td");
  });
});

describe("modelo de visão do termo", () => {
  it("traz só os campos do catálogo do blueprint de tema", () => {
    const blueprint = parseYaml(
      readFileSync(
        new URL("../architecture/blueprint/blueprint-tema.yaml", import.meta.url),
        "utf8",
      ),
    ) as { view_models: { terms: { fields: string } } };
    const view = buildAdhesionTermsView(
      {
        currentPath: "/termo-de-adesao",
        searchTextEnabled: true,
        site: buildPresentation(loadTheme(null)).site,
      },
      { id: 1, version: "v", body: "x", publishedAt: new Date("2026-12-14T01:00:00Z") },
    );
    expect(Object.keys(view.terms)).toEqual(blueprint.view_models.terms.fields.split(", "));
    expect(view.terms.publishedAtLabel).toBe("13/12/2026");
  });
});

const EDIT = "/painel/termo";
const REVIEW = "/painel/termo/publicar";
const TEXT = "## Objeto\n\nO corretor autoriza a **Vitrine Fictícia** a ler o feed.";

let databaseUrl: string;
let ctx: SitesTestContext;
let admin: ActiveAccount;

function baseFrom(html: string): string {
  const match = /name="base" value="([^"]+)"/.exec(html);
  if (!match?.[1]) throw new Error("página sem base");
  return match[1];
}

async function save(account: ActiveAccount, body: string, next = "edit") {
  const page = await account.browser.get(EDIT);
  return account.browser.post(EDIT, {
    _csrf: csrfFrom(page.body, EDIT),
    base: baseFrom(page.body),
    body,
    next,
  });
}

async function publish(account: ActiveAccount, body: string) {
  expect((await save(account, body, "review")).headers.location).toBe(REVIEW);
  const review = await account.browser.get(REVIEW);
  return account.browser.post(REVIEW, {
    _csrf: csrfFrom(review.body, REVIEW),
    base: baseFrom(review.body),
    reviewed: "1",
  });
}

beforeAll(async () => {
  databaseUrl = await resetTestDatabase();
});

describe("termo de adesão no painel", () => {
  beforeEach(async () => {
    ctx = await sitesApp(databaseUrl);
    const db = ctx.database.db;
    for (const table of [
      auditLog,
      adhesionTermDraft,
      adhesionTerms,
      connectionRequests,
      siteConnections,
      sessions,
      accounts,
    ]) {
      await db.delete(table);
    }
    admin = await activeAccount(ctx, "ana.admin", "admin");
  });

  afterEach(async () => {
    await ctx.close();
  });

  it("primeiro uso: parte do modelo, avisa da revisão e não publica com campos por preencher", async () => {
    const page = await admin.browser.get(EDIT);
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain("só um modelo e precisa ser revisado");
    expect(page.body).toContain("# Termo de adesão de corretor ou imobiliária a [NOME DA VITRINE]");
    expect(page.body).toContain("publicada pelo tema");
    expect(page.body).not.toMatch(/<script|\sstyle=/);
    // Abrir a tela não grava nada.
    expect(await ctx.database.db.select().from(adhesionTermDraft)).toEqual([]);

    // O modelo inteiro cabe no limite do formulário.
    expect((await save(admin, termsModel(null), "review")).statusCode).toBe(303);
    const review = await admin.browser.get(REVIEW);
    expect(review.body).toContain("ainda não pode ser publicado");
    expect(review.body).toContain("<li>[NOME DO OPERADOR]</li>");
    expect(review.body).not.toContain('name="reviewed"');

    const edit = await admin.browser.get(EDIT);
    const forced = await admin.browser.post(REVIEW, {
      _csrf: csrfFrom(edit.body, EDIT),
      base: baseFrom(edit.body),
      reviewed: "1",
    });
    expect(forced.statusCode).toBe(409);
    expect(await ctx.database.db.select().from(adhesionTerms)).toEqual([]);
  });

  it("publica, e /conectar passa a pedir o aceite da versão nova na hora", async () => {
    const before = await ctx.app.inject("/conectar");
    expect(before.body).toContain(`value="${TERMS_VERSION}"`);

    // O rascunho salvo não muda o termo em vigor.
    expect((await save(admin, TEXT)).headers.location).toBe(`${EDIT}?feito=salvo`);
    expect((await ctx.app.inject("/conectar")).body).toContain(`value="${TERMS_VERSION}"`);
    expect((await ctx.app.inject("/termo-de-adesao")).statusCode).toBe(404);

    const done = await publish(admin, TEXT);
    expect(done.statusCode).toBe(303);
    expect(done.headers.location).toBe(`${EDIT}?feito=publicado`);

    // A data é a da versão do tema (2026-12-10): a do painel não a repete.
    const form = await ctx.app.inject("/conectar");
    expect(form.body).toContain('value="2026-12-10.2"');
    expect(form.body).toContain('href="/termo-de-adesao"');

    const page = await ctx.app.inject("/termo-de-adesao");
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain("Versão 2026-12-10.2, publicada em");
    expect(page.body).toContain("<h3>Objeto</h3>");
    expect(page.body).toContain("<strong>Vitrine Fictícia</strong>");

    // Quem aceitou a versão antiga num formulário aberto antes lê e aceita de novo.
    const origin = "https://imobiliaria-antiga.test";
    ctx.installation(origin);
    const stale = await postConnect(ctx.app, { site: origin, terms: TERMS_VERSION });
    expect(stale.statusCode).toBe(422);
    expect(stale.body).toContain("O termo de adesão mudou");
    expect(stale.body).toContain('value="2026-12-10.2"');

    // O fluxo inteiro grava a versão publicada.
    const start = await postConnect(ctx.app, { site: origin, terms: "2026-12-10.2" });
    expect(start.statusCode).toBe(200);
    const back = ctx.installation(origin).authorize(refreshTarget(start));
    const result = await callback(ctx.app, back, sessionCookie(start));
    expect(result.statusCode).toBe(200);
    const [site] = await ctx.database.db.select().from(siteConnections);
    expect(site?.termsVersion).toBe("2026-12-10.2");
  });

  it("cada conexão mantém a versão aceita, e o histórico traz o texto e a contagem", async () => {
    await publish(admin, TEXT);
    const first = await connectSite(ctx);
    await ctx.database.db
      .update(siteConnections)
      .set({ termsVersion: "2026-12-10.2" })
      .where(eq(siteConnections.id, first.id));
    // Uma conexão de quando o termo vinha do tema.
    const old = await connectSite(ctx);
    ctx.clock.advance(60_000);
    await publish(admin, `${TEXT}\n\nCláusula nova.`);

    const page = await admin.browser.get(`${EDIT}?feito=publicado`);
    expect(page.body).toContain("Termo publicado.");
    const rows = [...page.body.matchAll(/<tr>\s*<td>([\s\S]*?)<\/tr>/g)].map((m) =>
      (m[1] ?? "")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim(),
    );
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatch(/^2026-12-10\.3 Em vigor .* ana\.admin 0$/);
    expect(rows[1]).toMatch(/^2026-12-10\.2 .* ana\.admin 1$/);
    expect(rows[2]).toMatch(/^2026-12-10 Pelo tema .* — 1$/);

    // O operador modera os sites: lê o que cada um aceitou, sem chegar à edição.
    const operator = await activeAccount(ctx, "oto.operador", "operator");
    const detail = await operator.browser.get(`/painel/sites/${first.id}`);
    expect(detail.body).toContain('<a href="/painel/termo/versoes/2026-12-10.2">2026-12-10.2</a>');
    const version = await operator.browser.get("/painel/termo/versoes/2026-12-10.2");
    expect(version.statusCode).toBe(200);
    expect(version.body).toContain("<strong>Vitrine Fictícia</strong>");
    expect(version.body).not.toContain("Cláusula nova");
    expect(version.body).not.toContain(`href="${EDIT}"`);
    const themed = await operator.browser.get(`/painel/sites/${old.id}`);
    expect(themed.body).toContain("o texto não fica guardado no painel");
    expect((await admin.browser.get("/painel/termo/versoes/nenhuma")).statusCode).toBe(404);
  });

  it("um operator não edita nem publica", async () => {
    const operator = await activeAccount(ctx, "oto.operador", "operator");
    const home = await operator.browser.get("/painel");
    expect(home.body).not.toContain(EDIT);
    expect((await operator.browser.get(EDIT)).statusCode).toBe(403);
    expect((await operator.browser.get(REVIEW)).statusCode).toBe(403);
    const _csrf = csrfFrom(home.body);
    const saved = await operator.browser.post(EDIT, { _csrf, base: "model", body: TEXT });
    expect(saved.statusCode).toBe(403);
    await save(admin, TEXT);
    const review = await admin.browser.get(REVIEW);
    const published = await operator.browser.post(REVIEW, {
      _csrf,
      base: baseFrom(review.body),
      reviewed: "1",
    });
    expect(published.statusCode).toBe(403);
    expect(await ctx.database.db.select().from(adhesionTerms)).toEqual([]);
    // Sem o token de CSRF, nem o admin.
    const forged = await admin.browser.post(EDIT, { base: "model", body: TEXT });
    expect(forged.statusCode).toBe(403);
  });

  it("o texto perigoso sai escapado na prévia, na versão e na página pública", async () => {
    const evil = `${TEXT}\n\n<script>alert("x")</script> [clique](javascript:alert) </textarea><b>`;
    await save(admin, evil, "review");
    const edit = await admin.browser.get(EDIT);
    expect(edit.body).toContain("&lt;/textarea&gt;&lt;b&gt;</textarea>");
    const review = await admin.browser.get(REVIEW);
    // O link perigoso não vira link: conta como campo entre colchetes e impede a publicação.
    expect(review.body).toContain("[clique]");
    expect(review.body).not.toContain('name="reviewed"');
    await publish(admin, evil.replace("[clique]", "clique"));
    const version = await admin.browser.get("/painel/termo/versoes/2026-12-10.2");
    const page = await ctx.app.inject("/termo-de-adesao");
    for (const html of [review.body, version.body, page.body]) {
      expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
      expect(html).not.toMatch(/<script|href="javascript:/);
    }
  });

  it("audita o rascunho e a publicação, sem o texto", async () => {
    await save(admin, TEXT);
    // Salvar sem mudar nada não gera registro.
    await save(admin, TEXT);
    await publish(admin, TEXT);
    const rows = await ctx.database.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.targetType, "terms"))
      .orderBy(asc(auditLog.id));
    expect(rows.map((row) => [row.action, row.targetId, row.details])).toEqual([
      ["terms.draft_saved", "draft", { characters: TEXT.length }],
      [
        "terms.published",
        "2026-12-10.2",
        { version: "2026-12-10.2", previousVersion: TERMS_VERSION },
      ],
    ]);
    expect(rows.every((row) => row.actorAccountId === admin.id && row.ip !== null)).toBe(true);
    const audit = await admin.browser.get("/painel/auditoria");
    expect(audit.body).toContain("Termo de adesão publicado");
  });

  it("dois admins: quem salva ou publica sobre um texto que mudou recebe 409", async () => {
    const other = await activeAccount(ctx, "bia.admin", "admin");
    const stale = await other.browser.get(EDIT);
    await save(admin, TEXT);
    const conflict = await other.browser.post(EDIT, {
      _csrf: csrfFrom(stale.body, EDIT),
      base: baseFrom(stale.body),
      body: "Texto da Bia",
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.body).toContain("Outra pessoa mudou o termo");
    expect(conflict.body).toContain(">Texto da Bia</textarea>");
    expect((await ctx.database.db.select().from(adhesionTermDraft))[0]?.body).toBe(TEXT);

    // Publicar vale só para o rascunho que foi revisado.
    const review = await admin.browser.get(REVIEW);
    await save(other, "Outro texto");
    const fields = {
      _csrf: csrfFrom(review.body, REVIEW),
      base: baseFrom(review.body),
      reviewed: "1",
    };
    const published = await admin.browser.post(REVIEW, fields);
    expect(published.statusCode).toBe(409);
    expect(published.body).toContain("<p>Outro texto</p>");
    expect(await ctx.database.db.select().from(adhesionTerms)).toEqual([]);

    // Dois envios da mesma revisão publicam uma vez só.
    const again = await admin.browser.get(REVIEW);
    const twice = { ...fields, base: baseFrom(again.body) };
    const results = await Promise.all([
      admin.browser.post(REVIEW, twice),
      admin.browser.post(REVIEW, twice),
    ]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([303, 409]);
    expect(await ctx.database.db.select().from(adhesionTerms)).toHaveLength(1);
  });

  it("um texto recusado não leva ao rascunho de outra pessoa sem aviso", async () => {
    const other = await activeAccount(ctx, "bia.admin", "admin");
    const stale = await other.browser.get(EDIT);
    await save(admin, TEXT);
    for (const body of ["   ", "á".repeat(MAX_TERMS_LENGTH + 1)]) {
      const refused = await other.browser.post(EDIT, {
        _csrf: csrfFrom(stale.body, EDIT),
        base: baseFrom(stale.body),
        body,
      });
      expect(refused.statusCode).toBe(400);
      expect(baseFrom(refused.body)).toBe(baseFrom(stale.body));
      const retry = await other.browser.post(EDIT, {
        _csrf: csrfFrom(refused.body, EDIT),
        base: baseFrom(refused.body),
        body: "Texto da Bia",
      });
      expect(retry.statusCode).toBe(409);
      expect(retry.body).toContain("Outra pessoa mudou o termo");
    }
    expect((await ctx.database.db.select().from(adhesionTermDraft))[0]?.body).toBe(TEXT);
  });

  it("recusa texto vazio, longo demais, sem confirmação ou igual ao publicado", async () => {
    expect((await save(admin, "  \r\n ")).statusCode).toBe(400);
    const long = await save(admin, "á".repeat(MAX_TERMS_LENGTH + 1));
    expect(long.statusCode).toBe(400);
    expect(long.body).toContain("até 50.000 caracteres");
    expect((await save(admin, "€".repeat(MAX_TERMS_LENGTH))).statusCode).toBe(303);

    await save(admin, TEXT);
    const review = await admin.browser.get(REVIEW);
    const unconfirmed = await admin.browser.post(REVIEW, {
      _csrf: csrfFrom(review.body, REVIEW),
      base: baseFrom(review.body),
    });
    expect(unconfirmed.statusCode).toBe(400);
    expect(unconfirmed.body).toContain("Confirme que o texto foi revisado.");

    expect((await publish(admin, TEXT)).statusCode).toBe(303);
    // Sem rascunho, a revisão volta para a edição, que parte da versão em vigor.
    expect((await admin.browser.get(REVIEW)).headers.location).toBe(EDIT);
    const edit = await admin.browser.get(EDIT);
    expect(edit.body).toContain("é o da versão em vigor");
    await save(admin, TEXT);
    const same = await admin.browser.get(REVIEW);
    expect(same.body).toContain("igual ao termo publicado");
    expect(same.body).not.toContain('name="reviewed"');
  });

  it("read() traz sempre o que está no banco, mesmo depois de uma restauração", async () => {
    const terms = new CurrentTerms(ctx.database.db);
    expect(await terms.read()).toBeNull();
    await publish(admin, TEXT);
    expect((await terms.read())?.version).toBe("2026-12-10.2");
    await ctx.database.db.delete(adhesionTerms);
    expect(await terms.read()).toBeNull();
    expect(terms.latest).toBeNull();
    expect(await new CurrentTerms(null).read()).toBeNull();
  });
});

describe("termo do painel sem termo no tema", () => {
  it("a publicação abre o /conectar, e reiniciar o web mantém o termo no rodapé", async () => {
    const theme = () => themeWithLegal({ adhesionTermsUrl: null, adhesionTermsVersion: null });
    const before = await connectionApp({ databaseUrl, theme: theme() });
    const panel = await panelApp(databaseUrl);
    try {
      const db = before.database.db;
      for (const table of [auditLog, adhesionTermDraft, adhesionTerms, sessions, accounts]) {
        await db.delete(table);
      }
      const account = await activeAccount(panel, "ana.admin", "admin");
      expect((await before.app.inject("/conectar")).statusCode).toBe(503);
      expect((await before.app.inject("/oauth/client.json")).statusCode).toBe(404);

      // Este painel não tem a política no tema: a tela avisa.
      const page = await account.browser.get(EDIT);
      expect(page.body).toContain("Falta a política de privacidade");
      expect(page.body).toContain("Nenhum termo publicado");
      expect((await publish(account, TEXT)).statusCode).toBe(303);

      // Outro processo web, sem reiniciar.
      const form = await before.app.inject("/conectar");
      expect(form.statusCode).toBe(200);
      expect(form.body).toContain('value="2026-12-10"');
      expect((await before.app.inject("/oauth/client.json")).statusCode).toBe(200);

      const restarted = await connectionApp({ databaseUrl, theme: theme() });
      try {
        const home = await restarted.app.inject("/");
        expect(home.body).toContain('<a href="/termo-de-adesao">Termo de adesão</a>');
        expect(home.body).toContain('href="/conectar"');
      } finally {
        await restarted.close();
      }
    } finally {
      await panel.close();
      await before.close();
    }
  });
});
