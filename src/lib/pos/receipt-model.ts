/**
 * Universal receipt model.
 *
 * ONE builder turns a saved order + the restaurant's saved settings into a list of
 * already-wrapped physical lines. The on-screen preview, the HTML print and the
 * ESC/POS thermal output are all rendered from this same list, so they cannot drift apart.
 *
 * Every money figure is read from the order record; nothing is recomputed for printing.
 */
import { resolveBranding, cleanText } from "./branding.ts";
import { orderDue, orderPaid, orderRefunded } from "./logic.ts";
import { formatPkr, formatWhen } from "./money.ts";
import type { Order, Settings } from "./types.ts";

export type PaperWidth = "58" | "80" | "a4";

/** Characters per line in the printer's normal font (Font A: 384 dots on 58 mm, 576 dots on 80 mm). */
export const COLUMNS: Record<PaperWidth, number> = { "58": 32, "80": 48, a4: 64 };

export type Align = "left" | "center" | "right";

export type ReceiptBlock =
  | { t: "logo"; heightMm: number }
  | { t: "line"; text: string; align: Align; bold?: boolean; size?: 1 | 2 }
  | { t: "rule"; ch: "-" | "=" }
  | { t: "blank" }
  | { t: "brand" };

export interface ReceiptDoc {
  paper: PaperWidth;
  cols: number;
  blocks: ReceiptBlock[];
  /** Plain-language problems found while building (never hides or alters figures). */
  warnings: string[];
}

export interface BuildOptions {
  paper: PaperWidth;
  /** True when a logo image exists and can be printed. */
  hasLogo: boolean;
  /** 1 = original. 2+ prints a DUPLICATE COPY banner. */
  copyNo?: number;
  /** Test/sample receipt banner. */
  test?: boolean;
  /** Override characters per line (thermal text mode on printers with a different font width). */
  columns?: number;
}

/** Word-wrap to `width` characters. Over-long words are broken so nothing overflows. */
export function wrapText(text: string, width: number): string[] {
  const w = Math.max(1, Math.floor(width));
  const out: string[] = [];
  for (const rawLine of cleanTextKeepNewlines(text).split("\n")) {
    const words = rawLine.split(" ").filter(Boolean);
    if (words.length === 0) {
      out.push("");
      continue;
    }
    let current = "";
    for (let word of words) {
      while ([...word].length > w) {
        if (current) {
          out.push(current);
          current = "";
        }
        const chars = [...word];
        out.push(chars.slice(0, w).join(""));
        word = chars.slice(w).join("");
      }
      if (!current) current = word;
      else if ([...current].length + 1 + [...word].length <= w) current += ` ${word}`;
      else {
        out.push(current);
        current = word;
      }
    }
    if (current) out.push(current);
  }
  return out;
}

function cleanTextKeepNewlines(text: string): string {
  return text
    .split(/\r?\n/)
    .map((part) => cleanText(part))
    .join("\n");
}

/** "left ........ right": the right value never wraps; the left text wraps around it. */
export function formatRow(left: string, right: string, cols: number): string[] {
  const r = cleanText(right);
  const rLen = [...r].length;
  if (rLen >= cols - 3) {
    return [...wrapText(left, cols), ...wrapText(r, cols).map((line) => line.padStart(cols))];
  }
  const avail = cols - rLen - 1;
  const leftLines = wrapText(left, avail);
  if (leftLines.length === 0) leftLines.push("");
  return leftLines.map((line, index) => {
    if (index > 0) return line;
    const gap = cols - [...line].length - rLen;
    return `${line}${" ".repeat(Math.max(1, gap))}${r}`;
  });
}

const CHANNEL_LABEL: Record<string, string> = { "dine-in": "Dine-in", takeaway: "Takeaway", delivery: "Delivery" };

