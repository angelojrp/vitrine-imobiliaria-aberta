/**
 * Montagem da demonstração (#108): uma cópia da Imobiliária Aberta por imobiliária, com a
 * parte dela no pacote demo/, e o aviso de dados fictícios no painel da vitrine.
 *
 * A Imobiliária Aberta ainda não tem opções para cidade, prefixo dos cookies e restauração
 * parcial. Os ajustes são feitos no código compilado dela, um trecho por vez, e a montagem
 * **falha** se um trecho tiver mudado de versão.
 *
 * Uso: node build.ts <aplicação> <pacote demo/> <destino> <pasta da vitrine>
 */
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  type DemoSite,
  PACKAGE_CITY,
  PACKAGE_NAME,
  SAMPLE_SLOTS,
  type SampleOffer,
  SITES,
} from "./sites.ts";

interface PackageOffer {
  id: string;
  purpose: "sale" | "rent";
  shareOnMarketplace: boolean;
}
interface PackageProperty {
  id: string;
  location: { neighborhoodId: string | null };
  photos: { file: string }[];
  offers: PackageOffer[];
}
export interface PackageData {
  site: Record<string, unknown>;
  neighborhoods: { id: string }[];
  properties: PackageProperty[];
}
export interface PackageManifest {
  siteName: string;
  counts: Record<string, number>;
}

/** Troca um trecho que precisa existir exatamente uma vez. */
export function swap(text: string, from: string, to: string): string {
  const found = text.split(from).length - 1;
  if (found !== 1) throw new Error(`esperava 1 vez, achei ${found}: ${from}`);
  return text.replace(from, () => to);
}

/** A parte de uma imobiliária no pacote, com todas as ofertas compartilhadas com a vitrine. */
export function splitPackage(
  data: PackageData,
  manifest: PackageManifest,
  site: DemoSite,
): { data: PackageData; manifest: PackageManifest } {
  const { name } = site.identity;
  const own = JSON.parse(
    JSON.stringify(data)
      .replaceAll(PACKAGE_NAME, name)
      .replaceAll(PACKAGE_CITY.name, site.city.name)
      .replaceAll(String(PACKAGE_CITY.code), String(site.city.code)),
  ) as PackageData;
  Object.assign(own.site, site.identity);
  own.properties = own.properties.filter(({ id }) => site.properties.includes(id.slice(0, 8)));
  if (own.properties.length !== site.properties.length) {
    throw new Error(`${name}: falta imóvel no pacote`);
  }
  const used = new Set(own.properties.map((property) => property.location.neighborhoodId));
  own.neighborhoods = own.neighborhoods.filter(({ id }) => used.has(id));
  const offers = own.properties.flatMap((property) => property.offers);
  for (const offer of offers) offer.shareOnMarketplace = true;
  const counts = {
    ...manifest.counts,
    properties: own.properties.length,
    offers: offers.length,
    photos: own.properties.reduce((total, property) => total + property.photos.length, 0),
    neighborhoods: own.neighborhoods.length,
  };
  return { data: own, manifest: { ...manifest, siteName: name, counts } };
}

/** SAMPLE_OFFERS com os imóveis da imobiliária. */
function sampleOffers(data: PackageData, sample: NonNullable<DemoSite["sample"]>): string {
  const resolve = ([prefix, purpose]: SampleOffer) => {
    const property = data.properties.find(({ id }) => id.startsWith(prefix));
    const offer = property?.offers.find((item) => item.purpose === purpose);
    if (!property || !offer) throw new Error(`oferta do exemplo não existe: ${prefix} ${purpose}`);
    return { propertyId: property.id, offerId: offer.id };
  };
  return JSON.stringify(
    Object.fromEntries(SAMPLE_SLOTS.map((slot) => [slot, resolve(sample[slot])])),
  );
}

const SAMPLE_BLOCK = /export const SAMPLE_OFFERS = \{[\s\S]*?\n\};/;

/**
 * Ajustes no código compilado da Imobiliária Aberta, por arquivo de dist/. `data` é a parte
 * da imobiliária no pacote.
 */
