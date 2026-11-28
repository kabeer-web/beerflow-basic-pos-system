/**
 * Inventory audit evidence suite.
 * Each test asserts the behaviour the business REQUIRES. A failing test is a
 * confirmed defect in the current code (ids like AUD-01 map to the issue register).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  cancelOrder,
  cartTotals,
  checkout,
  postStock,
  saveIngredient,
  saveRecipe,
  voidOrderLines,
} from "./logic.ts";
import { businessDate } from "./money.ts";
import { createInstallState } from "./seed.ts";
import { convertUnits } from "./units.ts";
import type { AppState, CartLine, Ingredient, NamedPrice, Product, Recipe } from "./types.ts";

const TODAY = () => businessDate();

function ing(id: string, name: string, unit: string): Ingredient {
  return { id, name, unit, kind: "ingredient", stockQty: 0, avgCostPaisa: 0, minQty: 0, active: true };
}

function product(id: string, name: string, sizes: NamedPrice[], extra: Partial<Product> = {}): Product {
  return {
    id,
    name,
    description: "",
    sku: id,
    categoryId: "cat",
    type: "generic",
    imageId: null,
    basePricePaisa: 0,
    costPricePaisa: null,
    sizes,
    variants: sizes.map((s, i) => ({
      id: s.id,
      productId: id,
      name: s.name,
      sku: `${id}-${i}`,
      pricePaisa: s.pricePaisa,
      costPricePaisa: null,
      trackMode: "recipe" as const,
      linkedStockId: s.ingredientId ?? null,
      sort: i,
      active: true,
    })),
    flavours: [],
    halfAndHalf: false,
    addons: [],
    modifierGroups: [],
    trackStock: false,
    stockQty: 0,
    minStock: 0,
    active: true,
    sort: 0,
    ...extra,
  };
}

function recipe(id: string, productId: string, variantId: string, sizeName: string, lines: [string, number][], extra: Partial<Recipe> = {}): Recipe {
  return {
    id,
    productId,
    dealId: null,
    sizeName,
    variantId,
    flavourName: null,
    lines: lines.map(([ingredientId, qty]) => ({ ingredientId, qty })),
    active: true,
    note: "",
    ...extra,
  };
}

function stock(state: AppState, ingredientId: string, qty: number): AppState {
  const r = postStock(
    state,
    {
      ingredientId,
      type: "purchase",
      qty,
      adjustmentIn: true,
      unitCostPaisa: 0,
      totalCostPaisa: qty * 100,
      reason: "Opening purchase",
      partyId: null,
      method: "none",
      day: TODAY(),
    },
    "test",
  );
  assert.ok(r.ok, r.ok ? "" : r.error);
  return r.state;
}

function pizzaWorld(): AppState {
  const s = createInstallState();
  s.settings.blockNegativeStock = true;
  s.settings.requireCompleteRecipes = true;
  s.ingredients.push(ing("cheese", "Cheese", "g"), ing("chicken", "Chicken", "g"));
  s.products.push(
    product("pz", "Chicken Tikka Pizza", [
      { id: "pz-s", name: "Small", pricePaisa: 50000 },
      { id: "pz-m", name: "Medium", pricePaisa: 80000 },
      { id: "pz-l", name: "Large", pricePaisa: 110000 },
    ]),
  );
  s.recipes.push(
    recipe("r-s", "pz", "pz-s", "Small", [["cheese", 100], ["chicken", 80]]),
    recipe("r-l", "pz", "pz-l", "Large", [["cheese", 250], ["chicken", 180]]),
  );
  return stock(stock(s, "cheese", 10000), "chicken", 10000);
}

function line(productId: string, sizeName: string, qty = 1, extra: Partial<CartLine["config"]> = {}): CartLine {
  return { key: crypto.randomUUID(), kind: "product", refId: productId, qty, notes: "", config: { sizeName, ...extra } };
}

function sell(state: AppState, lines: CartLine[]) {
  const next = structuredClone(state);
  next.cart.lines = lines;
  next.cart.idempotencyKey = crypto.randomUUID();
  const totals = cartTotals(next);
  return checkout(next, {
    actorId: "o",
    actorName: "Owner",
    tenders: [{ method: "cash", tenderedPaisa: totals.totalPaisa }],
  });
}

const qtyOf = (s: AppState, id: string) => s.ingredients.find((i) => i.id === id)!.stockQty;

/* ---------------- baseline behaviour that SHOULD already work ---------------- */

