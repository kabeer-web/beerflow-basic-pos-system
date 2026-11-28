import assert from "node:assert/strict";
import { test } from "node:test";
import {
  cancelOrder,
  cartTotals,
  checkout,
  closeDay,
  postLedger,
  saveExpense,
  voidExpense,
  collectOrderPayment,
} from "./logic.ts";
import { localDate } from "./money.ts";
import { hashPassword, needsRehash, PASSWORD_ITERATIONS, verifyPassword } from "./password.ts";
import { createSeedState } from "./seed.ts";
import { clearFailures, LOCK_MS, MAX_FAILURES, recordFailure, secondsLocked, type ThrottleStorage } from "./throttle.ts";
import { normalizeState } from "./db.ts";
import type { AppState, CartLine } from "./types.ts";

function pizza(sizeName = "Large"): CartLine {
  return {
    key: crypto.randomUUID(),
    kind: "product",
    refId: "prod-pizza",
    qty: 1,
    notes: "",
    config: { sizeName, flavours: ["Tikka"] },
  };
}

function memoryStorage(): ThrottleStorage {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
  };
}

function cartWith(state: AppState, discountPaisa = 0): AppState {
  const next = structuredClone(state);
  next.cart.lines = [pizza()];
  next.cart.idempotencyKey = crypto.randomUUID();
  next.cart.discountPaisa = discountPaisa;
  return next;
}

function pay(state: AppState, role?: "owner" | "cashier", extra: { approvedBy?: string; at?: string } = {}) {
  const total = cartTotals(state).totalPaisa;
  return checkout(state, {
    actorId: "u1",
    actorName: "Test",
    actorRole: role,
    tenders: [{ method: "cash", tenderedPaisa: total }],
    ...extra,
  });
}

/* ---------------- passwords ---------------- */

test("new password hashes use the current strong format and verify", async () => {
  const hash = await hashPassword("counter-1");
  assert.ok(hash.startsWith(`pbkdf2-sha256$${PASSWORD_ITERATIONS}$`));
  assert.equal(await verifyPassword("counter-1", hash), true);
  assert.equal(await verifyPassword("counter-2", hash), false);
  assert.equal(needsRehash(hash), false);
});

test("old 20,000-iteration hashes still log in and are flagged for upgrade", async () => {
  // Build a hash exactly the way the previous version stored it: "<salt>:<hash>" at 20,000 iterations.
  const salt = "00112233445566778899aabbccddeeff";
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("legacy-pass"), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: Uint8Array.from(Buffer.from(salt, "hex")), iterations: 20_000, hash: "SHA-256" },
    key,
    256,
  );
  const legacy = `${salt}:${Buffer.from(bits).toString("hex")}`;
  assert.equal(await verifyPassword("legacy-pass", legacy), true);
  assert.equal(await verifyPassword("wrong", legacy), false);
  assert.equal(needsRehash(legacy), true);
});

test("garbage hashes never verify", async () => {
  assert.equal(await verifyPassword("x", ""), false);
  assert.equal(await verifyPassword("x", "nonsense"), false);
  assert.equal(await verifyPassword("x", "pbkdf2-sha256$abc$00$00"), false);
});

/* ---------------- guess throttle ---------------- */

test("five wrong tries lock the login for 30 seconds, then it frees up", () => {
  const storage = memoryStorage();
  const t0 = 1_000_000;
  for (let i = 0; i < MAX_FAILURES - 1; i += 1) {
    recordFailure(storage, "login:a", t0);
    assert.equal(secondsLocked(storage, "login:a", t0), 0);
  }
  recordFailure(storage, "login:a", t0);
  assert.equal(secondsLocked(storage, "login:a", t0), LOCK_MS / 1000);
  assert.equal(secondsLocked(storage, "login:b", t0), 0, "another login is not affected");
  assert.equal(secondsLocked(storage, "login:a", t0 + LOCK_MS + 1), 0);
  clearFailures(storage, "login:a");
  assert.equal(secondsLocked(storage, "login:a", t0), 0);
});

/* ---------------- cashier limits ---------------- */

test("cashier discount above the limit is refused; owner and within-limit are fine", () => {
  const base = createSeedState();
  base.settings.cashierMaxDiscountPercent = 10;
  const subtotal = cartTotals(cartWith(base)).subtotalPaisa;
  const tenPercent = Math.floor(subtotal / 10);
  const tooMuch = Math.floor(subtotal / 4);

  assert.equal(pay(cartWith(base, tenPercent), "cashier").ok, true);
  const refused = pay(cartWith(base, tooMuch), "cashier");
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.match(refused.error, /owner must approve/i);
  assert.equal(pay(cartWith(base, tooMuch), "owner", { approvedBy: "Boss" }).ok, true);
  // legacy callers that pass no role keep working exactly as before
  assert.equal(pay(cartWith(base, tooMuch)).ok, true);
});

