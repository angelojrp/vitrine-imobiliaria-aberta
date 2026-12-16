import type { Db } from "../db/client.js";
import { writeHeartbeat } from "./heartbeat.js";

/** Intervalo do ciclo do worker (ADR-001, item 4). */
export const CYCLE_INTERVAL_MS = 15_000;

export interface WorkerLoopOptions {
  db: Db;
  workerId: string;
  intervalMs?: number;
  /** Tarefas de cada ciclo, depois do batimento (ex.: limpar pedidos de conexão vencidos). */
  tasks?: (() => Promise<void>)[];
  log: { info: (obj: object, msg: string) => void; error: (obj: object, msg: string) => void };
}

export interface WorkerLoop {
  /** Executa um ciclo: batimento e tarefas (a leitura dos feeds entra na #5). */
  runCycle: () => Promise<void>;
  /** Para o laço e espera o ciclo em andamento terminar. */
  stop: () => Promise<void>;
  /** Promessa que termina quando o laço para. */
  done: Promise<void>;
}

/**
 * Laço do worker: a cada ciclo grava o batimento e roda as tarefas. Um erro num ciclo
 * é registrado e não derruba o laço.
 */
export function startWorkerLoop(options: WorkerLoopOptions): WorkerLoop {
  const interval = options.intervalMs ?? CYCLE_INTERVAL_MS;
  let stopped = false;
  let wake: (() => void) | null = null;

  const runCycle = async () => {
    await writeHeartbeat(options.db, options.workerId);
    for (const task of options.tasks ?? []) await task();
  };

  const done = (async () => {
    while (!stopped) {
      try {
        await runCycle();
      } catch (err) {
        options.log.error({ err }, "falha no ciclo do worker");
      }
      if (stopped) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, interval);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      wake = null;
    }
  })();

  return {
    runCycle,
    done,
    stop: async () => {
      stopped = true;
      wake?.();
      await done;
    },
  };
}
