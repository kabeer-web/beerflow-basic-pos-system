/**
 * Branding, receipt model, HTML and ESC/POS output.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanText, resolveBranding, validateBranding, validateLogoFile } from "./branding.ts";
import { encodeText, imageToRaster, renderEscPos } from "./escpos.ts";
import { updateSettings, orderDue } from "./logic.ts";
import { formatPkr } from "./money.ts";
import { escapeHtml, receiptDocumentHtml, receiptFragmentHtml, safeImageSrc } from "./receipt-html.ts";
import { applyCloudProfile, toCloudProfile } from "./restaurant-config.ts";
import { buildReceipt, COLUMNS, formatRow, hasNonLatin, sampleOrder, wrapText, type PaperWidth, type ReceiptDoc } from "./receipt-model.ts";
import { createInstallState } from "./seed.ts";
import type { Order, Settings } from "./types.ts";

const settingsFor = (extra: Partial<Settings>): Settings => ({ ...createInstallState().settings, ...extra });
const texts = (doc: ReceiptDoc) => doc.blocks.flatMap((b) => (b.t === "line" ? [b.text] : []));
const all = (doc: ReceiptDoc) => texts(doc).join("\n");

const pizzaPalace = settingsFor({
  shopName: "Pizza Palace",
  branch: "Gulshan Branch",
  address: "Shop 4, Main Boulevard, Gulshan-e-Iqbal, Karachi",
  phones: ["021-1112223", "0300-1234567"],
  website: "www.pizzapalace.pk",
  receiptFooter: "Open daily 12pm to 2am",
  profile: { ntn: "1234567-8", strn: "17-00-1234-567-89", thankYou: "Thanks for choosing Pizza Palace!", whatsapp: "0300-1234567", email: "hello@pizzapalace.pk", receiptHeading: "Hot & Fresh" },
  receiptLayout: { sections: { whatsapp: true, email: true, website: true } },
});
const burgerBarn = settingsFor({ shopName: "Burger Barn", address: "Lahore Road", phones: ["042-999"], profile: { ntn: "9999999-1", thankYou: "See you soon!" } });

function orderWith(patch: Partial<Order> = {}): Order {
  return { ...sampleOrder(settingsFor({ taxEnabled: true, taxBps: 1600 })), ...patch };
}

/* ---------- 1. saving restaurant information ---------- */
test("saving restaurant info stores it, cleaned, and audits the change", () => {
  const state = createInstallState();
  const r = updateSettings(state, { ...state.settings, ...pizzaPalace, shopName: "  Pizza Palace  ", profile: { ...pizzaPalace.profile, extraInfo: "Halal\u001b@ certified" } }, "Owner");
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.equal(r.state.settings.shopName, "Pizza Palace");
  assert.equal(r.state.settings.profile?.ntn, "1234567-8");
  assert.equal(r.state.settings.profile?.extraInfo?.includes("\u001b"), false, "control characters are stripped");
  assert.ok(r.state.audit.some((a) => a.action === "settings"));
});

test("invalid branding is refused with a plain message", () => {
  const state = createInstallState();
  const bad = (patch: Partial<Settings>) => updateSettings(state, { ...state.settings, ...patch }, "Owner");
  assert.equal(bad({ profile: { email: "not-an-email" } }).ok, false);
  assert.equal(bad({ phones: ["call me maybe"] }).ok, false);
  assert.equal(bad({ shopName: "x".repeat(81) }).ok, false);
  assert.equal(bad({ shopName: "   " }).ok, false);
  assert.equal(bad({ profile: { ntn: "12$34" } }).ok, false);
  assert.equal(bad({ printer: { transport: "network", networkHost: "not a host!", networkPort: 9100 } }).ok, false);
  assert.equal(bad({ printer: { transport: "network", networkHost: "192.168.1.999", networkPort: 9100 } }).ok, false);
  assert.equal(bad({ printer: { transport: "driver", printerName: "" } }).ok, false);
  assert.equal(bad({ printer: { copies: 9 } }).ok, false);
  assert.equal(bad({ receiptLayout: { logoHeightMm: 80 } }).ok, false);
  assert.equal(bad({ printer: { transport: "network", networkHost: "192.168.1.50", networkPort: 9100 } }).ok, true);
});

