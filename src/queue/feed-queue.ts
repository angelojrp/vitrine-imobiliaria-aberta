import {
  type Claim,
  claimDueSites,
  type FeedReadDependencies,
  type ReadResult,
  readClaimed,
} from "../feed/read.js";

/**
 * Fila de leitura dos feeds no worker (ADR-001, item 4; #5). A fila é a própria tabela
 * site_connections: o pool reivindica as conexões vencidas (`claimDueSites`, com
 * `FOR UPDATE SKIP LOCKED` e concessão) e lê até `concurrency` sites ao mesmo tempo,
 * cada um por uma só leitura.
 *
 * A tarefa do ciclo do worker só chama `fill()`: as leituras correm fora do ciclo,
 * para uma leitura lenta (até FEED_TIMEOUT) não atrasar o batimento, a limpeza nem as
 * revogações. Quando uma leitura termina, o pool reivindica a próxima na hora.
 */

export interface FeedQueueLog {
  info: (obj: object, msg: string) => void;
  warn: (obj: object, msg: string) => void;
  error: (obj: object, msg: string) => void;
}

export interface FeedQueueOptions {
  deps: FeedReadDependencies;
  /** Leituras simultâneas (FEED_CONCURRENCY). */
  concurrency: number;
  log: FeedQueueLog;
  /** Chamado ao fim de cada leitura (testes e métricas). */
  onRead?: (claim: Claim, result: ReadResult | { error: unknown }) => void;
}

export interface FeedQueue {
  /** Reivindica conexões vencidas até completar o pool e dispara as leituras. */
  fill: () => Promise<void>;
  /** Leituras em andamento. */
  inFlight: () => number;
  /** Espera as leituras em andamento e as que elas puxarem, até a fila esvaziar. */
  idle: () => Promise<void>;
  /** Para de reivindicar e espera as leituras em andamento. */
  stop: () => Promise<void>;
}

export function createFeedQueue(options: FeedQueueOptions): FeedQueue {
  const { deps, concurrency, log } = options;
  const running = new Set<Promise<void>>();
  let stopping = false;
  let filling: Promise<void> | null = null;
  let again = false;

  const start = (claim: Claim) => {
    const reading: Promise<void> = readClaimed(deps, claim)
      .then(
        (result) => options.onRead?.(claim, result),
        (err: unknown) => {
          // A concessão vence sozinha e o site volta para a fila.
          log.error({ err, siteId: claim.id }, "falha inesperada na leitura do feed");
          options.onRead?.(claim, { error: err });
        },
      )
      .finally(() => {
        running.delete(reading);
        if (!stopping) {
          fill().catch((err: unknown) => {
            log.error({ err }, "falha ao reivindicar sites da fila");
          });
        }
      });
    running.add(reading);
  };

  const fillOnce = async () => {
    do {
      again = false;
      const free = concurrency - running.size;
      if (stopping || free <= 0) return;
      const claims = await claimDueSites(deps, free);
      for (const claim of claims) start(claim);
    } while (again);
  };

  /** Uma reivindicação por vez; um pedido no meio dela vira mais uma volta. */
  const fill = (): Promise<void> => {
    if (filling) {
      again = true;
      return filling;
    }
    filling = fillOnce().finally(() => {
      filling = null;
    });
    return filling;
  };

  const idle = async () => {
    while (filling || running.size > 0) {
      await Promise.allSettled([filling, ...running]);
    }
  };

  return {
    fill,
    inFlight: () => running.size,
    idle,
    stop: async () => {
      stopping = true;
      await idle();
    },
  };
}
