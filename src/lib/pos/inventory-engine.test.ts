/**
 * Inventory engine regression suite (maps to the numbered requirements in the audit brief).
 * Every test builds its own data and asserts exact quantities / costs.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { cancelOrder, cartTotals, checkout, postStock, removeIngredient, saveIngredient, saveRecipe, voidOrderLines } from "./logic.ts";
import { businessDate } from "./money.ts";
import { createInstallState } from "./seed.ts";
import { foodCostReport, ingredientLedgerReport, productConsumptionReport, stockVarianceReport } from "./stock-report.ts";
import type { AppState, CartLine, Deal, Ingredient, NamedPrice, Product, Recipe } from "./types.ts";

const today = () => businessDate();
const range = () => ({ from: today(), to: today() });

const ing = (id: string, name: string, unit: string): Ingredient => ({ id, name, unit, kind: "ingredient", stockQty: 0, avgCostPaisa: 0, minQty: 0, active: true });

function product(id: string, name: string, sizes: NamedPrice[], extra: Partial<Product> = {}): Product {
  return {
    id, name, description: "", sku: id, categoryId: "cat", type: "generic", imageId: null, basePricePaisa: sizes.length ? 0 : 10000,
    costPricePaisa: null, sizes,
    variants: sizes.map((s, i) => ({ id: s.id, productId: id, name: s.name, sku: `${id}-${i}`, pricePaisa: s.pricePaisa, costPricePaisa: null, trackMode: "recipe" as const, linkedStockId: s.ingredientId ?? null, sort: i, active: true })),
    flavours: [], halfAndHalf: false, addons: [], modifierGroups: [], trackStock: false, stockQty: 0, minStock: 0, active: true, sort: 0, ...extra,
  };
}

const recipe = (id: string, productId: string, variantId: string | null, sizeName: string | null, lines: [string, number][], extra: Partial<Recipe> = {}): Recipe => ({
  id, productId, dealId: null, sizeName, variantId, flavourName: null, lines: lines.map(([ingredientId, qty]) => ({ ingredientId, qty })), active: true, note: "", ...extra,
});

function buy(state: AppState, ingredientId: string, qty: number, totalCostPaisa = qty * 100): AppState {
  const r = postStock(state, { ingredientId, type: "purchase", qty, adjustmentIn: true, unitCostPaisa: 0, totalCostPaisa, reason: "Purchase", partyId: null, method: "none", day: today() }, "t");
  assert.ok(r.ok, r.ok ? "" : r.error);
  return r.state;
}

const line = (productId: string, sizeName: string | null, qty = 1, config: CartLine["config"] = {}): CartLine => ({ key: crypto.randomUUID(), kind: "product", refId: productId, qty, notes: "", config: { ...(sizeName ? { sizeName } : {}), ...config } });

function sell(state: AppState, lines: CartLine[]) {
  const next = structuredClone(state);
  next.cart.lines = lines;
  next.cart.idempotencyKey = crypto.randomUUID();
  const totals = cartTotals(next);
  return checkout(next, { actorId: "o", actorName: "Owner", tenders: [{ method: "cash", tenderedPaisa: Math.max(totals.totalPaisa, 1) }] });
}

const qty = (s: AppState, id: string) => s.ingredients.find((i) => i.id === id)!.stockQty;
const base = (): AppState => { const s = createInstallState(); s.settings.blockNegativeStock = true; s.settings.requireCompleteRecipes = true; return s; };

function pizza(): AppState {
  const s = base();
  s.ingredients.push(ing("cheese", "Cheese", "g"), ing("chicken", "Chicken", "g"), ing("sauce", "Sauce", "g"), ing("dough", "Dough", "g"));
  const p = product("pz", "Chicken Tikka Pizza", [
    { id: "pz-s", name: "Small", pricePaisa: 50000 },
    { id: "pz-m", name: "Medium", pricePaisa: 80000 },
    { id: "pz-l", name: "Large", pricePaisa: 110000 },
  ]);
  p.addons = [{ id: "xc", name: "Extra cheese", pricePaisa: 10000, ingredientId: "cheese", extraQty: 50 }];
  s.products.push(p);
  s.recipes.push(
    recipe("r-s", "pz", "pz-s", "Small", [["cheese", 100], ["chicken", 80], ["sauce", 30], ["dough", 150]]),
    recipe("r-m", "pz", "pz-m", "Medium", [["cheese", 180], ["chicken", 130], ["sauce", 45], ["dough", 220]]),
    recipe("r-l", "pz", "pz-l", "Large", [["cheese", 250], ["chicken", 180], ["sauce", 60], ["dough", 300]]),
  );
  let w = s;
  for (const id of ["cheese", "chicken", "sauce", "dough"]) w = buy(w, id, 10000);
  return w;
}

/* ---------- variants & recipes (6-11) ---------- */
test("T06-08 each size consumes ITS OWN recipe (Small, Medium, Large)", () => {
  for (const [size, c, ch, sa, d] of [["Small", 100, 80, 30, 150], ["Medium", 180, 130, 45, 220], ["Large", 250, 180, 60, 300]] as const) {
    const r = sell(pizza(), [line("pz", size)]);
    assert.ok(r.ok, r.ok ? "" : r.error);
    assert.equal(qty(r.state, "cheese"), 10000 - c, size);
    assert.equal(qty(r.state, "chicken"), 10000 - ch, size);
    assert.equal(qty(r.state, "sauce"), 10000 - sa, size);
    assert.equal(qty(r.state, "dough"), 10000 - d, size);
  }
});

