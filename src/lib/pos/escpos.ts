/**
 * ESC/POS renderer for thermal printers (58 mm and 80 mm).
 *
 * Uses only the widely supported core command set: ESC @, ESC a, ESC E, GS !, GS v 0, GS V, ESC p.
 * Text mode is ASCII (default code page); anything else is transliterated or replaced with "?".
 * Urdu / Arabic script cannot be printed in plain text mode: use the "Installed printer (driver)"
 * method, which prints the receipt as a picture-quality page through the Windows driver.
 */
import type { ReceiptBlock, ReceiptDoc } from "./receipt-model.ts";

export interface RasterImage {
  /** Bytes per row (width in dots / 8). */
  widthBytes: number;
  height: number;
  /** 1 bit per dot, MSB first, 1 = black. */
  data: Uint8Array;
}

export interface EscPosOptions {
  cut: boolean;
  openDrawer: boolean;
  logo?: RasterImage | null;
}

/** Printable dot width: 58 mm heads print 384 dots, 80 mm heads 576 dots. */
export const DOTS: Record<"58" | "80" | "a4", number> = { "58": 384, "80": 576, a4: 576 };

const ESC = 0x1b;
const GS = 0x1d;

const REPLACEMENTS: Record<string, string> = {
  "·": "-",
  "—": "-",
  "–": "-",
  "•": "*",
  "‘": "'",
  "’": "'",
  "“": '"',
  "”": '"',
  "×": "x",
  "₨": "Rs",
  "…": "...",
  "\u00a0": " ",
};

/** ASCII-only bytes. Control characters are dropped so text can never inject printer commands. */
export function encodeText(text: string): Uint8Array {
  let out = "";
  for (const raw of text.normalize("NFKD")) {
    if (/[\u0300-\u036f]/.test(raw)) continue;
    const ch = REPLACEMENTS[raw] ?? raw;
    for (const c of ch) {
      const code = c.codePointAt(0)!;
      if (code < 0x20 || code === 0x7f) out += " ";
      else if (code < 0x7f) out += c;
      else out += "?";
    }
  }
  return Uint8Array.from(out, (c) => c.charCodeAt(0));
}

/** Resize + dither an RGBA picture to a 1-bit raster no larger than the given dots. */
export function imageToRaster(rgba: ArrayLike<number>, width: number, height: number, maxWidthDots: number, targetHeightDots: number): RasterImage {
  const maxW = Math.max(8, Math.floor(maxWidthDots / 8) * 8);
  let outH = Math.max(1, Math.round(targetHeightDots));
  let outW = Math.max(1, Math.round((width / height) * outH));
  if (outW > maxW) {
    outW = maxW;
    outH = Math.max(1, Math.round((height / width) * outW));
  }
  const widthBytes = Math.ceil(outW / 8);
  const paddedW = widthBytes * 8;
  // Box-average downscale to grayscale (alpha composited on white).
  const gray = new Float32Array(paddedW * outH).fill(255);
  for (let y = 0; y < outH; y++) {
    const y0 = Math.floor((y * height) / outH);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * height) / outH));
    for (let x = 0; x < outW; x++) {
      const x0 = Math.floor((x * width) / outW);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * width) / outW));
      let sum = 0;
      let count = 0;
      for (let yy = y0; yy < y1 && yy < height; yy++) {
        for (let xx = x0; xx < x1 && xx < width; xx++) {
          const i = (yy * width + xx) * 4;
          const a = (rgba[i + 3] ?? 255) / 255;
          const lum = 0.299 * (rgba[i] ?? 0) + 0.587 * (rgba[i + 1] ?? 0) + 0.114 * (rgba[i + 2] ?? 0);
          sum += lum * a + 255 * (1 - a);
          count++;
        }
      }
      gray[y * paddedW + x] = count ? sum / count : 255;
    }
  }
  // Floyd–Steinberg dithering keeps logo shading readable on 1-bit paper.
  const data = new Uint8Array(widthBytes * outH);
  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < paddedW; x++) {
      const old = gray[y * paddedW + x]!;
      const black = old < 128;
      const err = old - (black ? 0 : 255);
      if (black) data[y * widthBytes + (x >> 3)]! |= 0x80 >> (x & 7);
      if (x + 1 < paddedW) gray[y * paddedW + x + 1]! += (err * 7) / 16;
      if (y + 1 < outH) {
        if (x > 0) gray[(y + 1) * paddedW + x - 1]! += (err * 3) / 16;
        gray[(y + 1) * paddedW + x]! += (err * 5) / 16;
        if (x + 1 < paddedW) gray[(y + 1) * paddedW + x + 1]! += err / 16;
      }
    }
  }
  return { widthBytes, height: outH, data };
}

export function renderEscPos(doc: ReceiptDoc, options: EscPosOptions): Uint8Array {
  const out: number[] = [];
  const push = (...bytes: number[]) => out.push(...bytes);
  const pushBytes = (bytes: Uint8Array) => {
    for (const b of bytes) out.push(b);
  };
  let align = -1;
  let bold = false;
  let size = 1;
  const setAlign = (a: 0 | 1 | 2) => {
    if (align !== a) push(ESC, 0x61, a);
    align = a;
  };
  const setBold = (b: boolean) => {
    if (bold !== b) push(ESC, 0x45, b ? 1 : 0);
    bold = b;
  };
  const setSize = (s: 1 | 2) => {
    if (size !== s) push(GS, 0x21, s === 2 ? 0x11 : 0x00);
    size = s;
  };

  push(ESC, 0x40); // initialise
  align = -1;

  for (const block of doc.blocks as ReceiptBlock[]) {
    if (block.t === "logo") {
      const logo = options.logo;
      if (!logo) continue;
      setAlign(1);
      // Send in bands so printers with small buffers don't drop data.
      const band = 128;
      for (let y = 0; y < logo.height; y += band) {
        const h = Math.min(band, logo.height - y);
        push(GS, 0x76, 0x30, 0x00, logo.widthBytes & 0xff, (logo.widthBytes >> 8) & 0xff, h & 0xff, (h >> 8) & 0xff);
        pushBytes(logo.data.subarray(y * logo.widthBytes, (y + h) * logo.widthBytes));
      }
    } else if (block.t === "line") {
      setAlign(block.align === "center" ? 1 : block.align === "right" ? 2 : 0);
      setBold(Boolean(block.bold));
      setSize(block.size ?? 1);
      pushBytes(encodeText(block.text));
      push(0x0a);
    } else if (block.t === "rule") {
      setAlign(0);
      setBold(false);
      setSize(1);
      pushBytes(encodeText(block.ch.repeat(doc.cols)));
      push(0x0a);
    } else if (block.t === "blank") {
      push(0x0a);
    } else if (block.t === "brand") {
      setAlign(1);
      setBold(false);
      setSize(1);
      pushBytes(encodeText("Powered by BeerFlow Technologies"));
      push(0x0a);
    }
  }

  setAlign(0);
  setBold(false);
  setSize(1);
  push(0x0a, 0x0a, 0x0a);
  if (options.openDrawer) push(ESC, 0x70, 0x00, 0x19, 0xfa);
  if (options.cut) push(GS, 0x56, 0x42, 0x03); // feed + partial cut
  return Uint8Array.from(out);
}