test("an old install with odd legacy values can still save unrelated settings", () => {
  const state = createInstallState();
  state.settings.phones = ["N/A"]; // would fail the new phone check
  const r = updateSettings(state, { ...state.settings, cashierMaxDiscountPercent: 20 }, "Owner");
  assert.ok(r.ok, r.ok ? "" : r.error);
});

/* ---------- 2. different restaurants ---------- */
test("each restaurant's receipt shows only its own identity", () => {
  const a = all(buildReceipt(orderWith(), pizzaPalace, { paper: "80", hasLogo: false }));
  const b = all(buildReceipt(orderWith(), burgerBarn, { paper: "80", hasLogo: false }));
  assert.match(a, /Pizza Palace/);
  assert.match(a, /NTN: 1234567-8/);
  assert.match(a, /Thanks for choosing Pizza Palace!/);
  assert.doesNotMatch(a, /Burger Barn|9999999/);
  assert.match(b, /Burger Barn/);
  assert.match(b, /NTN: 9999999-1/);
  assert.doesNotMatch(b, /Pizza Palace|1234567-8|Gulshan/);
  // a brand-new install has no hardcoded restaurant identity beyond its own default name
  const fresh = all(buildReceipt(orderWith(), createInstallState().settings, { paper: "80", hasLogo: false }));
  assert.doesNotMatch(fresh, /Pizza Party|Pizza Palace|Burger Barn/);
});

/* ---------- 3. 58 mm / 80 mm formatting ---------- */
for (const paper of ["58", "80"] as PaperWidth[]) {
  test(`${paper} mm: no line exceeds ${COLUMNS[paper]} characters; amounts stay right-aligned`, () => {
    const order = orderWith();
    order.items[0]!.name = "Super Deluxe Extra Large Chicken Tikka Malai Boti Pizza With Everything";
    order.items[0]!.detail = "Large, Extra cheese, Extra chicken, No onion, Thin crust, Cut in 12 slices";
    const doc = buildReceipt(order, { ...pizzaPalace, shopName: "The Extraordinarily Long Restaurant Name Of Karachi" }, { paper, hasLogo: false });
    const cols = COLUMNS[paper];
    for (const block of doc.blocks) {
      if (block.t !== "line") continue;
      const limit = block.size === 2 ? Math.floor(cols / 2) : cols;
      assert.ok([...block.text].length <= limit, `"${block.text}" is ${[...block.text].length} > ${limit}`);
    }
    // the item total sits at the right edge of its row
    const row = texts(doc).find((t) => t.includes(formatPkr(order.items[0]!.lineTotalPaisa)) && t.includes("x"));
    assert.ok(row && row.endsWith(formatPkr(order.items[0]!.lineTotalPaisa)));
    assert.equal([...row!].length, cols);
    // long restaurant name wrapped onto several lines rather than being cut
    assert.ok(texts(doc).filter((t) => /Extraordinarily|Restaurant|Karachi/.test(t)).length >= 2);
    assert.ok(all(doc).includes("Name Of Karachi") || all(doc).includes("Karachi"));
  });
}

test("a single word longer than the paper is broken, never lost", () => {
  const lines = wrapText("Supercalifragilisticexpialidocious_Pizza_Special", 20);
  assert.ok(lines.every((l) => l.length <= 20));
  assert.equal(lines.join(""), "Supercalifragilisticexpialidocious_Pizza_Special");
  const row = formatRow("Item", "Rs. 1,234,567", 20);
  assert.equal(row[0]!.length, 20);
  assert.ok(row[0]!.endsWith("Rs. 1,234,567"));
});