test("T09 updating one size's recipe leaves the other sizes untouched", () => {
  const w = pizza();
  const edit = structuredClone(w.recipes.find((r) => r.id === "r-m")!);
  edit.lines[0]!.qty = 200;
  const saved = saveRecipe(w, edit, "Owner");
  assert.ok(saved.ok, saved.ok ? "" : saved.error);
  const after = saved.state.recipes;
  assert.equal(after.find((r) => r.id === "r-s")!.lines[0]!.qty, 100);
  assert.equal(after.find((r) => r.id === "r-l")!.lines[0]!.qty, 250);
  assert.equal(after.find((r) => r.id === "r-m")!.lines[0]!.qty, 200);
  assert.equal(after.find((r) => r.id === "r-m")!.version, 2);
});

test("T10 missing variant recipe blocks the sale with a clear message and no stock change", () => {
  const w = pizza();
  w.recipes = w.recipes.filter((r) => r.id !== "r-m");
  const r = sell(w, [line("pz", "Medium")]);
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.error, /Medium/);
  assert.equal(qty(w, "cheese"), 10000);
});

const withFlavours = (w: AppState) => {
  const p = w.products.find((x) => x.id === "pz")!;
  p.flavours = [{ id: "f1", name: "Tikka", pricePaisa: 0 }, { id: "f2", name: "Fajita", pricePaisa: 0 }];
  p.halfAndHalf = true;
  return w;
};

test("T11 flavour-specific recipe is used for that flavour", () => {
  const w = withFlavours(pizza());
  w.recipes.push(recipe("r-l-fajita", "pz", "pz-l", "Large", [["cheese", 200], ["chicken", 100]], { flavourName: "Fajita" }));
  const r = sell(w, [line("pz", "Large", 1, { flavours: ["Fajita"] })]);
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.equal(qty(r.state, "cheese"), 9800);
  assert.equal(qty(r.state, "chicken"), 9900);
});

