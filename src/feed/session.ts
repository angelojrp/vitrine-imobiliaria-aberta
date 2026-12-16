import { setTimeout as delay } from "node:timers/promises";
import type { Logger } from "pino";
import type { FeedLimits } from "../config.js";
import { CryptoError, type Keyring } from "../crypto/keyring.js";
import type { Db } from "../db/client.js";
import type { ConnectionKind, ReadKind } from "../db/schema.js";
import { type SafeFetch, SafeFetchError } from "../net/safe-fetch.js";
import { parseRetryAfter } from "../queue/schedule.js";
import { type Lease, type LeaseLoss, leaseDeadline, renewLease } from "../sites/lease.js";
import type { PendingNotice } from "../sites/notices.js";
import { FEED_ERROR_MESSAGES, parseFeedRequestError } from "./contract.js";
import { PassTally } from "./tally.js";

/**
 * Sessão de leitura de um site (ADR-009, itens 6 e 7): do pedido reivindicado até a
 * concessão ser liberada. **Todo** pedido ao feed passa por `SiteSession.get`, numa passada
 * (read.ts) ou numa busca por ids (notices.ts), então o espaçamento, a renovação da
 * concessão, o `401`, o `429` e o encerramento do worker valem igual para os dois.
 *
 * A chave só é decifrada aqui, vai só no cabeçalho Authorization e nunca entra em log, erro
 * ou banco em claro; o cursor também não vai para o log.
 */

/** Intervalo entre o início de um pedido e o do seguinte: até 50 por minuto, dos 60 da chave. */
export const REQUEST_SPACING_MS = 1200;

/** Teto de páginas e de duração de uma passada, contra um feed que não termina. */
export const MAX_PASS_PAGES = 100;
export const MAX_PASS_MS = 10 * 60_000;

