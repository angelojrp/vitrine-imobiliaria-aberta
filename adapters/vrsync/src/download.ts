import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";

/**
 * Download com limite de tamanho e de prazo. O endereço do arquivo VRSync é do operador; os das
 * fotos vêm **dentro** do arquivo, então eles nunca podem levar o adaptador, que fica na rede
 * interna, a um endereço privado: o nome é resolvido, conferido e conectado no mesmo passo.
 */

const blockedV4 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blockedV4.addSubnet(network, prefix, "ipv4");
}
/** No IPv6, só o espaço público (2000::/3), menos os trechos que embutem ou reservam endereços. */
const publicV6 = new BlockList();
publicV6.addSubnet("2000::", 3, "ipv6");
const blockedV6 = new BlockList();
for (const [network, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const) {
  blockedV6.addSubnet(network, prefix, "ipv6");
}

export function isPublicAddress(address: string): boolean {
  if (isIP(address) === 4) return !blockedV4.check(address, "ipv4");
  if (isIP(address) === 6) {
    return publicV6.check(address, "ipv6") && !blockedV6.check(address, "ipv6");
  }
  return false;
}

export class DownloadError extends Error {
  override name = "DownloadError";
}

const publicLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }).then(
    (addresses) => {
      const first = addresses[0];
      if (!first || addresses.some(({ address }) => !isPublicAddress(address))) {
        callback(new DownloadError("endereço privado ou reservado"), "", 4);
      } else if (options.all) {
        callback(null, addresses);
      } else {
        callback(null, first.address, first.family);
      }
    },
    (err: NodeJS.ErrnoException) => callback(err, "", 4),
  );
};

export interface DownloadOptions {
  maxBytes: number;
  timeoutMs: number;
  /**
   * Só endereços públicos: para o que vem do arquivo, e não do operador. Vale sempre para um
   * redirecionamento a outra origem.
   */
  publicOnly: boolean;
}

const MAX_REDIRECTS = 3;

function once(
  url: URL,
  options: DownloadOptions,
  signal: AbortSignal,
): Promise<{ body: Buffer } | { redirect: string }> {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new DownloadError("endereço que não é http nem https");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  // O Node não chama o lookup para um IP literal.
  if (options.publicOnly && isIP(host) !== 0 && !isPublicAddress(host)) {
    throw new DownloadError("endereço privado ou reservado");
  }
  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const request = send(
      url,
      { signal, ...(options.publicOnly ? { lookup: publicLookup } : {}) },
      (response) => {
        const status = response.statusCode ?? 0;
        if (status >= 300 && status < 400 && response.headers.location) {
          response.destroy();
          resolve({ redirect: response.headers.location });
          return;
        }
        if (status !== 200) {
          response.destroy();
          reject(new DownloadError(`HTTP ${status}`));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        response.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > options.maxBytes) {
            response.destroy(new DownloadError("acima do limite de tamanho"));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => {
          // Uma conexão cortada no meio também termina o fluxo em alguns casos.
          if (response.complete) resolve({ body: Buffer.concat(chunks) });
          else reject(new DownloadError("resposta incompleta"));
        });
        response.on("error", reject);
      },
    );
    request.on("error", reject);
    request.end();
  });
}

export async function download(raw: string, options: DownloadOptions): Promise<Buffer> {
  if (!URL.canParse(raw)) throw new DownloadError("endereço inválido");
  const signal = AbortSignal.timeout(options.timeoutMs);
  let url = new URL(raw);
  const { origin } = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    // Só a origem pedida é de confiança: para onde ela redireciona é escolha de terceiros.
    const publicOnly = options.publicOnly || url.origin !== origin;
    const result = await once(url, { ...options, publicOnly }, signal);
    if ("body" in result) return result.body;
    if (!URL.canParse(result.redirect, url.href))
      throw new DownloadError("redirecionamento inválido");
    url = new URL(result.redirect, url);
  }
  throw new DownloadError("redirecionamentos demais");
}
