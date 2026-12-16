import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { recordAudit } from "../audit/log.js";
import type { ConnectionApproval } from "../config.js";
import {
  normalizeSiteOrigin,
  type SiteInputError,
  sameSiteOrigins,
} from "../connections/site-origin.js";
import { initialStatus, keyHint, statusAfterReconnect } from "../connections/store.js";
import type { Keyring } from "../crypto/keyring.js";
import type { Db } from "../db/client.js";
import { type ConnectionStatus, siteConnections } from "../db/schema.js";
import { normalizeStatusMessage, SiteError, type SiteRequester } from "./moderation.js";

/**
 * Cadastro dos adaptadores pelo admin (ADR-017): serviços que o operador instalou, fora do
 * processo da vitrine, e que convertem outro formato para o feed v2. Cada cadastro é uma
 * conexão `adapter` de **um** corretor, identificada pela origem do site dele, como a do
 * OAuth: por isso um corretor nunca tem as duas ao mesmo tempo. Daí em diante, a leitura, a
 * moderação, a visibilidade e a retirada são as mesmas.
 *
 * O endereço só é aceito numa origem de ADAPTER_ORIGINS: quem tem o painel não ganha, com
 * isso, acesso à rede interna do servidor.
 */

export type AdapterErrorCode =
  | SiteInputError
  | "endpoint_invalid"
  | "endpoint_not_listed"
  | "key_invalid"
  | "authorization_required"
  | "authorization_invalid"
  | "terms_unavailable"
  | "terms_required"
  | "site_exists"
  | "not_found"
  | "not_adapter";

export class AdapterError extends Error {
  constructor(readonly code: AdapterErrorCode) {
    super(`cadastro do adaptador recusado: ${code}`);
    this.name = "AdapterError";
  }
}

export interface AdapterDependencies {
  db: Db;
  keyring: Keyring;
  approval: ConnectionApproval;
  /** ADAPTER_ORIGINS. */
  origins: readonly string[];
  localMode?: boolean;
}

export interface AdapterInput {
  /** Endereço do feed v2 no adaptador. */
  endpoint: string | undefined;
  /** Chave que a vitrine manda em `Authorization`. Vazia, na alteração, mantém a guardada. */
  key: string | undefined;
  /** Como o corretor autorizou, nas palavras de quem cadastra. */
  authorization: string | undefined;
  /** Versão do termo que a caixa de confirmação trouxe. */
  terms: string | undefined;
}

const MAX_ENDPOINT = 2048;

/** Vai num cabeçalho HTTP: ASCII visível, longa o bastante para não ser adivinhada. */
const ADAPTER_KEY = /^[\x21-\x7e]{16,255}$/;

function checkEndpoint(raw: string | undefined, origins: readonly string[]): string {
  const text = (raw ?? "").trim();
  if (text === "" || text.length > MAX_ENDPOINT || !URL.canParse(text)) {
    throw new AdapterError("endpoint_invalid");
  }
  const url = new URL(text);
  if (url.username || url.password || url.hash || url.search) {
    throw new AdapterError("endpoint_invalid");
  }
  if (!origins.includes(url.origin)) throw new AdapterError("endpoint_not_listed");
  return url.href;
}

function checkKey(raw: string): string {
  if (!ADAPTER_KEY.test(raw)) throw new AdapterError("key_invalid");
  return raw;
}

function checkAuthorization(raw: string | undefined): string {
  let text: string | null;
  try {
    text = normalizeStatusMessage(raw);
  } catch (err) {
    if (err instanceof SiteError) throw new AdapterError("authorization_invalid");
    throw err;
  }
  if (text === null) throw new AdapterError("authorization_required");
  return text;
}

/** A confirmação vale para a versão em vigor, que é a que a tela mostrou. */
function checkTerms(raw: string | undefined, current: string | null): string {
  if (current === null) throw new AdapterError("terms_unavailable");
  if ((raw ?? "").trim() !== current) throw new AdapterError("terms_required");
  return current;
}

function checkInput(deps: AdapterDependencies, input: AdapterInput, currentTerms: string | null) {
  return {
    feedEndpoint: checkEndpoint(input.endpoint, deps.origins),
    authorizationNote: checkAuthorization(input.authorization),
    termsVersion: checkTerms(input.terms, currentTerms),
  };
}