/* ---------- 4. optional info missing ---------- */
test("missing optional information leaves no empty labels", () => {
  const bare = createInstallState().settings;
  const doc = buildReceipt(sampleOrder(bare), bare, { paper: "58", hasLogo: false });
  const text = all(doc);
  assert.doesNotMatch(text, /Tel:|NTN|STRN|WhatsApp|FB:|IG:/);
  assert.match(text, /Receipt #/);
  assert.match(text, /TOTAL/);
  assert.equal(doc.warnings.length, 0);
});

/* ---------- 5. figures come from the order ---------- */
test("discount, tax, totals and payments are exactly the order's saved figures", () => {
  const s = settingsFor({ taxEnabled: true, taxBps: 1600, shopName: "Tax Test" });
  const order = sampleOrder(s);
  const text = all(buildReceipt(order, s, { paper: "80", hasLogo: false }));
  assert.ok(text.includes(formatPkr(order.subtotalPaisa)));
  assert.ok(text.includes(`-${formatPkr(order.discountPaisa)}`));
  assert.match(text, /Tax \(16%\)/);
  assert.ok(text.includes(formatPkr(order.taxPaisa)));
  const total = texts(buildReceipt(order, s, { paper: "80", hasLogo: false })).find((t) => t.startsWith("TOTAL"))!;
  assert.ok(total.endsWith(formatPkr(order.totalPaisa)));
});

test("the receipt never recomputes: a tampered total is printed as saved and flagged", () => {
  const s = settingsFor({ taxEnabled: true, taxBps: 1600 });
  const order = { ...sampleOrder(s), totalPaisa: 1_234_500 };
  const doc = buildReceipt(order, s, { paper: "80", hasLogo: false });
  assert.ok(texts(doc).some((t) => t.startsWith("TOTAL") && t.endsWith(formatPkr(1_234_500))));
  assert.equal(doc.warnings.length, 1);
});

test("tax label omits the rate when it can't be verified for that sale", () => {
  const s = settingsFor({ taxEnabled: true, taxBps: 500 }); // rate changed since the sale
  const order = { ...sampleOrder(settingsFor({ taxEnabled: true, taxBps: 1600 })) };
  assert.doesNotMatch(all(buildReceipt(order, s, { paper: "80", hasLogo: false })), /Tax \(/);
});

/* ---------- 6. partial payments / balances ---------- */
test("a partial payment prints the remaining balance; a full payment prints zero", () => {
  const s = settingsFor({});
  const partial = sampleOrder(s);
  const due = orderDue(partial);
  assert.ok(due > 0);
  const lines = texts(buildReceipt(partial, s, { paper: "80", hasLogo: false }));
  assert.ok(lines.some((t) => t.startsWith("Balance due") && t.endsWith(formatPkr(due))));
  assert.ok(lines.some((t) => t.startsWith("Paid (Cash)")));
  const full = { ...partial, payments: [{ id: "p", method: "card" as const, amountPaisa: partial.totalPaisa, at: partial.createdAt }] };
  const fullLines = texts(buildReceipt(full, s, { paper: "80", hasLogo: false }));
  assert.ok(fullLines.some((t) => t.startsWith("Balance due") && t.endsWith("Rs. 0")));
  assert.ok(fullLines.some((t) => t.startsWith("Paid (Card)")));
});

test("delivery, service-less orders, customer and cashier details appear when present", () => {
  const s = settingsFor({});
  const order = { ...sampleOrder(s), channel: "delivery" as const, address: "House 12, Street 5", deliveryChargePaisa: 15_000, tableNo: "" };
  order.totalPaisa = order.subtotalPaisa - order.discountPaisa + order.taxPaisa + 15_000;
  const text = all(buildReceipt(order, s, { paper: "80", hasLogo: false }));
  assert.match(text, /Order type\s+Delivery/);
  assert.match(text, /Deliver to: House 12, Street 5/);
  assert.match(text, /Delivery charges/);
  assert.match(text, /Cashier\s+Cashier/);
  assert.match(text, /Customer\s+Sample Customer/);
});

/* ---------- 7. reprints / cancelled ---------- */
test("a reprint is marked as a duplicate; a cancelled bill says so", () => {
  const s = settingsFor({});
  assert.doesNotMatch(all(buildReceipt(sampleOrder(s), s, { paper: "80", hasLogo: false, copyNo: 1 })), /DUPLICATE/);
  assert.match(all(buildReceipt(sampleOrder(s), s, { paper: "80", hasLogo: false, copyNo: 3 })), /DUPLICATE COPY #3/);
  assert.match(all(buildReceipt({ ...sampleOrder(s), status: "cancelled", cancelReason: "Wrong order" }, s, { paper: "80", hasLogo: false })), /CANCELLED[\s\S]*Cancelled: Wrong order/);
});

test("section switches hide and show receipt parts; the logo block needs a logo", () => {
  const s = { ...pizzaPalace, receiptLayout: { sections: { cashier: false, taxIds: false, orderType: false }, logoHeightMm: 12 } };
  const text = all(buildReceipt(orderWith(), s, { paper: "80", hasLogo: true }));
  assert.doesNotMatch(text, /Cashier|NTN|Order type/);
  const withLogo = buildReceipt(orderWith(), s, { paper: "80", hasLogo: true });
  assert.deepEqual(withLogo.blocks[0], { t: "logo", heightMm: 12 });
  assert.equal(buildReceipt(orderWith(), s, { paper: "80", hasLogo: false }).blocks.some((b) => b.t === "logo"), false);
  assert.equal(buildReceipt(orderWith(), { ...s, receiptLayout: { sections: { logo: false } } }, { paper: "80", hasLogo: true }).blocks.some((b) => b.t === "logo"), false);
});

/* ---------- 8. HTML safety + preview parity ---------- */
test("HTML output escapes text and only accepts safe image sources", () => {
  const s = settingsFor({ shopName: "<script>alert(1)</script> & Co" });
  const html = receiptFragmentHtml(buildReceipt(sampleOrder(s), s, { paper: "58", hasLogo: false }), {});
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /&lt;script&gt;/);
  assert.equal(escapeHtml(`"'<>&`), "&quot;&#39;&lt;&gt;&amp;");
  assert.equal(safeImageSrc("javascript:alert(1)"), null);
  assert.equal(safeImageSrc("https://evil.example/x.png"), null);
  assert.equal(safeImageSrc("data:image/png;base64,iVBORw0KGgo="), "data:image/png;base64,iVBORw0KGgo=");
  assert.ok(safeImageSrc("blob:http://localhost/abc-123"));
  const standalone = receiptDocumentHtml(buildReceipt(sampleOrder(s), s, { paper: "80", hasLogo: false }), {});
  assert.match(standalone, /Content-Security-Policy/);
  assert.match(standalone, /data-cols="48"/);
});

test("preview and print use the same lines (HTML contains every receipt line)", () => {
  const s = pizzaPalace;
  const doc = buildReceipt(orderWith(), s, { paper: "80", hasLogo: false });
  const html = receiptFragmentHtml(doc, {});
  for (const line of texts(doc)) assert.ok(html.includes(escapeHtml(line)), line);
});

/* ---------- 9. ESC/POS ---------- */
test("ESC/POS: initialises, prints every line, cuts, and never leaks command bytes from text", () => {
  const s = { ...pizzaPalace, shopName: "Pizza\u001b@Palace\u001dV\u0001" };
  const order = { ...orderWith(), customerName: "Ali\u001b!\u0001 Khan" };
  const doc = buildReceipt(order, s, { paper: "80", hasLogo: false });
  const bytes = renderEscPos(doc, { cut: true, openDrawer: false });
  assert.deepEqual([...bytes.slice(0, 2)], [0x1b, 0x40]);
  assert.deepEqual([...bytes.slice(-4)], [0x1d, 0x56, 0x42, 0x03]);
  const asText = Buffer.from(bytes).toString("latin1");
  assert.ok(asText.includes("Receipt #"));
  assert.ok(asText.includes("TOTAL"));
  // Only our own commands may use ESC / GS: align (ESC a n), bold (ESC E n), size (GS ! n), init and cut.
  const raw = [...bytes];
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === 0x1b) assert.ok([0x40, 0x61, 0x45].includes(raw[i + 1]!), `unexpected ESC command ${raw[i + 1]}`);
    if (raw[i] === 0x1d) assert.ok([0x21, 0x56].includes(raw[i + 1]!), `unexpected GS command ${raw[i + 1]}`);
  }
});