test("T12 half-and-half: base once, each flavour at 50%; blocked if a flavour is missing", () => {
  const w = withFlavours(pizza());
  w.recipes.push(
    recipe("fl-t", "pz", "pz-l", "Large", [["chicken", 180]], { flavourName: "Tikka" }),
    recipe("fl-f", "pz", "pz-l", "Large", [["chicken", 100], ["sauce", 20]], { flavourName: "Fajita" }),
  );
  const r = sell(w, [line("pz", "Large", 1, { flavours: ["Tikka", "Fajita"] })]);
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.equal(qty(r.state, "cheese"), 10000 - 250); // base once
  assert.equal(qty(r.state, "chicken"), 10000 - 180 - 90 - 50); // base 180 + 0.5*180 + 0.5*100
  assert.equal(qty(r.state, "sauce"), 10000 - 60 - 10);
  const broken = structuredClone(w);
  broken.recipes = broken.recipes.filter((x) => x.id !== "fl-f");
  assert.equal(sell(broken, [line("pz", "Large", 1, { flavours: ["Tikka", "Fajita"] })]).ok, false);
});

/* ---------- extras & modifiers (13-14, 21) ---------- */
test("T13 extra cheese adds exactly +50g to the Large recipe (300g)", () => {
  const r = sell(pizza(), [line("pz", "Large", 1, { addonIds: ["xc"] })]);
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.equal(qty(r.state, "cheese"), 9700);
});

test("T21 duplicate modifier selections are applied once", () => {
  const r = sell(pizza(), [line("pz", "Large", 1, { addonIds: ["xc", "xc"] })]);
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.equal(qty(r.state, "cheese"), 9700);
});

/* ---------- drinks (15-18) ---------- */
function drinks(): AppState {
  const s = base();
  s.ingredients.push(ing("pepsi", "Pepsi Stock", "ml"), ing("sprite", "Sprite Stock", "ml"));
  s.products.push(
    product("pep", "Pepsi Cold Drink", [
      { id: "p250", name: "250ml", pricePaisa: 8000, ingredientId: "pepsi", extraQty: 250 },
      { id: "p500", name: "500ml", pricePaisa: 12000, ingredientId: "pepsi", extraQty: 500 },
      { id: "p15", name: "1.5L", pricePaisa: 20000, ingredientId: "sprite", extraQty: 1500 },
    ], { trackMode: "finished" }),
  );
  return buy(buy(s, "pepsi", 15000), "sprite", 6000);
}

test("T15-17 drink sizes deduct exactly 250 / 500 / 1500 ml", () => {
  for (const [size, id, used] of [["250ml", "pepsi", 250], ["500ml", "pepsi", 500], ["1.5L", "sprite", 1500]] as const) {
    const r = sell(drinks(), [line("pep", size)]);
    assert.ok(r.ok, r.ok ? "" : r.error);
    assert.equal(qty(r.state, id), (id === "pepsi" ? 15000 : 6000) - used, size);
  }
});

test("T18 different sizes may use different stock items (1.5L from its own item)", () => {
  const r = sell(drinks(), [line("pep", "250ml", 2), line("pep", "500ml", 3), line("pep", "1.5L", 1)]);
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.equal(qty(r.state, "pepsi"), 15000 - 500 - 1500);
  assert.equal(qty(r.state, "sprite"), 6000 - 1500);
});

