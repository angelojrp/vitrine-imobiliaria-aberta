import { encode } from "uqr";

/**
 * QR code em SVG gerado no servidor (ADR-002, item 1). A matriz vem do `uqr` (JavaScript
 * puro, sem dependências); o SVG é montado aqui, só com `<path>` e atributos de
 * apresentação, e entregue como `data:` numa `<img>` (CSP do painel: img-src 'self' data:).
 */

/** SVG do QR code do texto, com margem de 4 módulos. */
export function qrSvg(text: string): string {
  const { data, size } = encode(text, { ecc: "M", border: 4 });
  let path = "";
  for (let y = 0; y < size; y++) {
    const row = data[y] ?? [];
    let x = 0;
    while (x < size) {
      if (!row[x]) {
        x++;
        continue;
      }
      // Junta os módulos escuros seguidos da linha num só retângulo.
      let end = x;
      while (end < size && row[end]) end++;
      path += `M${x} ${y}h${end - x}v1h${x - end}z`;
      x = end;
    }
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" ` +
    `width="${size * 6}" height="${size * 6}" shape-rendering="crispEdges">` +
    `<rect width="${size}" height="${size}" fill="#fff"/>` +
    `<path d="${path}" fill="#000"/></svg>`
  );
}

/** O SVG como endereço `data:` para usar em `<img src>`. */
export function qrDataUri(text: string): string {
  return `data:image/svg+xml;base64,${Buffer.from(qrSvg(text), "utf8").toString("base64")}`;
}
