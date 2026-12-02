/**
 * Weight-based vs quantity-based vs drink (brand + size) stock.
 * Maps to the numbered tests in the "inventory type" requirements.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { adjustStockTo, cancelOrder, cartTotals, checkout, linkDrinkStock, postStock, removeIngredient, saveIngredient, saveProduct } from "./logic.ts";
import { businessDate } from "./money.ts";
import { createInstallState } from "./seed.ts";
import { formatIngredientStock, formatStock, ingredientLabel } from "./stock-display.ts";
import { convertUnits } from "./units.ts";
import type { AppState, CartLine, Deal, Ingredient, NamedPrice, Product, Recipe } from "./types.ts";

const today = () => businessDate();

const item = (id: string, name: string, unit: string, extra: Partial<Ingredient> = {}): Ingredient => ({
  id, name, unit, kind: "ingredient", stockQty: 0, avgCostPaisa: 0, minQty: 0, active: true, ...extra,
});
const bottle = (id: string, brand: string, size: string): Ingredient =>
  item(id, brand, "pcs", { brand, sizeLabel: size, kind: "direct", category: "Drinks", purchaseUnit: "pcs" });

function product(id: string, name: string, sizes: NamedPrice[], extra: Partial<Product> = {}): Product {
  return {
    id, name, description: "", sku: id, categoryId: "", type: "generic", imageId: null, basePricePaisa: sizes.length ? 0 : 10000,
    costPricePaisa: null, sizes,
    variants: sizes.map((s, i) => ({ id: s.id, productId: id, name: s.name, sku: `${id}-${i}`, pricePaisa: s.pricePaisa, costPricePaisa: null, trackMode: "recipe" as const, linkedStockId: s.ingredientId ?? null, sort: i, active: true })),
    flavours: [], halfAndHalf: false, addons: [], modifierGroups: [], trackStock: false, stockQty: 0, minStock: 0, active: true, sort: 0, ...extra,
  };
}
const recipe = (id: string, productId: string, lines: [string, number][]): Recipe => ({
  id, productId, dealId: null, sizeName: null, variantId: null, flavourName: null, lines: lines.map(([ingredientId, qty]) => ({ ingredientId, qty })), active: true, note: "",
});

function base(): AppState {
  const s = createInstallState();
  if (!s.categories.some((c) => c.id === "cat-drinks")) s.categories.push({ id: "cat-drinks", name: "Drinks", kind: "drinks", sort: 1, active: true });
  s.settings.blockNegativeStock = true;
  s.settings.requireCompleteRecipes = true;
  return s;
}
function buy(state: AppState, ingredientId: string, qty: number, total = qty * 100): AppState {
  const r = postStock(state, { ingredientId, type: "purchase", qty, adjustmentIn: true, unitCostPaisa: 0, totalCostPaisa: total, reason: "Purchase", partyId: null, method: "none", day: today() }, "t");
  assert.ok(r.ok, r.ok ? "" : r.error);
  return r.state;
}
function post(state: AppState, ingredientId: string, type: "out" | "wastage", qty: number): AppState {
  const r = postStock(state, { ingredientId, type, qty, adjustmentIn: false, unitCostPaisa: 0, reason: "Manual removal", partyId: null, method: "none", day: today() }, "Owner");
  assert.ok(r.ok, r.ok ? "" : r.error);
  return r.state;
}
const line = (productId: string, sizeName: string | null, qty = 1): CartLine => ({ key: crypto.randomUUID(), kind: "product", refId: productId, qty, notes: "", config: sizeName ? { sizeName } : {} });
function sell(state: AppState, lines: CartLine[], key = crypto.randomUUID()) {
  const next = structuredClone(state);
  next.cart.lines = lines;
  next.cart.idempotencyKey = key;
  const totals = cartTotals(next);
  return checkout(next, { actorId: "o", actorName: "Owner", tenders: [{ method: "cash", tenderedPaisa: Math.max(totals.totalPaisa, 1) }] });
}
const qty = (s: AppState, id: string) => s.ingredients.find((i) => i.id === id)!.stockQty;

/** Drinks fixture: separate bottle stock per brand + size; sizes linked, 1 bottle per sale. */
function drinks(): AppState {
  const s = base();
  s.ingredients.push(bottle("pep500", "Pepsi", "500ml"), bottle("pep15", "Pepsi", "1.5L"), bottle("coke500", "Coca-Cola", "500ml"), bottle("sprite345", "Sprite", "345ml"));
  s.products.push(
    product("pepsi", "Pepsi", [
      { id: "pz1", name: "500ml", pricePaisa: 12000, ingredientId: "pep500" },
      { id: "pz2", name: "1.5L", pricePaisa: 20000, ingredientId: "pep15" },
    ], { type: "drink" }),
    product("coke", "Coca-Cola", [{ id: "cz1", name: "500ml", pricePaisa: 12000, ingredientId: "coke500" }], { type: "drink" }),
  );
  let w = s;
  w = buy(w, "pep500", 100, 100 * 8000);
  w = buy(w, "pep15", 20, 20 * 18000);
  w = buy(w, "coke500", 35, 35 * 8000);
  w = buy(w, "sprite345", 40, 40 * 7000);
  return w;
}

