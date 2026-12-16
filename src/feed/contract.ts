import { createHash } from "node:crypto";
import Type, { type TSchema } from "typebox";
import { Compile } from "typebox/compile";
import type { PropertyType, Purpose } from "../db/schema.js";
import { parseSiteUrl } from "../net/site-url.js";

/**
 * Contrato do feed v2 da Imobiliária Aberta (OpenAPI em
 * test/fixtures/marketplace-v1/marketplace-feed-v2.openapi.json; ADR-001, item 3;
 * ADR-009). O item de oferta é o mesmo do v1.1; a leitura completa vem em páginas, com
 * o cursor da próxima em `nextCursor`, e a busca por ids, num envelope sem cursor. A 2.1
 * acrescenta `photos[].variants`, as versões reduzidas de cada foto (ADR-011); a 2.2, a marca
 * `shareWithAgents`, só para a conexão autorizada para agentes de IA (ADR-015).
 *
 * - Confere os campos do contrato e **mantém os desconhecidos**: nenhum objeto usa
 *   `additionalProperties: false`, e o payload gravado é o que veio (só as fotos e as
 *   versões reduzidas inválidas saem).
 * - `null` é ausência: campo que aceita null pode faltar, e lista null ou ausente é
 *   lista vazia. Campo obrigatório com null é campo faltando. A exceção é o
 *   `nextCursor`, que precisa vir: sem ele, uma página qualquer pareceria a última, e a
 *   retirada por ausência apagaria as ofertas das páginas que faltam.
 * - Valores em centavos (inteiros) e datas ISO 8601 em UTC.
 * - Uma oferta inválida é recusada sozinha; um envelope inválido é falha da leitura e não
 *   retira ofertas.
 */

/** Versão MAJOR.MINOR do envelope. */
const VERSION = /^([0-9]{1,4})\.([0-9]{1,4})$/;

/** MAJOR aceito: só o feed v2 (ADR-009, item 1). */
const SUPPORTED_MAJOR = 2;

/** Tamanho máximo do cursor (contrato v2). O conteúdo é opaco e volta como veio. */
const MAX_CURSOR_LENGTH = 512;

/** Data ISO 8601 em UTC (Z ou +00:00), com fração opcional. */
const UTC_DATE =
  "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{1,9})?(Z|\\+00:00)$";

export const UUID = "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";

/** Centavos: inteiro não negativo que cabe num bigint sem perder precisão. */
const Cents = () => Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });

/** Campo que aceita null: pode faltar, vir null ou vir com o valor. */
const Nullable = <T extends TSchema>(schema: T) => Type.Optional(Type.Union([schema, Type.Null()]));

const UtcDate = () => Type.String({ pattern: UTC_DATE });

/** Texto curto de identificação (nome, CRECI, telefone, e-mail). */
const Short = (max = 200) => Type.String({ maxLength: max });

const AdvertiserSchema = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 200 }),
  url: Type.String({ maxLength: 2048 }),
  creci: Nullable(Short()),
  whatsapp: Nullable(Short()),
  email: Nullable(Short(320)),
});

const EnvelopeSchema = Type.Object({
  version: Type.String({ pattern: "^[0-9]{1,4}\\.[0-9]{1,4}$" }),
  generatedAt: Nullable(UtcDate()),
  installationVersion: Nullable(Short(64)),
  advertiser: AdvertiserSchema,
  offers: Type.Array(Type.Unknown()),
});

/** O que uma página tem além do envelope: o cursor da próxima, ou null na última. */
const PageCursorSchema = Type.Object({
  nextCursor: Type.Union([
    Type.String({ minLength: 1, maxLength: MAX_CURSOR_LENGTH }),
    Type.Null(),
  ]),
});

const PhotoSchema = Type.Object({
  url: Type.String({ maxLength: 2048 }),
  position: Type.Integer({ minimum: 1 }),
  width: Type.Integer({ minimum: 1 }),
  height: Type.Integer({ minimum: 1 }),
});

/** Versão reduzida de uma foto (feed 2.1). */
const PhotoVariantSchema = Type.Object({
  url: Type.String({ maxLength: 2048 }),
  width: Type.Integer({ minimum: 1 }),
  height: Type.Integer({ minimum: 1 }),
});

const AttributeSchema = Type.Object({
  label: Type.String({ minLength: 1, maxLength: 200 }),
  value: Type.Union([Type.String({ maxLength: 2000 }), Type.Integer()]),
  unit: Nullable(Short(32)),
});

