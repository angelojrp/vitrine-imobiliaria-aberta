import Type from "typebox";
import { Compile } from "typebox/compile";
import { NOTICE_TYPES } from "../db/schema.js";
import { UUID } from "../feed/contract.js";
import type { ChangeNotice } from "../sites/notices.js";

/**
 * Corpo do aviso de mudança (ADR-009, item 3; especificação v1, "Aviso de mudança"), como no
 * change-notice-v1.schema.json copiado em test/fixtures/marketplace-v1/. Campos
 * desconhecidos são ignorados. Os formatos `uuid` e `date-time`, que o JSON Schema só
 * anota, são conferidos aqui: o banco não guardaria outro valor.
 */

/** Data e hora do RFC 3339, com qualquer deslocamento. */
const DATE_TIME =
  "^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])[Tt]([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\\.[0-9]+)?([Zz]|[+-]([01][0-9]|2[0-3]):[0-5][0-9])$";

const Uuid = Type.String({ pattern: UUID });

const EnvelopeSchema = Type.Object({
  version: Type.Literal("1"),
  eventId: Uuid,
  type: Type.Union(NOTICE_TYPES.map((type) => Type.Literal(type))),
  occurredAt: Type.String({ pattern: DATE_TIME }),
});

/** Só `offers.changed` leva ids; nos outros tipos o campo é desconhecido e ignorado. */
const OffersSchema = Type.Object({
  offerIds: Type.Array(Uuid, { minItems: 1, maxItems: 100, uniqueItems: true }),
});

const checkEnvelope = Compile(EnvelopeSchema);
const checkOffers = Compile(OffersSchema);

/** O aviso, ou null quando o corpo não é um JSON no esquema. */
export function parseChangeNotice(body: unknown): ChangeNotice | null {
  if (!Buffer.isBuffer(body)) return null;
  let document: unknown;
  try {
    document = JSON.parse(body.toString("utf8"));
  } catch {
    return null;
  }
  if (!checkEnvelope.Check(document)) return null;
  const occurredAt = new Date(document.occurredAt.toUpperCase());
  // O deslocamento pode levar a data para fora dos anos que o PostgreSQL grava.
  const year = occurredAt.getUTCFullYear();
  if (!(year >= 1 && year <= 9999)) return null;
  const notice = { eventId: document.eventId.toLowerCase(), type: document.type, occurredAt };
  if (notice.type !== "offers.changed") return notice;
  if (!checkOffers.Check(document)) return null;
  return { ...notice, offerIds: [...new Set(document.offerIds.map((id) => id.toLowerCase()))] };
}
