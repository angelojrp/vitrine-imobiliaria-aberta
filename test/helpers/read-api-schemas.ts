import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";

/**
 * Contrato da API de leitura (docs/api/leitura-v1.openapi.json). Aqui os objetos ficam
 * **fechados**: quem consome ignora campo desconhecido, mas a vitrine só pode mandar o que o
 * contrato descreve, e um campo a mais reprova o teste.
 */

type Json = Record<string, unknown>;

interface Operation {
  get: {
    responses: Record<
      string,
      { content: { "application/json": { examples?: Record<string, { value: unknown }> } } }
    >;
  };
}

export const CONTRACT = JSON.parse(
  readFileSync(new URL("../../docs/api/leitura-v1.openapi.json", import.meta.url), "utf8"),
) as { info: { version: string }; paths: Record<string, Operation>; components: Json };

function close(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(close);
  if (node === null || typeof node !== "object") return node;
  const out = Object.fromEntries(Object.entries(node).map(([key, value]) => [key, close(value)]));
  return out.type === "object" && out.properties ? { ...out, additionalProperties: false } : out;
}

const ajv = new Ajv2020({ allErrors: true, strict: false, validateFormats: false });
ajv.addSchema({ $id: "contract", components: close(CONTRACT.components) });

/** Erros do documento contra a resposta `status` da rota; lista vazia quando passa. */
export function contractErrors(path: string, status: number, document: unknown): string[] {
  const response = CONTRACT.paths[path]?.get.responses[String(status)];
  if (!response) return [`resposta ${status} de ${path} fora do contrato`];
  const { schema } = response.content["application/json"] as unknown as {
    schema: { $ref: string };
  };
  const validate = ajv.compile({ $ref: `contract${schema.$ref}` });
  return validate(document)
    ? []
    : (validate.errors ?? []).map((e) => `${e.instancePath || "/"} ${e.message ?? ""}`);
}

export const CONTRACT_EXAMPLES = Object.entries(CONTRACT.paths).flatMap(([path, operation]) =>
  Object.entries(operation.get.responses["200"]?.content["application/json"].examples ?? {}).map(
    ([name, { value }]) => [path, name, value] as const,
  ),
);