const credentials = (keyring: Keyring, id: string, key: string) => ({
  keyCiphertext: keyring.encrypt(key, `site:${id}`),
  keyLast4: keyHint(key),
});

/** Cadastra um adaptador. A primeira leitura fica agendada para já. */
export async function addAdapter(
  deps: AdapterDependencies,
  requester: SiteRequester,
  input: AdapterInput & { site: string | undefined },
  currentTerms: string | null,
  now = new Date(),
): Promise<{ id: string; status: ConnectionStatus }> {
  const site = normalizeSiteOrigin(input.site, deps.localMode);
  if (typeof site === "string") throw new AdapterError(site);
  const checked = checkInput(deps, input, currentTerms);
  const key = checkKey((input.key ?? "").trim());
  const id = randomUUID();
  const status = initialStatus(deps.approval);
  return deps.db.transaction(async (tx) => {
    const [existing] = await tx
      .select({ id: siteConnections.id })
      .from(siteConnections)
      .where(inArray(siteConnections.baseUrl, sameSiteOrigins(site.origin)))
      .limit(1);
    if (existing) throw new AdapterError("site_exists");
    const inserted = await tx
      .insert(siteConnections)
      .values({
        id,
        kind: "adapter",
        baseUrl: site.origin,
        status,
        statusChangedAt: now,
        ...checked,
        ...credentials(deps.keyring, id, key),
        termsAcceptedAt: now,
        connectedAt: now,
        nextReadAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing({ target: siteConnections.baseUrl })
      .returning({ id: siteConnections.id });
    if (inserted.length === 0) throw new AdapterError("site_exists");
    await recordAudit(tx, {
      actor: requester,
      action: "site.adapter_added",
      target: { type: "site", id },
      details: {
        origin: site.origin,
        adapter: new URL(checked.feedEndpoint).origin,
        status,
        termsVersion: checked.termsVersion,
      },
      at: now,
    });
    return { id, status };
  });
}

/**
 * Troca o endereço, a chave ou a autorização. Numa conexão fechada, é o que a reabre, com a
 * regra da reconexão (ADR-008, item 4): a recusada volta sempre para análise. A confirmação
 * do termo é pedida de novo, porque o encerramento pode ter sido a pedido do corretor.
 */
export async function updateAdapter(
  deps: AdapterDependencies,
  requester: SiteRequester,
  id: string,
  input: AdapterInput,
  currentTerms: string | null,
  now = new Date(),
): Promise<{ status: ConnectionStatus }> {
  const checked = checkInput(deps, input, currentTerms);
  const typedKey = (input.key ?? "").trim();
  return deps.db.transaction(async (tx) => {
    const [site] = await tx
      .select({
        kind: siteConnections.kind,
        baseUrl: siteConnections.baseUrl,
        status: siteConnections.status,
        hasKey: sql<boolean>`${siteConnections.keyCiphertext} is not null`,
      })
      .from(siteConnections)
      .where(eq(siteConnections.id, id))
      .for("update");
    if (!site) throw new AdapterError("not_found");
    if (site.kind !== "adapter") throw new AdapterError("not_adapter");
    const keepsKey = typedKey === "" && site.hasKey;
    const newCredentials = keepsKey ? {} : credentials(deps.keyring, id, checkKey(typedKey));
    const status = statusAfterReconnect(site.status, deps.approval);
    await tx
      .update(siteConnections)
      .set({
        ...checked,
        ...newCredentials,
        // Uma leitura em andamento, com o endereço ou a chave de antes, para sem gravar.
        keyVersion: sql`${siteConnections.keyVersion} + 1`,
        termsAcceptedAt: now,
        reconnectedAt: now,
        consecutiveFailures: 0,
        nextReadAt: now,
        retryAt: null,
        photosRetryAt: null,
        photosFailures: 0,
        updatedAt: now,
        ...(status !== site.status ? { status, statusChangedAt: now, statusMessage: null } : {}),
      })
      .where(eq(siteConnections.id, id));
    await recordAudit(tx, {
      actor: requester,
      action: "site.adapter_updated",
      target: { type: "site", id },
      details: {
        origin: site.baseUrl,
        adapter: new URL(checked.feedEndpoint).origin,
        previousStatus: site.status,
        status,
        credentialReplaced: !keepsKey,
        termsVersion: checked.termsVersion,
      },
      at: now,
    });
    return { status };
  });
}
