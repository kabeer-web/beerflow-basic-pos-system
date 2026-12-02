/**
 * Printer transports (real local TCP "printer"), dispatch rules, print log, reprints,
 * and the guarantee that a print problem never touches a sale.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import net from "node:net";
import { test } from "node:test";
import { buildReceipt, sampleOrder } from "./receipt-model.ts";
import { renderEscPos } from "./escpos.ts";
import { canReprint, cartTotals, checkout, printedCopies, recordPrint } from "./logic.ts";
import { sendReceipt, toBase64, type DesktopPrintApi, type PrintJob } from "./print-core.ts";
import { DEFAULT_PRINTER } from "./branding.ts";
import { createInstallState } from "./seed.ts";
import type { AppState, CartLine, PrinterSettings, Product } from "./types.ts";

const require = createRequire(import.meta.url);
const { sendRawToNetwork, validateTarget, friendlyError } = require("../../../electron/print.cjs") as {
  sendRawToNetwork: (o: { host: string; port: number; data: Buffer; timeoutMs?: number }) => Promise<{ ok: boolean; code?: string; error?: string; bytes?: number }>;
  validateTarget: (host: string, port: number) => string | null;
  friendlyError: (e: { code?: string; message?: string }) => { code: string; error: string };
};

/** A tiny fake LAN printer: records every byte it receives. */
function fakePrinter(onConnect?: (s: net.Socket) => void) {
  const received: Buffer[] = [];
  const server = net.createServer((socket) => {
    if (onConnect) return onConnect(socket);
    socket.on("data", (d) => received.push(d));
    socket.on("error", () => undefined);
  });
  return new Promise<{ port: number; received: () => Buffer; close: () => Promise<void> }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      resolve({ port, received: () => Buffer.concat(received), close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/* ---------- network transport (real sockets) ---------- */
test("network: ESC/POS bytes arrive at the printer exactly", async () => {
  const printer = await fakePrinter();
  const s = createInstallState().settings;
  const bytes = renderEscPos(buildReceipt(sampleOrder(s), s, { paper: "80", hasLogo: false }), { cut: true, openDrawer: false });
  const res = await sendRawToNetwork({ host: "127.0.0.1", port: printer.port, data: Buffer.from(bytes) });
  assert.equal(res.ok, true, res.error);
  await sleep(50);
  assert.deepEqual([...printer.received()], [...bytes]);
  await printer.close();
});

test("network: a switched-off / wrong-port printer gives a clear error", async () => {
  const probe = await fakePrinter();
  const port = probe.port;
  await probe.close(); // nothing listens here any more
  const res = await sendRawToNetwork({ host: "127.0.0.1", port, data: Buffer.from("hello") });
  assert.equal(res.ok, false);
  assert.equal(res.code, "refused");
  assert.match(res.error!, /refused the connection/);
});

test("network: the printer dropping the connection mid-print is reported, not ignored", async () => {
  const printer = await fakePrinter((socket) => {
    socket.on("error", () => undefined);
    socket.resetAndDestroy(); // sends a TCP reset, like a printer losing power
  });
  const big = Buffer.alloc(900_000, 0x41);
  const res = await sendRawToNetwork({ host: "127.0.0.1", port: printer.port, data: big });
  assert.equal(res.ok, false, "a reset connection must not be reported as success");
  assert.ok(["disconnected", "error"].includes(res.code!), res.code);
  await printer.close();
});

test("network: invalid targets and empty jobs never touch the network", async () => {
  assert.equal((await sendRawToNetwork({ host: "bad host!", port: 9100, data: Buffer.from("x") })).code, "invalid");
  assert.equal((await sendRawToNetwork({ host: "127.0.0.1", port: 70000, data: Buffer.from("x") })).code, "invalid");
  assert.equal((await sendRawToNetwork({ host: "300.1.1.1", port: 9100, data: Buffer.from("x") })).code, "invalid");
  assert.equal((await sendRawToNetwork({ host: "127.0.0.1", port: 9100, data: Buffer.alloc(0) })).code, "empty");
  assert.equal((await sendRawToNetwork({ host: "127.0.0.1", port: 9100, data: Buffer.alloc(3 * 1024 * 1024) })).code, "too-large");
  assert.equal(validateTarget("192.168.1.50", 9100), null);
  assert.equal(validateTarget("printer.local", 9100), null);
});

test("network error messages are readable", () => {
  assert.equal(friendlyError({ code: "TIMEOUT" }).code, "timeout");
  assert.match(friendlyError({ code: "EHOSTUNREACH" }).error, /can't be reached/);
  assert.equal(friendlyError({ code: "ENOTFOUND" }).code, "not-found");
  assert.equal(friendlyError({ code: "ECONNRESET" }).code, "disconnected");
  assert.match(friendlyError({ message: "boom" }).error, /boom/);
});

/* ---------- dispatch rules ---------- */
function job(printer: Partial<PrinterSettings>, desktop: DesktopPrintApi | null, calls: string[]): PrintJob {
  return {
    printer: { ...DEFAULT_PRINTER, ...printer },
    paper: "80",
    desktop,
    makeBytes: async () => { calls.push("bytes"); return Uint8Array.from([1, 2, 3]); },
    makeHtml: async () => { calls.push("html"); return "<html></html>"; },
    openDialog: () => calls.push("dialog"),
  };
}
const okApi = (log: string[]): DesktopPrintApi => ({
  listPrinters: async () => ({ ok: true, printers: [] }),
  printHtml: async (p) => { log.push(`html:${p.printerName}:${p.widthMm}:${p.copies}`); return { ok: true }; },
  printRawNetwork: async (h, port, b64) => { log.push(`net:${h}:${port}:${b64.length}`); return { ok: true, bytes: 3 }; },
});

test("dispatch: the system dialog is explicit and unconfirmed", async () => {
  const calls: string[] = [];
  const r = await sendReceipt(job({ transport: "browser" }, null, calls));
  assert.deepEqual(calls, ["dialog"]);
  assert.deepEqual(r, { ok: true, via: "browser", confirmed: false });
});

test("dispatch: thermal methods without the desktop app FAIL; they never fall back to a browser print", async () => {
  for (const transport of ["driver", "network"] as const) {
    const calls: string[] = [];
    const r = await sendReceipt(job({ transport, printerName: "POS-80", networkHost: "192.168.1.5" }, null, calls));
    assert.equal(r.ok, false);
    if (!r.ok) {
      assert.equal(r.code, "desktop-required");
      assert.match(r.error, /desktop app/);
    }
    assert.deepEqual(calls, [], "no dialog, no rendering");
  }
});

test("dispatch: installed printer prints silently at the right width and copies", async () => {
  const log: string[] = [];
  const calls: string[] = [];
  const r = await sendReceipt(job({ transport: "driver", printerName: "POS-80", copies: 2 }, okApi(log), calls));
  assert.equal(r.ok, true);
  assert.deepEqual(log, ["html:POS-80:80:2"]);
  assert.ok(!calls.includes("dialog"));
  const none = await sendReceipt(job({ transport: "driver", printerName: " " }, okApi(log), calls));
  assert.equal(none.ok, false);
  if (!none.ok) assert.equal(none.code, "no-printer");
});

test("dispatch: network sends one buffer per copy", async () => {
  const log: string[] = [];
  const r = await sendReceipt(job({ transport: "network", networkHost: "10.0.0.9", networkPort: 9100, copies: 3 }, okApi(log), []));
  assert.equal(r.ok, true);
  assert.deepEqual(log, [`net:10.0.0.9:9100:${toBase64(Uint8Array.from([1, 2, 3, 1, 2, 3, 1, 2, 3])).length}`]);
});

test("dispatch: printer errors, disconnects and thrown exceptions come back as failures with the message", async () => {
  const failing: DesktopPrintApi = {
    listPrinters: async () => ({ ok: false, error: "x" }),
    printHtml: async () => ({ ok: false, code: "printer-missing", error: "The printer “POS-80” isn't installed." }),
    printRawNetwork: async () => ({ ok: false, code: "refused", error: "The printer refused the connection." }),
  };
  const a = await sendReceipt(job({ transport: "driver", printerName: "POS-80" }, failing, []));
  assert.equal(a.ok, false);
  if (!a.ok) assert.match(a.error, /isn't installed/);
  const b = await sendReceipt(job({ transport: "network", networkHost: "1.2.3.4" }, failing, []));
  assert.equal(b.ok, false);
  if (!b.ok) assert.equal(b.code, "refused");
  const throwing: DesktopPrintApi = { ...failing, printRawNetwork: async () => { throw new Error("IPC closed"); } };
  const c = await sendReceipt(job({ transport: "network", networkHost: "1.2.3.4" }, throwing, []));
  assert.equal(c.ok, false);
  if (!c.ok) assert.match(c.error, /IPC closed/);
});

/* ---------- print log, reprints, sale safety ---------- */
function shop(): AppState {
  const s = createInstallState();
  s.settings.requireCompleteRecipes = false;
  s.products.push({
    id: "p1", name: "Burger", description: "", sku: "B", categoryId: "", type: "generic", imageId: null, basePricePaisa: 50_000, costPricePaisa: null,
    sizes: [], variants: [], flavours: [], halfAndHalf: false, addons: [], modifierGroups: [], trackStock: false, stockQty: 0, minStock: 0, active: true, sort: 0,
  } as Product);
  return s;
}
const keyOf = (n: number) => `a${n}-b${n}-c${n}-d${n}-e${n}` as `${string}-${string}-${string}-${string}-${string}`;
function sellOne(state: AppState, key = keyOf(1)) {
  const next = structuredClone(state);
  const line: CartLine = { key: "L1", kind: "product", refId: "p1", qty: 2, notes: "", config: {} };
  next.cart.lines = [line];
  next.cart.idempotencyKey = key;
  const totals = cartTotals(next);
  return checkout(next, { actorId: "o", actorName: "Owner", tenders: [{ method: "cash", tenderedPaisa: totals.totalPaisa }] });
}

test("a failed print leaves the sale, payments, stock and ledger byte-for-byte unchanged", () => {
  const sold = sellOne(shop());
  assert.ok(sold.ok);
  const state = sold.state;
  const before = JSON.stringify({ orders: state.orders, ledger: state.ledger, stock: state.stockMovements, ingredients: state.ingredients, expenses: state.expenses, meta: state.meta });
  const logged = recordPrint(state, { orderId: state.orders[0]!.id, kind: "auto", status: "failed", via: "network", error: "The printer refused the connection." }, { name: "Owner", role: "owner" });
  assert.ok(logged.ok, logged.ok ? "" : logged.error);
  const after = JSON.stringify({ orders: logged.state.orders, ledger: logged.state.ledger, stock: logged.state.stockMovements, ingredients: logged.state.ingredients, expenses: logged.state.expenses, meta: logged.state.meta });
  assert.equal(after, before);
  assert.equal(logged.state.printLog!.length, 1);
  assert.equal(logged.state.printLog![0]!.status, "failed");
  assert.equal(logged.state.printLog![0]!.copyNo, 0);
});

test("retrying the checkout after a print failure does not create a second sale or payment", () => {
  const first = sellOne(shop(), keyOf(7));
  assert.ok(first.ok);
  const afterFail = recordPrint(first.state, { orderId: first.state.orders[0]!.id, kind: "auto", status: "failed", via: "driver", error: "no paper" }, { name: "Owner", role: "owner" });
  assert.ok(afterFail.ok);
  const retry = sellOne(afterFail.state, keyOf(7));
  const finalState = retry.ok ? retry.state : afterFail.state;
  assert.equal(finalState.orders.length, 1);
  assert.equal(finalState.orders[0]!.payments.length, 1);
});

test("copy numbers: failed attempts don't count; the 2nd successful print is copy 2 (a duplicate)", () => {
  const sold = sellOne(shop());
  assert.ok(sold.ok);
  let st = sold.state;
  const id = st.orders[0]!.id;
  const log = (status: "ok" | "failed" | "dialog", kind: "auto" | "manual" | "reprint" | "test") => {
    const r = recordPrint(st, { orderId: id, kind, status, via: "driver" }, { name: "Owner", role: "owner" });
    assert.ok(r.ok, r.ok ? "" : r.error);
    st = r.state;
    return r.value;
  };
  assert.equal(printedCopies(st, id), 0);
  log("failed", "auto");
  assert.equal(printedCopies(st, id), 0, "a failed print is not a copy");
  assert.equal(log("ok", "manual").copyNo, 1);
  assert.equal(log("ok", "reprint").copyNo, 2);
  assert.equal(log("dialog", "reprint").copyNo, 3);
  assert.equal(printedCopies(st, id), 3);
  const test = recordPrint(st, { orderId: null, kind: "test", status: "ok", via: "driver" }, { name: "Owner", role: "owner" });
  assert.ok(test.ok);
  if (test.ok) assert.equal(test.value.copyNo, 0);
});

test("reprint permission: owner always, cashier only when allowed; every attempt is attributed", () => {
  const sold = sellOne(shop());
  assert.ok(sold.ok);
  const st = structuredClone(sold.state);
  const id = st.orders[0]!.id;
  st.settings.printer = { cashierCanReprint: false };
  assert.equal(canReprint(st.settings, "cashier"), false);
  assert.equal(canReprint(st.settings, "owner"), true);
  const denied = recordPrint(st, { orderId: id, kind: "reprint", status: "ok", via: "driver" }, { name: "Sara", role: "cashier" });
  assert.equal(denied.ok, false);
  // a cashier can still print the first copy
  assert.equal(recordPrint(st, { orderId: id, kind: "manual", status: "ok", via: "driver" }, { name: "Sara", role: "cashier" }).ok, true);
  st.settings.printer = { cashierCanReprint: true };
  const allowed = recordPrint(st, { orderId: id, kind: "reprint", status: "ok", via: "driver" }, { name: "Sara", role: "cashier" });
  assert.ok(allowed.ok);
  if (allowed.ok) assert.equal(allowed.value.by, "Sara");
  assert.equal(recordPrint(st, { orderId: "missing", kind: "manual", status: "ok", via: "driver" }, { name: "Owner", role: "owner" }).ok, false);
});

test("the print log is capped so it can't grow without limit", () => {
  const sold = sellOne(shop());
  assert.ok(sold.ok);
  let st = sold.state;
  for (let i = 0; i < 1010; i++) {
    const r = recordPrint(st, { orderId: null, kind: "test", status: "ok", via: "browser" }, { name: "Owner", role: "owner" });
    assert.ok(r.ok);
    st = r.state;
  }
  assert.equal(st.printLog!.length, 1000);
});
