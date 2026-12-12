/**
 * Tags da imagem publicada no GitHub Container Registry.
 *
 * - Push no `develop`: `sha-<commit>` (fixa) e `develop` (móvel).
 * - Tag `v1.2.3` do git: `1.2.3` (fixa) e `1.2`, `1` e `latest` (móveis).
 * - Tag de pré-lançamento (`v1.2.3-rc.1`): só `1.2.3-rc.1`.
 *
 * Uma tag móvel nunca volta para trás: `develop` só vale para o último commit da branch,
 * e `1.2`, `1` e `latest`, para a maior versão de cada faixa. Assim, uma execução antiga
 * que termina depois, ou a correção de uma versão anterior, não derruba a mais nova.
 *
 * Uso: node scripts/image-tags.ts <fixed | moving>, com GITHUB_REF e GITHUB_SHA. Imprime
 * uma tag por linha. Roda direto no Node.js 24, sem `npm ci`.
 */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const DEVELOP_REF = "refs/heads/develop";
const TAG_PREFIX = "refs/tags/v";
const NUMBER = "(0|[1-9]\\d*)";
const VERSION = new RegExp(`^${NUMBER}\\.${NUMBER}\\.${NUMBER}(-[0-9A-Za-z.-]+)?$`);

interface Version {
  text: string;
  numbers: [number, number, number];
  prerelease: boolean;
}

function parseVersion(text: string): Version | null {
  const match = VERSION.exec(text);
  if (!match) return null;
  return {
    text,
    numbers: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] !== undefined,
  };
}

function versionOf(ref: string): Version {
  const version = ref.startsWith(TAG_PREFIX) ? parseVersion(ref.slice(TAG_PREFIX.length)) : null;
  if (!version) {
    throw new Error(`${ref}: só o develop e tags vX.Y.Z (ou vX.Y.Z-rc.1) publicam imagem`);
  }
  return version;
}

function isNewer(a: Version, b: Version): boolean {
  for (const index of [0, 1, 2] as const) {
    if (a.numbers[index] !== b.numbers[index]) return a.numbers[index] > b.numbers[index];
  }
  return false;
}

/** Tag que identifica esta publicação e não muda de imagem depois. */
export function fixedTag(ref: string, sha: string): string {
  return ref === DEVELOP_REF ? `sha-${sha}` : versionOf(ref).text;
}

/** Tags móveis que passam a apontar para esta publicação, dadas as refs atuais do remoto. */
export function movingTags(ref: string, sha: string, remoteRefs: Map<string, string>): string[] {
  if (ref === DEVELOP_REF) return remoteRefs.get(DEVELOP_REF) === sha ? ["develop"] : [];

  const version = versionOf(ref);
  if (version.prerelease) return [];
  const newer = [...remoteRefs.keys()]
    .filter((name) => name.startsWith(TAG_PREFIX))
    .map((name) => parseVersion(name.slice(TAG_PREFIX.length)))
    .filter((other) => other !== null)
    .filter((other) => !other.prerelease && isNewer(other, version));

  const [major, minor] = version.numbers;
  const sameMajor = newer.filter((other) => other.numbers[0] === major);
  const tags: string[] = [];
  if (!sameMajor.some((other) => other.numbers[1] === minor)) tags.push(`${major}.${minor}`);
  // Sem a tag `0`: antes da 1.0.0, uma versão menor pode ser incompatível.
  if (major > 0 && sameMajor.length === 0) tags.push(`${major}`);
  if (newer.length === 0) tags.push("latest");
  return tags;
}

/** Saída do `git ls-remote`: nome da ref → commit (ou objeto da tag). */
export function parseLsRemote(output: string): Map<string, string> {
  const refs = new Map<string, string>();
  for (const line of output.split("\n")) {
    const [sha, name] = line.split("\t");
    if (sha && name) refs.set(name, sha);
  }
  return refs;
}

function main(): void {
  const mode = process.argv[2];
  const { GITHUB_REF: ref, GITHUB_SHA: sha } = process.env;
  if (!ref || !sha) throw new Error("defina GITHUB_REF e GITHUB_SHA");
  if (mode === "fixed") {
    console.log(fixedTag(ref, sha));
  } else if (mode === "moving") {
    const args = ["ls-remote", "--refs", "origin", DEVELOP_REF, "refs/tags/v*"];
    const remote = parseLsRemote(execFileSync("git", args, { encoding: "utf8" }));
    for (const tag of movingTags(ref, sha, remote)) console.log(tag);
  } else {
    throw new Error("uso: node scripts/image-tags.ts <fixed | moving>");
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
