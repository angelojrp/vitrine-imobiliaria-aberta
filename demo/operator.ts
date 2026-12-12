/**
 * Entrada do painel do operador sem senha, **só nesta imagem** (#108). Carregado com
 * `node --import` na frente do web.js de produção, que não conhece este atalho.
 */
import type { ServerResponse } from "node:http";
import { createSession } from "../src/auth/sessions.js";
import { loadConfig } from "../src/config.js";
import { createDatabase } from "../src/db/client.js";
import { panelCookieNames } from "../src/routes/panel/context.js";
import { intercept } from "./local-only.ts";
import { OPERATOR_ID, OPERATOR_PATH } from "./sites.ts";

const { db } = createDatabase(loadConfig().databaseUrl, { max: 1 });

async function enter(response: ServerResponse): Promise<void> {
  const token = await createSession(db, OPERATOR_ID, "active", new Date());
  const cookie = `${panelCookieNames(false).session}=${token}; Path=/; HttpOnly; SameSite=Strict`;
  // Página de passagem, e não 303: vindo de um link de outro site, o navegador não mandaria
  // o cookie Strict no redirecionamento.
  response
    .writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
      "set-cookie": cookie,
      refresh: "0; url=/painel",
    })
    .end(
      '<!doctype html><html lang="pt-BR"><title>Painel do operador</title><p><a href="/painel">Abrir o painel do operador</a></p></html>',
    );
}

intercept((request, response) => {
  if (request.method !== "GET" || request.url?.split("?")[0] !== OPERATOR_PATH) return false;
  enter(response).catch((error: unknown) => {
    console.error("falha na entrada do operador", error);
    response
      .writeHead(500, { "content-type": "text/plain; charset=utf-8" })
      .end("Erro inesperado.\n");
  });
  return true;
});
