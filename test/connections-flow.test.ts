import { eq, sql } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { RevocationError, revokeKeyAtOrigin } from "../src/connections/oauth.js";
import { MAX_OPEN_REQUESTS } from "../src/connections/requests.js";
import { sha256Hex } from "../src/crypto/keyring.js";
import { connectionRequests, siteConnections } from "../src/db/schema.js";
import { createSafeFetch } from "../src/net/safe-fetch.js";
import {
  type ConnectionTestContext,
  callback,
  connectionApp,
  PUBLIC_URL,
  postConnect,
  refreshTarget,
  sessionCookie,
  TERMS_VERSION,
  themeWithLegal,
} from "./helpers/connection-app.js";
import { resetTestDatabase } from "./helpers/db.js";
import { type AuthorizeDecision, INSTALLATION_ORIGIN } from "./helpers/mock-installation.js";

const CLIENT_ID = `${PUBLIC_URL}/oauth/client.json`;
const REDIRECT_URI = `${PUBLIC_URL}/conectar/retorno`;

let databaseUrl: string;

beforeAll(async () => {
  databaseUrl = await resetTestDatabase();
});

async function clearTables(ctx: ConnectionTestContext) {
  await ctx.database.db.delete(connectionRequests);
  await ctx.database.db.delete(siteConnections);
}

/** Corretor: envia o formulário e autoriza na instalação simulada. */
async function startAndAuthorize(
  ctx: ConnectionTestContext,
  decision: AuthorizeDecision = "allow",
) {
  const start = await postConnect(ctx.app, { site: INSTALLATION_ORIGIN, terms: TERMS_VERSION });
  expect(start.statusCode, start.body).toBe(200);
  const cookie = sessionCookie(start);
  expect(cookie).not.toBeNull();
  const back = ctx.installation.authorize(refreshTarget(start), decision);
  return { start, cookie: cookie as string, back };
}

async function connections(ctx: ConnectionTestContext) {
  return ctx.database.db.select().from(siteConnections);
}

async function openRequests(ctx: ConnectionTestContext) {
  return ctx.database.db.select().from(connectionRequests);
}

/** Nenhum segredo aparece no log nem nas respostas. */
function expectNoSecrets(ctx: ConnectionTestContext, bodies: string[], secrets: string[]) {
  const logs = ctx.logs.join("\n");
  for (const secret of secrets) {
    expect(logs).not.toContain(secret);
    for (const body of bodies) expect(body).not.toContain(secret);
  }
}

