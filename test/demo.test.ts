import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type PackageData,
  type PackageManifest,
  patchPanelLayout,
  sitePatches,
  splitPackage,
  swap,
} from "../demo/build.js";
import { intercept, isLocalHost } from "../demo/local-only.js";
import { type DemoSite, SAMPLE_SLOTS, SITES } from "../demo/sites.js";

/** Imagem de demonstração (#108). A imagem montada é conferida por demo/check.sh. */

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");
const site = (number: number) => SITES.find((item) => item.number === number) as DemoSite;

/** Pacote com os imóveis das três, cada um com uma venda e um aluguel. */
const DATA: PackageData = {
  site: { name: "Imobiliária Exemplo", cities: ["Cidade Exemplo"], hours: "8h às 18h" },
  neighborhoods: [{ id: "usado" }, { id: "sem-imovel" }],
  properties: SITES.flatMap(({ properties }) => properties).map((prefix) => ({
    id: `${prefix}-0000-4000-8000-000000000000`,
    location: { neighborhoodId: "usado", cityCode: 5999999 },
    photos: [{ file: `media/${prefix}.webp` }],
    offers: (["sale", "rent"] as const).map((purpose) => ({
      id: `${prefix}-${purpose}`,
      purpose,
      shareOnMarketplace: false,
    })),
  })),
};
const MANIFEST: PackageManifest = { siteName: "Imobiliária Exemplo", counts: { team: 2 } };

describe("as três imobiliárias", () => {
  it("têm identidades e imóveis diferentes, em mais de um município", () => {
    const distinct = (values: unknown[]) => new Set(values).size;
    expect(SITES.map(({ number }) => number)).toEqual([1, 2, 3]);
    for (const field of ["name", "tagline", "color", "email", "whatsapp"] as const) {
      expect(distinct(SITES.map(({ identity }) => identity[field])), field).toBe(3);
    }
    expect(distinct(SITES.map(({ city }) => city.code))).toBeGreaterThanOrEqual(2);
    const properties = SITES.flatMap((item) => item.properties);
    expect(distinct(properties)).toBe(properties.length);
  });

  it("a divisão do pacote leva só os imóveis, os bairros e a cidade de cada uma", () => {
    const { data, manifest } = splitPackage(DATA, MANIFEST, site(2));
    expect(data.properties.map(({ id }) => id.slice(0, 8)).sort()).toEqual(
      [...site(2).properties].sort(),
    );
    expect(data.neighborhoods).toEqual([{ id: "usado" }]);
    expect(data.site).toMatchObject({ name: "Litoral Modelo Imóveis", cities: ["Porto Modelo"] });
    expect(JSON.stringify(data)).not.toMatch(/5999999|Cidade Exemplo|Imobiliária Exemplo/);
    expect(data.properties.flatMap((item) => item.offers).every((o) => o.shareOnMarketplace)).toBe(
      true,
    );
    expect(manifest).toEqual({
      siteName: "Litoral Modelo Imóveis",
      counts: { team: 2, properties: 4, offers: 8, photos: 4, neighborhoods: 1 },
    });
  });

  it("falha se um imóvel sair do pacote", () => {
    const data = { ...DATA, properties: DATA.properties.slice(1) };
    expect(() => splitPackage(data, MANIFEST, site(1))).toThrow(/falta imóvel/);
  });
});

