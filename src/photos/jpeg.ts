/**
 * Dimensões de um JPEG, lidas dos marcadores do arquivo (ADR-011, item 4): serve para
 * reconhecer o tipo pelo conteúdo e conferir o tamanho da versão recebida. A imagem não é
 * decodificada. Devolve null quando o arquivo não é um JPEG ou termina antes das dimensões.
 */

export interface ImageSize {
  width: number;
  height: number;
}

/** Marcadores SOF (início do quadro): C0 a CF, menos DHT (C4), JPG (C8) e DAC (CC). */
function isFrameStart(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
}

export function jpegSize(content: Buffer): ImageSize | null {
  if (content.length < 4 || content[0] !== 0xff || content[1] !== 0xd8) return null;
  let at = 2;
  while (at + 4 <= content.length) {
    if (content[at] !== 0xff) return null;
    const marker = content[at + 1] as number;
    // Preenchimento: um marcador pode vir depois de vários 0xFF.
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    // Começo dos dados ou fim da imagem sem nenhum quadro antes.
    if (marker === 0xda || marker === 0xd9) return null;
    // O tamanho do segmento conta os 2 bytes dele.
    const length = content.readUInt16BE(at + 2);
    if (length < 2) return null;
    if (isFrameStart(marker)) {
      // Tamanho (2), precisão (1), altura (2) e largura (2).
      if (length < 7 || at + 9 > content.length) return null;
      const height = content.readUInt16BE(at + 5);
      const width = content.readUInt16BE(at + 7);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    at += 2 + length;
  }
  return null;
}