test("BASE-01 pizza S/L recipes deduct exactly: 2 Small + 3 Large = cheese 950, chicken 700", () => {
  const w = pizzaWorld();
  const r = sell(w, [line("pz", "Small", 2), line("pz", "Large", 3)]);
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.equal(qtyOf(r.state, "cheese"), 10000 - 950);
  assert.equal(qtyOf(r.state, "chicken"), 10000 - 700);
});

test("BASE-02 drinks: 250ml/500ml/1.5L size links deduct 3500ml", () => {
  const s = createInstallState();
  s.settings.blockNegativeStock = true;
  s.ingredients.push(ing("pepsi", "Pepsi Stock", "ml"));
  s.products.push(
    product(
      "pep",
      "Pepsi",
      [
        { id: "p250", name: "250ml", pricePaisa: 8000, ingredientId: "pepsi", extraQty: 250 },
        { id: "p500", name: "500ml", pricePaisa: 12000, ingredientId: "pepsi", extraQty: 500 },
        { id: "p15", name: "1.5L", pricePaisa: 20000, ingredientId: "pepsi", extraQty: 1500 },
      ],
      { trackMode: "finished" },
    ),
  );
  for (const v of s.products[0]!.variants!) v.trackMode = "finished";
  const w = stock(s, "pepsi", 15000);
  const r = sell(w, [line("pep", "250ml", 2), line("pep", "500ml", 3), line("pep", "1.5L", 1)]);
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.equal(qtyOf(r.state, "pepsi"), 15000 - 3500);
});

test("BASE-03 cancel restores the original sale quantities after the recipe changed", () => {
  const w = pizzaWorld();
  const sold = sell(w, [line("pz", "Large", 1)]);
  assert.ok(sold.ok);
  const orderId = sold.ok ? sold.value.orderId : "";
  const changed = structuredClone(sold.ok ? sold.state : w);
  changed.recipes.find((x) => x.id === "r-l")!.lines[0]!.qty = 300;
  const c = cancelOrder(changed, orderId, "customer left", "Owner", "owner");
  assert.ok(c.ok, c.ok ? "" : c.error);
  assert.equal(qtyOf(c.state, "cheese"), 10000);
});

/* ---------------- suspected defects: failing = confirmed ---------------- */

test("AUD-01 missing recipe for a variant must block checkout, never fall back to another size", () => {
  const w = pizzaWorld(); // Medium has NO recipe
  const r = sell(w, [line("pz", "Medium", 1)]);
  assert.equal(r.ok, false, "Medium sale was accepted using another size's recipe");
});

test("AUD-02 void must restore the quantities of the ORIGINAL sale, not the current recipe", () => {
  const w = pizzaWorld();
  const sold = sell(w, [line("pz", "Large", 1)]);
  assert.ok(sold.ok);
  const st = structuredClone((sold as { state: AppState }).state);
  const order = st.orders[0]!;
  st.recipes.find((x) => x.id === "r-l")!.lines[0]!.qty = 300; // recipe edited after the sale
  const v = voidOrderLines(st, {
    orderId: order.id,
    lines: [{ lineId: order.items[0]!.id, qty: 1 }],
    method: "cash",
    reason: "customer refund",
    actor: "Owner",
    actorRole: "owner",
  });
  assert.ok(v.ok, v.ok ? "" : v.error);
  assert.equal(qtyOf(v.state, "cheese"), 10000, "void restored a different quantity than was deducted");
});

test("AUD-03 void one line then cancel the bill must not restore the voided stock twice", () => {
  const w = pizzaWorld();
  const sold = sell(w, [line("pz", "Large", 2)]);
  assert.ok(sold.ok);
  const st = (sold as { state: AppState }).state;
  const order = st.orders[0]!;
  const v = voidOrderLines(st, {
    orderId: order.id,
    lines: [{ lineId: order.items[0]!.id, qty: 1 }],
    method: "cash",
    reason: "one refunded",
    actor: "Owner",
    actorRole: "owner",
  });
  assert.ok(v.ok, v.ok ? "" : v.error);
  const c = cancelOrder(v.state, order.id, "cancel rest", "Owner", "owner");
  assert.ok(c.ok, c.ok ? "" : c.error);
  assert.equal(qtyOf(c.state, "cheese"), 10000, "stock was over-restored (double reversal)");
});

