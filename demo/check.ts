/**
 * Confere a demonstração no ar (#108), por HTTP, como um navegador: um só pote de cookies
 * para as quatro portas. Roda dentro do contêiner, chamado por check.sh.
 *
 * Uso: node check.ts
 */
import http from "node:http";
import { OPERATOR_PATH, SITES, siteUrl, VITRINE_URL } from "./sites.ts";

const cookies = new Map<string, string>();

interface Page {
  status: number;
  type: string;
  location: string | null;
  html: string;
}

async function open(url: string, form?: Record<string, string>): Promise<Page> {
  const response = await fetch(url, {
    redirect: "manual",
    headers: {
      cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join("; "),
      ...(form ? { origin: new URL(url).origin } : {}),
    },
    ...(form ? { method: "POST", body: new URLSearchParams(form) } : {}),
  });
  for (const line of response.headers.getSetCookie()) {
    const [, name, value] = /^([^=]+)=([^;]*)/.exec(line) ?? [];
    if (name) cookies.set(name, value ?? "");
  }
  return {
    status: response.status,
    type: response.headers.get("content-type") ?? "",
    location: response.headers.get("location"),
    html: await response.text(),
  };
}

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function page(url: string, ...texts: string[]): Promise<string> {
  const { status, html } = await open(url);
  expect(status === 200, `${url}: ${status}`);
  for (const text of texts) expect(html.includes(text), `${url}: falta "${text}"`);
  return html;
}

const all = (html: string, pattern: RegExp) => [
  ...new Set([...html.matchAll(pattern)].map((match) => match[1] ?? "")),
];

/** Todas as ofertas da busca, com anunciante, fotos e o anúncio no site de origem. */
async function checkOffers(): Promise<void> {
  const notice = "os imóveis e as imagens são fictícios";
  await page(`${VITRINE_URL}/`, notice);
  const offers = new Set<string>();
  for (let next: string | undefined = "/busca"; next; ) {
    const html: string = await page(VITRINE_URL + next, notice);
    for (const link of all(html, /href="(\/imovel\/[^"#?]+)"/g)) offers.add(link);
    next = /rel="next" href="([^"]+)"/.exec(html)?.[1]?.replaceAll("&amp;", "&");
  }
  const found = new Map(SITES.map((site) => [site.identity.name, 0]));
  for (const offer of offers) {
    const html = await page(VITRINE_URL + offer, notice);
    const site = SITES.find(({ identity }) =>
      html.includes(`rel="noopener">${identity.name}<span`),
    );
    expect(site, `${offer}: anunciante desconhecido`);
    found.set(site.identity.name, (found.get(site.identity.name) ?? 0) + 1);
    // As fotos são as cópias da vitrine (ADR-011): nenhuma vem do site do anunciante.
    expect(!/<img[^>]+src="http:/.test(html), `${offer}: foto de fora da vitrine`);
    const photos = all(html, /<img[^>]+src="(\/fotos\/[^"]+)"/g);
    expect(photos.length > 0, `${offer}: sem fotos`);
    for (const photo of photos) {
      const { status, type } = await open(VITRINE_URL + photo);
      expect(status === 200 && type.startsWith("image/"), `${photo}: ${status} ${type}`);
    }
    const listing = all(html, /href="(http:\/\/localhost:300[123]\/[^"]+)"/g);
    expect(listing.length > 0, `${offer}: sem link para o site do anunciante`);
    for (const url of listing) await page(url);
  }
  for (const [name, total] of found) {
    expect(total > 0, `nenhuma oferta de ${name} na vitrine`);
    console.log(`${name}: ${total} ofertas, com fotos e links`);
  }
}

/** Entra nos quatro painéis e só depois confere cada um: nenhuma entrada encerra a outra. */
async function checkPanels(): Promise<void> {
  await page(VITRINE_URL + OPERATOR_PATH);
  for (const site of SITES) {
    const url = siteUrl(site);
    await page(`${url}/`, "Site de demonstração", site.identity.name);
    const html = await page(`${url}/demonstracao`, `no painel da ${site.identity.name}`);
    const csrf = /name="_csrf" value="([^"]+)"/.exec(html)?.[1];
    expect(csrf, `${url}/demonstracao: sem formulário`);
    const entry = await open(`${url}/demonstracao/entrar/dono`, { _csrf: csrf });
    expect(entry.location === "/painel", `${url}: entrada recusada (${entry.status})`);
  }
  await page(
    `${VITRINE_URL}/painel/sites`,
    "os imóveis e as imagens são fictícios",
    ...SITES.map(({ identity }) => identity.name),
  );
  for (const site of SITES) {
    await page(`${siteUrl(site)}/painel`);
    await page(`${siteUrl(site)}/painel/contatos`, "Helena Exemplo");
    await page(`${siteUrl(site)}/painel/agenda`, "Lucas Modelo");
  }
  console.log("os quatro painéis ficam abertos ao mesmo tempo, com movimento nos três sites");
}

/** "Anuncie seu imóvel" leva a uma explicação, sem formulário. */
async function checkConnect(): Promise<void> {
  await page(`${VITRINE_URL}/`, 'href="/conectar"');
  const html = await page(`${VITRINE_URL}/conectar`, "não faz parte da demonstração");
  expect(!/<form[^>]+action="\/conectar"/.test(html), "/conectar ainda tem o formulário");
}

/**
 * Um pedido que chega por outro nome (túnel, proxy) é recusado nas quatro portas e nas
 * entradas sem senha.
 */
async function checkLocalOnly(): Promise<void> {
  const sites = SITES.map(siteUrl);
  const entries = [VITRINE_URL + OPERATOR_PATH, ...sites.map((url) => `${url}/demonstracao`)];
  for (const url of [VITRINE_URL, ...sites, ...entries]) {
    // fetch não deixa trocar o Host.
    const status = await new Promise<number | undefined>((resolve, reject) => {
      http
        .get(url, { headers: { host: "demonstracao.example.com" } }, (response) => {
          response.resume();
          resolve(response.statusCode);
        })
        .on("error", reject);
    });
    expect(status === 403, `${url} respondeu ${status} a um endereço público`);
  }
  console.log("endereço público recusado nas quatro portas e nas entradas dos painéis");
}

await checkOffers();
await checkPanels();
await checkConnect();
await checkLocalOnly();