/* ---------- deals (19) ---------- */
test("T19 a deal consumes the recipe of EVERY component and aggregates shared ingredients", () => {
  const w = pizza();
  w.ingredients.push(ing("pepsi", "Pepsi Stock", "ml"), ing("patty", "Patty", "g"), ing("bun", "Bun", "pcs"));
  w.products.push(product("pep", "Pepsi", [{ id: "p250", name: "250ml", pricePaisa: 8000, ingredientId: "pepsi", extraQty: 250 }], { trackMode: "finished" }));
  w.products.push(product("bg", "Burger", [], { basePricePaisa: 30000 }));
  w.recipes.push(recipe("r-bg", "bg", null, null, [["patty", 120], ["bun", 1], ["cheese", 20]]));
  const deal: Deal = {
    id: "dl", title: "Family Deal", description: "", pricePaisa: 200000, compareAtPaisa: null, imageId: null, active: true, sort: 1, validFrom: null, validTo: null, notes: "",
    slots: [
      { id: "s1", label: "Pizza", mode: "fixed", productId: "pz", choiceProductIds: [], sizeName: "Large", flavourRequired: false, qty: 1 },
      { id: "s2", label: "Drink", mode: "fixed", productId: "pep", choiceProductIds: [], sizeName: "250ml", flavourRequired: false, qty: 2 },
      { id: "s3", label: "Burger", mode: "fixed", productId: "bg", choiceProductIds: [], sizeName: null, flavourRequired: false, qty: 1 },
    ],
  };
  w.deals.push(deal);
  const s = buy(buy(buy(w, "pepsi", 2000), "patty", 1000), "bun", 50);
  const dealLine: CartLine = {
    key: crypto.randomUUID(), kind: "deal", refId: "dl", qty: 1, notes: "",
    config: { picks: [
      { slotId: "s1", label: "Pizza", productId: "pz", productName: "Pizza", sizeName: "Large", flavour: null, qty: 1 },
      { slotId: "s2", label: "Drink", productId: "pep", productName: "Pepsi", sizeName: "250ml", flavour: null, qty: 2 },
      { slotId: "s3", label: "Burger", productId: "bg", productName: "Burger", sizeName: null, flavour: null, qty: 1 },
    ] },
  };
  const r = sell(s, [dealLine]);
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.equal(qty(r.state, "cheese"), 10000 - 250 - 20); // pizza + burger, aggregated
  assert.equal(qty(r.state, "pepsi"), 2000 - 500);
  assert.equal(qty(r.state, "patty"), 1000 - 120);
  assert.equal(qty(r.state, "bun"), 49);
  // one aggregated ledger movement per stock item
  const cheeseMoves = r.state.stockMovements.filter((m) => m.ingredientId === "cheese" && m.type === "sale");
  assert.equal(cheeseMoves.length, 1);
});

/* ---------- tracking modes (22-24) ---------- */
test("T22-24 tracking modes: recipe only / finished only / none", () => {
  const s = base();
  s.ingredients.push(ing("cheese", "Cheese", "g"), ing("box", "Box", "pcs"), ing("soda", "Soda", "pcs"));
  s.products.push(product("a", "Recipe item", [], { trackMode: "recipe", linkedStockId: "box" }));
  s.products.push(product("b", "Finished item", [], { trackMode: "finished", linkedStockId: "soda" }));
  s.products.push(product("c", "Untracked item", [], { trackMode: "none", linkedStockId: "box" }));
  s.recipes.push(recipe("ra", "a", null, null, [["cheese", 100]]), recipe("rb", "b", null, null, [["cheese", 999]]));
  const w = buy(buy(buy(s, "cheese", 1000), "box", 10), "soda", 10);
  const a = sell(w, [line("a", null)]);
  assert.ok(a.ok, a.ok ? "" : a.error);
  assert.deepEqual([qty(a.state, "cheese"), qty(a.state, "box")], [900, 10], "recipe mode ignores linked stock");
  const b = sell(w, [line("b", null)]);
  assert.ok(b.ok, b.ok ? "" : b.error);
  assert.deepEqual([qty(b.state, "cheese"), qty(b.state, "soda")], [1000, 9], "finished mode ignores recipe");
  const c = sell(w, [line("c", null)]);
  assert.ok(c.ok, c.ok ? "" : c.error);
  assert.deepEqual([qty(c.state, "cheese"), qty(c.state, "box")], [1000, 10], "none mode consumes nothing");
  assert.equal(c.state.stockMovements.filter((m) => m.type === "sale").length, 0);
});

test("finished mode without a linked stock item is an explicit error", () => {
  const s = base();
  s.products.push(product("b", "Finished item", [], { trackMode: "finished" }));
  const r = sell(s, [line("b", null)]);
  assert.equal(r.ok, false);
});