export interface FeedReadDependencies {
  db: Db;
  keyring: Keyring;
  safeFetch: SafeFetch;
  /** Cliente dos adaptadores (ADAPTER_ORIGINS, ADR-017); sem ele, nenhum adaptador é lido. */
  adapterFetch?: SafeFetch;
  limits: FeedLimits;
  /** Intervalo entre leituras completas de cada site (FEED_READ_INTERVAL). */
  readIntervalMs: number;
  /** Fotos copiadas por oferta (PHOTOS_MAX_PER_OFFER, ADR-011). */
  maxPhotosPerOffer: number;
  /** Modo local (FEED_ALLOW_PRIVATE): aceita sites locais por `http:` (ADR-010). */
  localMode?: boolean;
  log: Pick<Logger, "info" | "warn">;
  now?: () => Date;
  /** Abortado no encerramento do worker: a leitura para antes do pedido seguinte. */
  signal?: AbortSignal;
  /** Espera entre dois pedidos, interrompida pelo `signal`. Os testes trocam o relógio. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

async function sleepUntilAborted(ms: number, signal?: AbortSignal): Promise<void> {
  try {
    await delay(ms, undefined, signal ? { signal } : {});
  } catch (err) {
    if (!signal?.aborted) throw err;
  }
}

export type ReadFailureCode =
  | "not_found"
  | "invalid_state"
  | "leased"
  | "no_key"
  | "undecryptable"
  | "unauthorized"
  | "http_status"
  | "invalid_json"
  | "invalid_envelope"
  | "unsupported_version"
  | "invalid_cursor"
  | "invalid_request"
  | "repeated_cursor"
  | "too_many_pages"
  | "pass_timeout"
  | SafeFetchError["code"];

/** Falhas que não encerram a conexão (todas menos o 401). */
export type OtherFailureCode = Exclude<ReadFailureCode, "unauthorized">;

/** Texto do erro gravado em last_error: sem URL, cabeçalhos, chave, cursor nem corpo. */
const FAILURE_MESSAGES: Record<Exclude<ReadFailureCode, "http_status">, string> = {
  not_found: "site não encontrado",
  invalid_state: "a conexão não está ativa (recusada ou encerrada)",
  leased: "o site já está sendo lido",
  no_key: "a conexão não tem chave do feed",
  undecryptable: "a chave do feed não decifra com as chaves mestras de FEED_KEYS",
  unauthorized: "o feed recusou a chave (HTTP 401): a conexão foi encerrada",
  ...FEED_ERROR_MESSAGES,
  invalid_cursor: "o feed recusou o cursor da página duas vezes na mesma leitura",
  invalid_request: "o feed recusou o pedido da vitrine (invalid_request)",
  repeated_cursor: "o feed repetiu o cursor de uma página, e a leitura não terminaria",
  too_many_pages: `a leitura passou do limite de ${MAX_PASS_PAGES} páginas sem chegar ao fim`,
  pass_timeout: `a leitura passou do limite de ${MAX_PASS_MS / 60_000} minutos sem chegar ao fim`,
  invalid_url: "endereço do feed inválido",
  not_https: "o feed não usa https",
  blocked_address: "o feed aponta para um endereço privado ou reservado",
  not_listed: "a origem do adaptador não está em ADAPTER_ORIGINS",
  redirect: "o feed respondeu com redirecionamento",
  timeout: "o feed não respondeu no prazo",
  too_large: "a resposta do feed passou do limite de tamanho",
  network: "falha de rede ao ler o feed",
};

/** Num adaptador, quem resolve é o operador: as orientações de "conectar de novo" não valem. */
const ADAPTER_FAILURE_MESSAGES: Partial<typeof FAILURE_MESSAGES> = {
  unauthorized:
    "o adaptador recusou a chave (HTTP 401): a conexão foi encerrada. Confira a chave e cadastre-a de novo no detalhe do site",
  unsupported_version: "versão do feed não suportada: o adaptador precisa servir a v2",
};

export function failureMessage(
  code: ReadFailureCode,
  httpStatus?: number,
  kind: ConnectionKind = "oauth",
): string {
  if (kind === "adapter") {
    if (code === "http_status") return `o adaptador respondeu HTTP ${httpStatus ?? "?"}`;
    return ADAPTER_FAILURE_MESSAGES[code] ?? FAILURE_MESSAGES[code];
  }
  if (code === "http_status") {
    const message = `o feed respondeu HTTP ${httpStatus ?? "?"}`;
    // O endereço só muda na reconexão (ADR-009, item 2).
    return httpStatus === 404
      ? `${message}: o endereço gravado não existe mais. O corretor precisa atualizar o site para a Imobiliária Aberta 0.11.0 ou superior, se for o caso, e conectá-lo de novo`
      : message;
  }
  return FAILURE_MESSAGES[code];
}

/** Uma conexão reivindicada: só esta leitura fala com o feed dela até `leaseUntil`. */
export interface Claim {
  id: string;
  kind: ConnectionKind;
  baseUrl: string;
  feedEndpoint: string;
  keyCiphertext: string;
  keyVersion: number;
  leaseUntil: Date;
  startedAt: Date;
  /** A passada venceu. Sem isto, o site entrou na fila só pelos avisos pendentes. */
  passDue: boolean;
  /** A passada anterior falhou: esta não deixa as ofertas avisadas para o fim dela. */
  afterFailure: boolean;
}

/** Origem do adaptador, que também serve as fotos; null num site conectado por OAuth. */
export function adapterOrigin(claim: Pick<Claim, "kind" | "feedEndpoint">): string | null {
  return claim.kind === "adapter" ? new URL(claim.feedEndpoint).origin : null;
}

/** Por que a leitura parou antes de terminar. src/feed/stop.ts grava cada caso. */
export type Stop =
  /** A conexão mudou ou outra leitura assumiu o site. */
  | { kind: "lost"; reason: LeaseLoss }
  /** O worker está encerrando. */
  | { kind: "aborted" }
  /** O feed respondeu 401. */
  | { kind: "unauthorized" }
  | {
      kind: "failed";
      code: OtherFailureCode;
      httpStatus?: number;
      retryAfterMs?: number | null;
    };

export function failed(code: OtherFailureCode, httpStatus?: number): Stop {
  return { kind: "failed", code, ...(httpStatus === undefined ? {} : { httpStatus }) };
}

/** Uma leitura em andamento na sessão, que vira uma linha em `site_reads`. */
export interface ActiveRead {
  kind: ReadKind;
  startedAt: Date;
  tally: PassTally;
  /** Os avisos do grupo, em `notices`; vazio na passada. */
  notices: PendingNotice[];
}

export class SiteSession {
  /** Renovada antes de cada pedido. */
  lease: Lease;
  /** A passada, o grupo de avisos ou, entre duas páginas, os dois, nesta ordem. */
  readonly reads: ActiveRead[] = [];
  readonly now: () => Date;
  private readonly sleep: NonNullable<FeedReadDependencies["sleep"]>;
  private lastRequestAt: number | null = null;
  private key: string | null = null;