/* 1 */
test("T01 purchase 10 KG cheese -> 10000 g; a burger using 50 g leaves 9950 g (shown as 9.95 KG)", () => {
  const s = base();
  s.ingredients.push(item("cheese", "Cheese", "g", { purchaseUnit: "kg", conversionFactor: 1000 }));
  s.products.push(product("burger", "Burger", []));
  s.recipes.push(recipe("rb", "burger", [["cheese", 50]]));
  const grams = convertUnits(10, "kg", "g");
  assert.equal(grams.qty, 10000);
  const w = buy(s, "cheese", grams.qty, 1_200_000);
  assert.equal(qty(w, "cheese"), 10000);
  const r = sell(w, [line("burger", null)]);
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.equal(qty(r.state, "cheese"), 9950);
  assert.equal(formatIngredientStock(r.state.ingredients.find((i) => i.id === "cheese")!), "9.95 KG");
});

/* 2 */
test("T02 purchase 100 eggs, recipe uses 1 -> 99; fractional eggs are rejected", () => {
  const s = base();
  s.ingredients.push(item("egg", "Egg", "pcs", { purchaseUnit: "pcs" }));
  s.products.push(product("omelette", "Omelette", []));
  s.recipes.push(recipe("ro", "omelette", [["egg", 1]]));
  const w = buy(s, "egg", 100, 100 * 3000);
  const r = sell(w, [line("omelette", null)]);
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.equal(qty(r.state, "egg"), 99);
  const frac = postStock(w, { ingredientId: "egg", type: "purchase", qty: 1.5, adjustmentIn: true, unitCostPaisa: 0, totalCostPaisa: 4500, reason: "bad", partyId: null, method: "none", day: today() }, "t");
  assert.equal(frac.ok, false);
});

/* 3 */
test("T03 purchase 100 Pepsi 500ml bottles, sell 1 -> 99 bottles (never 500 ml)", () => {
  const r = sell(drinks(), [line("pepsi", "500ml")]);
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.equal(qty(r.state, "pep500"), 99);
  assert.equal(formatIngredientStock(r.state.ingredients.find((i) => i.id === "pep500")!), "99 Bottles");
});

/* 4 + 5 + 6 */
test("T04-06 brand + size are independent: Pepsi 500ml, Pepsi 1.5L, Coca-Cola, Sprite", () => {
  const w = drinks();
  assert.deepEqual([qty(w, "pep500"), qty(w, "pep15"), qty(w, "coke500"), qty(w, "sprite345")], [100, 20, 35, 40]);
  const pep = sell(w, [line("pepsi", "500ml", 3)]);
  assert.ok(pep.ok);
  assert.deepEqual([qty(pep.state, "pep500"), qty(pep.state, "pep15"), qty(pep.state, "coke500")], [97, 20, 35]);
  const coke = sell(w, [line("coke", "500ml", 2)]);
  assert.ok(coke.ok);
  assert.deepEqual([qty(coke.state, "pep500"), qty(coke.state, "pep15"), qty(coke.state, "coke500")], [100, 20, 33]);
  const big = sell(w, [line("pepsi", "1.5L", 1)]);
  assert.ok(big.ok);
  assert.deepEqual([qty(big.state, "pep500"), qty(big.state, "pep15")], [100, 19]);
});