/* ---------- shortage, concurrency, negative policy (25-26, 38) ---------- */
test("T25 aggregated shortage (250+180+100 > 500) rejects the whole sale, nothing deducted", () => {
  const w = pizza();
  w.ingredients.find((i) => i.id === "cheese")!.stockQty = 500;
  const r = sell(w, [line("pz", "Large", 1), line("pz", "Medium", 1, { addonIds: ["xc", "xc"] }), line("pz", "Small", 1, { addonIds: ["xc"] })]);
  // 250 + 180 + 50 + 100 + 50 = 630 > 500
  assert.equal(r.ok, false);
  assert.equal(qty(w, "cheese"), 500);
  assert.equal(qty(w, "chicken"), 10000);
});

test("T26 two sales applied one after the other on the LATEST state: last stock cannot be sold twice", () => {
  const w = pizza();
  w.ingredients.find((i) => i.id === "cheese")!.stockQty = 300; // enough for one Large only
  const first = sell(w, [line("pz", "Large")]);
  assert.ok(first.ok);
  // the till's write queue re-reads persisted state, so the second cashier sees 50g left
  const second = sell((first as { state: AppState }).state, [line("pz", "Large")]);
  assert.equal(second.ok, false);
});

test("T38 negative stock policy: blocked when off; allowed and reported when on", () => {
  const w = pizza();
  w.ingredients.find((i) => i.id === "cheese")!.stockQty = 100;
  assert.equal(sell(w, [line("pz", "Large")]).ok, false);
  w.settings.blockNegativeStock = false;
  const r = sell(w, [line("pz", "Large")]);
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.equal(qty(r.state, "cheese"), -150);
  const row = ingredientLedgerReport(r.state, range()).find((x) => x.id === "cheese")!;
  assert.ok(row.closing < 0 || row.currentBalance < 0);
});

/* ---------- reversals (27-29) ---------- */
test("T27 cancel restores exact quantities and links every reversal to its sale movement", () => {
  const sold = sell(pizza(), [line("pz", "Small", 2), line("pz", "Large", 3)]);
  assert.ok(sold.ok);
  const st = (sold as { state: AppState }).state;
  assert.equal(qty(st, "cheese"), 10000 - 950);
  assert.equal(qty(st, "chicken"), 10000 - 700);
  const c = cancelOrder(st, st.orders[0]!.id, "customer left", "Owner", "owner");
  assert.ok(c.ok, c.ok ? "" : c.error);
  assert.equal(qty(c.state, "cheese"), 10000);
  assert.equal(qty(c.state, "chicken"), 10000);
  const saleIds = new Set(c.state.stockMovements.filter((m) => m.type === "sale").map((m) => m.id));
  for (const rev of c.state.stockMovements.filter((m) => m.type === "reversal")) assert.ok(rev.reversalOf && saleIds.has(rev.reversalOf));
});

test("T28 partial refund restores only the refunded units, then the rest on cancel", () => {
  const sold = sell(pizza(), [line("pz", "Large", 3, { addonIds: ["xc"] })]);
  assert.ok(sold.ok);
  const st = (sold as { state: AppState }).state;
  const o = st.orders[0]!;
  assert.equal(qty(st, "cheese"), 10000 - 900);
  const v = voidOrderLines(st, { orderId: o.id, lines: [{ lineId: o.items[0]!.id, qty: 1 }], method: "cash", reason: "one refunded", actor: "Owner", actorRole: "owner" });
  assert.ok(v.ok, v.ok ? "" : v.error);
  assert.equal(qty(v.state, "cheese"), 10000 - 600);
  const c = cancelOrder(v.state, o.id, "cancel rest", "Owner", "owner");
  assert.ok(c.ok, c.ok ? "" : c.error);
  assert.equal(qty(c.state, "cheese"), 10000);
});

