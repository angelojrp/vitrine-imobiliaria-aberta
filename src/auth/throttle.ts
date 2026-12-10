/**
 * Espera crescente por conta (ADR-002, item 5): a partir de 5 falhas seguidas (senha
 * ou código), a conta só aceita nova tentativa depois de 1 minuto, e a espera dobra a
 * cada falha, até 1 hora. Não bloqueia de vez: um atacante não tranca o admin do lado
 * de fora só errando a senha dele.
 */

export const FREE_ATTEMPTS = 5;
export const FIRST_DELAY_MS = 60 * 1000;
export const MAX_DELAY_MS = 60 * 60 * 1000;

/** Espera depois de `failures` falhas seguidas (0 enquanto não passa das tentativas livres). */
export function delayAfterFailures(failures: number): number {
  if (failures < FREE_ATTEMPTS) return 0;
  const exponent = Math.min(failures - FREE_ATTEMPTS, 10);
  return Math.min(FIRST_DELAY_MS * 2 ** exponent, MAX_DELAY_MS);
}

/** Momento a partir do qual a conta aceita tentar de novo, ou null sem espera. */
export function retryAfter(failures: number, now: Date): Date | null {
  const delay = delayAfterFailures(failures);
  return delay > 0 ? new Date(now.getTime() + delay) : null;
}

export function isThrottled(retryAt: Date | null, now: Date): boolean {
  return retryAt !== null && retryAt.getTime() > now.getTime();
}