/* 7 */
test("T07 add 100 bottles to existing stock of 50 -> 150", () => {
  const s = base();
  s.ingredients.push(bottle("pep500", "Pepsi", "500ml"));
  const w = buy(buy(s, "pep500", 50), "pep500", 100);
  assert.equal(qty(w, "pep500"), 150);
  assert.equal(w.stockMovements.filter((m) => m.ingredientId === "pep500").length, 2);
});

/* 8 + 9 */
test("T08-09 manual removal: 5 bottles, and 500 g of cheese (10 KG -> 9.5 KG)", () => {
  let w = post(drinks(), "pep500", "out", 5);
  assert.equal(qty(w, "pep500"), 95);
  const s = base();
  s.ingredients.push(item("cheese", "Cheese", "g"));
  w = post(buy(s, "cheese", 10000), "cheese", "out", 500);
  assert.equal(qty(w, "cheese"), 9500);
  assert.equal(formatIngredientStock(w.ingredients[0]!), "9.5 KG");
  const last = w.stockMovements.at(-1)!;
  assert.equal(last.type, "out");
  assert.equal(last.balanceBefore, 10000);
  assert.equal(last.balanceAfter, 9500);
  // cannot remove more than exists
  assert.equal(postStock(w, { ingredientId: "cheese", type: "out", qty: 99999, adjustmentIn: false, unitCostPaisa: 0, reason: "too much", partyId: null, method: "none", day: today() }, "o").ok, false);
});

/* 10 */
test("T10 a drink added through Menu gets one bottle stock item per size, linked; re-saving never duplicates; editing keeps stock", () => {
  const s = base();
  const catId = "cat-drinks";
  const draft = { ...product("", "Pepsi", [{ id: "a1", name: "500ml", pricePaisa: 12000 }, { id: "a2", name: "1.5L", pricePaisa: 20000 }], { type: "drink", categoryId: catId }), sku: "" };
  const saved = saveProduct(s, draft, "Owner");
  assert.ok(saved.ok, saved.ok ? "" : saved.error);
  const stock = saved.state.ingredients.filter((i) => i.brand === "Pepsi");
  assert.equal(stock.length, 2);
  assert.deepEqual(stock.map((i) => [i.sizeLabel, i.unit, i.kind]).sort(), [["1.5L", "pcs", "direct"], ["500ml", "pcs", "direct"]]);
  const p = saved.state.products.find((x) => x.id === saved.value)!;
  assert.deepEqual(p.sizes.map((x) => x.ingredientId).every(Boolean), true);
  assert.equal(ingredientLabel(stock[0]!).includes("Pepsi · Pepsi"), false);

  // stock it, then edit the menu item (rename description, change price) and save again
  let w = buy(saved.state, p.sizes[0]!.ingredientId!, 50, 50 * 8000);
  const again = saveProduct(w, { ...structuredClone(w.products.find((x) => x.id === saved.value)!), description: "Cold", sizes: w.products.find((x) => x.id === saved.value)!.sizes.map((z) => ({ ...z, pricePaisa: z.pricePaisa + 1000 })) }, "Owner");
  assert.ok(again.ok, again.ok ? "" : again.error);
  w = again.state;
  assert.equal(w.ingredients.filter((i) => i.brand === "Pepsi").length, 2, "no duplicate stock items");
  assert.equal(qty(w, p.sizes[0]!.ingredientId!), 50, "editing the menu does not reset stock");
  // cost (purchase rate) is untouched by the selling price change
  assert.equal(w.ingredients.find((i) => i.id === p.sizes[0]!.ingredientId)!.avgCostPaisa, 8000);
  // one-click helper is safe to repeat
  const link = linkDrinkStock(w, saved.value, "Owner");
  assert.equal(link.ok, false, "nothing left to link");
});

