import { createHash } from "node:crypto";

/**
 * Agenda das leituras (ADR-001, item 4; #5): quando cada site é lido de novo.
 *
 * - **Sucesso:** cada site tem uma fase fixa dentro do intervalo, tirada do SHA-256 do
 *   id. A próxima leitura é o primeiro instante da fase a pelo menos meio intervalo de
 *   agora: lido na fase, o site volta exatamente um intervalo depois; lido fora dela
 *   (primeira leitura, reativação, "ler agora"), volta para a fase. Assim os sites se
 *   espalham pelo intervalo, mesmo depois de o worker ficar parado.
 * - **Falha temporária:** espera crescente, 1 min dobrando a cada falha seguida,
 *   limitada a 1 hora, ou ao intervalo, se for menor (ADR-009, item 5). O `429` espera
 *   pelo menos o `Retry-After`.
 */

/** Primeira espera depois de uma falha. */
export const BACKOFF_BASE_MS = 60_000;

/** Teto da espera crescente: um site que volta do ar não espera o intervalo inteiro. */
export const BACKOFF_MAX_MS = 3_600_000;

/** Teto do Retry-After aceito: um valor maior que isso é tratado como esse teto. */
export const MAX_RETRY_AFTER_MS = 24 * 3_600_000;

/** Fase do site dentro do intervalo, em milissegundos (de 0 a intervalo - 1). */
export function sitePhase(siteId: string, intervalMs: number): number {
  const digest = createHash("sha256").update(siteId.toLowerCase()).digest();
  return digest.readUIntBE(0, 6) % intervalMs;
}

/** Próxima leitura depois de um sucesso: o primeiro instante da fase a meio intervalo de agora. */
export function nextReadAfterSuccess(siteId: string, now: Date, intervalMs: number): Date {
  const phase = sitePhase(siteId, intervalMs);
  const earliest = now.getTime() + Math.ceil(intervalMs / 2);
  const cycles = Math.ceil((earliest - phase) / intervalMs);
  return new Date(phase + cycles * intervalMs);
}

/** Espera depois de `failures` falhas seguidas (contando a atual), limitada ao teto e ao intervalo. */
export function backoffDelay(failures: number, intervalMs: number): number {
  const exponent = Math.min(Math.max(failures, 1) - 1, 30);
  return Math.min(BACKOFF_BASE_MS * 2 ** exponent, BACKOFF_MAX_MS, intervalMs);
}

/**
 * Retry-After em milissegundos a partir de agora (segundos ou data HTTP, RFC 9110),
 * limitado a MAX_RETRY_AFTER_MS; null quando ausente ou inválido.
 */
export function parseRetryAfter(value: string | null | undefined, now: Date): number | null {
  if (value === null || value === undefined) return null;
  const text = value.trim();
  let delay: number;
  if (/^[0-9]{1,10}$/.test(text)) {
    delay = Number(text) * 1000;
  } else {
    const at = Date.parse(text);
    if (Number.isNaN(at) || !/[a-z]/i.test(text)) return null;
    delay = Math.max(0, at - now.getTime());
  }
  return Math.min(delay, MAX_RETRY_AFTER_MS);
}

/** Próxima leitura depois de uma falha temporária. */
export function nextReadAfterFailure(
  now: Date,
  failures: number,
  intervalMs: number,
  retryAfterMs: number | null = null,
): Date {
  const delay = Math.max(backoffDelay(failures, intervalMs), retryAfterMs ?? 0);
  return new Date(now.getTime() + delay);
}