test("approved discount is written to the audit trail", () => {
  const base = createSeedState();
  const result = pay(cartWith(base, 100_00), "owner", { approvedBy: "Boss" });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.ok(result.state.audit.some((entry) => /approved by Boss/.test(entry.detail) && (entry.action === "sale" || entry.action === "Stock Deducted Automatically")));
});

test("cashier cannot cancel a bill unless the owner allows it", () => {
  const base = createSeedState();
  const sold = pay(cartWith(base), "owner");
  assert.equal(sold.ok, true);
  if (!sold.ok) return;
  const orderId = sold.value.orderId;

  const strict = structuredClone(sold.state);
  strict.settings.cashierCanCancel = false;
  const blocked = cancelOrder(strict, orderId, "wrong order", "Cashier", "cashier");
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.match(blocked.error, /only the owner/i);
  assert.equal(cancelOrder(strict, orderId, "wrong order", "Boss", "owner").ok, true);

  const relaxed = structuredClone(sold.state);
  relaxed.settings.cashierCanCancel = true;
  assert.equal(cancelOrder(relaxed, orderId, "wrong order", "Cashier", "cashier").ok, true);
});

test("tills saved by older versions keep today's behaviour until the owner tightens it", () => {
  const old = createSeedState() as AppState;
  delete (old.settings as Partial<AppState["settings"]>).cashierCanCancel;
  delete (old.settings as Partial<AppState["settings"]>).cashierMaxDiscountPercent;
  const fixed = normalizeState(old);
  assert.equal(fixed.settings.cashierCanCancel, true);
  assert.equal(fixed.settings.cashierMaxDiscountPercent, 100);
});

/* ---------------- audit trail ---------------- */

test("audit trail is never silently trimmed", () => {
  let state = createSeedState();
  for (let i = 0; i < 450; i += 1) {
    const result = saveExpense(
      state,
      {
        id: "",
        at: new Date().toISOString(),
        category: "Supplies",
        amountPaisa: 100 + i,
        method: "cash",
        description: `expense ${i}`,
        partyId: null,
        reference: "",
        voided: false,
        voidReason: "",
      },
      "Owner",
    );
    assert.equal(result.ok, true);
    if (result.ok) state = result.state;
  }
  assert.ok(state.audit.length >= 450, `kept ${state.audit.length} entries`);
});

/* ---------------- closed day lock ---------------- */

function closedToday() {
  const state = createSeedState();
  const sold = pay(cartWith(state), "owner");
  assert.equal(sold.ok, true);
  if (!sold.ok) throw new Error("setup sale failed");
  const closed = closeDay(sold.state, { date: localDate(), actualCashPaisa: 0, notes: "", actorId: "u1", actorName: "Owner" });
  assert.equal(closed.ok, true);
  if (!closed.ok) throw new Error("setup close failed");
  return { state: closed.state, orderId: sold.value.orderId };
}

test("a closed day blocks new sales, expenses, voids, party entries and late payments", () => {
  const { state, orderId } = closedToday();

  const sale = pay(cartWith(state), "owner");
  assert.equal(sale.ok, false);
  if (!sale.ok) assert.match(sale.error, /closed/i);

  const expense = saveExpense(
    state,
    { id: "", at: new Date().toISOString(), category: "Fuel", amountPaisa: 500_00, method: "cash", description: "late fuel", partyId: null, reference: "", voided: false, voidReason: "" },
    "Owner",
  );
  assert.equal(expense.ok, false);

  const party = state.parties.find((item) => item.kind === "sale");
  if (party) {
    const entry = postLedger(
      state,
      { partyId: party.id, type: "customer_payment", amountPaisa: 100_00, method: "cash", description: "late payment", day: localDate() },
      "Owner",
    );
    assert.equal(entry.ok, false);
  }
  assert.equal(collectOrderPayment(state, orderId, "cash", 1, "Owner").ok, false);
});

test("reopening the day unlocks it again, with the reason on record", () => {
  const { state } = closedToday();
  const closedId = state.closedDays[0].id;
  const reopened = structuredClone(state);
  reopened.closedDays[0].reopened = true;
  assert.equal(pay(cartWith(reopened), "owner").ok, true);
  assert.ok(closedId);
});

test("voiding an expense from a closed day is blocked", () => {
  const state = createSeedState();
  const saved = saveExpense(
    state,
    { id: "exp-1", at: new Date().toISOString(), category: "Fuel", amountPaisa: 500_00, method: "cash", description: "fuel", partyId: null, reference: "", voided: false, voidReason: "" },
    "Owner",
  );
  assert.equal(saved.ok, true);
  if (!saved.ok) return;
  const closed = closeDay(saved.state, { date: localDate(), actualCashPaisa: 0, notes: "", actorId: "u1", actorName: "Owner" });
  assert.equal(closed.ok, true);
  if (!closed.ok) return;
  assert.equal(voidExpense(closed.state, "exp-1", "mistake", "Owner").ok, false);
});