test("AUD-04 a size with linked stock AND a recipe must not deduct both (double deduction)", () => {
  const s = createInstallState();
  s.settings.blockNegativeStock = true;
  s.ingredients.push(ing("cheese", "Cheese", "g"), ing("box", "Pizza Box", "pcs"));
  s.products.push(
    product("pz", "Pizza", [{ id: "pz-l", name: "Large", pricePaisa: 100000, ingredientId: "box", extraQty: 1 }]),
  );
  s.recipes.push(recipe("r-l", "pz", "pz-l", "Large", [["cheese", 250]]));
  const w = stock(stock(s, "cheese", 1000), "box", 10);
  const r = sell(w, [line("pz", "Large", 1)]);
  assert.ok(r.ok, r.ok ? "" : r.error);
  // Variant trackMode is "recipe": the packaging link must NOT also be consumed.
  assert.equal(qtyOf(r.state, "box"), 10, "linked stock deducted in addition to the recipe");
});

test("AUD-05 half-and-half must be blocked when ONE selected flavour has no recipe", () => {
  const s = createInstallState();
  s.settings.blockNegativeStock = true;
  s.ingredients.push(ing("cheese", "Cheese", "g"), ing("chicken", "Chicken", "g"));
  const p = product("pz", "Pizza", [{ id: "pz-l", name: "Large", pricePaisa: 100000 }], { halfAndHalf: true });
  p.flavours = [
    { id: "f1", name: "Tikka", pricePaisa: 0 },
    { id: "f2", name: "Fajita", pricePaisa: 0 },
  ];
  s.products.push(p);
  s.recipes.push(
    recipe("base", "pz", "pz-l", "Large", [["cheese", 250]]),
    recipe("tikka", "pz", "pz-l", "Large", [["chicken", 180]], { flavourName: "Tikka" }),
    // Fajita recipe intentionally missing
  );
  const w = stock(stock(s, "cheese", 1000), "chicken", 1000);
  const r = sell(w, [line("pz", "Large", 1, { flavours: ["Tikka", "Fajita"] })]);
  assert.equal(r.ok, false, "half-and-half accepted although Fajita has no recipe");
});

test("AUD-06 saving a recipe with a duplicate ingredient line must be rejected or merged", () => {
  const w = pizzaWorld();
  const r = saveRecipe(
    w,
    recipe("r-m", "pz", "pz-m", "Medium", [["cheese", 100], ["cheese", 80]]),
    "Owner",
  );
  if (r.ok) {
    const saved = r.state.recipes.find((x) => x.id === "r-m")!;
    const cheeseLines = saved.lines.filter((l) => l.ingredientId === "cheese");
    assert.equal(cheeseLines.length, 1, "duplicate ingredient lines were stored as-is");
  }
});

test("AUD-07 a second active recipe for the same variant must not be silently allowed", () => {
  const w = pizzaWorld();
  const r = saveRecipe(w, recipe("r-l-dup", "pz", "pz-l", "Large", [["cheese", 999]]), "Owner");
  assert.equal(r.ok, false, "two active recipes now exist for Large; resolver picks one arbitrarily");
});

test("AUD-08 opening quantity entered on a new ingredient must create an opening-stock movement", () => {
  const w = createInstallState();
  const r = saveIngredient(w, { ...ing("flour", "Flour", "g"), stockQty: 5000 }, "Owner");
  assert.ok(r.ok, r.ok ? "" : r.error);
  const qty = r.state.ingredients.find((i) => i.name === "Flour")!.stockQty;
  const moves = r.state.stockMovements.filter((m) => m.ingredientId === r.value);
  assert.ok(
    qty === 0 || moves.length > 0,
    "quantity must either be rejected (0) or be backed by a ledger movement",
  );
  assert.equal(qty === 0 && moves.length === 0, false, "entered opening quantity of 5000 was silently discarded");
});

test("AUD-09 ledger: every stock movement must carry a base-unit signed qty and a reference to the original sale on reversal", () => {
  const w = pizzaWorld();
  const sold = sell(w, [line("pz", "Large", 1)]);
  assert.ok(sold.ok);
  const st = (sold as { state: AppState }).state;
  const c = cancelOrder(st, st.orders[0]!.id, "mistake entered", "Owner", "owner");
  assert.ok(c.ok);
  const rev = c.state.stockMovements.filter((m) => m.type === "reversal");
  assert.ok(rev.length > 0);
  for (const m of rev) {
    assert.ok(
      (m as unknown as { reversalOf?: string }).reversalOf,
      "reversal movement has no link to the original sale movement",
    );
  }
});