test("ESC/POS: cut and cash drawer are optional", () => {
  const doc = buildReceipt(sampleOrder(pizzaPalace), pizzaPalace, { paper: "58", hasLogo: false });
  const noCut = renderEscPos(doc, { cut: false, openDrawer: false });
  assert.notDeepEqual([...noCut.slice(-4)], [0x1d, 0x56, 0x42, 0x03]);
  const drawer = [...renderEscPos(doc, { cut: true, openDrawer: true })];
  assert.ok(drawer.join(",").includes("27,112,0,25,250"));
});

test("ESC/POS text is ASCII only; Urdu is detected so the owner can be warned", () => {
  assert.equal(Buffer.from(encodeText("Café – ‘Pizza’ × 2 · ₨5")).toString("latin1"), "Cafe - 'Pizza' x 2 - Rs5");
  assert.equal(Buffer.from(encodeText("پیزا")).toString("latin1"), "????");
  const s = settingsFor({ shopName: "پیزا ہاؤس" });
  assert.equal(hasNonLatin(buildReceipt(sampleOrder(s), s, { paper: "80", hasLogo: false })), true);
  assert.equal(hasNonLatin(buildReceipt(sampleOrder(pizzaPalace), pizzaPalace, { paper: "80", hasLogo: false })), false);
});