test("T10b a new size added to an existing drink creates only that size's stock item", () => {
  const s = base();
  const catId = "cat-drinks";
  const first = saveProduct(s, { ...product("", "Sprite", [{ id: "s1", name: "345ml", pricePaisa: 8000 }], { type: "drink", categoryId: catId }), sku: "" }, "Owner");
  assert.ok(first.ok);
  const p = first.state.products.find((x) => x.id === first.value)!;
  const second = saveProduct(first.state, { ...structuredClone(p), sizes: [...p.sizes, { id: "s2", name: "1.5L", pricePaisa: 20000 }] }, "Owner");
  assert.ok(second.ok, second.ok ? "" : second.error);
  assert.equal(second.state.ingredients.filter((i) => i.brand === "Sprite").length, 2);
});

/* 11 + 12 */
test("T11-12 a deal with two Pepsi 500ml deducts exactly 2 of Pepsi 500ml; burger recipe still deducts", () => {
  const s = drinks();
  s.ingredients.push(item("patty", "Patty", "g"), item("bun", "Bun", "pcs"));
  s.products.push(product("bg", "Burger", []));
  s.recipes.push(recipe("rbg", "bg", [["patty", 120], ["bun", 1]]));
  let w = buy(buy(s, "patty", 5000), "bun", 50);
  const deal: Deal = {
    id: "dl", title: "Burger + 2 Pepsi", description: "", pricePaisa: 90000, compareAtPaisa: null, imageId: null, active: true, sort: 1, validFrom: null, validTo: null, notes: "",
    slots: [
      { id: "s1", label: "Burger", mode: "fixed", productId: "bg", choiceProductIds: [], sizeName: null, flavourRequired: false, qty: 1 },
      { id: "s2", label: "Drinks", mode: "fixed", productId: "pepsi", choiceProductIds: [], sizeName: "500ml", flavourRequired: false, qty: 2 },
    ],
  };
  w.deals.push(deal);
  const dealLine: CartLine = {
    key: crypto.randomUUID(), kind: "deal", refId: "dl", qty: 1, notes: "",
    config: { picks: [
      { slotId: "s1", label: "Burger", productId: "bg", productName: "Burger", sizeName: null, flavour: null, qty: 1 },
      { slotId: "s2", label: "Drinks", productId: "pepsi", productName: "Pepsi", sizeName: "500ml", flavour: null, qty: 2 },
    ] },
  };
  const r = sell(w, [dealLine]);
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.equal(qty(r.state, "pep500"), 98);
  assert.equal(qty(r.state, "pep15"), 20);
  assert.equal(qty(r.state, "coke500"), 35);
  assert.equal(qty(r.state, "patty"), 4880);
  assert.equal(qty(r.state, "bun"), 49);
  assert.equal(r.state.stockMovements.filter((m) => m.ingredientId === "pep500" && m.type === "sale").length, 1, "drink deducted once");
  w = r.state;
  // two deals -> 4 bottles
  const two = sell(drinks(), [line("pepsi", "500ml", 4)]);
  assert.ok(two.ok);
  assert.equal(qty(two.state, "pep500"), 96);
});

/* 13 */
test("T13 a failed sale deducts nothing; a cancelled sale returns the bottles", () => {
  const w = drinks();
  const tooMany = sell(w, [line("pepsi", "1.5L", 21)]);
  assert.equal(tooMany.ok, false);
  assert.equal(qty(w, "pep15"), 20);
  const sold = sell(w, [line("pepsi", "500ml", 3)]);
  assert.ok(sold.ok);
  assert.equal(qty(sold.state, "pep500"), 97);
  const c = cancelOrder(sold.state, sold.state.orders[0]!.id, "customer left", "Owner", "owner");
  assert.ok(c.ok, c.ok ? "" : c.error);
  assert.equal(qty(c.state, "pep500"), 100);
});

/* 14 */
test("T14 retrying the same checkout (same idempotency key) never deducts twice", () => {
  const w = drinks();
  const key = "r1-r2-r3-r4-r5";
  const first = sell(w, [line("pepsi", "500ml", 2)], key);
  assert.ok(first.ok);
  const retry = sell(first.state, [line("pepsi", "500ml", 2)], key);
  const finalState = retry.ok ? retry.state : first.state;
  assert.equal(qty(finalState, "pep500"), 98);
  assert.equal(finalState.orders.length, 1);
});

