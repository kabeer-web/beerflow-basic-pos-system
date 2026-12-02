/**
 * Print dispatch. DOM-free so it can be tested with a fake printer.
 *
 * Rules:
 *  - The chosen method is the ONLY method used. There is no silent fallback to a normal
 *    A4 / browser print when a thermal method was chosen.
 *  - A print never touches the sale; it only produces an outcome the caller records separately.
 */
import type { PrinterSettings, PrintTransport } from "./types.ts";

export type PrintResponse = { ok: true; bytes?: number } | { ok: false; code?: string; error: string };

export interface DesktopPrintApi {
  listPrinters(): Promise<{ ok: true; printers: { name: string; displayName: string; isDefault: boolean }[] } | { ok: false; error: string }>;
  printHtml(payload: { html: string; printerName: string; widthMm: number; copies: number }): Promise<PrintResponse>;
  printRawNetwork(host: string, port: number, base64: string): Promise<PrintResponse>;
}

export type PrintOutcome =
  | { ok: true; via: PrintTransport; /** false for the system dialog: the till can't know the page printed. */ confirmed: boolean; warning?: string }
  | { ok: false; via: PrintTransport; code: string; error: string };

export interface PrintJob {
  printer: PrinterSettings;
  paper: "58" | "80";
  desktop?: DesktopPrintApi | null;
  makeBytes: () => Promise<Uint8Array>;
  makeHtml: () => Promise<string>;
  openDialog: () => void;
}

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(binary);
}

const NEEDS_DESKTOP =
  "Printing straight to a thermal printer needs the BeerFlow desktop app. Choose “System print dialog” in Settings → Printer, or open the desktop app on the till.";

export async function sendReceipt(job: PrintJob): Promise<PrintOutcome> {
  const { printer } = job;
  const via = printer.transport;
  try {
    if (via === "browser") {
      job.openDialog();
      return { ok: true, via, confirmed: false };
    }
    if (via === "driver") {
      if (!job.desktop?.printHtml) return { ok: false, via, code: "desktop-required", error: NEEDS_DESKTOP };
      if (!printer.printerName.trim()) return { ok: false, via, code: "no-printer", error: "No printer is selected. Choose one in Settings → Printer." };
      const res = await job.desktop.printHtml({
        html: await job.makeHtml(),
        printerName: printer.printerName,
        widthMm: job.paper === "58" ? 58 : 80,
        copies: printer.copies,
      });
      return res.ok ? { ok: true, via, confirmed: true } : { ok: false, via, code: res.code ?? "error", error: res.error };
    }
    if (via === "network") {
      if (!job.desktop?.printRawNetwork) return { ok: false, via, code: "desktop-required", error: NEEDS_DESKTOP };
      const one = await job.makeBytes();
      const all = new Uint8Array(one.length * printer.copies);
      for (let i = 0; i < printer.copies; i++) all.set(one, i * one.length);
      const res = await job.desktop.printRawNetwork(printer.networkHost.trim(), printer.networkPort, toBase64(all));
      return res.ok ? { ok: true, via, confirmed: true } : { ok: false, via, code: res.code ?? "error", error: res.error };
    }
    return { ok: false, via, code: "invalid", error: "Choose how this till prints in Settings → Printer." };
  } catch (error) {
    return { ok: false, via, code: "error", error: `Printing failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}