/* ---------- 10. logo ---------- */
function solid(w: number, h: number, rgba: [number, number, number, number]) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) data.set(rgba, i * 4);
  return data;
}

test("logo raster keeps its aspect ratio, respects the paper width, and stays short", () => {
  const wide = imageToRaster(solid(400, 100, [0, 0, 0, 255]), 400, 100, 384, 8 * 18);
  assert.ok(wide.widthBytes * 8 <= 384);
  assert.ok(Math.abs(wide.widthBytes * 8 / wide.height - 4) < 0.35, `aspect ${(wide.widthBytes * 8) / wide.height}`);
  const tall = imageToRaster(solid(50, 200, [0, 0, 0, 255]), 50, 200, 384, 8 * 18);
  assert.equal(tall.height, 144);
  assert.equal(tall.widthBytes * 8, 40); // 50/200*144 = 36 → padded to a byte boundary
  assert.ok(tall.data.some((b) => b !== 0));
  const white = imageToRaster(solid(64, 64, [255, 255, 255, 255]), 64, 64, 384, 64);
  assert.ok(white.data.every((b) => b === 0));
  const transparent = imageToRaster(solid(64, 64, [0, 0, 0, 0]), 64, 64, 384, 64);
  assert.ok(transparent.data.every((b) => b === 0), "transparent pixels print as white");
});