export function buildReceipt(order: Order, settings: Settings, options: BuildOptions): ReceiptDoc {
  const { profile, layout } = resolveBranding(settings);
  const sec = layout.sections;
  const cols = options.columns && options.columns >= 24 ? Math.floor(options.columns) : COLUMNS[options.paper];
  const blocks: ReceiptBlock[] = [];
  const warnings: string[] = [];

  const center = (text: string, bold = false, size: 1 | 2 = 1) => {
    for (const line of wrapText(text, Math.floor(cols / size))) blocks.push({ t: "line", text: line, align: "center", bold, size });
  };
  const left = (text: string, bold = false) => {
    for (const line of wrapText(text, cols)) blocks.push({ t: "line", text: line, align: "left", bold });
  };
  const row = (l: string, r: string, bold = false, size: 1 | 2 = 1) => {
    for (const line of formatRow(l, r, Math.floor(cols / size))) blocks.push({ t: "line", text: line, align: "left", bold, size });
  };
  const rule = (ch: "-" | "=" = "-") => blocks.push({ t: "rule", ch });

  // ---------- header ----------
  if (sec.logo && options.hasLogo) blocks.push({ t: "logo", heightMm: layout.logoHeightMm });
  if (sec.name && settings.shopName) center(settings.shopName, true, 2);
  if (sec.branch && settings.branch) center(settings.branch);
  const legacyTagline = settings.tagline && settings.tagline !== "Powered by BeerFlow POS" ? settings.tagline : "";
  const heading = profile.receiptHeading || legacyTagline;
  if (sec.heading && heading) center(heading, true);
  if (sec.address && settings.address) center(settings.address);
  if (sec.phones && settings.phones.length > 0) center(`Tel: ${settings.phones.join(", ")}`);
  if (sec.whatsapp && profile.whatsapp) center(`WhatsApp: ${profile.whatsapp}`);
  if (sec.email && profile.email) center(profile.email);
  if (sec.website && settings.website) center(settings.website);
  if (sec.social) {
    if (profile.facebook) center(`FB: ${profile.facebook}`);
    if (profile.instagram) center(`IG: ${profile.instagram}`);
    if (profile.tiktok) center(`TikTok: ${profile.tiktok}`);
    if (profile.otherSocial) center(profile.otherSocial);
  }
  if (sec.taxIds) {
    if (profile.ntn) center(`NTN: ${profile.ntn}`);
    if (profile.strn) center(`STRN: ${profile.strn}`);
    if (profile.taxRegistration) center(profile.taxRegistration);
  }
  if (sec.extraInfo && profile.extraInfo) center(profile.extraInfo);
  rule("=");

  if (options.test) center("*** TEST RECEIPT ***", true);
  if (order.status === "cancelled") center("*** CANCELLED ***", true);
  if ((options.copyNo ?? 1) > 1) center(`*** DUPLICATE COPY #${options.copyNo} ***`, true);

  // ---------- order information ----------
  row("Receipt #", order.number, true);
  row("Date", formatWhen(order.createdAt, settings.dateFormat));
  if (sec.orderType) row("Order type", CHANNEL_LABEL[order.channel] ?? order.channel);
  if (sec.table && order.tableNo) row("Table", order.tableNo);
  if (sec.cashier && order.cashierName) row("Cashier", order.cashierName);
  if (sec.customer) {
    if (order.customerName) row("Customer", order.customerName);
    if (order.phone) row("Phone", order.phone);
    if (order.channel === "delivery" && order.address) left(`Deliver to: ${order.address}`);
  }
  rule("-");

  // ---------- items ----------
  for (const item of order.items) {
    const unit = item.unitPricePaisa;
    if (sec.unitPrice) {
      left(item.name, true);
      if (item.detail) for (const line of wrapText(item.detail, cols - 2)) blocks.push({ t: "line", text: `  ${line}`, align: "left" });
      row(`  ${item.qty} x ${formatPkr(unit)}`, formatPkr(item.lineTotalPaisa));
    } else {
      row(`${item.qty} x ${item.name}`, formatPkr(item.lineTotalPaisa));
      if (item.detail) for (const line of wrapText(item.detail, cols - 2)) blocks.push({ t: "line", text: `  ${line}`, align: "left" });
    }
    if ((item.voidedQty ?? 0) > 0) left(`  (refunded: ${item.voidedQty})`);
    if (item.notes) for (const line of wrapText(`Note: ${item.notes}`, cols - 2)) blocks.push({ t: "line", text: `  ${line}`, align: "left" });
  }
  rule("-");

  // ---------- financial summary (all from the order record) ----------
  row("Subtotal", formatPkr(order.subtotalPaisa));
  if (order.discountPaisa > 0) row("Discount", `-${formatPkr(order.discountPaisa)}`);
  if ((order.deliveryChargePaisa ?? 0) > 0) row("Delivery charges", formatPkr(order.deliveryChargePaisa));
  if (sec.tax && order.taxPaisa > 0) {
    const bps = settings.taxBps;
    const base = order.subtotalPaisa - order.discountPaisa;
    const consistent =
      settings.taxEnabled && bps > 0 && [base, base + (order.deliveryChargePaisa ?? 0)].some((b) => Math.round((b * bps) / 10_000) === order.taxPaisa);
    row(consistent ? `Tax (${bps / 100}%)` : "Tax", formatPkr(order.taxPaisa));
  }
  rule("=");
  row("TOTAL", formatPkr(order.totalPaisa), true, 1);
  rule("=");

  const expected = order.subtotalPaisa - order.discountPaisa + (order.deliveryChargePaisa ?? 0) + order.taxPaisa;
  if (expected !== order.totalPaisa) {
    warnings.push("The saved totals on this order do not add up. The receipt shows the saved figures unchanged.");
  }

  const methodLabel = (id: string) => settings.paymentMethods.find((m) => m.id === id)?.label ?? id.charAt(0).toUpperCase() + id.slice(1);
  for (const payment of order.payments) row(`Paid (${methodLabel(payment.method)})`, formatPkr(payment.amountPaisa));
  if (order.payments.length > 1) row("Total paid", formatPkr(orderPaid(order)), true);
  if (order.onAccountPaisa > 0) row("On account", formatPkr(order.onAccountPaisa));
  const refunded = orderRefunded(order);
  if (refunded > 0) row("Refunded", formatPkr(refunded));
  const due = orderDue(order);
  if (due > 0 && order.onAccountPaisa === 0) row("Balance due", formatPkr(due), true);
  else if (order.status === "completed") row("Balance due", formatPkr(0));
  if (order.notes) left(`Note: ${order.notes}`);
  if (order.cancelReason) left(`Cancelled: ${order.cancelReason}`);

  // ---------- footer ----------
  blocks.push({ t: "blank" });
  if (sec.thankYou && profile.thankYou) center(profile.thankYou, true);
  if (sec.footer && settings.receiptFooter) center(settings.receiptFooter);
  if (sec.footerContact) {
    const bits = [settings.phones[0], profile.whatsapp ? `WhatsApp ${profile.whatsapp}` : "", settings.website].filter(Boolean);
    if (bits.length) center(bits.join("  "));
  }
  blocks.push({ t: "blank" });
  blocks.push({ t: "brand" });

  return { paper: options.paper, cols, blocks, warnings };
}

