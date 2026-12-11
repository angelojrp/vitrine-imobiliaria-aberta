/**
 * Normalização de nomes de municípios (ADR-005). A mesma função gera o `name_key` da
 * tabela do IBGE e normaliza o `city` do feed na resolução do município (src/places/resolve.ts, #44).
 */

/** Nome em minúsculas, sem acentos e sem pontuação, com espaços simples. */
export function nameKey(name: string): string {
  return name
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/['’`´]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Slug do município: o nome normalizado com hífens (ex.: "São João d'Aliança" → "sao-joao-dalianca"). */
export function municipalitySlug(name: string): string {
  return nameKey(name).replace(/ /g, "-");
}