export function sitePatches(
  site: DemoSite,
  data: PackageData,
): Record<string, (code: string) => string> {
  const { city, sample } = site;
  const prefix = `imobiliaria${site.number}`;
  return {
    "demo/restore.js": (code) => {
      // A restauração de 2 em 2 horas continua, sem apagar a conexão com a vitrine.
      const kept = swap(
        code,
        "    marketplaceConnections,\n    feedOfferChanges,\n",
        "    feedOfferChanges,\n",
      );
      return swap(
        kept,
        `{ ibgeCode: ${PACKAGE_CITY.code}, name: "${PACKAGE_CITY.name}"`,
        `{ ibgeCode: ${city.code}, name: ${JSON.stringify(city.name)}`,
      );
    },
    "demo/sample.js": (code) => {
      const placed = swap(
        code,
        `const CITY_CODE = ${PACKAGE_CITY.code};`,
        `const CITY_CODE = ${city.code};`,
      );
      if (!sample) return placed;
      // Os exemplos citam imóveis que só a primeira tem: aqui, os desta imobiliária.
      const block = SAMPLE_BLOCK.exec(placed)?.[0];
      if (!block) throw new Error("SAMPLE_OFFERS não encontrado");
      const own = swap(
        placed,
        block,
        `export const SAMPLE_OFFERS = ${sampleOffers(data, sample)};`,
      );
      // Com menos imóveis, uma oferta serve a mais de um exemplo, mas só conta uma vez nos números.
      const once = swap(
        own,
        "Object.entries(SAMPLE_OFFERS)",
        "Object.entries(SAMPLE_OFFERS).filter(([, a], i, all) => all.findIndex(([, b]) => b.offerId === a.offerId) === i)",
      );
      return swap(once, "O condomínio aceita animais?", "Aceita financiamento?");
    },
    // localhost divide os cookies entre as portas: um prefixo por imobiliária, ou entrar
    // numa encerra a sessão da outra.
    "auth/auth.js": (code) =>
      swap(code, 'cookiePrefix: "imobiliaria-aberta"', `cookiePrefix: "${prefix}"`),
    "app.js": (code) => swap(code, ': "imobiliaria-aberta.csrf"', `: "${prefix}.csrf"`),
    "routes/demo.js": (code) =>
      swap(code, "no painel da Imobili\\u00E1ria Exemplo.", `no painel da ${site.identity.name}.`),
  };
}

const PANEL_NOTICE = `      <div class="notice notice-warning" role="note">
        <p><strong>Demonstração.</strong> As imobiliárias, os imóveis e as imagens são fictícios. Nada aqui fica guardado.</p>
      </div>
`;
const PANEL_MAIN = '    <main id="conteudo" class="panel-main" tabindex="-1">\n';

/** Aviso de dados fictícios em todas as páginas do painel (o tema só alcança as públicas). */
export function patchPanelLayout(layout: string): string {
  return swap(layout, PANEL_MAIN, PANEL_MAIN + PANEL_NOTICE);
}

function edit(file: string, change: (text: string) => string): void {
  try {
    writeFileSync(file, change(readFileSync(file, "utf8")));
  } catch (cause) {
    throw new Error(`não deu para ajustar ${file}`, { cause });
  }
}

function buildSite(site: DemoSite, app: string, demo: string, target: string): void {
  mkdirSync(target, { recursive: true });
  // Só dist/ muda; o resto da aplicação é o mesmo nas três.
  for (const entry of readdirSync(app)) {
    const from = path.join(app, entry);
    if (entry === "dist") cpSync(from, path.join(target, entry), { recursive: true });
    else symlinkSync(from, path.join(target, entry));
  }
  const read = (name: string) => JSON.parse(readFileSync(path.join(demo, name), "utf8"));
  const { data, manifest } = splitPackage(read("data.json"), read("manifest.json"), site);
  mkdirSync(path.join(target, "demo/media"), { recursive: true });
  writeFileSync(path.join(target, "demo/data.json"), JSON.stringify(data));
  writeFileSync(path.join(target, "demo/manifest.json"), JSON.stringify(manifest));
  for (const { file } of data.properties.flatMap((property) => property.photos)) {
    copyFileSync(path.join(demo, file), path.join(target, "demo", file));
  }
  for (const [file, change] of Object.entries(sitePatches(site, data))) {
    edit(path.join(target, "dist", file), change);
  }
  console.log(`${site.identity.name}: ${JSON.stringify(manifest.counts)}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [app, demo, out, vitrine] = process.argv.slice(2);
  if (!app || !demo || !out || !vitrine) {
    console.error("uso: node build.ts <aplicação> <pacote demo/> <destino> <pasta da vitrine>");
    process.exit(2);
  }
  for (const site of SITES) buildSite(site, app, demo, path.join(out, `imobiliaria${site.number}`));
  edit(path.join(vitrine, "templates/panel/layout.liquid"), patchPanelLayout);
}