test("T29 duplicate reversal attempts are rejected and never restore twice", () => {
  const sold = sell(pizza(), [line("pz", "Large", 1)]);
  const st = (sold as { state: AppState }).state;
  const o = st.orders[0]!;
  const v1 = voidOrderLines(st, { orderId: o.id, lines: [{ lineId: o.items[0]!.id, qty: 1 }], method: "cash", reason: "refund once", actor: "Owner", actorRole: "owner" });
  assert.ok(v1.ok);
  const v2 = voidOrderLines((v1 as { state: AppState }).state, { orderId: o.id, lines: [{ lineId: o.items[0]!.id, qty: 1 }], method: "cash", reason: "refund again", actor: "Owner", actorRole: "owner" });
  assert.equal(v2.ok, false);
  const c1 = cancelOrder((v1 as { state: AppState }).state, o.id, "cancel after full refund", "Owner", "owner");
  const after = c1.ok ? c1.state : (v1 as { state: AppState }).state;
  assert.equal(qty(after, "cheese"), 10000);
  if (c1.ok) assert.equal(cancelOrder(c1.state, o.id, "again", "Owner", "owner").ok, false);
});

test("T14 void exactness: refund after a later cost change restores original quantity AND original cost", () => {
  const sold = sell(pizza(), [line("pz", "Large", 1)]);
  const st = structuredClone((sold as { state: AppState }).state);
  const o = st.orders[0]!;
  const cogsBefore = o.cogsPaisa;
  const bought = buy(st, "cheese", 1000, 500000); // price spike
  const v = voidOrderLines(bought, { orderId: o.id, lines: [{ lineId: o.items[0]!.id, qty: 1 }], method: "cash", reason: "refund after spike", actor: "Owner", actorRole: "owner" });
  assert.ok(v.ok, v.ok ? "" : v.error);
  const rev = v.state.stockMovements.filter((m) => m.type === "reversal" && m.ingredientId === "cheese");
  assert.equal(rev[0]!.unitCostPaisa, 100);
  assert.ok(cogsBefore > 0);
  assert.equal(v.state.orders[0]!.cogsPaisa, 0);
});

/* ---------- stock entry & ledger (30-33, opening) ---------- */
test("T30-32 purchase return, wastage and manual adjustment are ledger movements with balances", () => {
  let w = pizza();
  const post = (type: "purchase_return" | "wastage" | "adjustment", q: number, adjustmentIn = false) => {
    const r = postStock(w, { ingredientId: "cheese", type, qty: q, adjustmentIn, unitCostPaisa: 0, reason: `${type} test`, partyId: null, method: "none", day: today() }, "Owner");
    assert.ok(r.ok, r.ok ? "" : r.error);
    w = r.state;
  };
  post("purchase_return", 500);
  assert.equal(qty(w, "cheese"), 9500);
  post("wastage", 200);
  assert.equal(qty(w, "cheese"), 9300);
  post("adjustment", 100, true);
  assert.equal(qty(w, "cheese"), 9400);
  const last = w.stockMovements.filter((m) => m.ingredientId === "cheese").slice(-3);
  assert.deepEqual(last.map((m) => m.type), ["purchase_return", "wastage", "adjustment"]);
  assert.deepEqual(last.map((m) => m.balanceAfter), [9500, 9300, 9400]);
  // ledger == balance
  const sum = w.stockMovements.filter((m) => m.ingredientId === "cheese").reduce((s, m) => s + m.qty, 0);
  assert.equal(sum, 9400);
});

test("T33 weighted average keeps history: later purchases never rewrite old costs", () => {
  let w = base();
  w.ingredients.push(ing("cheese", "Cheese", "g"));
  w = buy(w, "cheese", 1000, 100000);
  const firstCost = w.stockMovements[0]!.unitCostPaisa;
  w = buy(w, "cheese", 1000, 140000);
  assert.equal(w.stockMovements[0]!.unitCostPaisa, firstCost);
  assert.equal(w.ingredients[0]!.avgCostPaisa, 120);
});

