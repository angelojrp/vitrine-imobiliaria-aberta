import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { fixedTag, movingTags, parseLsRemote } from "../scripts/image-tags.js";

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const DEVELOP = "refs/heads/develop";

function remote(...versions: string[]): Map<string, string> {
  return new Map(versions.map((version) => [`refs/tags/${version}`, OTHER]));
}

describe("tags da imagem: develop", () => {
  it("publica sha-<commit> e move develop quando o commit é o último da branch", () => {
    expect(fixedTag(DEVELOP, SHA)).toBe(`sha-${SHA}`);
    expect(movingTags(DEVELOP, SHA, new Map([[DEVELOP, SHA]]))).toEqual(["develop"]);
  });

  it("não volta a tag develop para um commit antigo", () => {
    expect(movingTags(DEVELOP, SHA, new Map([[DEVELOP, OTHER]]))).toEqual([]);
  });
});

describe("tags da imagem: versões", () => {
  it.each([
    ["v1.2.3", ["v1.2.3"], ["1.2", "1", "latest"]],
    ["v0.1.0", ["v0.1.0"], ["0.1", "latest"]],
    // Correção de uma faixa antiga: não mexe no que já é mais novo.
    ["v1.2.4", ["v1.2.4", "v1.3.0"], ["1.2"]],
    ["v1.3.1", ["v1.3.1", "v2.0.0"], ["1.3", "1"]],
    ["v1.2.3", ["v1.2.3", "v1.2.4"], []],
    // Ordem numérica; pré-lançamentos e tags fora do padrão não contam.
    ["v1.10.0", ["v1.9.0", "v1.10.0"], ["1.10", "1", "latest"]],
    ["v1.2.3", ["v1.2.3", "v2.0.0-rc.1", "v9"], ["1.2", "1", "latest"]],
    ["v2.0.0-rc.1", ["v1.2.3", "v2.0.0-rc.1"], []],
  ])("%s com %j no remoto move %j", (tag, tags, expected) => {
    expect(fixedTag(`refs/tags/${tag}`, SHA)).toBe(tag.slice(1));
    expect(movingTags(`refs/tags/${tag}`, SHA, remote(...tags))).toEqual(expected);
  });

  it.each(["refs/tags/v1", "refs/tags/v1.2", "refs/tags/v01.2.3", "refs/tags/vitrine"])(
    "recusa %s",
    (ref) => {
      expect(() => fixedTag(ref, SHA)).toThrow(/vX\.Y\.Z/);
    },
  );

  it("recusa outras branches e PRs", () => {
    expect(() => fixedTag("refs/pull/1/merge", SHA)).toThrow();
    expect(() => movingTags("refs/heads/main", SHA, new Map())).toThrow();
  });
});

it("lê a saída do git ls-remote", () => {
  const output = `${SHA}\t${DEVELOP}\n${OTHER}\trefs/tags/v1.0.0\n`;
  expect([...parseLsRemote(output)]).toEqual([
    [DEVELOP, SHA],
    ["refs/tags/v1.0.0", OTHER],
  ]);
});

describe("publicação no CI", () => {
  const workflow = parse(
    readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"),
  );

  const { checks, test, image, demo, publish, ...demoJobs } = workflow.jobs;
  const demoBuild = demoJobs["demo-build"];
  const demoPublish = demoJobs["demo-publish"];
  const steps = (job: { steps: { name?: string; uses?: string; run?: string }[] }) =>
    job.steps.map(({ name, uses, run }) => name ?? uses ?? run ?? "");

  it("só roda em push e depois de todos os outros jobs que rodam em push", () => {
    expect(checks && test && image).toBeTruthy();
    expect(Object.keys(demoJobs).sort()).toEqual(["demo-build", "demo-publish"]);
    expect(demo.if).toBe("github.event_name == 'pull_request'");
    expect(publish.if).toContain("github.event_name == 'push' &&");
    expect([...publish.needs].sort()).toEqual(["checks", "image", "test"]);
    expect(workflow.on.push).toEqual({ branches: ["develop"], tags: ["v*"] });
    expect(Object.keys(workflow.on).sort()).toEqual(["pull_request", "push"]);
  });

  it("publica uma execução por vez, sem descartar as que esperam", () => {
    expect(publish.concurrency).toEqual({ group: "publish-image", queue: "max" });
    expect(demoPublish.concurrency).toEqual({ group: "publish-demo-image", queue: "max" });
  });

  it("só os jobs de publicação, que nunca rodam em PR, têm permissão de escrita", () => {
    expect(workflow.permissions).toEqual({ contents: "read" });
    const publishing = ["publish", "demo-build", "demo-publish"];
    for (const [name, job] of Object.entries<{ if?: string; permissions?: object }>(
      workflow.jobs,
    )) {
      expect(job.permissions, name).toEqual(
        publishing.includes(name) ? { contents: "read", packages: "write" } : undefined,
      );
    }
  });

  it("a demonstração só é publicada numa release, e a produção, também no develop", () => {
    expect(publish.if).not.toContain("refs/tags");
    for (const job of [demoBuild, demoPublish]) {
      expect(job.if).toBe(`startsWith(github.ref, 'refs/tags/v') && ${publish.if}`);
    }
  });

  it("a demonstração vem depois da produção, e a produção não depende dela", () => {
    expect(demoBuild.needs).toEqual(["publish"]);
    expect(demoPublish.needs).toEqual(["publish", "demo-build"]);
    expect(demoBuild.env.VITRINE_IMAGE).toMatch(/@\$\{\{ needs\.publish\.outputs\.digest \}\}$/);
  });

  it("a demonstração é conferida em cada arquitetura, em runner nativo, antes do envio", () => {
    for (const job of [demo, demoBuild]) {
      expect(job.strategy.matrix.include).toEqual([
        { arch: "amd64", runner: "ubuntu-24.04" },
        { arch: "arm64", runner: "ubuntu-24.04-arm" },
      ]);
      expect(job["runs-on"]).toMatch(/^\$\{\{ matrix\.runner \}\}$/);
    }
    const order = steps(demoBuild);
    const check = order.findIndex((step) => step.startsWith("Sobe a demonstração"));
    expect(demoBuild.steps[check].run).toBe("make demo-check");
    expect(check).toBeGreaterThan(0);
    expect(order.findIndex((step) => step.startsWith("docker/login-action"))).toBeGreaterThan(
      check,
    );
    expect(order.findIndex((step) => step.startsWith("Envia"))).toBeGreaterThan(check);
  });
});