const OfferSchema = Type.Object({
  id: Type.String({ pattern: UUID }),
  propertyId: Type.String({ pattern: UUID }),
  url: Type.String({ maxLength: 2048 }),
  purpose: Type.Union([Type.Literal("sale"), Type.Literal("rent")]),
  priceCents: Cents(),
  currency: Type.Literal("BRL"),
  condoFeeCents: Nullable(Cents()),
  iptu: Nullable(
    Type.Object({
      amountCents: Cents(),
      period: Type.Union([Type.Literal("month"), Type.Literal("year")]),
    }),
  ),
  // Condição nova de um MINOR é guardada; a página mostra só as que conhece.
  conditions: Nullable(Type.Array(Short(64))),
  property: Type.Object({
    type: Type.Union([
      Type.Literal("house"),
      Type.Literal("apartment"),
      Type.Literal("land"),
      Type.Literal("commercial"),
      Type.Literal("rural"),
    ]),
    title: Type.String({ minLength: 1, maxLength: 120 }),
    description: Nullable(Type.String()),
    bedrooms: Nullable(Type.Integer({ minimum: 0 })),
    bathrooms: Nullable(Type.Integer({ minimum: 0 })),
    parkingSpaces: Nullable(Type.Integer({ minimum: 0 })),
    builtArea: Nullable(Type.Number({ minimum: 0 })),
    landArea: Nullable(Type.Number({ minimum: 0 })),
  }),
  location: Type.Object({
    precision: Type.Union([
      Type.Literal("city"),
      Type.Literal("neighborhood"),
      Type.Literal("reference"),
      Type.Literal("point"),
    ]),
    cityCode: Nullable(Type.Integer()),
    city: Type.String({ minLength: 1, maxLength: 200 }),
    state: Nullable(Type.String({ pattern: "^[A-Z]{2}$" })),
    neighborhood: Nullable(Short()),
    reference: Nullable(Short(500)),
    latitude: Nullable(Type.Number({ minimum: -90, maximum: 90 })),
    longitude: Nullable(Type.Number({ minimum: -180, maximum: 180 })),
  }),
  // Cada foto é conferida à parte: a inválida é descartada, sem recusar a oferta.
  photos: Nullable(Type.Array(Type.Unknown())),
  attributes: Nullable(Type.Array(AttributeSchema)),
  responsible: Nullable(
    Type.Object({
      name: Type.String({ minLength: 1, maxLength: 200 }),
      creci: Nullable(Short()),
      whatsapp: Short(),
    }),
  ),
  publishedAt: UtcDate(),
  availabilityCheckedAt: Nullable(UtcDate()),
  updatedAt: UtcDate(),
});

const checkEnvelope = Compile(EnvelopeSchema);
const checkPageCursor = Compile(PageCursorSchema);
const checkOffer = Compile(OfferSchema);
const checkPhoto = Compile(PhotoSchema);
const checkPhotoVariant = Compile(PhotoVariantSchema);

// ── Tipos de saída ───────────────────────────────────────────────────────────────

export type FeedErrorCode = "invalid_json" | "invalid_envelope" | "unsupported_version";

export const FEED_ERROR_MESSAGES: Readonly<Record<FeedErrorCode, string>> = {
  invalid_json: "a resposta do feed não é JSON",
  invalid_envelope: "a resposta do feed está fora do contrato v2",
  unsupported_version:
    "versão do feed não suportada (a vitrine lê a v2). O corretor precisa atualizar o site para a Imobiliária Aberta 0.11.0 ou superior, se for o caso, e conectá-lo de novo",
};

/** Envelope fora do contrato: falha da leitura inteira, sem retirar ofertas. */
export class FeedError extends Error {
  constructor(readonly code: FeedErrorCode) {
    super(FEED_ERROR_MESSAGES[code]);
    this.name = "FeedError";
  }
}

/** Anunciante do site, como veio do feed (campos desconhecidos mantidos). */
export type Advertiser = Record<string, unknown> & { name: string; url: string };

export interface FeedEnvelope {
  /** MAJOR.MINOR, como veio (ex.: "2.0"). */
  version: string;
  advertiser: Advertiser;
  offers: unknown[];
}

/** Uma página da leitura completa. */
export interface FeedPage extends FeedEnvelope {
  /** Cursor da próxima página, opaco; null na última. Nunca vai para o log. */
  nextCursor: string | null;
}

