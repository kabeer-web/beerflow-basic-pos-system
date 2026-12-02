/**
 * Browser/desktop glue for printing a receipt. Turns an order into the right output for the
 * method chosen in Settings and hands it to sendReceipt(). It never edits the order.
 */
import poweredBy58 from "@/assets/receipt/receipt-powered-by-58mm.png";
import poweredBy80 from "@/assets/receipt/receipt-powered-by-80mm.png";
import { resolveBranding } from "./branding.ts";
import { DOTS, imageToRaster, renderEscPos, type RasterImage } from "./escpos.ts";
import { sendReceipt, type DesktopPrintApi, type PrintOutcome } from "./print-core.ts";
import { receiptDocumentHtml } from "./receipt-html.ts";
import { buildReceipt, hasNonLatin } from "./receipt-model.ts";
import type { Order, Settings } from "./types.ts";

export function getDesktopPrintApi(): DesktopPrintApi | null {
  if (typeof window === "undefined") return null;
  const api = (window as unknown as { beerflowDesktop?: Partial<DesktopPrintApi> }).beerflowDesktop;
  return api && typeof api.printHtml === "function" && typeof api.printRawNetwork === "function" && typeof api.listPrinters === "function"
    ? (api as DesktopPrintApi)
    : null;
}

async function urlToDataUrl(url: string): Promise<string | null> {
  try {
    const blob = await (await fetch(url)).blob();
    return await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : null);
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    });
  } catch {
    return null;
  }
}

/** Convert the saved logo to a small 1-bit picture for ESC/POS. Returns null when it can't be decoded. */
export async function loadLogoRaster(logoUrl: string, paper: "58" | "80", heightMm: number): Promise<RasterImage | null> {
  try {
    const img = new Image();
    img.src = logoUrl;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx || canvas.width === 0 || canvas.height === 0) return null;
    ctx.drawImage(img, 0, 0);
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    // 203 dpi = 8 dots per millimetre.
    return imageToRaster(data, canvas.width, canvas.height, DOTS[paper], heightMm * 8);
  } catch {
    return null;
  }
}

export interface PrintArgs {
  order: Order;
  settings: Settings;
  logoUrl: string | null;
  copyNo: number;
  test?: boolean;
  openDialog: () => void;
}

export async function printOrderReceipt(args: PrintArgs): Promise<PrintOutcome> {
  const { settings, order } = args;
  const { printer, layout } = resolveBranding(settings);
  const paper = settings.receiptWidth === "58" ? "58" : "80";
  const base = { paper, copyNo: args.copyNo, test: args.test } as const;
  const outcome = await sendReceipt({
    printer,
    paper,
    desktop: getDesktopPrintApi(),
    openDialog: args.openDialog,
    makeHtml: async () => {
      const logo = args.logoUrl ? await urlToDataUrl(args.logoUrl) : null;
      const brand = await urlToDataUrl(paper === "58" ? poweredBy58 : poweredBy80);
      return receiptDocumentHtml(buildReceipt(order, settings, { ...base, hasLogo: Boolean(logo) }), { logoUrl: logo, brandUrl: brand });
    },
    makeBytes: async () => {
      const logo = args.logoUrl && layout.sections.logo ? await loadLogoRaster(args.logoUrl, paper, layout.logoHeightMm) : null;
      return renderEscPos(buildReceipt(order, settings, { ...base, hasLogo: Boolean(logo), columns: printer.columns || undefined }), {
        cut: printer.cutPaper,
        openDrawer: printer.openDrawer,
        logo,
      });
    },
  });
  if (outcome.ok && printer.transport === "network" && hasNonLatin(buildReceipt(order, settings, { ...base, hasLogo: false }))) {
    return { ...outcome, warning: "Urdu / Arabic letters can't print in this printer's text mode and appear as “?”. Use the “Installed printer (driver)” method to print them." };
  }
  return outcome;
}
