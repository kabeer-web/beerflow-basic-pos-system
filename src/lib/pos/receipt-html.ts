/**
 * Renders a ReceiptDoc as HTML. This is the single HTML renderer used by the settings preview,
 * the on-screen receipt, the browser print and the silent "installed printer" print, so what the
 * owner previews is what is printed. All text is escaped.
 */
import type { PaperWidth, ReceiptDoc } from "./receipt-model.ts";

export function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** Only embedded or local images may be used; anything else is dropped. */
export function safeImageSrc(src: string | null | undefined): string | null {
  if (!src) return null;
  return /^(data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+|blob:[^\s"'<>]+|\/[^\s"'<>]*)$/.test(src) ? src : null;
}

/** Font size is chosen so a full line of `cols` characters always fits the printable width. */
const FONT_MM: Record<PaperWidth, number> = { "58": 2.4, "80": 2.4, a4: 4.2 };
const PAD_MM: Record<PaperWidth, string> = { "58": "2mm 3mm", "80": "2mm 4mm", a4: "8mm" };
const WIDTH_MM: Record<PaperWidth, number> = { "58": 58, "80": 80, a4: 180 };

export const RECEIPT_CSS = `
.rcpt{box-sizing:border-box;background:#fff;color:#000;font-family:"Courier New",Courier,monospace;line-height:1.25;margin:0 auto;font-weight:600}
.rcpt.print-58{width:58mm;padding:${PAD_MM["58"]};font-size:${FONT_MM["58"]}mm}
.rcpt.print-80{width:80mm;padding:${PAD_MM["80"]};font-size:${FONT_MM["80"]}mm}
.rcpt.print-a4{width:180mm;padding:${PAD_MM.a4};font-size:${FONT_MM.a4}mm}
.rcpt .l{white-space:pre;overflow:hidden}
.rcpt .c{text-align:center}.rcpt .r{text-align:right}
.rcpt .b{font-weight:800}
.rcpt .s2{font-size:2em;line-height:1.15}
.rcpt .blank{height:1.25em}
.rcpt .logo{display:block;margin:0 auto 1mm;max-width:100%;object-fit:contain;filter:grayscale(1) contrast(1.8)}
.rcpt .brand{display:block;width:100%;height:auto;margin:1mm auto 0;image-rendering:pixelated}
`;

export interface HtmlOptions {
  logoUrl?: string | null;
  brandUrl?: string | null;
}

/** The receipt as an HTML fragment (includes its own <style>). */
export function receiptFragmentHtml(doc: ReceiptDoc, options: HtmlOptions = {}): string {
  const logo = safeImageSrc(options.logoUrl);
  const brand = safeImageSrc(options.brandUrl);
  const parts: string[] = [];
  for (const block of doc.blocks) {
    if (block.t === "logo") {
      if (logo) parts.push(`<img class="logo" src="${escapeHtml(logo)}" alt="" style="height:${Number(block.heightMm)}mm">`);
    } else if (block.t === "line") {
      const cls = ["l", block.align === "center" ? "c" : block.align === "right" ? "r" : "", block.bold ? "b" : "", block.size === 2 ? "s2" : ""].filter(Boolean).join(" ");
      parts.push(`<div class="${cls}">${escapeHtml(block.text)}</div>`);
    } else if (block.t === "rule") {
      parts.push(`<div class="l">${block.ch.repeat(doc.cols)}</div>`);
    } else if (block.t === "blank") {
      parts.push(`<div class="blank"></div>`);
    } else if (block.t === "brand") {
      parts.push(
        brand
          ? `<img class="brand" src="${escapeHtml(brand)}" alt="Powered by BeerFlow Technologies">`
          : `<div class="l c">Powered by BeerFlow Technologies</div>`,
      );
    }
  }
  return `<style>${RECEIPT_CSS}</style><article class="rcpt receipt-paper print-${doc.paper}" data-paper="${doc.paper}" data-cols="${doc.cols}">${parts.join("")}</article>`;
}

/** A complete standalone page for silent printing. Scripts are blocked; only embedded images load. */
export function receiptDocumentHtml(doc: ReceiptDoc, options: HtmlOptions = {}): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"><style>@page{margin:0}html,body{margin:0;padding:0;background:#fff}</style></head><body>${receiptFragmentHtml(doc, options)}</body></html>`;
}

export const PAPER_WIDTH_MM = WIDTH_MM;
