/**
 * Pool do worker, usado pela fila do feed e pela das fotos: reivindica trabalho até completar
 * `concurrency` e o atende **fora do ciclo**, para um trabalho lento não atrasar o batimento,
 * a limpeza nem as revogações. Quando um termina, o pool reivindica o próximo na hora.
 */

export interface ClaimPoolOptions<C> {
  concurrency: number;
  /** Reivindica até `free` itens. */
  claim: (free: number) => Promise<C[]>;
  /** Atende um item; não pode rejeitar. `false` deixa a próxima reivindicação para o ciclo. */
  serve: (claim: C) => Promise<boolean>;
  /** A reivindicação feita depois de um atendimento falhou. */
  onClaimError: (err: unknown) => void;
}

export interface ClaimPool {
  /** Reivindica até completar o pool e dispara os atendimentos. */
  fill: () => Promise<void>;
  inFlight: () => number;
  /** Espera os atendimentos em andamento e os que eles puxarem, até a fila esvaziar. */
  idle: () => Promise<void>;
  /** Para de reivindicar e espera os atendimentos em andamento. */
  stop: () => Promise<void>;
}

export function createClaimPool<C>(options: ClaimPoolOptions<C>): ClaimPool {
  const running = new Set<Promise<void>>();
  let stopping = false;
  let filling: Promise<void> | null = null;
  let again = false;

  const start = (claim: C) => {
    const serving: Promise<void> = options.serve(claim).then((refill) => {
      running.delete(serving);
      if (refill && !stopping) fill().catch(options.onClaimError);
    });
    running.add(serving);
  };

  const fillOnce = async () => {
    do {
      again = false;
      const free = options.concurrency - running.size;
      if (stopping || free <= 0) return;
      for (const claim of await options.claim(free)) start(claim);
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
