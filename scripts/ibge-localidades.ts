/**
 * Atualiza a tabela de UFs e municípios do IBGE (ADR-005).
 *
 *   tsx scripts/ibge-localidades.ts baixar
 *     Baixa as localidades da API do IBGE e regrava data/ibge/states.csv e
 *     data/ibge/municipalities.csv. Os slugs já publicados são mantidos pelo código.
 *
 *   tsx scripts/ibge-localidades.ts migracao <arquivo.sql>
 *     Escreve no arquivo (criado antes com `drizzle-kit generate --custom`) o SQL que
 *     carrega os CSVs nas tabelas states e municipalities, com upsert pelo código.
 *     O slug de um município existente nunca é alterado.
 *
 * Use `make ibge`, que encadeia os dois passos.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { municipalitySlug, nameKey } from "../src/places/normalize.js";

const API = "https://servicodados.ibge.gov.br/api/v1/localidades";
const DATA_DIR = fileURLToPath(new URL("../data/ibge/", import.meta.url));
const STATES_CSV = `${DATA_DIR}states.csv`;
const MUNICIPALITIES_CSV = `${DATA_DIR}municipalities.csv`;

export interface StateRow {
  code: number;
  abbr: string;
  name: string;
}

export interface MunicipalityRow {
  code: number;
  name: string;
  state: string;
  slug: string;
  name_key: string;
}

// ── CSV ──────────────────────────────────────────────────────────────────────

function csvField(value: string | number): string {
  const text = String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv(header: string[], rows: (string | number)[][]): string {
  return `${[header, ...rows].map((r) => r.map(csvField).join(",")).join("\n")}\n`;
}

export function parseCsv(text: string): Record<string, string>[] {
  const records: string[][] = [];
  let field = "";
  let record: string[] = [];
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      record.push(field);
      field = "";
    } else if (ch === "\n") {
      record.push(field);
      records.push(record);
      record = [];
      field = "";
    } else field += ch;
  }
  if (field !== "" || record.length > 0) {
    record.push(field);
    records.push(record);
  }
  const [header, ...rows] = records;
  if (!header) return [];
  return rows.map((row) => Object.fromEntries(header.map((h, i) => [h, row[i] ?? ""])));
}

// ── Montagem das linhas ──────────────────────────────────────────────────────

/**
 * Gera as linhas dos municípios. Mantém o slug existente pelo código; um slug novo que
 * colide com outro da mesma UF recebe o código como sufixo.
 */
export function buildMunicipalityRows(
  items: { code: number; name: string; state: string }[],
  existingSlugs: Map<number, string> = new Map(),
): MunicipalityRow[] {
  const sorted = [...items].sort((a, b) => a.code - b.code);
  const taken = new Set<string>();
  for (const item of sorted) {
    const slug = existingSlugs.get(item.code);
    if (slug) taken.add(`${item.state}/${slug}`);
  }
  const baseCount = new Map<string, number>();
  for (const item of sorted) {
    if (existingSlugs.has(item.code)) continue;
    const key = `${item.state}/${municipalitySlug(item.name)}`;
    baseCount.set(key, (baseCount.get(key) ?? 0) + 1);
  }
  return sorted.map((item) => {
    let slug = existingSlugs.get(item.code);
    if (!slug) {
      const base = municipalitySlug(item.name);
      const key = `${item.state}/${base}`;
      slug = (baseCount.get(key) ?? 0) > 1 || taken.has(key) ? `${base}-${item.code}` : base;
      taken.add(`${item.state}/${slug}`);
    }
    return {
      code: item.code,
      name: item.name,
      state: item.state,
      slug,
      name_key: nameKey(item.name),
    };
  });
}

// ── SQL ──────────────────────────────────────────────────────────────────────

