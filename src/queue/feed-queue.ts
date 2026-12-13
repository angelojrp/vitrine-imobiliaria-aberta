import type { NoticesResult } from "../feed/notices.js";
import {
  type Claim,
  claimDueSites,
  type FeedReadDependencies,
  type ReadResult,
  serveClaimed,
} from "../feed/read.js";
import { type ClaimPool, createClaimPool } from "./pool.js";

/**
 * Fila de leitura dos feeds no worker (ADR-001, item 4; #5). A fila é a própria tabela
 * site_connections: o pool reivindica as conexões com a passada vencida ou com aviso
 * pendente (`claimDueSites`, com `SKIP LOCKED` e concessão) e lê até `concurrency` sites ao
 * mesmo tempo, cada um por uma só leitura, que faz os pedidos ao feed em sequência
 * (ADR-009, itens 6 e 7).
 *
 * A tarefa do ciclo do worker só chama `fill()`: as leituras correm fora do ciclo,
 * para uma leitura lenta (até 10 minutos) não atrasar o batimento, a limpeza nem as
 * revogações. Quando uma leitura termina, o pool reivindica a próxima na hora.
 *
 * No encerramento, cada leitura termina o pedido em andamento e para antes do seguinte:
 * libera a concessão, e o site continua na fila, sem contar falha.
 */

export interface FeedQueueLog {
  info: (obj: object, msg: string) => void;
  warn: (obj: object, msg: string) => void;
  error: (obj: object, msg: string) => void;
}

export interface FeedQueueOptions {
  deps: Omit<FeedReadDependencies, "signal">;
  /** Leituras simultâneas (FEED_CONCURRENCY). */
  concurrency: number;
  log: FeedQueueLog;
  /** Chamado ao fim de cada leitura (testes e métricas). */
  onRead?: (claim: Claim, result: ReadResult | NoticesResult | { error: unknown }) => void;
}

/** `fill` é a tarefa do ciclo do worker; `stop` avisa as leituras em andamento e as espera. */
export type FeedQueue = ClaimPool;

export function createFeedQueue(options: FeedQueueOptions): FeedQueue {
  const { log } = options;
  const shutdown = new AbortController();
  const deps: FeedReadDependencies = { ...options.deps, signal: shutdown.signal };
  const pool = createClaimPool<Claim>({
    concurrency: options.concurrency,
    claim: (free) => claimDueSites(deps, free),
    serve: async (claim) => {
      try {
        const result = await serveClaimed(deps, claim);
        options.onRead?.(claim, result);
      } catch (err) {
        // A concessão vence sozinha e o site volta para a fila.
        log.error({ err, siteId: claim.id }, "falha inesperada na leitura do feed");
        options.onRead?.(claim, { error: err });
      }
      return true;
    },
    onClaimError: (err) => log.error({ err }, "falha ao reivindicar sites da fila"),
  });
  return {
    ...pool,
    stop: async () => {
      shutdown.abort();
      await pool.stop();
    },
  };
}