test("opening stock typed on a NEW item becomes an 'opening' ledger movement with cost", () => {
  const r = saveIngredient(base(), { ...ing("flour", "Flour", "g"), stockQty: 5000, avgCostPaisa: 20 }, "Owner");
  assert.ok(r.ok, r.ok ? "" : r.error);
  const item = r.state.ingredients.find((i) => i.name === "Flour")!;
  assert.equal(item.stockQty, 5000);
  assert.equal(item.avgCostPaisa, 20);
  const m = r.state.stockMovements.filter((x) => x.ingredientId === item.id);
  assert.equal(m.length, 1);
  assert.equal(m[0]!.type, "opening");
});

test("saveIngredient rejects an invalid packing rule set", () => {
  const bad = saveIngredient(base(), { ...ing("pep", "Pepsi", "ml"), packRules: [{ unit: "bottle", contains: 0, containsUnit: "ml" }] }, "Owner");
  assert.equal(bad.ok, false);
});

test("recipe line entered in kg is stored in the ingredient's stock unit (g)", () => {
  const w = pizza();
  const r = saveRecipe(w, { ...recipe("r-new", "pz", "pz-s", "Small", []), id: "r-s", lines: [{ ingredientId: "cheese", qty: 0, entryQty: 0.12, entryUnit: "kg" }] }, "Owner");
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.equal(r.state.recipes.find((x) => x.id === "r-s")!.lines[0]!.qty, 120);
});

test("recipe with an incompatible unit (pcs -> g) is rejected", () => {
  const w = pizza();
  const r = saveRecipe(w, { ...recipe("r-s", "pz", "pz-s", "Small", []), lines: [{ ingredientId: "cheese", qty: 0, entryQty: 2, entryUnit: "pcs" }] }, "Owner");
  assert.equal(r.ok, false);
});

test("a stock item used by a recipe cannot be deleted; one with history is archived, never erased", () => {
  const fresh = base();
  fresh.ingredients.push(ing("cheese", "Cheese", "g"));
  fresh.products.push(product("a", "Item", [], {}));
  fresh.recipes.push(recipe("ra", "a", null, null, [["cheese", 10]]));
  assert.equal(removeIngredient(fresh, "cheese", "Owner").ok, false);
  const archived = removeIngredient(pizza(), "cheese", "Owner");
  assert.ok(archived.ok);
  if (archived.ok) {
    assert.equal(archived.value.archived, true);
    assert.ok(archived.state.stockMovements.some((m) => m.ingredientId === "cheese"), "history is kept");
  }
});

/* ---------- historical integrity (34-35) ---------- */
test("T34-35 later recipe edits and price changes never alter a past sale's snapshot", () => {
  const sold = sell(pizza(), [line("pz", "Large")]);
  const st = structuredClone((sold as { state: AppState }).state);
  const snapshot = JSON.stringify(st.orders[0]!.items[0]!.consumption);
  const cogs = st.orders[0]!.cogsPaisa;
  const edit = structuredClone(st.recipes.find((r) => r.id === "r-l")!);
  edit.lines[0]!.qty = 999;
  const saved = saveRecipe(st, edit, "Owner");
  assert.ok(saved.ok);
  const bought = buy((saved as { state: AppState }).state, "cheese", 1000, 900000);
  assert.equal(JSON.stringify(bought.orders[0]!.items[0]!.consumption), snapshot);
  assert.equal(bought.orders[0]!.cogsPaisa, cogs);
  assert.deepEqual(bought.orders[0]!.items[0]!.recipeRefs, [{ recipeId: "r-l", version: 1 }].map((x) => ({ ...x, version: st.recipes.find((r) => r.id === "r-l")!.version ?? 1 })));
});