/** True when any visible text is outside plain Latin (e.g. Urdu): plain ESC/POS text mode cannot print it. */
export function hasNonLatin(doc: ReceiptDoc): boolean {
  // eslint-disable-next-line no-control-regex
  return doc.blocks.some((block) => block.t === "line" && /[^\u0000-\u024f\u2010-\u2027]/.test(block.text));
}

/**
 * A clearly-labelled SAMPLE order for the settings preview and test prints.
 * Totals are built so they add up, using the restaurant's own tax setting.
 */
export function sampleOrder(settings: Settings): Order {
  const items = [
    { name: "Chicken Tikka Pizza", detail: "Large, Extra cheese", qty: 2, unit: 125_000 },
    { name: "Zinger Burger with Fries and a Very Long Item Name to Test Wrapping", detail: "", qty: 1, unit: 59_900 },
    { name: "Pepsi", detail: "500ml", qty: 3, unit: 12_000 },
  ];
  const subtotal = items.reduce((sum, item) => sum + item.qty * item.unit, 0);
  const discount = Math.round(subtotal * 0.1);
  const tax = settings.taxEnabled ? Math.round(((subtotal - discount) * settings.taxBps) / 10_000) : 0;
  const total = subtotal - discount + tax;
  const paid = Math.floor(total * 0.8 / 100) * 100;
  const now = new Date().toISOString();
  return {
    id: "sample",
    number: "T-0001",
    createdAt: now,
    status: "completed",
    channel: "dine-in",
    tableNo: "5",
    customerId: null,
    customerName: "Sample Customer",
    phone: "0300 1234567",
    address: "",
    notes: "",
    partyId: null,
    onAccountPaisa: 0,
    subtotalPaisa: subtotal,
    discountPaisa: discount,
    deliveryChargePaisa: 0,
    taxPaisa: tax,
    totalPaisa: total,
    cogsPaisa: 0,
    cogsPartial: false,
    items: items.map((item, index) => ({
      id: `s${index}`,
      kind: "product" as const,
      refId: "sample",
      name: item.name,
      qty: item.qty,
      unitPricePaisa: item.unit,
      lineTotalPaisa: item.qty * item.unit,
      notes: "",
      detail: item.detail,
      config: {},
    })),
    payments: [{ id: "p1", method: "cash", amountPaisa: paid, at: now }],
    refunds: [],
    cashierId: "sample",
    cashierName: "Cashier",
    idempotencyKey: "sample",
    cancelReason: "",
    cancelledAt: null,
  };
}