/** Motivos de recusa de uma oferta (registrados como erro do site). */
export type OfferRejection =
  | "too_large"
  | "invalid"
  | "invalid_text"
  | "url_not_https"
  | "url_other_domain"
  | "duplicate_id";

export const REJECTION_LABELS: Readonly<Record<OfferRejection, string>> = {
  too_large: "acima do limite de tamanho",
  invalid: "fora do contrato v2",
  invalid_text: "com texto inválido (caractere nulo ou Unicode malformado)",
  url_not_https: "com url que não é https",
  url_other_domain: "com url fora do domínio do site",
  duplicate_id: "com id repetido no feed",
};

/** Oferta validada: o payload a gravar e os valores das colunas de consulta. */
export interface ValidOffer {
  offerId: string;
  propertyId: string;
  purpose: Purpose;
  type: PropertyType;
  priceCents: number;
  /** Quartos informados (limitados a MAX_BEDROOMS), ou null. */
  bedrooms: number | null;
  /** Marca shareWithAgents: só `true` libera a oferta para agentes de IA (ADR-015). */
  shareWithAgents: boolean;
  title: string;
  description: string;
  neighborhood: string | null;
  cityCode: number | null;
  city: string;
  state: string | null;
  /** Rótulos, valores e unidades dos campos adicionais, para a busca. */
  attributesText: string;
  publishedAt: Date;
  availabilityCheckedAt: Date | null;
  sourceUpdatedAt: Date;
  /** Payload a gravar: o do feed, sem as fotos e as versões reduzidas descartadas. */
  payload: Record<string, unknown>;
  /** SHA-256 da versão e do payload: igual ao gravado, a oferta não mudou. */
  payloadHash: string;
  /** Fotos descartadas (url que não é https ou foto fora do contrato). */
  discardedPhotos: number;
}

export type OfferCheck =
  | { ok: true; offer: ValidOffer }
  | { ok: false; reason: OfferRejection; offerId: string | null };

// ── Envelope ─────────────────────────────────────────────────────────────────────

/** Texto que o PostgreSQL não guarda em jsonb nem em text: NUL ou Unicode malformado. */
function hasInvalidText(value: unknown, depth = 0): boolean {
  if (depth > 64) return true;
  if (typeof value === "string") return value.includes("\u0000") || !value.isWellFormed();
  if (Array.isArray(value)) return value.some((item) => hasInvalidText(item, depth + 1));
  if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (hasInvalidText(key, depth + 1) || hasInvalidText(item, depth + 1)) return true;
    }
  }
  return false;
}

/** O contrato não limita os quartos; acima disto a coluna guarda o próprio limite. */
const MAX_BEDROOMS = 32_767;

function bedroomsColumn(value: number | null | undefined): number | null {
  return value === null || value === undefined ? null : Math.min(value, MAX_BEDROOMS);
}

function parseJson(body: Buffer | string): unknown {
  return JSON.parse(typeof body === "string" ? body : body.toString("utf8"));
}

/**
 * Confere o envelope comum às respostas 200 do feed: JSON, versão, anunciante e a lista de
 * ofertas. Recusa MAJOR diferente de 2; as ofertas são conferidas depois, uma a uma.
 */
function parseEnvelope(body: Buffer | string): FeedEnvelope {
  let data: unknown;
  try {
    data = parseJson(body);
  } catch {
    throw new FeedError("invalid_json");
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new FeedError("invalid_envelope");
  }
  const version = (data as { version?: unknown }).version;
  const match = typeof version === "string" ? VERSION.exec(version) : null;
  if (match && Number(match[1]) !== SUPPORTED_MAJOR) throw new FeedError("unsupported_version");
  if (!checkEnvelope.Check(data)) throw new FeedError("invalid_envelope");
  const envelope = data as unknown as FeedEnvelope;
  if (hasInvalidText(envelope.advertiser)) throw new FeedError("invalid_envelope");
  return envelope;
}

/** Lê o corpo de uma página da leitura completa. O `nextCursor` precisa vir. */
export function parseFeedPage(body: Buffer | string): FeedPage {
  const envelope = parseEnvelope(body);
  if (!checkPageCursor.Check(envelope)) throw new FeedError("invalid_envelope");
  const { version, advertiser, offers, nextCursor } = envelope as FeedPage;
  return { version, advertiser, offers, nextCursor };
}