describe("conexão pelo protocolo v1 (instalação simulada)", () => {
  let ctx: ConnectionTestContext;

  beforeEach(async () => {
    ctx = await connectionApp({ databaseUrl });
    await clearTables(ctx);
  });

  afterEach(async () => {
    await ctx.close();
  });

  it("fluxo completo: conexão pending, chave cifrada e connection_token só como hash", async () => {
    const { start, cookie, back } = await startAndAuthorize(ctx);

    // Página de passagem, não 302; cookie __Host- de uso único.
    expect(start.headers["cache-control"]).toBe("no-store");
    expect(start.body).toContain("Indo para o seu site");
    const setCookie = String(start.headers["set-cookie"]);
    expect(setCookie).toMatch(/^__Host-vitrine-conexao=[\w-]{43};/);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Path=/");
    expect(setCookie).toContain("Max-Age=600");
    const authorization = new URL(refreshTarget(start));
    expect(authorization.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(authorization.searchParams.get("redirect_uri")).toBe(REDIRECT_URI);
    expect(authorization.searchParams.get("scope")).toBe("feed.read");
    expect(authorization.searchParams.get("code_challenge_method")).toBe("S256");

    const [request] = await openRequests(ctx);
    expect(request?.sessionHash).toBe(sha256Hex(cookie));
    expect(request?.codeVerifierCiphertext.startsWith("v1.k1.")).toBe(true);
    expect(request?.termsVersion).toBe(TERMS_VERSION);

    const done = await callback(ctx.app, back, cookie);
    expect(done.statusCode, done.body).toBe(200);
    expect(done.body).toContain("Site conectado");
    expect(done.body).toContain("O operador da vitrine vai analisar a conexão");
    expect(done.headers["cache-control"]).toBe("no-store");
    expect(done.headers["referrer-policy"]).toBe("no-referrer");
    expect(String(done.headers["set-cookie"])).toMatch(
      /__Host-vitrine-conexao=;.*Expires=Thu, 01 Jan 1970/,
    );

    // A troca do código levou code_verifier e um connection_token novo (256 bits).
    const token = ctx.installation.tokenRequests[0];
    const connectionToken = token?.get("connection_token") as string;
    expect(connectionToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(token?.get("client_id")).toBe(CLIENT_ID);
    expect(token?.get("redirect_uri")).toBe(REDIRECT_URI);
    const key = ctx.installation.issuedKeys[0] as string;

    const [site] = await connections(ctx);
    expect(site).toMatchObject({
      baseUrl: INSTALLATION_ORIGIN,
      status: "pending",
      keyLast4: key.slice(-4),
      keyVersion: 1,
      connectionTokenHash: sha256Hex(connectionToken),
      feedEndpoint: `${INSTALLATION_ORIGIN}/api/marketplace/v2/offers`,
      revocationEndpoint: `${INSTALLATION_ORIGIN}/oauth/revoke`,
      termsVersion: TERMS_VERSION,
      reconnectedAt: null,
    });
    expect(site?.nextReadAt).not.toBeNull();
    expect(site?.keyCiphertext?.startsWith("v1.k1.")).toBe(true);
    expect(site?.keyCiphertext).not.toContain(key);
    expect(ctx.keyring.decrypt(site?.keyCiphertext as string, `site:${site?.id}`)).toBe(key);
    expect(await openRequests(ctx)).toHaveLength(0);

    const columns = await ctx.database.sql`select * from site_connections`;
    expect(JSON.stringify(columns)).not.toContain(connectionToken);
    expect(JSON.stringify(columns)).not.toContain(key);

    expectNoSecrets(
      ctx,
      [start.body, done.body, JSON.stringify(start.headers), JSON.stringify(done.headers)],
      [
        key,
        connectionToken,
        back.searchParams.get("code") as string,
        token?.get("code_verifier") as string,
      ],
    );
    // O state só vai na URL de autorização (para a instalação), nunca para o log.
    expect(ctx.logs.join("\n")).not.toContain(authorization.searchParams.get("state") as string);
  });

  it("reconexão troca a chave e o connection_token, mantém o estado e sobe key_version", async () => {
    const first = await startAndAuthorize(ctx);
    expect((await callback(ctx.app, first.back, first.cookie)).statusCode).toBe(200);
    const [before] = await connections(ctx);
    await ctx.database.db
      .update(siteConnections)
      .set({ status: "approved" })
      .where(eq(siteConnections.id, before?.id as string));

    const second = await startAndAuthorize(ctx);
    const done = await callback(ctx.app, second.back, second.cookie);
    expect(done.statusCode).toBe(200);
    expect(done.body).toContain("Conexão renovada");
    expect(done.body).toContain("depois da primeira leitura");

    const rows = await connections(ctx);
    expect(rows).toHaveLength(1);
    const after = rows[0];
    const newKey = ctx.installation.issuedKeys[1] as string;
    const newToken = ctx.installation.tokenRequests[1]?.get("connection_token") as string;
    expect(after?.id).toBe(before?.id);
    expect(after?.status).toBe("approved");
    expect(after?.keyVersion).toBe(2);
    expect(after?.reconnectedAt).not.toBeNull();
    expect(after?.connectionTokenHash).toBe(sha256Hex(newToken));
    expect(after?.connectionTokenHash).not.toBe(before?.connectionTokenHash);
    expect(ctx.keyring.decrypt(after?.keyCiphertext as string, `site:${after?.id}`)).toBe(newKey);
    // A instalação trocou a chave da conexão (a antiga deixou de valer).
    expect(ctx.installation.currentKeys.get(PUBLIC_URL)).toBe(newKey);
  });

  it("reconectar uma conexão rejected volta para pending e ended volta ao estado inicial", async () => {
    const connect = async () => {
      const flow = await startAndAuthorize(ctx);
      expect((await callback(ctx.app, flow.back, flow.cookie)).statusCode).toBe(200);
      const [row] = await connections(ctx);
      return row;
    };
    const setStatus = (status: "rejected" | "ended") =>
      ctx.database.db.update(siteConnections).set({ status, keyCiphertext: null, keyLast4: null });

    await connect();
    await setStatus("rejected");
    expect((await connect())?.status).toBe("pending");
    await setStatus("ended");
    expect((await connect())?.status).toBe("pending");
  });

  it("state errado: recusa sem trocar o código e descarta o pedido", async () => {
    const { cookie, back } = await startAndAuthorize(ctx, { state: "state-de-outra-pessoa" });
    const done = await callback(ctx.app, back, cookie);
    expect(done.statusCode).toBe(400);
    expect(done.body).toContain("Não foi possível confirmar que este retorno é do seu pedido");
    expect(ctx.installation.tokenRequests).toHaveLength(0);
    expect(await connections(ctx)).toHaveLength(0);
    expect(await openRequests(ctx)).toHaveLength(0);
    // O pedido foi descartado: repetir o retorno não serve.
    const again = await callback(ctx.app, back, cookie);
    expect(again.body).toContain("venceu");
  });

  it.each([
    ["iss de outro site", { iss: "https://outro.test" }],
    ["iss ausente", { iss: null }],
  ])("%s: recusa com dados de conexão inválidos", async (_name, decision) => {
    const { cookie, back } = await startAndAuthorize(ctx, decision);
    const done = await callback(ctx.app, back, cookie);
    expect(done.statusCode).toBe(400);
    expect(done.body).toContain("O site respondeu com dados de conexão inválidos.");
    expect(ctx.installation.tokenRequests).toHaveLength(0);
    expect(await connections(ctx)).toHaveLength(0);
  });

  it("access_denied: mostra que o corretor recusou e não grava nada", async () => {
    const { cookie, back } = await startAndAuthorize(ctx, "deny");
    const done = await callback(ctx.app, back, cookie);
    expect(done.statusCode).toBe(400);
    expect(done.body).toContain("A conexão foi recusada no painel do seu site.");
    expect(done.body).toContain("<code>access_denied</code>");
    expect(done.body).toContain(`/conectar?site=${encodeURIComponent(INSTALLATION_ORIGIN)}`);
    expect(await connections(ctx)).toHaveLength(0);
    expect(await openRequests(ctx)).toHaveLength(0);
  });

  it("temporarily_unavailable e erros desconhecidos têm mensagem própria", async () => {
    const busy = await startAndAuthorize(ctx, { error: "temporarily_unavailable" });
    const first = await callback(ctx.app, busy.back, busy.cookie);
    expect(first.body).toContain("Espere alguns minutos e tente de novo.");
    const other = await startAndAuthorize(ctx, { error: "server_error" });
    const second = await callback(ctx.app, other.back, other.cookie);
    expect(second.body).toContain("O seu site não concluiu a autorização.");
    expect(second.body).toContain("<code>server_error</code>");
  });

  it("invalid_grant: código vencido", async () => {
    const { cookie, back } = await startAndAuthorize(ctx);
    const code = back.searchParams.get("code") as string;
    const authorization = ctx.installation.authorizations.get(code);
    if (authorization) authorization.issuedAt = 0;
    const done = await callback(ctx.app, back, cookie);
    expect(done.statusCode).toBe(400);
    expect(done.body).toContain("O código de autorização venceu ou já foi usado.");
    expect(await connections(ctx)).toHaveLength(0);
  });

  it("outro erro no /oauth/token aparece como troca recusada", async () => {
    ctx.installation.tokenReply = () => ({ statusCode: 400, data: { error: "invalid_request" } });
    const { cookie, back } = await startAndAuthorize(ctx);
    const done = await callback(ctx.app, back, cookie);
    expect(done.body).toContain("O seu site recusou a troca do código de autorização.");
    expect(done.body).toContain("<code>invalid_request</code>");
  });

  it("resposta do token fora do contrato: revoga a chave emitida e não grava", async () => {
    const issued = "chave-emitida-sem-o-escopo-certo";
    ctx.installation.tokenReply = () => ({
      statusCode: 200,
      data: { access_token: issued, token_type: "Bearer", scope: "outro.escopo" },
    });
    const { cookie, back } = await startAndAuthorize(ctx);
    const done = await callback(ctx.app, back, cookie);
    expect(done.statusCode).toBe(400);
    expect(done.body).toContain("O site respondeu com dados de conexão inválidos.");
    const revocation = ctx.installation.revocations[0];
    expect(revocation?.get("token")).toBe(issued);
    expect(revocation?.get("token_type_hint")).toBe("access_token");
    expect(revocation?.get("client_id")).toBe(CLIENT_ID);
    expect(await connections(ctx)).toHaveLength(0);
    expect(ctx.logs.join("\n")).not.toContain(issued);
  });

  it("resposta 200 que a biblioteca recusa também revoga a chave emitida", async () => {
    ctx.installation.tokenReply = () => ({
      statusCode: 200,
      data: { access_token: "chave-com-token-type-mac", token_type: "mac", scope: "feed.read" },
    });
    const { cookie, back } = await startAndAuthorize(ctx);
    const done = await callback(ctx.app, back, cookie);
    expect(done.statusCode).toBe(400);
    expect(done.body).toContain("O site respondeu com dados de conexão inválidos.");
    expect(ctx.installation.revocations[0]?.get("token")).toBe("chave-com-token-type-mac");
    expect(await connections(ctx)).toHaveLength(0);
  });

  it("sem cookie, ou com o pedido vencido, pede para começar de novo", async () => {
    const { cookie, back } = await startAndAuthorize(ctx);
    const without = await callback(ctx.app, back, null);
    expect(without.statusCode).toBe(400);
    expect(without.body).toContain("O pedido de conexão venceu");
    await ctx.database.db
      .update(connectionRequests)
      .set({ expiresAt: new Date(Date.now() - 1000) });
    const expired = await callback(ctx.app, back, cookie);
    expect(expired.body).toContain("O pedido de conexão venceu");
    expect(ctx.installation.tokenRequests).toHaveLength(0);
  });

  it("retorno com parâmetro repetido ou sem code é recusado", async () => {
    const { cookie, back } = await startAndAuthorize(ctx);
    back.searchParams.delete("code");
    const done = await callback(ctx.app, back, cookie);
    expect(done.body).toContain("O retorno do seu site veio incompleto.");
    const other = await startAndAuthorize(ctx);
    other.back.searchParams.append("code", "outro");
    const repeated = await callback(ctx.app, other.back, other.cookie);
    expect(repeated.body).toContain("O retorno do seu site veio incompleto.");
  });

  it("um pedido aberto por navegador: o anterior é descartado", async () => {
    const first = await postConnect(ctx.app, { site: INSTALLATION_ORIGIN, terms: TERMS_VERSION });
    const cookie = sessionCookie(first) as string;
    await postConnect(ctx.app, { site: INSTALLATION_ORIGIN, terms: TERMS_VERSION }, { cookie });
    expect(await openRequests(ctx)).toHaveLength(1);
  });

  it("falha do banco vai para o log só com o código, sem a consulta nem o state", async () => {
    await ctx.database.sql.unsafe(`
      create or replace function recusa_pedido() returns trigger language plpgsql as $$
      begin raise exception 'gravação recusada no teste'; end $$;
      create trigger recusa_pedido before insert on connection_requests
        for each row execute function recusa_pedido();`);
    try {
      const response = await postConnect(ctx.app, {
        site: INSTALLATION_ORIGIN,
        terms: TERMS_VERSION,
      });
      expect(response.statusCode).toBe(500);
      expect(response.headers["set-cookie"]).toBeUndefined();
      const logs = ctx.logs.join("\n");
      expect(logs).toContain("falha no banco na conexão de site (P0001)");
      expect(logs).not.toContain("params:");
      expect(logs).not.toContain("insert into");
    } finally {
      await ctx.database.sql.unsafe(`
        drop trigger recusa_pedido on connection_requests;
        drop function recusa_pedido();`);
    }
  });

  it("revokeKeyAtOrigin busca o revocation_endpoint e revoga com client_id", async () => {
    const safeFetch = createSafeFetch({ dispatcher: ctx.agent });
    await revokeKeyAtOrigin(INSTALLATION_ORIGIN, CLIENT_ID, "chave-ficticia", safeFetch);
    const revocation = ctx.installation.revocations[0];
    expect(revocation?.get("token")).toBe("chave-ficticia");
    expect(revocation?.get("client_id")).toBe(CLIENT_ID);

    ctx.installation.metadataReply = () => ({ statusCode: 503, data: "fora do ar" });
    await expect(
      revokeKeyAtOrigin(INSTALLATION_ORIGIN, CLIENT_ID, "chave-ficticia", safeFetch),
    ).rejects.toBeInstanceOf(RevocationError);
  });
});

describe("modo CONNECTION_APPROVAL=auto", () => {
  let ctx: ConnectionTestContext;

  beforeEach(async () => {
    ctx = await connectionApp({ databaseUrl, approval: "auto" });
    await clearTables(ctx);
  });

  afterEach(async () => {
    await ctx.close();
  });

  it("aprova na troca do código; rejected volta para pending e ended para approved", async () => {
    const connect = async () => {
      const flow = await startAndAuthorize(ctx);
      const done = await callback(ctx.app, flow.back, flow.cookie);
      expect(done.statusCode).toBe(200);
      return (await connections(ctx))[0]?.status;
    };
    expect(await connect()).toBe("approved");
    await ctx.database.db.update(siteConnections).set({ status: "rejected" });
    expect(await connect()).toBe("pending");
    await ctx.database.db.update(siteConnections).set({ status: "ended" });
    expect(await connect()).toBe("approved");
  });
});

describe("recusas de /conectar", () => {
  let ctx: ConnectionTestContext;

  beforeEach(async () => {
    ctx = await connectionApp({ databaseUrl });
    await clearTables(ctx);
  });

  afterEach(async () => {
    await ctx.close();
  });

  const NO_METADATA =
    "Este site não usa a Imobiliária Aberta, ou usa uma versão antiga, que ainda não conecta a marketplaces. Peça ao responsável pelo site para atualizar para a versão 0.11.0 ou mais nova.";
  const OUTDATED_FEED =
    "Este site usa uma versão da Imobiliária Aberta anterior à 0.10.0, com um formato de ofertas que a vitrine não lê. Peça ao responsável pelo site para atualizar para a versão 0.11.0 ou mais nova e conecte de novo.";
  const INCOMPATIBLE = "A versão do protocolo deste site não é compatível com a vitrine.";
  const INVALID = "O site respondeu com dados de conexão inválidos.";
  const UNREACHABLE = "Não foi possível acessar o site com segurança.";

  it.each([
    ["sem metadados (404)", () => ({ statusCode: 404, data: "não encontrado" }), NO_METADATA],
    [
      "corpo que não é JSON",
      () => ({
        statusCode: 200,
        data: "<html>site</html>",
        headers: { "content-type": "text/html" },
      }),
      NO_METADATA,
    ],
    [
      "sem o objeto imobiliaria_aberta",
      (m: Record<string, unknown>) => ({
        statusCode: 200,
        data: { ...m, imobiliaria_aberta: undefined },
      }),
      NO_METADATA,
    ],
    [
      "feed_endpoint do feed v1 (Imobiliária Aberta 0.8 e 0.9)",
      (m: Record<string, unknown>) => ({
        statusCode: 200,
        data: {
          ...m,
          imobiliaria_aberta: {
            protocol_versions: ["1"],
            feed_endpoint: `${INSTALLATION_ORIGIN}/api/marketplace/v1/offers`,
          },
        },
      }),
      OUTDATED_FEED,
    ],
    [
      'protocol_versions sem "1"',
      (m: Record<string, unknown>) => ({
        statusCode: 200,
        data: {
          ...m,
          imobiliaria_aberta: {
            protocol_versions: ["2"],
            feed_endpoint: "https://imobiliaria.test/f",
          },
        },
      }),
      INCOMPATIBLE,
    ],
    [
      "issuer diferente da origem",
      (m: Record<string, unknown>) => ({
        statusCode: 200,
        data: { ...m, issuer: "https://outro.test" },
      }),
      INVALID,
    ],
    [
      "endpoint fora da origem do issuer",
      (m: Record<string, unknown>) => ({
        statusCode: 200,
        data: { ...m, token_endpoint: "https://outro.test/oauth/token" },
      }),
      INVALID,
    ],
    [
      "redirecionamento",
      () => ({ statusCode: 302, data: "", headers: { location: "https://outro.test/" } }),
      UNREACHABLE,
    ],
    ["erro do servidor", () => ({ statusCode: 500, data: "erro" }), UNREACHABLE],
  ])("%s", async (_name, reply, message) => {
    ctx.installation.metadataReply = reply;
    const response = await postConnect(ctx.app, {
      site: INSTALLATION_ORIGIN,
      terms: TERMS_VERSION,
    });
    expect([422, 502]).toContain(response.statusCode);
    expect(response.body).toContain(message);
    expect(response.headers["set-cookie"]).toBeUndefined();
    expect(response.headers.refresh).toBeUndefined();
    expect(await openRequests(ctx)).toHaveLength(0);
    // O formulário volta preenchido para o corretor corrigir.
    expect(response.body).toContain(`value="${INSTALLATION_ORIGIN}"`);
  });

  it("rede bloqueada: IP privado na URL", async () => {
    const response = await postConnect(ctx.app, { site: "https://10.0.0.1", terms: TERMS_VERSION });
    expect(response.statusCode).toBe(502);
    expect(response.body).toContain(UNREACHABLE);
    expect(ctx.installation.metadataRequests).toBe(0);
  });

  it("rede bloqueada: nome que resolve para IP privado (DNS)", async () => {
    const dns = await connectionApp({
      databaseUrl,
      safeFetch: createSafeFetch({ resolve: async () => [{ address: "192.168.0.10", family: 4 }] }),
    });
    try {
      const response = await postConnect(dns.app, {
        site: "https://imobiliaria-interna.test",
        terms: TERMS_VERSION,
      });
      expect(response.statusCode).toBe(502);
      expect(response.body).toContain(UNREACHABLE);
    } finally {
      await dns.close();
    }
  });

  it("recusa http e endereço inválido sem buscar nada", async () => {
    const http = await postConnect(ctx.app, {
      site: "http://imobiliaria.test",
      terms: TERMS_VERSION,
    });
    expect(http.statusCode).toBe(422);
    expect(http.body).toContain("O endereço do site precisa usar https.");
    const invalid = await postConnect(ctx.app, { site: "https://", terms: TERMS_VERSION });
    expect(invalid.body).toContain("O endereço informado não é válido.");
    const empty = await postConnect(ctx.app, { site: " ", terms: TERMS_VERSION });
    expect(empty.body).toContain("Informe o endereço do seu site.");
    expect(ctx.installation.metadataRequests).toBe(0);
  });

  it("exige o aceite do termo na versão atual", async () => {
    const without = await postConnect(ctx.app, { site: INSTALLATION_ORIGIN });
    expect(without.statusCode).toBe(422);
    expect(without.body).toContain("leia e aceite o termo de adesão");
    const outdated = await postConnect(ctx.app, { site: INSTALLATION_ORIGIN, terms: "2020-01-01" });
    expect(outdated.body).toContain("O termo de adesão mudou");
    expect(ctx.installation.metadataRequests).toBe(0);
  });

  it("confere o Origin do POST", async () => {
    const fields = { site: INSTALLATION_ORIGIN, terms: TERMS_VERSION };
    expect((await postConnect(ctx.app, fields, { origin: null })).statusCode).toBe(403);
    expect((await postConnect(ctx.app, fields, { origin: "https://outro.test" })).statusCode).toBe(
      403,
    );
    expect(ctx.installation.metadataRequests).toBe(0);
  });

  it("limita os pedidos por IP", async () => {
    const fields = { site: "http://imobiliaria.test", terms: TERMS_VERSION };
    for (let i = 0; i < 10; i++) {
      expect((await postConnect(ctx.app, fields, { ip: "203.0.113.9" })).statusCode).toBe(422);
    }
    const limited = await postConnect(ctx.app, fields, { ip: "203.0.113.9" });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toBeDefined();
    expect((await postConnect(ctx.app, fields, { ip: "203.0.113.10" })).statusCode).toBe(422);
  });

  it("recusa quando há pedidos abertos demais", async () => {
    await ctx.database.db.execute(sql`
      insert into connection_requests
        (id, session_hash, state, code_verifier_ciphertext, site_origin, installation_metadata,
         terms_version, terms_accepted_at, expires_at)
      select gen_random_uuid(), md5(i::text) || md5(i::text), 's', 'v', 'https://x.test', '{}',
             '1', now(), now() + interval '5 minutes'
      from generate_series(1, ${MAX_OPEN_REQUESTS}) as i`);
    const response = await postConnect(ctx.app, {
      site: INSTALLATION_ORIGIN,
      terms: TERMS_VERSION,
    });
    expect(response.statusCode).toBe(503);
    expect(response.body).toContain("Há muitos pedidos de conexão em andamento");
    expect(ctx.installation.metadataRequests).toBe(0);
  });
});

describe("GET /conectar", () => {
  let ctx: ConnectionTestContext;

  beforeEach(async () => {
    ctx = await connectionApp({ databaseUrl });
    await clearTables(ctx);
  });

  afterEach(async () => {
    await ctx.close();
  });

  it("mostra o formulário com o termo na versão atual", async () => {
    const response = await ctx.app.inject({ method: "GET", url: "/conectar" });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('action="/conectar" method="post"');
    expect(response.body).toContain(`name="terms" type="checkbox" value="${TERMS_VERSION}"`);
    expect(response.body).toContain('href="https://vitrine.test/termo-de-adesao"');
  });

  it("com ?site= só preenche e pede confirmação, sem buscar nem gravar", async () => {
    const response = await ctx.app.inject({
      method: "GET",
      url: `/conectar?site=${encodeURIComponent(`${INSTALLATION_ORIGIN}/painel`)}`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain("Conectar o site <strong>imobiliaria.test</strong> à vitrine?");
    expect(response.body).toContain(`type="hidden" name="site" value="${INSTALLATION_ORIGIN}"`);
    expect(response.headers["set-cookie"]).toBeUndefined();
    expect(ctx.installation.metadataRequests).toBe(0);
    expect(await openRequests(ctx)).toHaveLength(0);

    const invalid = await ctx.app.inject({ method: "GET", url: "/conectar?site=http://x.test" });
    expect(invalid.body).toContain("O endereço do site precisa usar https.");
  });

  it("o erro depois da confirmação mantém a confirmação", async () => {
    const response = await postConnect(ctx.app, { site: INSTALLATION_ORIGIN, confirm: "1" });
    expect(response.body).toContain("Conectar o site <strong>imobiliaria.test</strong> à vitrine?");
    expect(response.body).toContain("leia e aceite o termo de adesão");
  });

  it("o rodapé leva a /conectar e ao termo", async () => {
    const home = await ctx.app.inject({ method: "GET", url: "/" });
    expect(home.body).toContain('href="/conectar"');
    expect(home.body).toContain('href="https://vitrine.test/termo-de-adesao"');
  });
});

describe("conexão indisponível", () => {
  it("sem política de privacidade: /conectar indisponível e documentos 404", async () => {
    const ctx = await connectionApp({
      databaseUrl,
      theme: themeWithLegal({ privacyUrl: null }),
    });
    try {
      const page = await ctx.app.inject({ method: "GET", url: "/conectar" });
      expect(page.statusCode).toBe(503);
      expect(page.body).toContain("A conexão de sites está indisponível nesta vitrine");
      expect(page.body).not.toContain('method="post"');
      const post = await postConnect(ctx.app, { site: INSTALLATION_ORIGIN, terms: TERMS_VERSION });
      expect(post.statusCode).toBe(503);
      const back = await ctx.app.inject({ method: "GET", url: "/conectar/retorno?code=x" });
      expect(back.statusCode).toBe(503);
      for (const url of ["/oauth/client.json", "/.well-known/imobiliaria-aberta"]) {
        expect((await ctx.app.inject({ method: "GET", url })).statusCode).toBe(404);
      }
      expect(ctx.logs.join("\n")).toContain("conexão de sites indisponível");
      const home = await ctx.app.inject({ method: "GET", url: "/" });
      expect(home.body).not.toContain('href="/conectar"');
    } finally {
      await ctx.close();
    }
  });
});