describe("ajustes no código compilado da Imobiliária Aberta", () => {
  const SAMPLE = `export const SAMPLE_OFFERS = {
    casaQuintal: {
        offerId: "x",
    },
};
const CITY_CODE = 5999999;
const message = "O condomínio aceita animais?";
for (const [name, { offerId }] of Object.entries(SAMPLE_OFFERS)) {
}`;
  const patches = (number: number) => {
    const own = splitPackage(DATA, MANIFEST, site(number)).data;
    return (file: string, code: string) => sitePatches(site(number), own)[file]?.(code) ?? "";
  };

  it("um trecho que mudou ou se repetiu interrompe a montagem", () => {
    expect(swap("a b", "a", "$&")).toBe("$& b");
    expect(() => swap("a b", "c", "d")).toThrow(/achei 0/);
    expect(() => swap("a a", "a", "b")).toThrow(/achei 2/);
    for (const change of Object.values(sitePatches(site(1), DATA))) {
      expect(() => change("outra versão")).toThrow();
    }
  });

  it("a restauração deixa de apagar a conexão, e só ela", () => {
    const code = `const RESTORED_TABLES = [
    teamMembers,
    marketplaceConnections,
    feedOfferChanges,
    users,
];
const DEMO_CITY = { ibgeCode: 5999999, name: "Cidade Exemplo", stateCode: "EX" };`;
    const patched = patches(3)("demo/restore.js", code);
    expect(patched).not.toContain("marketplaceConnections");
    expect(patched).toContain("    teamMembers,\n    feedOfferChanges,\n    users,\n");
    expect(patched).toContain('{ ibgeCode: 5999997, name: "Vila Fictícia", stateCode: "EX" }');
  });

  it("cada imobiliária tem os próprios cookies", () => {
    const prefixes = SITES.map(
      ({ number }) =>
        patches(number)("auth/auth.js", 'cookiePrefix: "imobiliaria-aberta",') +
        patches(number)("app.js", '? "__Host-x" : "imobiliaria-aberta.csrf"'),
    );
    expect(new Set(prefixes).size).toBe(3);
    expect(prefixes.join()).not.toContain("imobiliaria-aberta");
  });

  it("o movimento fictício cita ofertas da própria imobiliária, e as repetidas contam uma vez", () => {
    expect(patches(1)("demo/sample.js", SAMPLE)).toBe(SAMPLE);
    for (const number of [2, 3]) {
      const patched = patches(number)("demo/sample.js", SAMPLE);
      const offers = JSON.parse(/SAMPLE_OFFERS = (\{.*\});/.exec(patched)?.[1] ?? "{}") as Record<
        string,
        { propertyId: string; offerId: string }
      >;
      expect(Object.keys(offers).sort()).toEqual([...SAMPLE_SLOTS].sort());
      for (const { propertyId } of Object.values(offers)) {
        expect(site(number).properties).toContain(propertyId.slice(0, 8));
      }
      // Um proprietário por imóvel.
      const owned = SAMPLE_SLOTS.slice(0, 4).map((slot) => offers[slot]?.propertyId);
      expect(new Set(owned).size).toBe(4);
      expect(offers.garden?.offerId).toMatch(/-rent$/);
      expect(offers.compacto?.offerId).toMatch(/-rent$/);
      expect(patched).toContain("b.offerId === a.offerId");
      expect(patched).not.toContain("animais");
    }
  });

  it("o painel do operador ganha o aviso de dados fictícios", () => {
    const layout = patchPanelLayout(read("templates/panel/layout.liquid"));
    expect(layout).toContain("os imóveis e as imagens são fictícios");
  });
});

describe("a demonstração só atende em localhost", () => {
  let server: http.Server;
  let port: number;
  beforeAll(async () => {
    server = http.createServer((_request, response) => response.end("painel"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => server.close());

  const status = (host: string, path = "/") =>
    new Promise<number | undefined>((resolve, reject) => {
      http
        .get({ host: "127.0.0.1", port, path, headers: { host } }, (response) => {
          response.resume();
          resolve(response.statusCode);
        })
        .on("error", reject);
    });

  it.each(["localhost", "localhost:3100", "127.0.0.1:3000", "[::1]:3000", "LOCALHOST"])(
    "aceita o Host %s",
    async (host) => {
      expect(isLocalHost(host)).toBe(true);
      expect(await status(host)).toBe(200);
    },
  );

  it.each([
    "vitrine.example.com",
    "localhost.example.com",
    "192.168.0.10:3000",
    "user@example.com",
    "a b",
  ])("recusa o Host %s antes da aplicação", async (host) => {
    expect(isLocalHost(host)).toBe(false);
    expect(await status(host)).toBe(403);
  });

  it("recusa o Host público também no que é tratado antes da aplicação", async () => {
    let calls = 0;
    intercept((request, response) => {
      if (request.url !== "/atalho") return false;
      calls += 1;
      response.writeHead(204).end();
      return true;
    });
    expect(await status("vitrine.example.com", "/atalho")).toBe(403);
    expect(calls).toBe(0);
    expect(await status("localhost", "/atalho")).toBe(204);
    expect(calls).toBe(1);
  });

  it("recusa a falta do Host", () => {
    expect(isLocalHost(undefined)).toBe(false);
    expect(isLocalHost("")).toBe(false);
  });

  it.each(["https://vitrine.example.com", "http://192.168.0.10:3000", "http://localhost:8080"])(
    "o contêiner não inicia com PUBLIC_URL=%s",
    (url) => {
      const run = spawnSync("bash", [path.join(ROOT, "demo/start.sh")], {
        env: { ...process.env, PUBLIC_URL: url },
        encoding: "utf8",
      });
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("não pode ser publicada");
      expect(run.stdout).toBe("");
    },
  );
});

describe("separação da imagem de produção", () => {
  it("nada da demonstração está no código, nos templates nem no contexto da imagem", () => {
    const files = ["src", "templates", "drizzle"].flatMap((dir) =>
      readdirSync(path.join(ROOT, dir), { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => path.join(entry.parentPath, entry.name)),
    );
    expect(files.length).toBeGreaterThan(50);
    for (const file of files) {
      expect(readFileSync(file, "utf8"), file).not.toMatch(/demonstracao\/|5999999|local-only/);
    }
    expect(read(".dockerignore").split("\n")).toContain("demo");
    expect(read("Dockerfile")).not.toMatch(/\bdemo\b/);
  });

  it("a Imobiliária Aberta vem numa versão fixa, por digest e por commit", () => {
    const dockerfile = read("demo/Dockerfile");
    expect(dockerfile).toMatch(/imobiliaria-aberta:\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/m);
    expect(dockerfile).toMatch(/^ARG IMOBILIARIA_COMMIT=[0-9a-f]{40}$/m);
  });
});