/** Lê o corpo de uma busca por ids (`FeedLookup`): o envelope sem cursor. */
export function parseFeedLookup(body: Buffer | string): FeedEnvelope {
  const { version, advertiser, offers } = parseEnvelope(body);
  return { version, advertiser, offers };
}

/** Endereço de uma página: o feed_endpoint dos metadados, com `limit` e o cursor como veio. */
export function pageUrl(feedEndpoint: string, limit: number, cursor: string | null = null): URL {
  const url = new URL(feedEndpoint);
  url.searchParams.set("limit", String(limit));
  if (cursor !== null) url.searchParams.set("cursor", cursor);
  return url;
}

/** Ids por busca (contrato v2). */
export const MAX_LOOKUP_IDS = 100;

/**
 * Endereço da busca por ids: o feed_endpoint dos metadados mais `/lookup`, o caminho
 * definido na especificação. Os ids vão separados por vírgula, sem codificá-la.
 */
export function lookupUrl(feedEndpoint: string, ids: readonly string[]): URL {
  const url = new URL(feedEndpoint);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/lookup`;
  url.searchParams.delete("ids");
  url.search = `${url.search ? `${url.search}&` : "?"}ids=${ids.join(",")}`;
  return url;
}

/**
 * Deixa na resposta de uma busca só as ofertas pedidas: a que não foi pedida é ignorada.
 * A que vem sem um id válido fica, para aparecer como recusada.
 */
export function onlyRequested(envelope: FeedEnvelope, ids: readonly string[]): FeedEnvelope {
  const requested = new Set(ids);
  const offers = envelope.offers.filter((raw) => {
    const id = offerIdOf(raw);
    return id === null || requested.has(id);
  });
  return { ...envelope, offers };
}

/** Erros do `400` que mudam o que a vitrine faz (contrato v2, "Respostas e erros"). */
export type FeedRequestError = "invalid_cursor" | "invalid_request";

/** Lê o `error` de uma resposta `400`; null quando não é um dos conhecidos. */
export function parseFeedRequestError(body: Buffer | string): FeedRequestError | null {
  try {
    const error = (parseJson(body) as { error?: unknown } | null)?.error;
    return error === "invalid_cursor" || error === "invalid_request" ? error : null;
  } catch {
    return null;
  }
}

// ── Ofertas ──────────────────────────────────────────────────────────────────────

/** Host sem o "www." inicial: www.site.example e site.example são o mesmo domínio. */
function bareHost(hostname: string): string {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return host.startsWith("www.") ? host.slice(4) : host;
}

/**
 * A `url` da oferta é a canônica da página na vitrine (ADR-004): precisa ser https (no
 * modo local, também http de um host local: src/net/site-url.ts) e estar no domínio do
 * site conectado (o mesmo host, com ou sem "www.").
 */
export function checkOfferUrl(
  raw: string,
  siteBaseUrl: string,
  localMode = false,
): "ok" | "url_not_https" | "url_other_domain" {
  const url = parseSiteUrl(raw, localMode);
  if (!url) return "url_not_https";
  const site = new URL(siteBaseUrl);
  if (bareHost(url.hostname) !== bareHost(site.hostname) || url.port !== site.port) {
    return "url_other_domain";
  }
  return "ok";
}

function offerIdOf(raw: unknown): string | null {
  if (raw === null || typeof raw !== "object") return null;
  const id = (raw as { id?: unknown }).id;
  return typeof id === "string" && new RegExp(UUID).test(id) ? id.toLowerCase() : null;
}

function toDate(value: unknown): Date | null {
  return typeof value === "string" ? new Date(value) : null;
}

/** Hash do payload gravado: muda quando a oferta ou a versão do contrato mudam. */
export function payloadHash(version: string, payload: Record<string, unknown>): string {
  return createHash("sha256")
    .update(`${version}\n${JSON.stringify(payload)}`)
    .digest("hex");
}

export interface OfferCheckOptions {
  /** Origem do site conectado (base_url), para conferir o domínio da url. */
  siteBaseUrl: string;
  /** Limite de tamanho de uma oferta, em bytes (FEED_MAX_OFFER_BYTES). */
  maxOfferBytes: number;
  /** Versão do envelope (entra no hash). */
  version: string;
  /**
   * Momento da leitura: datas posteriores são gravadas nas colunas como este momento,
   * para um feed não ficar sempre no topo de "Mais recentes" nem escapar da regra de
   * disponibilidade com datas no futuro. O payload fica como veio.
   */
  now?: Date;
  /** Modo local (FEED_ALLOW_PRIVATE): aceita `http:` de hosts locais (ADR-010). */
  localMode?: boolean;
  /**
   * Origem do adaptador (ADR-017, item 3): as fotos podem estar nela, mesmo por `http:`. A
   * `url` da oferta não: ela continua no site do corretor.
   */
  adapterOrigin?: string | null;
}

type PhotoUrlRule = Pick<OfferCheckOptions, "localMode" | "adapterOrigin">;

/** O endereço de uma foto ou versão serve: o de um site, ou um da origem do adaptador. */
function isPhotoUrl(raw: string, rule: PhotoUrlRule): boolean {
  if (parseSiteUrl(raw, rule.localMode ?? false) !== null) return true;
  if (!rule.adapterOrigin || !URL.canParse(raw)) return false;
  const url = new URL(raw);
  return url.origin === rule.adapterOrigin && !url.username && !url.password;
}

/** Faixa dos códigos do IBGE de município (7 dígitos). Fora dela, o código é ignorado. */
const IBGE_CODE_MIN = 1_000_000;
const IBGE_CODE_MAX = 9_999_999;

function ibgeCode(value: number | null | undefined): number | null {
  return typeof value === "number" && value >= IBGE_CODE_MIN && value <= IBGE_CODE_MAX
    ? value
    : null;
}

/**
 * A foto sem as versões reduzidas inválidas: cada uma é conferida à parte, com a mesma
 * regra de endereço da foto. `variants` que não é lista sai inteiro; ausente, null e lista
 * vazia querem dizer a mesma coisa. Sem nada a tirar, devolve a própria foto.
 */
function withoutInvalidVariants(photo: unknown, rule: PhotoUrlRule): unknown {
  if (photo === null || typeof photo !== "object" || Array.isArray(photo)) return photo;
  const { variants, ...rest } = photo as Record<string, unknown>;
  if (variants === undefined || variants === null) return photo;
  if (!Array.isArray(variants)) return rest;
  const kept = variants.filter(
    (variant) =>
      checkPhotoVariant.Check(variant) &&
      !hasInvalidText(variant) &&
      isPhotoUrl((variant as { url: string }).url, rule),
  );
  return kept.length === variants.length ? photo : { ...photo, variants: kept };
}

/** A oferta sem as versões reduzidas inválidas, ou a própria quando não há o que tirar. */
function withoutInvalidOfferVariants<T extends { photos?: unknown[] | null }>(
  offer: T,
  rule: PhotoUrlRule,
): T {
  if (!Array.isArray(offer.photos)) return offer;
  const photos = offer.photos.map((photo) => withoutInvalidVariants(photo, rule));
  return photos.every((photo, i) => photo === offer.photos?.[i]) ? offer : { ...offer, photos };
}

/**
 * Confere uma oferta do feed. A oferta acima do limite, fora do contrato ou com a url
 * inválida é recusada sozinha; foto ou versão reduzida inválida é descartada do payload.
 */
export function checkFeedOffer(raw: unknown, options: OfferCheckOptions): OfferCheck {
  const offerId = offerIdOf(raw);
  const serialized = JSON.stringify(raw) ?? "";
  if (Buffer.byteLength(serialized, "utf8") > options.maxOfferBytes) {
    return { ok: false, reason: "too_large", offerId };
  }
  if (!checkOffer.Check(raw)) return { ok: false, reason: "invalid", offerId };
  // As versões reduzidas inválidas saem antes da conferência do texto, para uma delas não
  // recusar a oferta.
  const source = withoutInvalidOfferVariants(
    raw as { photos?: unknown[] | null },
    options,
  ) as Record<string, unknown> & {
    id: string;
    propertyId: string;
    url: string;
    purpose: Purpose;
    priceCents: number;
    property: {
      type: PropertyType;
      title: string;
      description?: string | null;
      bedrooms?: number | null;
    };
    location: {
      cityCode?: number | null;
      city: string;
      state?: string | null;
      neighborhood?: string | null;
    };
    photos?: unknown[] | null;
    attributes?: { label: string; value: string | number; unit?: string | null }[] | null;
    publishedAt: string;
    availabilityCheckedAt?: string | null;
    updatedAt: string;
    shareWithAgents?: unknown;
  };
  if (hasInvalidText(source)) return { ok: false, reason: "invalid_text", offerId };
  const urlCheck = checkOfferUrl(source.url, options.siteBaseUrl, options.localMode);
  if (urlCheck !== "ok") return { ok: false, reason: urlCheck, offerId };

  const dates = [source.publishedAt, source.updatedAt, source.availabilityCheckedAt ?? null]
    .filter((d): d is string => d !== null)
    .map((d) => new Date(d));
  // O ano 0000 é uma data válida no JavaScript, mas o PostgreSQL a recusa.
  if (dates.some((d) => Number.isNaN(d.getTime()) || d.getUTCFullYear() < 1)) {
    return { ok: false, reason: "invalid", offerId };
  }
  const now = options.now ?? new Date();
  const notAfterNow = (date: Date): Date => (date.getTime() > now.getTime() ? now : date);
  const availability = toDate(source.availabilityCheckedAt ?? null);

  let payload: Record<string, unknown> = source;
  let discardedPhotos = 0;
  if (Array.isArray(source.photos)) {
    const kept = source.photos.filter(
      (photo) => checkPhoto.Check(photo) && isPhotoUrl((photo as { url: string }).url, options),
    );
    discardedPhotos = source.photos.length - kept.length;
    if (discardedPhotos > 0) payload = { ...source, photos: kept };
  }

  const attributesText = (source.attributes ?? [])
    .map((a) => [a.label, String(a.value), a.unit ?? ""].join(" ").trim())
    .join(" ");

  return {
    ok: true,
    offer: {
      offerId: source.id.toLowerCase(),
      propertyId: source.propertyId.toLowerCase(),
      purpose: source.purpose,
      type: source.property.type,
      priceCents: source.priceCents,
      bedrooms: bedroomsColumn(source.property.bedrooms),
      shareWithAgents: source.shareWithAgents === true,
      title: source.property.title,
      description: source.property.description ?? "",
      neighborhood: source.location.neighborhood ?? null,
      cityCode: ibgeCode(source.location.cityCode),
      city: source.location.city,
      state: source.location.state ?? null,
      attributesText,
      publishedAt: notAfterNow(toDate(source.publishedAt) as Date),
      availabilityCheckedAt: availability && notAfterNow(availability),
      sourceUpdatedAt: notAfterNow(toDate(source.updatedAt) as Date),
      payload,
      payloadHash: payloadHash(options.version, payload),
      discardedPhotos,
    },
  };
}

export interface CheckedFeed {
  valid: ValidOffer[];
  rejected: { offerId: string | null; reason: OfferRejection }[];
  discardedPhotos: number;
  /**
   * A resposta trouxe a marca shareWithAgents, isto é, o site autorizou agentes (ADR-015,
   * item 5); null sem ofertas, que não diz nada. Conta também a oferta recusada.
   */
  agentsAuthorized: boolean | null;
}

/** A oferta traz a marca para agentes, `true` ou `false`? Outro valor vale como ausente. */
function hasAgentMark(raw: unknown): boolean {
  return (
    raw !== null &&
    typeof raw === "object" &&
    typeof (raw as { shareWithAgents?: unknown }).shareWithAgents === "boolean"
  );
}

/** Confere todas as ofertas de uma resposta; ids repetidos nela ficam com a primeira. */
export function checkFeedOffers(
  envelope: FeedEnvelope,
  options: Omit<OfferCheckOptions, "version">,
): CheckedFeed {
  const valid: ValidOffer[] = [];
  const rejected: CheckedFeed["rejected"] = [];
  const seen = new Set<string>();
  let discardedPhotos = 0;
  for (const raw of envelope.offers) {
    const result = checkFeedOffer(raw, { ...options, version: envelope.version });
    if (!result.ok) {
      rejected.push({ offerId: result.offerId, reason: result.reason });
      continue;
    }
    if (seen.has(result.offer.offerId)) {
      rejected.push({ offerId: result.offer.offerId, reason: "duplicate_id" });
      continue;
    }
    seen.add(result.offer.offerId);
    discardedPhotos += result.offer.discardedPhotos;
    valid.push(result.offer);
  }
  const agentsAuthorized = envelope.offers.length > 0 ? envelope.offers.some(hasAgentMark) : null;
  return { valid, rejected, discardedPhotos, agentsAuthorized };
}
