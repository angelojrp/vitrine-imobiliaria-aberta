import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Modelo do projeto, também copiado para a imagem (Dockerfile). */
const MODEL_FILE = fileURLToPath(new URL("../../docs/modelos/termo-de-adesao.md", import.meta.url));

let cached: string | null = null;

/**
 * Ponto de partida do primeiro rascunho (ADR-012, item 6): o modelo de docs/modelos/, com o
 * link da política apontando para a da vitrine.
 */
export function termsModel(privacyUrl: string | null): string {
  cached ??= readFileSync(MODEL_FILE, "utf8").trim();
  return cached.replaceAll(
    "](politica-de-privacidade.md)",
    () => `](${privacyUrl ?? "/privacidade"})`,
  );
}