test("AUD-10 units: 10 bottles of 1500ml -> 15000ml; 1 carton = 12 bottles = 18000ml", () => {
  const rules = [
    { unit: "carton", contains: 12, containsUnit: "bottle" },
    { unit: "bottle", contains: 1500, containsUnit: "ml" },
  ];
  assert.equal(convertUnits(10, "bottle", "ml", null, rules).qty, 15000);
  assert.equal(convertUnits(1, "carton", "ml", null, rules).qty, 18000);
  assert.equal(convertUnits(2, "carton", "bottle", null, rules).qty, 24);
  assert.equal(convertUnits(3000, "ml", "bottle", null, rules).qty, 2);
});

test("AUD-10b units: incompatible / invalid rules are rejected", () => {
  const rules = [{ unit: "bottle", contains: 1500, containsUnit: "ml" }];
  assert.ok(convertUnits(1, "bottle", "g", null, rules).error, "ml pack must not convert to grams without density");
  assert.ok(convertUnits(1, "kg", "ml").error);
  assert.ok(convertUnits(5, "pcs", "g").error, "pieces must not convert to grams");
  assert.ok(convertUnits(1, "bottle", "ml", null, [{ unit: "bottle", contains: 0, containsUnit: "ml" }]).error, "zero factor");
  assert.ok(convertUnits(1, "bottle", "ml", null, [{ unit: "bottle", contains: -5, containsUnit: "ml" }]).error, "negative factor");
  const loop = [
    { unit: "carton", contains: 12, containsUnit: "bottle" },
    { unit: "bottle", contains: 2, containsUnit: "carton" },
  ];
  assert.ok(convertUnits(1, "carton", "bottle", null, loop).error, "circular rules");
});

test("AUD-10c units: decimal arithmetic is exact (no float drift)", () => {
  assert.equal(convertUnits(0.1, "kg", "g").qty, 100);
  assert.equal(convertUnits(2.5, "kg", "g").qty, 2500);
  assert.equal(convertUnits(0.3, "l", "ml").qty, 300);
  const rules = [{ unit: "bottle", contains: 0.355, containsUnit: "l" }];
  assert.equal(convertUnits(3, "bottle", "ml", null, rules).qty, 1065);
});

test("AUD-11 units: tiny quantities must not be silently rounded to zero", () => {
  const r = convertUnits(0.4, "mg", "g");
  assert.ok(r.qty > 0, "0.4 mg became 0 g");
});

test("AUD-12 purchase of 5 kg cheese at Rs 1200/kg -> 5000 g, Rs 1.20 per gram", () => {
  const s = createInstallState();
  s.ingredients.push(ing("cheese", "Cheese", "g"));
  const grams = convertUnits(5, "kg", "g").qty;
  const r = postStock(
    s,
    {
      ingredientId: "cheese",
      type: "purchase",
      qty: grams,
      adjustmentIn: true,
      unitCostPaisa: 0,
      totalCostPaisa: 600000,
      reason: "Purchase 5kg",
      partyId: null,
      method: "none",
      day: TODAY(),
    },
    "Owner",
  );
  assert.ok(r.ok, r.ok ? "" : r.error);
  const c = r.state.ingredients[0]!;
  assert.equal(c.stockQty, 5000);
  assert.equal(c.avgCostPaisa, 120); // 120 paisa per gram = Rs 1.20
});

test("AUD-13 weighted average: 1000g @Rs1000 then 1000g @Rs1400 -> Rs1.20/g, Large pizza cheese cost Rs 300", () => {
  const s = createInstallState();
  s.ingredients.push(ing("cheese", "Cheese", "g"));
  let st = s;
  for (const total of [100000, 140000]) {
    const r = postStock(
      st,
      {
        ingredientId: "cheese",
        type: "purchase",
        qty: 1000,
        adjustmentIn: true,
        unitCostPaisa: 0,
        totalCostPaisa: total,
        reason: "Purchase",
        partyId: null,
        method: "none",
        day: TODAY(),
      },
      "Owner",
    );
    assert.ok(r.ok);
    st = r.state;
  }
  assert.equal(st.ingredients[0]!.avgCostPaisa, 120);
  assert.equal(Math.round(250 * st.ingredients[0]!.avgCostPaisa), 30000);
});