function sqlText(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export function buildMigrationSql(states: StateRow[], municipalities: MunicipalityRow[]): string {
  const stateValues = states
    .map((s) => `(${s.code}, ${sqlText(s.abbr)}, ${sqlText(s.name)})`)
    .join(",\n");
  const municipalityValues = municipalities
    .map(
      (m) =>
        `(${m.code}, ${sqlText(m.name)}, ${sqlText(m.state)}, ${sqlText(m.slug)}, ${sqlText(m.name_key)})`,
    )
    .join(",\n");
  return [
    "-- Gerado por scripts/ibge-localidades.ts a partir de data/ibge/ (ADR-005). Não edite à mão.",
    `INSERT INTO "states" ("code", "abbr", "name") VALUES\n${stateValues}\nON CONFLICT ("code") DO UPDATE SET "abbr" = EXCLUDED."abbr", "name" = EXCLUDED."name";`,
    "--> statement-breakpoint",
    `INSERT INTO "municipalities" ("code", "name", "state", "slug", "name_key") VALUES\n${municipalityValues}\nON CONFLICT ("code") DO UPDATE SET "name" = EXCLUDED."name", "state" = EXCLUDED."state", "name_key" = EXCLUDED."name_key";`,
    "",
  ].join("\n");
}

// ── Comandos ─────────────────────────────────────────────────────────────────

async function getJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`IBGE respondeu ${response.status} em ${url}`);
  return (await response.json()) as T;
}

function readExistingSlugs(): Map<number, string> {
  try {
    const rows = parseCsv(readFileSync(MUNICIPALITIES_CSV, "utf8"));
    return new Map(rows.map((r) => [Number(r.code), r.slug ?? ""]));
  } catch {
    return new Map();
  }
}

async function download(): Promise<void> {
  const states = await getJson<{ id: number; sigla: string; nome: string }[]>(`${API}/estados`);
  const municipalities = await getJson<
    { "municipio-id": number; "municipio-nome": string; "UF-sigla": string }[]
  >(`${API}/municipios?view=nivelado`);

  const stateRows = states
    .map((s) => ({ code: s.id, abbr: s.sigla, name: s.nome }))
    .sort((a, b) => a.code - b.code);
  const municipalityRows = buildMunicipalityRows(
    municipalities.map((m) => ({
      code: m["municipio-id"],
      name: m["municipio-nome"],
      state: m["UF-sigla"],
    })),
    readExistingSlugs(),
  );

  writeFileSync(
    STATES_CSV,
    toCsv(
      ["code", "abbr", "name"],
      stateRows.map((s) => [s.code, s.abbr, s.name]),
    ),
  );
  writeFileSync(
    MUNICIPALITIES_CSV,
    toCsv(
      ["code", "name", "state", "slug", "name_key"],
      municipalityRows.map((m) => [m.code, m.name, m.state, m.slug, m.name_key]),
    ),
  );
  console.log(`${stateRows.length} UFs e ${municipalityRows.length} municípios gravados.`);
}

function writeMigration(file: string | undefined): void {
  if (!file) throw new Error("informe o arquivo .sql da migração");
  const states = parseCsv(readFileSync(STATES_CSV, "utf8")).map((r) => ({
    code: Number(r.code),
    abbr: r.abbr ?? "",
    name: r.name ?? "",
  }));
  const municipalities = parseCsv(readFileSync(MUNICIPALITIES_CSV, "utf8")).map((r) => ({
    code: Number(r.code),
    name: r.name ?? "",
    state: r.state ?? "",
    slug: r.slug ?? "",
    name_key: r.name_key ?? "",
  }));
  writeFileSync(file, buildMigrationSql(states, municipalities));
  console.log(`Migração escrita em ${file}.`);
}

async function main(): Promise<void> {
  const [command, arg] = process.argv.slice(2);
  if (command === "baixar") await download();
  else if (command === "migracao") writeMigration(arg);
  else throw new Error("uso: tsx scripts/ibge-localidades.ts <baixar | migracao arquivo.sql>");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