/* 15 */
test("T15 a used stock item is archived (never erased) and its history is kept", () => {
  const sold = sell(drinks(), [line("coke", "500ml", 1)]);
  assert.ok(sold.ok);
  const before = sold.state.stockMovements.filter((m) => m.ingredientId === "coke500").length;
  const r = removeIngredient(sold.state, "coke500", "Owner");
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.equal(r.value.archived, true);
  assert.equal(r.state.stockMovements.filter((m) => m.ingredientId === "coke500").length, before);
  assert.equal(r.state.ingredients.find((i) => i.id === "coke500")!.active, false);
});

/* guards */
test("duplicate stock identity (same brand + size) is rejected; different size is allowed", () => {
  const w = drinks();
  assert.equal(saveIngredient(w, { ...bottle("", "Pepsi", "500ml"), id: "" }, "Owner").ok, false);
  assert.equal(saveIngredient(w, { ...bottle("", "pepsi", " 500ML "), id: "" }, "Owner").ok, false, "case / spacing insensitive");
  assert.equal(saveIngredient(w, { ...bottle("", "Pepsi", "2.25L"), id: "" }, "Owner").ok, true);
});

test("a drink size cannot be linked to an ml / gram stock item (bottles, not ml)", () => {
  const s = base();
  s.ingredients.push(item("pepsiml", "Pepsi ml", "ml"));
  const catId = "cat-drinks";
  const r = saveProduct(s, { ...product("", "Pepsi", [{ id: "x1", name: "500ml", pricePaisa: 12000, ingredientId: "pepsiml", extraQty: 500 }], { type: "drink", categoryId: catId }), sku: "" }, "Owner");
  assert.equal(r.ok, false);
});

test("units: purchase unit must match the stock unit family; unit cannot change after stock exists", () => {
  const s = base();
  assert.equal(saveIngredient(s, item("", "Cheese", "g", { purchaseUnit: "pcs" }), "Owner").ok, false);
  const ok = saveIngredient(s, item("", "Cheese", "g", { purchaseUnit: "kg", conversionFactor: 1000 }), "Owner");
  assert.ok(ok.ok, ok.ok ? "" : ok.error);
  const cheese = ok.state.ingredients.find((i) => i.name === "Cheese")!;
  const stocked = buy(ok.state, cheese.id, 1000);
  assert.equal(saveIngredient(stocked, { ...cheese, unit: "kg" }, "Owner").ok, false);
});

test("stock adjustment by actual count records previous, new, difference, reason and user", () => {
  const s = base();
  s.ingredients.push(item("cheese", "Cheese", "g"));
  const w = buy(s, "cheese", 10000);
  const r = adjustStockTo(w, { ingredientId: "cheese", actualQty: 9400, reason: "Monthly count", day: today() }, "Owner");
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.deepEqual(r.value, { previousQty: 10000, newQty: 9400, difference: -600 });
  const m = r.state.stockMovements.at(-1)!;
  assert.equal(m.type, "adjustment");
  assert.equal(m.qty, -600);
  assert.equal(m.balanceBefore, 10000);
  assert.equal(m.balanceAfter, 9400);
  assert.equal(m.actor, "Owner");
  assert.match(m.reason, /Monthly count/);
  assert.equal(adjustStockTo(r.state, { ingredientId: "cheese", actualQty: 9400, reason: "same", day: today() }, "Owner").ok, false);
  assert.equal(adjustStockTo(r.state, { ingredientId: "cheese", actualQty: -1, reason: "bad", day: today() }, "Owner").ok, false);
});

test("stock display: KG for grams, L for ml, NO. for pieces, Bottles for drinks", () => {
  assert.equal(formatStock(9500, "g"), "9.5 KG");
  assert.equal(formatStock(8200, "g"), "8.2 KG");
  assert.equal(formatStock(750, "g"), "750 g");
  assert.equal(formatStock(95, "pcs"), "95 NO.");
  assert.equal(formatStock(48, "pcs", { bottles: true }), "48 Bottles");
  assert.equal(formatStock(1500, "ml"), "1.5 L");
});
