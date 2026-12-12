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

describe("job publish do CI", () => {
  const workflow = parse(
    readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"),
  );

  it("só roda em push e depois de todos os outros jobs que rodam em push", () => {
    const { publish, demo, ...others } = workflow.jobs;
    expect(demo.if).toBe("github.event_name == 'pull_request'");
    expect(publish.if).toContain("github.event_name == 'push' &&");
    expect([...publish.needs].sort()).toEqual(Object.keys(others).sort());
    expect(workflow.on.push).toEqual({ branches: ["develop"], tags: ["v*"] });
    expect(Object.keys(workflow.on).sort()).toEqual(["pull_request", "push"]);
  });

  it("publica uma execução por vez, sem descartar as que esperam", () => {
    expect(workflow.jobs.publish.concurrency).toEqual({ group: "publish-image", queue: "max" });
  });

  it("é o único com permissão de escrita", () => {
    expect(workflow.permissions).toEqual({ contents: "read" });
    for (const [name, job] of Object.entries<{ permissions?: object }>(workflow.jobs)) {
      expect(job.permissions, name).toEqual(
        name === "publish" ? { contents: "read", packages: "write" } : undefined,
      );
    }
  });
});