test("a logo is sent as raster bands and centred", () => {
  const doc = buildReceipt(sampleOrder(pizzaPalace), pizzaPalace, { paper: "58", hasLogo: true });
  const logo = imageToRaster(solid(300, 300, [0, 0, 0, 255]), 300, 300, 384, 8 * 18);
  const bytes = [...renderEscPos(doc, { cut: true, openDrawer: false, logo })];
  const header = bytes.findIndex((b, i) => b === 0x1d && bytes[i + 1] === 0x76 && bytes[i + 2] === 0x30);
  assert.ok(header > 0);
  assert.deepEqual(bytes.slice(header - 3, header), [0x1b, 0x61, 0x01]); // centre alignment just before the logo
  assert.equal(bytes[header + 4], logo.widthBytes & 0xff);
  // without a decodable logo the receipt still prints (just without the picture)
  assert.ok(renderEscPos(doc, { cut: true, openDrawer: false, logo: null }).length > 50);
});

test("logo file validation: type and size", () => {
  assert.equal(validateLogoFile({ type: "image/png", size: 200_000 }), null);
  assert.equal(validateLogoFile({ type: "image/jpeg", size: 1_500_000 }), null);
  assert.match(validateLogoFile({ type: "image/svg+xml", size: 100 })!, /PNG, JPG or WebP/);
  assert.match(validateLogoFile({ type: "application/pdf", size: 100 })!, /PNG, JPG or WebP/);
  assert.match(validateLogoFile({ type: "image/png", size: 1_500_001 })!, /1.5 MB/);
  assert.match(validateLogoFile({ type: "image/png", size: 0 })!, /empty/);
});

/* ---------- 11. cloud-ready config ---------- */
test("cloud profile carries branding only: no printer settings, no financial data, no keys", () => {
  const s = { ...pizzaPalace, printer: { transport: "network" as const, networkHost: "192.168.1.50", networkPort: 9100 } };
  const row = toCloudProfile(s, "11111111-1111-1111-1111-111111111111", "11111111-1111-1111-1111-111111111111/logo.png", 3);
  const json = JSON.stringify(row);
  assert.ok(json.includes("Pizza Palace"));
  assert.ok(!json.includes("192.168.1.50"));
  assert.ok(!/service_role|apikey|openingCash|passwordHash/i.test(json));
  assert.equal(row.version, 3);
  const local = { ...burgerBarn, printer: { transport: "driver" as const, printerName: "POS-80", copies: 2 } };
  const applied = applyCloudProfile(local, row);
  assert.ok(applied.ok);
  if (applied.ok) {
    assert.equal(applied.settings.shopName, "Pizza Palace");
    assert.equal(applied.settings.printer?.printerName, "POS-80", "this till keeps its own printer");
    assert.equal(applied.settings.profile?.ntn, "1234567-8");
  }
  const broken = { ...row, profile: { ...row.profile, email: "nope" } };
  assert.equal(applyCloudProfile(local, broken).ok, false);
});

test("branding defaults resolve for old installs and sanitising works", () => {
  const legacy = createInstallState().settings;
  delete (legacy as Partial<Settings>).profile;
  const b = resolveBranding(legacy);
  assert.equal(b.printer.transport, "browser");
  assert.equal(b.printer.autoPrint, false);
  assert.equal(b.layout.logoHeightMm, 18);
  assert.equal(validateBranding(legacy), null);
  assert.equal(cleanText("a\u0000b\u001bc\n d"), "a b c\n d", "control characters become spaces; a newline (multi-line address) is kept");
});

test("characters-per-line override re-wraps for printers with a different font width", () => {
  const order = orderWith();
  const doc = buildReceipt(order, pizzaPalace, { paper: "80", hasLogo: false, columns: 42 });
  assert.equal(doc.cols, 42);
  for (const block of doc.blocks) if (block.t === "line") assert.ok([...block.text].length <= (block.size === 2 ? 21 : 42), block.text);
  assert.equal(buildReceipt(order, pizzaPalace, { paper: "80", hasLogo: false, columns: 0 }).cols, 48);
  const state = createInstallState();
  assert.equal(updateSettings(state, { ...state.settings, printer: { columns: 10 } }, "Owner").ok, false);
  assert.equal(updateSettings(state, { ...state.settings, printer: { columns: 42 } }, "Owner").ok, true);
});
