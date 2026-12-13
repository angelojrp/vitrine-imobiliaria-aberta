import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";

/** Esquemas da especificação v1 copiados em test/fixtures/marketplace-v1/. */
export type MarketplaceSchema =
  | "client-metadata-v1"
  | "marketplace-discovery-v1"
  | "installation-metadata-v1"
  | "token-response-v1"
  | "connection-status-v1"
  | "change-notice-v1"
  | "agent-search/input-v1"
  | "agent-search/result-v1";

const ajv = new Ajv2020({ allErrors: true, validateFormats: false });

/** Valida um documento; devolve os erros do Ajv (lista vazia quando passa). */
export function schemaErrors(schema: MarketplaceSchema, document: unknown): string[] {
  const file = new URL(`../fixtures/marketplace-v1/${schema}.schema.json`, import.meta.url);
  const validate = ajv.getSchema(schema) ?? compile(schema, file);
  return validate(document)
    ? []
    : (validate.errors ?? []).map((e) => `${e.instancePath || "/"} ${e.message ?? ""}`);
}

function compile(schema: MarketplaceSchema, file: URL) {
  ajv.addSchema(JSON.parse(readFileSync(file, "utf8")) as object, schema);
  const validate = ajv.getSchema(schema);
  if (!validate) throw new Error(`esquema ${schema} não carregou`);
  return validate;
}
