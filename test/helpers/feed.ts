import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { MockAgent } from "undici";

/**
 * Feed v2 fictício dos testes (test/fixtures/feed-v2/feed.json): uma página com três
 * ofertas de um site em imobiliaria.example.com, com dados inventados. `feedFixture(origin)` troca
 * o domínio pelo do site conectado no teste.
 */

export const FIXTURE_ORIGIN = "https://imobiliaria.example.com";

/** Caminho do feed nas instalações simuladas (o feed_endpoint dos metadados). */
export const FEED_PATH = "/api/marketplace/v2/offers";

/** Casa com qualquer página do feed no MockAgent, com `limit` e `cursor` na query. */
export const anyFeedPage = (path: string) => path.split("?")[0] === FEED_PATH;

const FIXTURE = readFileSync(new URL("../fixtures/feed-v2/feed.json", import.meta.url), "utf8");

export interface FixtureOffer extends Record<string, unknown> {
  id: string;
  url: string;
  priceCents: number;
  property: Record<string, unknown> & { title: string; description: string | null };
  location: Record<string, unknown>;
  photos: Record<string, unknown>[] | null;
}

export interface FixtureFeed extends Record<string, unknown> {
  version: string;
  advertiser: Record<string, unknown>;
  offers: FixtureOffer[];
  nextCursor: string | null;
}

export function feedFixture(origin = FIXTURE_ORIGIN): FixtureFeed {
  const host = new URL(origin).host;
  return JSON.parse(FIXTURE.replaceAll("imobiliaria.example.com", host)) as FixtureFeed;
}

const OPENAPI = JSON.parse(
  readFileSync(
    new URL("../fixtures/marketplace-v1/marketplace-feed-v2.openapi.json", import.meta.url),
    "utf8",
  ),
) as {
  paths: Record<
    string,
    {
      get: {
        responses: {
          "200": {
            content: {
              "application/json": { schema: object; examples: Record<string, { value: unknown }> };
            };
          };
        };
      };
    }
  >;
};

const response200 = (OPENAPI.paths[FEED_PATH] as (typeof OPENAPI.paths)[string]).get.responses[
  "200"
].content["application/json"];

/** Exemplos da resposta 200 do próprio OpenAPI: a primeira e a última página. */
export const OPENAPI_EXAMPLES = Object.entries(response200.examples).map(
  ([name, example]) => [name, example.value] as const,
);

const ajv = new Ajv2020({ allErrors: true, validateFormats: false, strict: false });
const validateResponse = ajv.compile(response200.schema);

/** Erros do schema da resposta 200 do OpenAPI (lista vazia quando passa). */
export function openapiErrors(document: unknown): string[] {
  return validateResponse(document)
    ? []
    : (validateResponse.errors ?? []).map((e) => `${e.instancePath || "/"} ${e.message ?? ""}`);
}

export interface FeedRequest {
  authorization: string | undefined;
  limit: string | null;
  cursor: string | null;
}

/**
 * Responde um pedido ao feed do site no MockAgent uma vez, qualquer que seja a página (a
 * página ou a leitura seguinte precisa de outra chamada). Guarda o que foi pedido.
 */
export function mockFeed(
  agent: MockAgent,
  origin: string,
  reply: { status?: number; body: unknown } | { status: number; raw: string },
): FeedRequest[] {
  const requests: FeedRequest[] = [];
  agent
    .get(origin)
    .intercept({ path: anyFeedPage, method: "GET" })
    .reply((opts) => {
      const headers = opts.headers as Record<string, string>;
      const query = new URL(opts.path, origin).searchParams;
      requests.push({
        authorization: headers.authorization,
        limit: query.get("limit"),
        cursor: query.get("cursor"),
      });
      const data = "raw" in reply ? reply.raw : JSON.stringify(reply.body);
      return {
        statusCode: reply.status ?? 200,
        data,
        responseOptions: { headers: { "content-type": "application/json" } },
      };
    });
  return requests;
}

/** Oferta fictícia nova a partir da terceira do fixture (o terreno), com outro id. */
export function extraOffer(origin: string, sequence: number): FixtureOffer {
  const land = feedFixture(origin).offers[2] as FixtureOffer;
  return { ...land, id: `6f1c2a7e-0000-4000-8000-${String(sequence).padStart(12, "0")}` };
}

/** Uma página do feed com estas ofertas; `nextCursor` null é a última. */
export function feedPage(
  origin: string,
  offers: FixtureOffer[],
  nextCursor: string | null,
): FixtureFeed {
  return { ...feedFixture(origin), offers, nextCursor };
}
