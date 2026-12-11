import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { MockAgent } from "undici";

/**
 * Feed v1 fictício dos testes (test/fixtures/feed-v1/feed.json): três ofertas de um
 * site em imobiliaria.example.com, com dados inventados. `feedFixture(origin)` troca
 * o domínio pelo do site conectado no teste.
 */

export const FIXTURE_ORIGIN = "https://imobiliaria.example.com";

const FIXTURE = readFileSync(new URL("../fixtures/feed-v1/feed.json", import.meta.url), "utf8");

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
}

export function feedFixture(origin = FIXTURE_ORIGIN): FixtureFeed {
  const host = new URL(origin).host;
  return JSON.parse(FIXTURE.replaceAll("imobiliaria.example.com", host)) as FixtureFeed;
}

const OPENAPI = JSON.parse(
  readFileSync(
    new URL("../fixtures/marketplace-v1/marketplace-feed-v1.openapi.json", import.meta.url),
    "utf8",
  ),
) as {
  paths: Record<
    string,
    {
      get: {
        responses: {
          "200": { content: { "application/json": { schema: object; example: unknown } } };
        };
      };
    }
  >;
};

const response200 = (OPENAPI.paths["/api/marketplace/v1/offers"] as (typeof OPENAPI.paths)[string])
  .get.responses["200"].content["application/json"];

/** Exemplo da resposta 200 do próprio OpenAPI. */
export const OPENAPI_EXAMPLE = response200.example;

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
}

/**
 * Responde o feed do site no MockAgent uma vez (a leitura seguinte precisa de outra
 * chamada). Guarda o cabeçalho Authorization recebido.
 */
export function mockFeed(
  agent: MockAgent,
  origin: string,
  reply: { status?: number; body: unknown } | { status: number; raw: string },
): FeedRequest[] {
  const requests: FeedRequest[] = [];
  agent
    .get(origin)
    .intercept({ path: "/api/marketplace/v1/offers", method: "GET" })
    .reply((opts) => {
      const headers = opts.headers as Record<string, string>;
      requests.push({ authorization: headers.authorization });
      const data = "raw" in reply ? reply.raw : JSON.stringify(reply.body);
      return {
        statusCode: reply.status ?? 200,
        data,
        responseOptions: { headers: { "content-type": "application/json" } },
      };
    });
  return requests;
}