/* ---------- reports (36-37) ---------- */
test("T36-37 ledger report reconciles; reversals are netted; theoretical == actual", () => {
  const w = pizza();
  const a = sell(w, [line("pz", "Large", 2)]);
  const st1 = (a as { state: AppState }).state;
  const b = sell(st1, [line("pz", "Small", 1)]);
  const st2 = (b as { state: AppState }).state;
  const cancelled = cancelOrder(st2, st2.orders.find((o) => o.items[0]!.name.length >= 0 && o.items[0]!.config.sizeName === "Small")!.id, "mistake rung", "Owner", "owner");
  assert.ok(cancelled.ok, cancelled.ok ? "" : cancelled.error);
  const rows = ingredientLedgerReport(cancelled.state, range());
  const cheese = rows.find((r) => r.id === "cheese")!;
  assert.equal(cheese.purchases, 10000);
  assert.equal(cheese.saleDeductions, 600);
  assert.equal(cheese.saleReversals, 100);
  assert.equal(cheese.netConsumption, 500);
  assert.equal(cheese.theoreticalConsumption, 500);
  assert.equal(cheese.consumptionGap, 0);
  assert.equal(cheese.closing, 9500);
  assert.equal(cheese.currentBalance, 9500);
  assert.equal(cheese.unledgeredQty, 0);
});

test("product consumption + food cost reports use snapshots and flag zero-cost items", () => {
  const w = pizza();
  const r = sell(w, [line("pz", "Large", 2)]);
  const st = (r as { state: AppState }).state;
  const rows = productConsumptionReport(st, range());
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.qtySold, 2);
  assert.equal(rows[0]!.consumption.find((c) => c.ingredientId === "cheese")!.qty, 500);
  const fc = foodCostReport(st, range());
  assert.ok(fc.cogsPaisa > 0);
  assert.equal(fc.complete, true);
  // an item with no cost makes the report explicitly incomplete
  const nocost = pizza();
  nocost.ingredients.find((i) => i.id === "cheese")!.avgCostPaisa = 0;
  const r2 = sell(nocost, [line("pz", "Large")]);
  assert.equal(foodCostReport((r2 as { state: AppState }).state, range()).complete, false);
});

test("variance report compares physical count with the system balance", () => {
  const rows = stockVarianceReport(pizza(), { cheese: 9500 });
  assert.equal(rows[0]!.difference, -500);
  assert.equal(rows[0]!.differencePercent, -5);
});

/* ---------- migration (40) ---------- */
test("T40 an older bill (no snapshot) can still be voided; the fallback is flagged in the audit trail", () => {
  const sold = sell(pizza(), [line("pz", "Large", 2)]);
  const st = structuredClone((sold as { state: AppState }).state);
  const o = st.orders[0]!;
  for (const item of o.items) { delete item.consumption; delete item.recipeRefs; }
  const v = voidOrderLines(st, { orderId: o.id, lines: [{ lineId: o.items[0]!.id, qty: 1 }], method: "cash", reason: "old bill refund", actor: "Owner", actorRole: "owner" });
  assert.ok(v.ok, v.ok ? "" : v.error);
  assert.equal(qty(v.state, "cheese"), 10000 - 250);
  assert.ok(v.state.audit.some((a) => /Legacy void/.test(a.action)));
});

test("AUD-14 cancelling after a partial refund never refunds more money than was paid", () => {
  const sold = sell(pizza(), [line("pz", "Large", 2)]);
  assert.ok(sold.ok);
  const st = (sold as { state: AppState }).state;
  const o = st.orders[0]!;
  const v = voidOrderLines(st, { orderId: o.id, lines: [{ lineId: o.items[0]!.id, qty: 1 }], method: "cash", reason: "one refunded", actor: "Owner", actorRole: "owner" });
  assert.ok(v.ok, v.ok ? "" : v.error);
  const c = cancelOrder(v.state, o.id, "cancel rest", "Owner", "owner");
  assert.ok(c.ok, c.ok ? "" : c.error);
  const paid = o.payments.reduce((n, p) => n + p.amountPaisa, 0);
  const refunded = c.state.orders[0]!.refunds.reduce((n, r) => n + r.amountPaisa, 0);
  assert.equal(refunded, paid);
});
