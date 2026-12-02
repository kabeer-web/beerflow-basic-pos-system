/**
 * Integration: the real store + real db.ts on an in-memory IndexedDB.
 * Branding survives a restart, logo upload / replace / remove, owner-only, reprint permission.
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

const { usePos } = await import("./store.ts");
const { loadImages } = await import("./db.ts");
const S = () => usePos.getState();
const rejects = async (fn: () => Promise<unknown>): Promise<string | null> => {
  try { await fn(); return null; } catch (e) { return e instanceof Error ? e.message : String(e); }
};

// A real, tiny PNG (1x1) so the blob is a genuine image file.
const PNG = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
const logoFile = (name: string) => new File([PNG], name, { type: "image/png" });

test("branding: save, restart, logo replace/remove, permissions", async () => {
  await S().install({ shopName: "Karachi Biryani House", ownerUsername: "boss", ownerPassword: "bosspass", cashierPassword: "cashpass" });
  const staff = S().state!.staff;
  const ownerId = staff.find((m) => m.role === "owner")!.id;
  const cashierId = staff.find((m) => m.role === "cashier")!.id;
  await S().login(ownerId, "bosspass");

  // ---- save restaurant info + logo
  const logoId = await S().uploadImage(logoFile("logo.png"));
  await S().saveSettings({
    ...S().state!.settings,
    shopName: "Karachi Biryani House",
    address: "Saddar, Karachi",
    phones: ["021-35555555"],
    logoImageId: logoId,
    receiptFooter: "Jazakallah",
    profile: { ntn: "7654321-0", thankYou: "Shukria!", whatsapp: "0321-1234567" },
    receiptLayout: { sections: { whatsapp: true }, logoHeightMm: 14 },
    printer: { transport: "network", networkHost: "192.168.1.60", networkPort: 9100, autoPrint: true, copies: 2 },
  });

  // ---- "restart": a fresh boot re-reads everything from the database
  await S().boot();
  let settings = S().state!.settings;
  assert.equal(settings.shopName, "Karachi Biryani House");
  assert.equal(settings.address, "Saddar, Karachi");
  assert.equal(settings.profile?.ntn, "7654321-0");
  assert.equal(settings.receiptLayout?.logoHeightMm, 14);
  assert.equal(settings.printer?.networkHost, "192.168.1.60");
  assert.equal(settings.printer?.autoPrint, true);
  assert.equal(settings.logoImageId, logoId);
  assert.ok(S().imageUrls[logoId], "the logo image is available again after restart");
  assert.ok((await loadImages()).some((image) => image.id === logoId), "the logo is stored in the database");

  // ---- replace the logo; the old image is removed once the new one is saved
  const newId = await S().uploadImage(logoFile("logo2.png"));
  await S().saveSettings({ ...S().state!.settings, logoImageId: newId });
  await S().removeImage(logoId);
  await S().boot();
  settings = S().state!.settings;
  assert.equal(settings.logoImageId, newId);
  assert.equal(S().imageUrls[logoId], undefined, "the replaced logo is gone");
  assert.ok(!(await loadImages()).some((image) => image.id === logoId), "…and deleted from the database");
  assert.ok(S().imageUrls[newId]);
  assert.equal(settings.profile?.ntn, "7654321-0", "replacing the logo did not touch other branding");

  // ---- remove the logo
  await S().saveSettings({ ...S().state!.settings, logoImageId: null });
  await S().removeImage(newId);
  await S().boot();
  assert.equal(S().state!.settings.logoImageId, null);
  assert.equal(S().imageUrls[newId], undefined);

  // ---- validation is enforced by the real store
  assert.match((await rejects(() => S().uploadImage(new File([PNG], "x.svg", { type: "image/svg+xml" })))) ?? "", /JPG, PNG, or WebP|PNG, JPG or WebP/i);
  assert.match((await rejects(() => S().saveSettings({ ...S().state!.settings, profile: { email: "bad" } }))) ?? "", /email/i);

  // ---- a failed print is logged and never touches sales
  const salesBefore = JSON.stringify(S().state!.orders);
  await S().logPrint({ orderId: null, kind: "test", status: "failed", via: "network", error: "The printer refused the connection." });
  assert.equal(S().state!.printLog!.at(-1)!.status, "failed");
  assert.equal(JSON.stringify(S().state!.orders), salesBefore);
  await S().boot();
  assert.equal(S().state!.printLog!.length, 1, "the print log survives a restart");

  // ---- cashiers can't change branding or upload logos
  S().logout();
  await S().login(cashierId, "cashpass");
  assert.ok(await rejects(() => S().saveSettings({ ...S().state!.settings, shopName: "Hacked" })));
  assert.ok(await rejects(() => S().uploadImage(logoFile("evil.png"))));
  assert.ok(await rejects(() => S().removeImage("anything")));
  assert.equal(S().state!.settings.shopName, "Karachi Biryani House");
});