  constructor(
    readonly deps: FeedReadDependencies,
    readonly claim: Claim,
  ) {
    this.now = deps.now ?? (() => new Date());
    this.sleep = deps.sleep ?? sleepUntilAborted;
    this.lease = { siteId: claim.id, keyVersion: claim.keyVersion, leaseUntil: claim.leaseUntil };
  }

  begin(kind: ReadKind, startedAt: Date, notices: PendingNotice[] = []): ActiveRead {
    const read: ActiveRead = { kind, startedAt, notices, tally: new PassTally() };
    this.reads.push(read);
    return read;
  }

  /** A leitura terminou (ou nem começou) e não entra mais no registro de uma parada. */
  end(read: ActiveRead): void {
    this.reads.splice(this.reads.indexOf(read), 1);
  }

  /**
   * Faz um pedido ao feed: espera o espaçamento, confere o encerramento do worker e o prazo
   * da passada (`deadlineAt`, em ms), renova a concessão e só então pede. Só uma resposta
   * `200` devolve o corpo.
   */
  async get(
    url: URL,
    deadlineAt = Number.POSITIVE_INFINITY,
  ): Promise<{ stop: Stop } | { stop: null; body: Buffer }> {
    const { deps } = this;
    if (this.lastRequestAt !== null) {
      const elapsed = this.now().getTime() - this.lastRequestAt;
      // O relógio pode voltar: a espera nunca passa do próprio espaçamento.
      const wait = Math.min(REQUEST_SPACING_MS - elapsed, REQUEST_SPACING_MS);
      if (wait > 0) await this.sleep(wait, deps.signal);
    }
    if (deps.signal?.aborted) return { stop: { kind: "aborted" } };
    if (this.now().getTime() >= deadlineAt) return { stop: failed("pass_timeout") };
    const until = leaseDeadline(this.now(), deps.limits.timeoutMs);
    const renewed = await renewLease(deps.db, this.lease, until);
    if (renewed.loss !== null) return { stop: { kind: "lost", reason: renewed.loss } };
    this.lease = renewed.lease;

    const fetchFeed = this.claim.kind === "adapter" ? deps.adapterFetch : deps.safeFetch;
    if (!fetchFeed) return { stop: failed("not_listed") };
    let response: Awaited<ReturnType<SafeFetch>>;
    try {
      this.key ??= deps.keyring.decrypt(this.claim.keyCiphertext, `site:${this.claim.id}`);
      this.lastRequestAt = this.now().getTime();
      response = await fetchFeed({
        url,
        method: "GET",
        headers: { authorization: `Bearer ${this.key}`, accept: "application/json" },
        timeoutMs: deps.limits.timeoutMs,
        maxBytes: deps.limits.maxResponseBytes,
      });
    } catch (err) {
      if (err instanceof CryptoError) return { stop: failed("undecryptable") };
      if (err instanceof SafeFetchError) return { stop: failed(err.code) };
      throw err;
    }
    const { status } = response;
    if (status === 200) return { stop: null, body: response.body };
    if (status === 401) return { stop: { kind: "unauthorized" } };
    if (status === 429) {
      const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"), this.now());
      return { stop: { kind: "failed", code: "http_status", httpStatus: 429, retryAfterMs } };
    }
    if (status === 400) {
      return { stop: failed(parseFeedRequestError(response.body) ?? "http_status", 400) };
    }
    return { stop: failed("http_status", status) };
  }
}
