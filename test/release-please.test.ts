import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parse } from "yaml";

const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

const workflow = parse(read(".github/workflows/release-please.yml"));
const config = JSON.parse(read("release-please-config.json"));

it("roda só em push na main do repositório original, sem permissões no GITHUB_TOKEN", () => {
  const job = workflow.jobs["release-please"];
  expect(workflow.on).toEqual({ push: { branches: ["main"] } });
  expect(workflow.permissions).toEqual({});
  expect(job.permissions).toBeUndefined();
  expect(job.if).toBe("github.repository == 'angelojrp/vitrine-imobiliaria-aberta'");
});

it("usa a action fixada por SHA e o token próprio", () => {
  const steps: { uses?: string; with?: Record<string, string> }[] =
    workflow.jobs["release-please"].steps;
  const action = steps.find((step) => step.uses);
  expect(action?.uses).toMatch(/^googleapis\/release-please-action@[0-9a-f]{40}$/);
  expect(action?.with?.token).toMatch(/^\$\{\{ secrets\.RELEASE_PLEASE_TOKEN \}\}$/);
});

it("propõe versões só na main e, com a release criada, abre o back-merge para o develop", () => {
  const { "release-please": release, "back-merge": backMerge } = workflow.jobs;
  const action = release.steps.find((step: { uses?: string }) => step.uses);
  expect(action.with["target-branch"]).toBe("main");
  expect(backMerge.needs).toBe("release-please");
  expect(backMerge.if).toBe("needs.release-please.outputs.release_created == 'true'");
  expect(backMerge.permissions).toBeUndefined();
  expect(backMerge.steps[0].run).toContain("gh pr create --base develop --head main");
});

it("o CI roda nos PRs para a main, e um push nela não publica imagem", () => {
  const { on } = parse(read(".github/workflows/ci.yml"));
  expect(on.pull_request.branches).toContain("main");
  expect(on.push.branches).toEqual(["develop"]);
});

it("cria tags vX.Y.Z, sem o nome do pacote, como o scripts/image-tags.ts espera", () => {
  expect(config["include-component-in-tag"]).toBe(false);
  expect(config["include-v-in-tag"] ?? true).toBe(true);
});

it("começa na 0.1.0 sem prender as versões seguintes", () => {
  expect(config["initial-version"]).toBe("0.1.0");
  expect(config["bump-minor-pre-major"]).toBe(true);
  expect(JSON.stringify(config)).not.toContain('"release-as"');
});

it("o manifesto e o package.json têm a mesma versão", () => {
  const manifest = JSON.parse(read(".release-please-manifest.json"));
  expect(manifest).toEqual({ ".": JSON.parse(read("package.json")).version });
});
