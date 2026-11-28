/**
 * Integration test: the real store + real db.ts running on an in-memory IndexedDB.
 * Covers sign-in per person, hash upgrade, guess lock, owner approval, recovery key.
 */
import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { test } from "node:test";

const mem = () => {
  const map = new Map<string, string>();
  return { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, String(v)), removeItem: (k: string) => void map.delete(k), clear: () => map.clear() };
};
(globalThis as unknown as Record<string, unknown>).sessionStorage = mem();
(globalThis as unknown as Record<string, unknown>).localStorage = mem();
const sessionStorage = (globalThis as unknown as { sessionStorage: ReturnType<typeof mem> }).sessionStorage;

const { usePos } = await import("./store.ts");
const { verifyPassword } = await import("./password.ts");
const { updateState } = await import("./db.ts");
const S = () => usePos.getState();

test("till flows: login, approval, recovery", async () => {
const check = (name: string, cond: boolean, extra = "") => assert.ok(cond, `${name} ${extra}`);
const rejects = async (fn: () => Promise<unknown>): Promise<string | null> => { try { await fn(); return null; } catch (e) { return e instanceof Error ? e.message : String(e); } };

await S().install({ shopName: "Test Shop", ownerUsername: "boss", ownerPassword: "bosspass", cashierPassword: "cashpass" });
const staff = S().state!.staff;
const cashierId = staff.find(m => m.role === "cashier")!.id;
const ownerId = staff.find(m => m.role === "owner")!.id;
check("install stores v2 hashes", staff.every(m => m.passwordHash.startsWith("pbkdf2-sha256$600000$")));

// ---- login: each person signs in as themselves
check("owner id + cashier's password is refused", /wrong password/i.test(await rejects(() => S().login(ownerId, "cashpass")) ?? ""));
await S().login(cashierId, "cashpass");
check("cashier logs in with own password", S().session?.role === "cashier" && S().session?.userId === cashierId);
S().logout();
check("username login works too", (await rejects(() => S().login("BOSS", "bosspass"))) === null && S().session?.role === "owner");

// ---- legacy hash is upgraded on login
S().logout();
await updateState((cur) => { const n = structuredClone(cur); n.staff.find(m => m.id === cashierId)!.passwordHash = "00112233445566778899aabbccddeeff:" + "00".repeat(32); return { ok: true, state: n, value: true }; });
// build a genuine legacy hash for "oldpass" (20,000 iterations)
const salt = "00112233445566778899aabbccddeeff";
const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("oldpass"), "PBKDF2", false, ["deriveBits"]);
const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt: Uint8Array.from(Buffer.from(salt, "hex")), iterations: 20000, hash: "SHA-256" }, key, 256);
await updateState((cur) => { const n = structuredClone(cur); n.staff.find(m => m.id === cashierId)!.passwordHash = `${salt}:${Buffer.from(bits).toString("hex")}`; return { ok: true, state: n, value: true }; });
await S().boot();
await S().login(cashierId, "oldpass");
const hashNow = S().state!.staff.find(m => m.id === cashierId)!.passwordHash;
check("legacy password still logs in", S().session?.userId === cashierId);
check("…and its hash was upgraded to v2", hashNow.startsWith("pbkdf2-sha256$600000$"), hashNow.slice(0, 30));
check("…new hash verifies the same password", await verifyPassword("oldpass", hashNow));
S().logout();

// ---- throttle
let last = "";
for (let i = 0; i < 6; i++) last = (await rejects(() => S().login(cashierId, "nope"))) ?? "";
check("repeated wrong passwords get locked", /wait \d+ seconds/i.test(last), last);
sessionStorage.clear(); // pretend the 30 s lock has passed
S().logout();

// ---- set up a product as owner (new throttle key for owner)
await S().login(ownerId, "bosspass");
await S().saveCategory({ name: "Food", kind: "food" });
const cat = S().state!.categories[0];
await S().saveProduct({ id: "", name: "Test Burger", description: "", sku: "B1", categoryId: cat?.id ?? "", type: "other", imageId: null, basePricePaisa: 1000_00, costPricePaisa: null, sizes: [], flavours: [], halfAndHalf: false, addons: [], modifierGroups: [], trackStock: false, stockQty: 0, minStock: 0, active: true, sort: 50 });
const productId = S().state!.products.find(p => p.name === "Test Burger")!.id;
S().logout();

async function cartWithDiscount(discountPaisa: number) {
  await S().setCart({ ...S().state!.cart, lines: [{ key: crypto.randomUUID(), kind: "product", refId: productId, qty: 1, notes: "", config: {} }], discountPaisa, idempotencyKey: crypto.randomUUID(), channel: "takeaway" });
}
const cash = [{ method: "cash" as const, tenderedPaisa: 1000_00 }];

// ---- cashier limits (new installs: 10% discount cap, no cancel)
await S().login(cashierId, "oldpass");
await cartWithDiscount(300_00);
check("cashier 30% discount is refused", /owner must approve/i.test(await rejects(() => S().checkout(cash)) ?? ""));
check("wrong owner password is refused", /owner password is wrong/i.test(await rejects(() => S().checkout(cash, "guess")) ?? ""));
await cartWithDiscount(300_00);
const approved = await S().checkout([{ method: "cash" as const, tenderedPaisa: 700_00 }], "bosspass");
check("owner password approves it", !!approved?.orderId);
check("audit says who approved", S().state!.audit.some(a => a.action === "sale" && /approved by Owner/.test(a.detail)));
await cartWithDiscount(50_00);
const inLimit = await S().checkout([{ method: "cash" as const, tenderedPaisa: 950_00 }]);
check("5% discount needs no approval", !!inLimit?.orderId);

check("cashier cancel is refused by default", /only the owner/i.test(await rejects(() => S().cancel(inLimit!.orderId, "wrong order")) ?? ""));
check("cancel with owner password works", (await rejects(() => S().cancel(inLimit!.orderId, "wrong order", "bosspass"))) === null && S().state!.orders.find(o => o.id === inLimit!.orderId)!.status === "cancelled");
check("cancel audit names the approver", S().state!.audit.some(a => /approved by Owner/.test(a.actor) || /approved by Owner/.test(a.detail)));
S().logout();

// ---- recovery key
await S().login(ownerId, "bosspass");
const rk = await S().createRecoveryKey();
check("recovery key has the expected shape", /^[2-9A-HJ-NP-Z]{5}(-[2-9A-HJ-NP-Z]{5}){3}$/.test(rk), rk);
check("only a hash is stored", !JSON.stringify(S().state).includes(rk) && !!S().state!.meta.recoveryHash?.startsWith("pbkdf2-sha256$"));
S().logout();
check("wrong recovery key is refused", /recovery key is wrong/i.test(await rejects(() => S().resetWithRecovery("AAAAA-AAAAA-AAAAA-AAAAA", ownerId, "newbosspass")) ?? ""));
check("right recovery key resets the password (lowercase, no dashes ok)", (await rejects(() => S().resetWithRecovery(rk.toLowerCase().replaceAll("-", ""), ownerId, "newbosspass"))) === null);
check("new password works, old one does not", (await rejects(() => S().login(ownerId, "newbosspass"))) === null);
S().logout();
check("old password refused", !!(await rejects(() => S().login(ownerId, "bosspass"))));
check("orders/products survived the reset", S().state!.orders.length >= 1 && S().state!.products.some(p => p.name === "Test Burger"));

});
