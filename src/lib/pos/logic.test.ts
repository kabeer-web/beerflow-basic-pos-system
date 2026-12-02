import assert from "node:assert/strict";
import { test } from "node:test";
import {
  archiveParty,
  cartTotals,
  cancelOrder,
  checkout,
  closeDay,
  parkOrder,
  voidOrderLines,
  convertToIngredientUnit,
  customerStats,
  findCustomerByIdentity,
  isVipCustomer,
  normalizeName,
  normalizePhone,
  partyBalance,
  postLedger,
  postStock,
  previewProduction,
  produceBatch,
  removeIngredient,
  removeProduct,
  restoreParty,
  reverseProductionBatch,
  saveExpense,
  saveIngredient,
  saveParty,
  saveProduct,
  summarize,
  VIP_ORDER_THRESHOLD,
} from "./logic.ts";
import { businessDate, formatPkr, formatUnitCost, localDate, rupeesToPaisa } from "./money.ts";
import { hashPassword, verifyPassword } from "./password.ts";
import { createInstallState, createSeedState } from "./seed.ts";
import type { AppState, CartLine, LinePick } from "./types.ts";

function dealLine(state: AppState, dealId: string, flavour = "Tikka"): CartLine {
  const deal = state.deals.find((item) => item.id === dealId);
  if (!deal) throw new Error(dealId);
  const picks: LinePick[] = [];
  for (const slot of deal.slots) {
    if (slot.mode === "pizza") {
      for (let index = 0; index < slot.qty; index += 1) {
        picks.push({
          slotId: slot.id,
          label: slot.label,
          productId: "prod-pizza",
          productName: "Pizza",
          sizeName: slot.sizeName,
          flavour,
          qty: 1,
        });
      }
    } else if (slot.productId) {
      const product = state.products.find((item) => item.id === slot.productId);
      picks.push({
        slotId: slot.id,
        label: slot.label,
        productId: slot.productId,
        productName: product?.name ?? slot.label,
        sizeName: null,
        flavour: null,
        qty: slot.qty,
      });
    }
  }
  return { key: crypto.randomUUID(), kind: "deal", refId: dealId, qty: 1, notes: "", config: { picks } };
}

function pizzaLine(sizeName: string, flavours: string[]): CartLine {
  return {
    key: crypto.randomUUID(),
    kind: "product",
    refId: "prod-pizza",
    qty: 1,
    notes: "",
    config: { sizeName, flavours },
  };
}

function sell(state: AppState, line: CartLine, tenders?: { method: "cash" | "card" | "wallet"; tenderedPaisa: number }[], at?: string) {
  const next = structuredClone(state);
  next.cart.lines = [line];
  next.cart.idempotencyKey = line.key;
  const totals = cartTotals(next);
  const result = checkout(next, {
    actorId: "owner",
    actorName: "Owner",
    at,
    tenders: tenders ?? [{ method: "cash", tenderedPaisa: totals.totalPaisa }],
  });
  return result;
}

test("money stays in paisa", () => {
  assert.equal(rupeesToPaisa("1,200"), 120000);
  assert.equal(rupeesToPaisa("10.5"), 1050);
  assert.equal(rupeesToPaisa("0.01"), 1);
  assert.equal(rupeesToPaisa("-5"), null);
  assert.equal(formatPkr(50000), "Rs. 500");
  assert.equal(formatPkr(120000), "Rs. 1,200");
  assert.equal(formatPkr(123456), "Rs. 1,234.56");
  assert.equal(formatPkr(-30000), "-Rs. 300");
});

test("deal price is not the sum of the pizzas", () => {
  const state = createSeedState();
  state.cart.lines = [dealLine(state, "deal-01")];
  const totals = cartTotals(state);
  assert.equal(totals.error, null);
  assert.equal(totals.totalPaisa, 50000);
  assert.notEqual(totals.totalPaisa, 60000);
});

test("pizza size, half-and-half, and unset drink price", () => {
  const state = createSeedState();
  state.cart.lines = [pizzaLine("Regular", ["Tikka", "Fajita"])];
  assert.equal(cartTotals(state).totalPaisa, 60000);
  state.products[0]!.flavours[0]!.pricePaisa = 5000;
  assert.equal(cartTotals(state).totalPaisa, 65000);
  state.cart.lines = [
    { key: "d", kind: "product", refId: "prod-drink-500", qty: 1, notes: "", config: {} },
  ];
  assert.match(cartTotals(state).error ?? "", /selling price/);
});

test("discount, partial cash, and party credit are not double counted", () => {
  let state = createSeedState();
  const party = saveParty(state, { name: "Ali Traders", kind: "sale", phone: "03001112222", address: "", notes: "", openingPaisa: 0 }, "Owner");
  assert.equal(party.ok, true);
  if (!party.ok) return;
  state = party.state;
  state.cart.lines = [pizzaLine("Regular", ["Tikka"])];
  state.cart.idempotencyKey = "partial-1";
  state.cart.discountPaisa = 10000;
  state.cart.partyId = party.value;
  state.cart.customerName = "Ali";
  const result = checkout(state, {
    actorId: "owner",
    actorName: "Owner",
    tenders: [{ method: "cash", tenderedPaisa: 20000 }],
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const order = result.state.orders[0]!;
  assert.equal(order.totalPaisa, 50000);
  assert.equal(order.payments[0]!.amountPaisa, 20000);
  assert.equal(order.onAccountPaisa, 30000);
  assert.equal(partyBalance(result.state, party.value), 30000);
  const day = localDate(order.createdAt);
  const summary = summarize(result.state, { from: day, to: day });
  assert.equal(summary.receivablesPaisa, 30000);
  assert.equal(summary.byMethod.cash, 20000);
  assert.equal(summary.salesPaisa, 50000);
  const paid = postLedger(
    result.state,
    {
      partyId: party.value,
      type: "customer_payment",
      amountPaisa: 30000,
      method: "cash",
      description: "Collected balance",
      day,
    },
    "Owner",
  );
  assert.equal(paid.ok, true);
  if (!paid.ok) return;
  assert.equal(partyBalance(paid.state, party.value), 0);
  const after = summarize(paid.state, { from: day, to: day });
  assert.equal(after.receivablesPaisa, 0);
  assert.equal(after.salesPaisa, 50000);
  assert.equal(after.byMethod.cash, 20000);
  assert.equal(after.cash.accountInPaisa, 30000);
  assert.equal(after.cash.salesPaisa, 20000);
});

test("duplicate checkout key does not create a second bill", () => {
  const state = createSeedState();
  const line = pizzaLine("Small", ["Tikka"]);
  const first = sell(state, line);
  assert.equal(first.ok, true);
  if (!first.ok) return;
  const again = structuredClone(first.state);
  again.cart.lines = [line];
  again.cart.idempotencyKey = line.key;
  const second = checkout(again, { actorId: "owner", actorName: "Owner", tenders: [{ method: "cash", tenderedPaisa: 30000 }] });
  assert.equal(second.ok, true);
  if (!second.ok) return;
  assert.equal(second.value.duplicate, true);
  assert.equal(second.state.orders.length, 1);
});

test("cancel reverses stock, cash, and a credit sale", () => {
  let state = createSeedState();
  const lasagna = state.products.find((item) => item.id === "prod-lasagna")!;
  lasagna.trackStock = true;
  lasagna.stockQty = 5;
  lasagna.costPricePaisa = 20000;
  const party = saveParty(state, { name: "Shop", kind: "sale", phone: "", address: "", notes: "", openingPaisa: 0 }, "Owner");
  assert.equal(party.ok, true);
  if (!party.ok) return;
  state = party.state;
  state.products.find((item) => item.id === "prod-lasagna")!.trackStock = true;
  state.products.find((item) => item.id === "prod-lasagna")!.stockQty = 5;
  state.cart.partyId = party.value;
  state.cart.customerName = "Shop";
  const line: CartLine = { key: "las", kind: "product", refId: "prod-lasagna", qty: 1, notes: "", config: {} };
  state.cart.lines = [line];
  state.cart.idempotencyKey = "las";
  const sold = checkout(state, { actorId: "owner", actorName: "Owner", tenders: [{ method: "cash", tenderedPaisa: 0 }] });
  assert.equal(sold.ok, true);
  if (!sold.ok) return;
  assert.equal(sold.state.products.find((item) => item.id === "prod-lasagna")!.stockQty, 4);
  assert.equal(partyBalance(sold.state, party.value), 60000);
  const cancelled = cancelOrder(sold.state, sold.value.orderId, "Wrong order", "Owner");
  assert.equal(cancelled.ok, true);
  if (!cancelled.ok) return;
  const order = cancelled.state.orders[0]!;
  assert.equal(order.status, "cancelled");
  assert.equal(cancelled.state.products.find((item) => item.id === "prod-lasagna")!.stockQty, 5);
  assert.equal(partyBalance(cancelled.state, party.value), 0);
  const day = localDate(order.createdAt);
  const summary = summarize(cancelled.state, { from: day, to: day });
  assert.equal(summary.salesPaisa, 0);
  assert.equal(summary.cancelledCount, 1);
});

test("a deal-level recipe (extras) is deducted once per deal, and component recipes are consumed as well", () => {
  const state = createSeedState();
  const dough = state.ingredients.find((item) => item.id === "ing-dough")!;
  dough.stockQty = 10;
  dough.avgCostPaisa = 8000;
  state.recipes.push({
    id: "rec-pizza",
    productId: "prod-pizza",
    dealId: null,
    sizeName: null,
    lines: [{ ingredientId: "ing-dough", qty: 1 }],
    active: true,
    note: "",
  });
  state.recipes.push({
    id: "rec-deal",
    productId: null,
    dealId: "deal-01",
    sizeName: null,
    lines: [{ ingredientId: "ing-dough", qty: 1 }],
    active: true,
    note: "",
  });
  const sold = sell(state, dealLine(state, "deal-01"));
  assert.equal(sold.ok, true);
  if (!sold.ok) return;
  // Same sale WITHOUT the deal-level extras recipe: the difference is exactly one deal recipe (1 dough).
  const noExtras = structuredClone(state);
  noExtras.recipes = noExtras.recipes.filter((r) => r.id !== "rec-deal");
  const soldNoExtras = sell(noExtras, dealLine(noExtras, "deal-01"));
  assert.equal(soldNoExtras.ok, true);
  if (!soldNoExtras.ok) return;
  const doughWith = sold.state.ingredients.find((item) => item.id === "ing-dough")!.stockQty;
  const doughWithout = soldNoExtras.state.ingredients.find((item) => item.id === "ing-dough")!.stockQty;
  assert.equal(doughWithout - doughWith, 1, "deal extras recipe must be deducted exactly once per deal");
  assert.equal(sold.state.orders[0]!.cogsPaisa - soldNoExtras.state.orders[0]!.cogsPaisa, 8000);
  const bare = createSeedState();
  bare.ingredients.find((item) => item.id === "ing-dough")!.stockQty = 10;
  bare.recipes.push({
    id: "rec-pizza",
    productId: "prod-pizza",
    dealId: null,
    sizeName: "Small",
    lines: [{ ingredientId: "ing-dough", qty: 1 }],
    active: true,
    note: "",
  });
  const soldBare = sell(bare, dealLine(bare, "deal-01"));
  assert.equal(soldBare.ok, true);
  if (!soldBare.ok) return;
  assert.equal(soldBare.state.ingredients.find((item) => item.id === "ing-dough")!.stockQty, 8);
});

test("supplier purchase is payable, not a second expense", () => {
  let state = createSeedState();
  const party = saveParty(state, { name: "Flour Mill", kind: "purchase", phone: "", address: "", notes: "", openingPaisa: 50000 }, "Owner");
  assert.equal(party.ok, true);
  if (!party.ok) return;
  state = party.state;
  assert.equal(partyBalance(state, party.value), 50000);
  const day = localDate();
  const stock = postStock(
    state,
    {
      ingredientId: "ing-cheese",
      type: "purchase",
      qty: 2,
      adjustmentIn: true,
      unitCostPaisa: 10000,
      reason: "Cheese tin",
      partyId: party.value,
      method: "credit",
      day,
    },
    "Owner",
  );
  assert.equal(stock.ok, true);
  if (!stock.ok) return;
  assert.equal(partyBalance(stock.state, party.value), 70000);
  assert.equal(stock.state.expenses.length, 0);
  assert.equal(stock.state.ingredients.find((item) => item.id === "ing-cheese")!.stockQty, 2);
  const expense = saveExpense(
    stock.state,
    {
      id: "",
      at: new Date().toISOString(),
      category: "Utilities",
      amountPaisa: 15000,
      method: "cash",
      description: "Electricity bill",
      partyId: null,
      reference: "U-1",
      voided: false,
      voidReason: "",
    },
    "Owner",
  );
  assert.equal(expense.ok, true);
  if (!expense.ok) return;
  const summary = summarize(expense.state, { from: day, to: day });
  assert.equal(summary.payablesPaisa, 70000);
  assert.equal(summary.expensesPaisa, 15000);
  assert.equal(summary.cash.expensePaisa, 15000);
  assert.equal(summary.cash.purchasePaisa, 0);
  const paid = postLedger(
    expense.state,
    { partyId: party.value, type: "supplier_payment", amountPaisa: 20000, method: "cash", description: "Part payment", day },
    "Owner",
  );
  assert.equal(paid.ok, true);
  if (!paid.ok) return;
  assert.equal(partyBalance(paid.state, party.value), 50000);
  assert.equal(summarize(paid.state, { from: day, to: day }).cash.supplierPaidPaisa, 20000);
});

test("profit is not revenue, and archive keeps the old bill", () => {
  const state = createSeedState();
  const sold = sell(state, pizzaLine("Small", ["Tikka"]));
  assert.equal(sold.ok, true);
  if (!sold.ok) return;
  const name = sold.state.orders[0]!.items[0]!.name;
  const expensed = saveExpense(
    sold.state,
    {
      id: "",
      at: sold.state.orders[0]!.createdAt,
      category: "Wages",
      amountPaisa: 5000,
      method: "cash",
      description: "Helper wage",
      partyId: null,
      reference: "",
      voided: false,
      voidReason: "",
    },
    "Owner",
  );
  assert.equal(expensed.ok, true);
  if (!expensed.ok) return;
  const day = localDate(sold.state.orders[0]!.createdAt);
  const summary = summarize(expensed.state, { from: day, to: day });
  assert.equal(summary.revenuePaisa, 30000);
  assert.equal(summary.netPaisa, 25000);
  assert.notEqual(summary.netPaisa, summary.salesPaisa);
  const archived = removeProduct(expensed.state, "prod-pizza", "Owner");
  assert.equal(archived.ok, true);
  if (!archived.ok) return;
  assert.equal(archived.value.archived, true);
  assert.equal(archived.state.orders[0]!.items[0]!.name, name);
  assert.equal(archived.state.products.find((item) => item.id === "prod-pizza")!.active, false);
  const fresh = createSeedState();
  const removed = removeProduct(fresh, "prod-lasagna", "Owner");
  assert.equal(removed.ok, true);
  if (!removed.ok) return;
  assert.equal(removed.value.archived, false);
  assert.equal(removed.state.products.some((item) => item.id === "prod-lasagna"), false);
});

test("customer frequency uses completed days, not cancelled bills", () => {
  let state = createSeedState();
  state.customers.push({
    id: "c1",
    name: "Sana",
    phone: "03121234567",
    address: "",
    notes: "",
    manualTags: [],
    partyId: null,
    createdAt: new Date().toISOString(),
  });
  const now = new Date();
  for (const daysAgo of [0, 1, 2]) {
    const at = new Date(now);
    at.setDate(now.getDate() - daysAgo);
    at.setHours(15, 0, 0, 0);
    state.cart.customerId = "c1";
    state.cart.customerName = "Sana";
    const sold = sell(state, pizzaLine("Small", ["Fajita"]), undefined, at.toISOString());
    assert.equal(sold.ok, true);
    if (!sold.ok) return;
    state = sold.state;
    state.cart.customerId = "c1";
  }
  const stats = customerStats(state, "c1", now);
  assert.equal(stats.visits, 3);
  assert.equal(stats.distinctDays, 3);
  assert.ok(stats.tags.includes("Frequent"));
  assert.equal(stats.favourite.includes("Small"), true);
  const cancelled = cancelOrder(state, state.orders[0]!.id, "Test cancel", "Owner");
  assert.equal(cancelled.ok, true);
  if (!cancelled.ok) return;
  assert.equal(customerStats(cancelled.state, "c1", now).visits, 2);
});

test("cashier-facing totals reconcile with stored bills", () => {
  let state = createSeedState();
  const first = sell(state, dealLine(state, "deal-02"));
  assert.equal(first.ok, true);
  if (!first.ok) return;
  state = first.state;
  const second = sell(state, pizzaLine("Large", ["Malai Boti"]), [{ method: "card", tenderedPaisa: 85000 }]);
  assert.equal(second.ok, true);
  if (!second.ok) return;
  const day = localDate(second.state.orders[0]!.createdAt);
  const summary = summarize(second.state, { from: day, to: day });
  const manual = second.state.orders.filter((order) => order.status === "completed").reduce((sum, order) => sum + order.totalPaisa, 0);
  assert.equal(summary.salesPaisa, manual);
  assert.equal(summary.orderCount, 2);
  assert.equal(summary.byMethod.card, 85000);
  assert.equal(summary.byMethod.cash, 100000);
});

test("new product can be edited without touching another record", () => {
  const state = createSeedState();
  const saved = saveProduct(
    state,
    {
      ...state.products[1]!,
      id: "",
      name: "Garlic Bread",
      sku: "SD-GAR",
      basePricePaisa: 25000,
      categoryId: "cat-sides",
      type: "side",
    },
    "Owner",
  );
  assert.equal(saved.ok, true);
  if (!saved.ok) return;
  const edited = saveProduct(saved.state, { ...saved.state.products.find((item) => item.id === saved.value)!, basePricePaisa: 28000 }, "Owner");
  assert.equal(edited.ok, true);
  if (!edited.ok) return;
  assert.equal(edited.state.products.find((item) => item.id === saved.value)!.basePricePaisa, 28000);
  assert.equal(edited.state.products.find((item) => item.id === "prod-pasta")!.basePricePaisa, 60000);
});

test("passwords are not stored as plain text", async () => {
  const hash = await hashPassword("baldia");
  assert.equal(hash.includes("baldia"), false);
  assert.equal(await verifyPassword("baldia", hash), true);
  assert.equal(await verifyPassword("counter", hash), false);
});

test("an ingredient still used by a recipe cannot be deleted (no silent recipe stripping); unused ones are removed", () => {
  const state = createSeedState();
  assert.ok(state.recipes.some((recipe) => recipe.lines.some((line) => line.ingredientId === "ing-cheese")));
  const blocked = removeIngredient(state, "ing-cheese", "Owner");
  assert.equal(blocked.ok, false, "must refuse while a recipe uses it");
  const clean = structuredClone(state);
  for (const recipe of clean.recipes) recipe.lines = recipe.lines.filter((line) => line.ingredientId !== "ing-cheese");
  clean.recipes = clean.recipes.filter((recipe) => recipe.lines.length > 0);
  for (const product of clean.products) {
    product.sizes = product.sizes.map((size) => (size.ingredientId === "ing-cheese" ? { ...size, ingredientId: null } : size));
    product.addons = product.addons.map((addon) => (addon.ingredientId === "ing-cheese" ? { ...addon, ingredientId: null } : addon));
    if (product.linkedStockId === "ing-cheese") product.linkedStockId = null;
  }
  const result = removeIngredient(clean, "ing-cheese", "Owner");
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.archived, false);
  assert.equal(result.state.ingredients.some((item) => item.id === "ing-cheese"), false);
});

test("an ingredient with stock history is hidden, not erased", () => {
  const state = createSeedState();
  const stock = postStock(
    state,
    { ingredientId: "ing-cheese", type: "purchase", qty: 2, adjustmentIn: true, unitCostPaisa: 10000, reason: "Cheese tin", partyId: null, method: "cash", day: localDate() },
    "Owner",
  );
  assert.equal(stock.ok, true);
  if (!stock.ok) return;
  const result = removeIngredient(stock.state, "ing-cheese", "Owner");
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.archived, true);
  const kept = result.state.ingredients.find((item) => item.id === "ing-cheese");
  assert.equal(kept?.active, false);
  assert.ok(result.state.stockMovements.length > 0);
});

test("deleting an unknown ingredient fails", () => {
  assert.equal(removeIngredient(createSeedState(), "nope", "Owner").ok, false);
});

test("extra cheese addon deducts additional ingredient stock", () => {
  const state = createSeedState();
  state.ingredients.find((item) => item.id === "ing-cheese")!.stockQty = 1000;
  state.recipes.push({
    id: "rec-large",
    productId: "prod-pizza",
    dealId: null,
    sizeName: "Large",
    lines: [{ ingredientId: "ing-cheese", qty: 250 }],
    active: true,
    note: "",
  });
  const line: CartLine = {
    key: crypto.randomUUID(),
    kind: "product",
    refId: "prod-pizza",
    qty: 1,
    notes: "",
    config: { sizeName: "Large", flavours: ["Tikka"], addonIds: ["add-cheese"] },
  };
  const result = sell(state, line);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const cheese = result.state.ingredients.find((item) => item.id === "ing-cheese")!;
  // 250g recipe + 50g extra cheese addon
  assert.equal(cheese.stockQty, 700);
});


function cheeseOf(state: AppState) {
  return state.ingredients.find((item) => item.id === "ing-cheese")!;
}

function stockSale(state: AppState, lines: CartLine[]) {
  const next = structuredClone(state);
  next.cart.lines = lines;
  next.cart.idempotencyKey = lines.map((l) => l.key).join("|") || crypto.randomUUID();
  const totals = cartTotals(next);
  return checkout(next, {
    actorId: "owner",
    actorName: "Owner",
    tenders: [{ method: "cash", tenderedPaisa: Math.max(totals.totalPaisa, 1) }],
  });
}

test("unit conversion kg to g and rejects incompatible units", () => {
  assert.equal(convertToIngredientUnit(5, "kg", "g").qty, 5000);
  assert.equal(convertToIngredientUnit(1.5, "l", "ml").qty, 1500);
  assert.equal(convertToIngredientUnit(10, "g", "g").qty, 10);
  assert.ok(convertToIngredientUnit(1, "kg", "pcs").error);
});

test("audit: size recipes deduct cheese correctly for each pizza size", () => {
  let state = createSeedState();
  state.ingredients.find((i) => i.id === "ing-cheese")!.stockQty = 5000;
  for (const [size, expected] of [
    ["Small", 100],
    ["Regular", 150],
    ["Large", 250],
    ["Jumbo", 350],
  ] as const) {
    const before = cheeseOf(state).stockQty;
    const result = stockSale(state, [pizzaLine(size, ["Tikka"])]);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    state = result.state;
    assert.equal(cheeseOf(state).stockQty, before - expected, size);
  }
});

test("audit: multi-pizza order and extra cheese match expected remaining stock", () => {
  let state = createSeedState();
  cheeseOf(state).stockQty = 5000;
  // 1 Large 250 + 2 Small 200 = 450
  const lineLarge: CartLine = { key: "a", kind: "product", refId: "prod-pizza", qty: 1, notes: "", config: { sizeName: "Large", flavours: ["Tikka"] } };
  const lineSmalls: CartLine = { key: "b", kind: "product", refId: "prod-pizza", qty: 2, notes: "", config: { sizeName: "Small", flavours: ["Fajita"] } };
  let result = stockSale(state, [lineLarge, lineSmalls]);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  state = result.state;
  assert.equal(cheeseOf(state).stockQty, 4550);

  // 1 Large with extra cheese 250+50 = 300 → remaining 4250
  const lineExtra: CartLine = {
    key: "c",
    kind: "product",
    refId: "prod-pizza",
    qty: 1,
    notes: "",
    config: { sizeName: "Large", flavours: ["Tikka"], addonIds: ["add-cheese"] },
  };
  result = stockSale(state, [lineExtra]);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  state = result.state;
  assert.equal(cheeseOf(state).stockQty, 4250);

  // Cancel last order restores 300 → 4550
  const lastOrder = state.orders[state.orders.length - 1]!;
  const cancelled = cancelOrder(state, lastOrder.id, "Customer changed mind", "Owner");
  assert.equal(cancelled.ok, true);
  if (!cancelled.ok) return;
  assert.equal(cheeseOf(cancelled.state).stockQty, 4550);

  // Repeated cancel must fail and not double-restore
  const again = cancelOrder(cancelled.state, lastOrder.id, "Customer changed mind", "Owner");
  assert.equal(again.ok, false);
  assert.equal(cheeseOf(cancelled.state).stockQty, 4550);
});

test("audit: duplicate checkout key does not deduct stock twice", () => {
  const state = createSeedState();
  cheeseOf(state).stockQty = 5000;
  const line = pizzaLine("Large", ["Tikka"]);
  line.key = "same-key";
  const first = stockSale(state, [line]);
  assert.equal(first.ok, true);
  if (!first.ok) return;
  assert.equal(cheeseOf(first.state).stockQty, 4750);
  // Replay same cart key
  const replay = structuredClone(first.state);
  replay.cart.lines = [line];
  replay.cart.idempotencyKey = "same-key";
  const second = checkout(replay, {
    actorId: "owner",
    actorName: "Owner",
    tenders: [{ method: "cash", tenderedPaisa: 100000 }],
  });
  assert.equal(second.ok, true);
  if (!second.ok) return;
  assert.equal(second.value.duplicate, true);
  assert.equal(cheeseOf(second.state).stockQty, 4750);
});

test("audit: block negative stock prevents sale when cheese is short", () => {
  const state = createSeedState();
  state.settings.blockNegativeStock = true;
  cheeseOf(state).stockQty = 100;
  const result = stockSale(state, [pizzaLine("Large", ["Tikka"])]); // needs 250g
  assert.equal(result.ok, false);
  assert.match(result.ok ? "" : result.error, /below zero|Cheese/i);
});

test("audit: purchase via postStock and unit conversion path", () => {
  const state = createSeedState();
  const converted = convertToIngredientUnit(5, "kg", "g");
  assert.equal(converted.qty, 5000);
  const result = postStock(
    state,
    {
      ingredientId: "ing-cheese",
      type: "purchase",
      qty: converted.qty,
      adjustmentIn: true,
      unitCostPaisa: 2,
      reason: "Opening mozzarella 5kg",
      partyId: null,
      method: "cash",
      day: localDate(),
    },
    "Owner",
  );
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(cheeseOf(result.state).stockQty, 5000);
  const purchaseMoves = result.state.stockMovements.filter((m) => m.type === "purchase" && m.ingredientId === "ing-cheese");
  assert.equal(purchaseMoves.length, 1);
  assert.equal(purchaseMoves[0]!.qty, 5000);
});

test("audit: deal with two small pizzas deducts 200g cheese", () => {
  const state = createSeedState();
  cheeseOf(state).stockQty = 5000;
  const result = stockSale(state, [dealLine(state, "deal-01")]);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  // Deal 01 = 2 small pizzas → 100*2 = 200
  assert.equal(cheeseOf(result.state).stockQty, 4800);
});

test("audit: full scenario 1 Large + 2 Small + 1 Large extra cheese then cancel last", () => {
  let state = createSeedState();
  cheeseOf(state).stockQty = 5000;
  // First order: 1 Large + 2 Small = 450
  let result = stockSale(state, [
    { key: "o1a", kind: "product", refId: "prod-pizza", qty: 1, notes: "", config: { sizeName: "Large", flavours: ["Tikka"] } },
    { key: "o1b", kind: "product", refId: "prod-pizza", qty: 2, notes: "", config: { sizeName: "Small", flavours: ["Tikka"] } },
  ]);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  state = result.state;
  assert.equal(cheeseOf(state).stockQty, 4550);

  // Second order: 1 Large + extra cheese = 300 → remaining 4250 (prompt expected 4350 if first was 450 and second 300 from 5000 = 4250)
  // Prompt said: Expected deduction = 650, remaining 4350 then cancel last → 4700
  // That treats all three lines as ONE order totaling 650, then cancel that whole order.
  state = createSeedState();
  cheeseOf(state).stockQty = 5000;
  result = stockSale(state, [
    { key: "x1", kind: "product", refId: "prod-pizza", qty: 1, notes: "", config: { sizeName: "Large", flavours: ["Tikka"] } },
    { key: "x2", kind: "product", refId: "prod-pizza", qty: 2, notes: "", config: { sizeName: "Small", flavours: ["Tikka"] } },
    { key: "x3", kind: "product", refId: "prod-pizza", qty: 1, notes: "", config: { sizeName: "Large", flavours: ["Tikka"], addonIds: ["add-cheese"] } },
  ]);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  state = result.state;
  // 250 (Large) + 200 (2×Small) + 250 (Large) + 50 (extra cheese) = 750
  assert.equal(cheeseOf(state).stockQty, 4250);
  const orderId = result.value.orderId;
  const cancelled = cancelOrder(state, orderId, "Wrong order", "Owner");
  assert.equal(cancelled.ok, true);
  if (!cancelled.ok) return;
  assert.equal(cheeseOf(cancelled.state).stockQty, 5000); // full reverse of the combined order
});

test("close day saves snapshot and does not wipe stock or parties", () => {
  let state = createSeedState();
  state.closedDays = [];
  // give some opening cash
  state.settings.openingCashPaisa = 500_00;
  state.settings.openingCashDate = localDate();
  const closed = closeDay(state, {
    date: localDate(),
    actualCashPaisa: 480_00,
    notes: "Short 20",
    actorId: "u1",
    actorName: "Owner",
  });
  assert.equal(closed.ok, true);
  if (!closed.ok) return;
  state = closed.state;
  assert.equal(state.closedDays.length, 1);
  assert.equal(state.closedDays[0].differencePaisa, -20_00);
  // permanent data untouched
  assert.ok(state.ingredients.length > 0);
  assert.ok(state.products.length > 0);
  // cannot close same day twice
  const again = closeDay(state, {
    date: localDate(),
    actualCashPaisa: 500_00,
    notes: "",
    actorId: "u1",
    actorName: "Owner",
  });
  assert.equal(again.ok, false);
});

test("delivery charge is added once to total and stored on the order", () => {
  const state = createSeedState();
  state.cart = {
    ...state.cart,
    channel: "delivery",
    phone: "03001234567",
    address: "Baldia",
    deliveryChargePaisa: 100_00,
    lines: [pizzaLine("Large", ["Tikka"])],
    idempotencyKey: "del-1",
  };
  const totals = cartTotals(state);
  assert.equal(totals.deliveryChargePaisa, 100_00);
  assert.equal(totals.totalPaisa, totals.subtotalPaisa - totals.discountPaisa + totals.taxPaisa + 100_00);
  const result = checkout(state, {
    actorId: "c1",
    actorName: "Cashier",
    tenders: [{ method: "cash", tenderedPaisa: totals.totalPaisa }],
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const order = result.state.orders.find((o) => o.id === result.value.orderId)!;
  assert.equal(order.deliveryChargePaisa, 100_00);
  assert.equal(order.totalPaisa, totals.totalPaisa);
});

test("archive party keeps history and blocks non-zero balance without force", () => {
  let state = createSeedState();
  const saved = saveParty(state, {
    name: "Test Shop",
    kind: "sale",
    phone: "03001112233",
    address: "",
    notes: "",
    openingPaisa: 500_00,
  }, "Owner");
  assert.equal(saved.ok, true);
  if (!saved.ok) return;
  state = saved.state;
  const partyId = saved.value;
  const blocked = archiveParty(state, partyId, "Owner", false);
  assert.equal(blocked.ok, false);
  const forced = archiveParty(state, partyId, "Owner", true);
  assert.equal(forced.ok, true);
  if (!forced.ok) return;
  state = forced.state;
  const party = state.parties.find((p) => p.id === partyId)!;
  assert.equal(party.active, false);
  assert.equal(partyBalance(state, partyId), 500_00);
  const restored = restoreParty(state, partyId, "Owner");
  assert.equal(restored.ok, true);
  if (!restored.ok) return;
  assert.equal(restored.state.parties.find((p) => p.id === partyId)!.active, true);
});

// ─── Business day (5 AM Asia/Karachi) ───────────────────────────────────────

test("business day stays on previous day until 5 AM Karachi", () => {
  // Karachi = UTC+5
  // 2026-11-18 23:59 PKT = 2026-11-18 18:59 UTC → business day 2026-11-18
  assert.equal(businessDate("2026-11-18T18:59:00.000Z"), "2026-11-18");
  // 00:00 PKT
  assert.equal(businessDate("2026-11-18T19:00:00.000Z"), "2026-11-18");
  // 02:00 PKT
  assert.equal(businessDate("2026-11-18T21:00:00.000Z"), "2026-11-18");
  // 04:59 PKT
  assert.equal(businessDate("2026-11-18T23:59:00.000Z"), "2026-11-18");
  // 05:00 PKT → new business day
  assert.equal(businessDate("2026-11-19T00:00:00.000Z"), "2026-11-19");
  // 10:00 PKT
  assert.equal(businessDate("2026-11-19T05:00:00.000Z"), "2026-11-19");
});

test("orders between midnight and 5 AM stay on previous business day in summarize", () => {
  let state = createSeedState();
  const line = pizzaLine("Regular", ["Tikka"]);
  // Place an order at 2 AM Karachi on Nov 19 (= Nov 18 business day)
  const at2am = "2026-11-18T21:00:00.000Z";
  const sold = sell(state, line, undefined, at2am);
  assert.equal(sold.ok, true);
  if (!sold.ok) return;
  state = sold.state;
  // Calendar day of the timestamp is 2026-11-18 UTC, but business day is 2026-11-18
  const biz = businessDate(at2am);
  assert.equal(biz, "2026-11-18");
  const summaryPrev = summarize(state, { from: "2026-11-18", to: "2026-11-18" });
  assert.equal(summaryPrev.orderCount, 1);
  assert.ok(summaryPrev.salesPaisa > 0);
  // New business day (Nov 19) should have zero
  const summaryNew = summarize(state, { from: "2026-11-19", to: "2026-11-19" });
  assert.equal(summaryNew.orderCount, 0);
  assert.equal(summaryNew.salesPaisa, 0);
});

test("closeDay on business date does not wipe historical orders", () => {
  let state = createSeedState();
  const line = pizzaLine("Regular", ["Tikka"]);
  const at = "2026-11-18T10:00:00.000Z"; // afternoon PKT
  const sold = sell(state, line, undefined, at);
  assert.equal(sold.ok, true);
  if (!sold.ok) return;
  state = sold.state;
  const day = businessDate(at);
  const closed = closeDay(state, {
    date: day,
    actualCashPaisa: 0,
    notes: "test close",
    actorId: "owner",
    actorName: "Owner",
  });
  assert.equal(closed.ok, true);
  if (!closed.ok) return;
  state = closed.state;
  assert.equal(state.orders.length, 1);
  assert.equal(state.orders[0]!.status, "completed");
  const summary = summarize(state, { from: day, to: day });
  assert.equal(summary.orderCount, 1);
});

// ─── Customer identity & VIP ────────────────────────────────────────────────

test("normalizePhone handles Pakistani formats", () => {
  assert.equal(normalizePhone("0300-1234567"), "03001234567");
  assert.equal(normalizePhone("+92 300 1234567"), "03001234567");
  assert.equal(normalizePhone("00923001234567"), "03001234567");
  assert.equal(normalizePhone("923001234567"), "03001234567");
  assert.equal(normalizePhone(""), "");
});

test("findCustomerByIdentity requires both name and phone", () => {
  const customers = [
    { id: "c1", name: "Ali Khan", phone: "03001234567", address: "", notes: "", manualTags: [], partyId: null, createdAt: "" },
    { id: "c2", name: "Sara Ahmed", phone: "03001234567", address: "", notes: "", manualTags: [], partyId: null, createdAt: "" },
    { id: "c3", name: "Ali Khan", phone: "03111234567", address: "", notes: "", manualTags: [], partyId: null, createdAt: "" },
  ];
  // Same name + same phone
  assert.equal(findCustomerByIdentity(customers, "Ali Khan", "0300-1234567")?.id, "c1");
  // Same phone, different name → no match
  assert.equal(findCustomerByIdentity(customers, "Someone Else", "03001234567"), undefined);
  // Same name, different phone → no match
  assert.equal(findCustomerByIdentity(customers, "Ali Khan", "03119999999"), undefined);
  // Different phone format still matches
  assert.equal(findCustomerByIdentity(customers, "ali  khan", "+923001234567")?.id, "c1");
});

test("VIP after exactly 4 completed orders; cancelled do not count", () => {
  let state = createSeedState();
  const customerId = "cust-vip-test";
  state.customers.push({
    id: customerId,
    name: "VIP Candidate",
    phone: "03009998877",
    address: "",
    notes: "",
    manualTags: [],
    partyId: null,
    createdAt: new Date().toISOString(),
  });
  assert.equal(isVipCustomer(state, customerId), false);

  for (let i = 0; i < 3; i++) {
    state.cart.lines = [pizzaLine("Regular", ["Tikka"])];
    state.cart.idempotencyKey = crypto.randomUUID();
    state.cart.customerId = customerId;
    state.cart.customerName = "VIP Candidate";
    state.cart.phone = "03009998877";
    const totals = cartTotals(state);
    const result = checkout(state, {
      actorId: "owner",
      actorName: "Owner",
      tenders: [{ method: "cash", tenderedPaisa: totals.totalPaisa }],
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    state = result.state;
  }
  assert.equal(isVipCustomer(state, customerId), false); // 3 orders

  // 4th completed
  state.cart.lines = [pizzaLine("Regular", ["Tikka"])];
  state.cart.idempotencyKey = crypto.randomUUID();
  state.cart.customerId = customerId;
  state.cart.customerName = "VIP Candidate";
  state.cart.phone = "03009998877";
  const totals4 = cartTotals(state);
  const fourth = checkout(state, {
    actorId: "owner",
    actorName: "Owner",
    tenders: [{ method: "cash", tenderedPaisa: totals4.totalPaisa }],
  });
  assert.equal(fourth.ok, true);
  if (!fourth.ok) return;
  state = fourth.state;
  assert.equal(isVipCustomer(state, customerId), true);
  assert.ok(VIP_ORDER_THRESHOLD === 4);

  // Cancel one → drop below threshold
  const orderId = state.orders.filter((o) => o.customerId === customerId).at(-1)!.id;
  const cancelled = cancelOrder(state, orderId, "test cancel", "Owner");
  assert.equal(cancelled.ok, true);
  if (!cancelled.ok) return;
  state = cancelled.state;
  assert.equal(isVipCustomer(state, customerId), false);
});

// ─── Weighted average costing ───────────────────────────────────────────────

test("weighted average after two purchases matches expected value", () => {
  let state = createSeedState();
  // Purchase 1: 10 kg cheese @ Rs 200/kg = 20000 paisa/kg, total 200000
  // Seed may already have cheese; reset stock/cost for clean math
  const cheese = state.ingredients.find((i) => i.id === "ing-cheese")!;
  cheese.stockQty = 0;
  cheese.avgCostPaisa = 0;

  const p1 = postStock(state, {
    ingredientId: "ing-cheese",
    type: "purchase",
    qty: 10,
    unitCostPaisa: 20000,
    reason: "Purchase 1",
    partyId: null,
    method: "cash",
    day: localDate(),
    adjustmentIn: true,
  }, "Owner");
  assert.equal(p1.ok, true);
  if (!p1.ok) return;
  state = p1.state;
  assert.equal(state.ingredients.find((i) => i.id === "ing-cheese")!.stockQty, 10);
  assert.equal(state.ingredients.find((i) => i.id === "ing-cheese")!.avgCostPaisa, 20000);

  // Purchase 2: 5 kg @ Rs 240/kg = 24000 paisa/kg, total 120000
  // Expected: qty 15, value 200000+120000=320000, avg = 320000/15 ≈ 21333.333 → 21333
  const p2 = postStock(state, {
    ingredientId: "ing-cheese",
    type: "purchase",
    qty: 5,
    unitCostPaisa: 24000,
    reason: "Purchase 2",
    partyId: null,
    method: "cash",
    day: localDate(),
    adjustmentIn: true,
  }, "Owner");
  assert.equal(p2.ok, true);
  if (!p2.ok) return;
  state = p2.state;
  const after = state.ingredients.find((i) => i.id === "ing-cheese")!;
  assert.equal(after.stockQty, 15);
  assert.equal(after.avgCostPaisa, 320000 / 15);
});

test("unit conversion kg/g and litre/ml and rejects incompatible", () => {
  const kgToG = convertToIngredientUnit(1.5, "kg", "g");
  assert.equal(kgToG.error, undefined);
  assert.equal(kgToG.qty, 1500);
  const gToKg = convertToIngredientUnit(500, "g", "kg");
  assert.equal(gToKg.qty, 0.5);
  const lToMl = convertToIngredientUnit(2, "litre", "ml");
  assert.equal(lToMl.qty, 2000);
  const bad = convertToIngredientUnit(1, "kg", "ml");
  assert.match(bad.error ?? "", /matching families|compatible/i);
  const dozen = convertToIngredientUnit(2, "dozen", "pcs");
  assert.equal(dozen.qty, 24);
});

// ─── Bug 1: exact purchase total (no unit-cost rounding drift) ───────────────

test("purchase totalCostPaisa is recorded exactly (Rs 45/kg x 5 kg in grams)", () => {
  let state = createSeedState();
  const cheese = state.ingredients.find((i) => i.id === "ing-cheese")!;
  cheese.stockQty = 0;
  cheese.avgCostPaisa = 0;
  cheese.unit = "g";

  // Create a supplier for credit ledger check
  const supplier = saveParty(
    state,
    { name: "Dairy Co", kind: "purchase", phone: "", address: "", notes: "", openingPaisa: 0 },
    "Owner",
  );
  assert.equal(supplier.ok, true);
  if (!supplier.ok) return;
  state = supplier.state;
  const supplierId = supplier.value;

  // Rs 45/kg × 5 kg = Rs 225 = 22500 paisa. Stock unit g → 5000 g.
  // Old bug: unitCost = round(22500/5000)=5 → total=25000 (Rs 250). Must stay 22500.
  const bought = postStock(
    state,
    {
      ingredientId: "ing-cheese",
      type: "purchase",
      qty: 5000,
      adjustmentIn: true,
      unitCostPaisa: 22500 / 5000, // 4.5 — fractional ok
      totalCostPaisa: 22500,
      reason: "Cheese 5kg @ 45",
      partyId: supplierId,
      method: "credit",
      day: localDate(),
    },
    "Owner",
  );
  assert.equal(bought.ok, true);
  if (!bought.ok) return;
  state = bought.state;

  const move = state.stockMovements.find((m) => m.ingredientId === "ing-cheese" && m.type === "purchase");
  assert.ok(move);
  assert.equal(move!.totalCostPaisa, 22500);
  assert.equal(move!.qty, 5000);

  const ing = state.ingredients.find((i) => i.id === "ing-cheese")!;
  assert.equal(ing.stockQty, 5000);
  assert.equal(ing.avgCostPaisa, 4.5);

  const ledger = state.ledger.find((e) => e.type === "purchase" && e.partyId === supplierId);
  assert.ok(ledger, "supplier ledger must record exact Rs 225");
  assert.equal(ledger!.amountPaisa, 22500);

  // Second purchase: 1000 g for Rs 50 (5000 paisa) → avg = (5000*4.5 + 5000) / 6000 = 4.5833…
  const second = postStock(
    state,
    {
      ingredientId: "ing-cheese",
      type: "purchase",
      qty: 1000,
      adjustmentIn: true,
      unitCostPaisa: 5,
      totalCostPaisa: 5000,
      reason: "Cheese top-up",
      partyId: null,
      method: "cash",
      day: localDate(),
    },
    "Owner",
  );
  assert.equal(second.ok, true);
  if (!second.ok) return;
  const after = second.state.ingredients.find((i) => i.id === "ing-cheese")!;
  assert.equal(after.stockQty, 6000);
  assert.ok(Math.abs(after.avgCostPaisa - (5000 * 4.5 + 5000) / 6000) < 1e-9);
});

// ─── Bug 2: name-only must not merge customers ───────────────────────────────

test("empty phone does not merge customers by name alone", () => {
  const customers = [
    { id: "c1", name: "Ali", phone: "", address: "", notes: "", manualTags: [], partyId: null, createdAt: "" },
  ];
  // Same name, both empty phone → no match (create new)
  assert.equal(findCustomerByIdentity(customers, "Ali", ""), undefined);
  assert.equal(findCustomerByIdentity(customers, "Ali", "   "), undefined);
  // Name + phone match
  customers.push({
    id: "c2",
    name: "Ali",
    phone: "03001234567",
    address: "",
    notes: "",
    manualTags: [],
    partyId: null,
    createdAt: "",
  });
  assert.equal(findCustomerByIdentity(customers, "Ali", "0300-1234567")?.id, "c2");
  // Same phone, different name → no match
  assert.equal(findCustomerByIdentity(customers, "Sara", "03001234567"), undefined);
});

test("two walk-in Ali without phone become separate customers on checkout", () => {
  let state = createSeedState();
  for (let i = 0; i < 2; i++) {
    state.cart.lines = [pizzaLine("Regular", ["Tikka"])];
    state.cart.idempotencyKey = crypto.randomUUID();
    state.cart.customerId = null;
    state.cart.customerName = "Ali";
    state.cart.phone = "";
    const totals = cartTotals(state);
    const result = checkout(state, {
      actorId: "owner",
      actorName: "Owner",
      tenders: [{ method: "cash", tenderedPaisa: totals.totalPaisa }],
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    state = result.state;
  }
  const alis = state.customers.filter((c) => normalizeName(c.name) === "ali" && !normalizePhone(c.phone));
  assert.equal(alis.length, 2, "two nameless-phone Ali must stay separate");
});

// ─── Bug 3: packet/box are not interchangeable with pcs ──────────────────────

test("packet and box only convert to themselves; dozen still works", () => {
  assert.equal(convertToIngredientUnit(3, "packet", "packet").qty, 3);
  assert.equal(convertToIngredientUnit(2, "box", "box").qty, 2);
  assert.match(convertToIngredientUnit(1, "packet", "pcs").error ?? "", /Packet\/box/i);
  assert.match(convertToIngredientUnit(1, "box", "pcs").error ?? "", /Packet\/box/i);
  assert.match(convertToIngredientUnit(1, "packet", "box").error ?? "", /Packet\/box/i);
  assert.equal(convertToIngredientUnit(1, "dozen", "pcs").qty, 12);
  assert.equal(convertToIngredientUnit(24, "pcs", "dozen").qty, 2);
});

test("formatUnitCost keeps fractional paisa instead of truncating", () => {
  assert.equal(formatUnitCost(4.5), "4.5 paisa");
  assert.equal(formatUnitCost(5), "5 paisa");
  assert.equal(formatUnitCost(80), "80 paisa");
  assert.equal(formatUnitCost(0.25), "0.25 paisa");
  assert.equal(formatUnitCost(150), "Rs. 1.50");
  assert.equal(formatUnitCost(0), "Rs. 0");
  assert.equal(formatPkr(4.5), "Rs. 0.04", "money totals still use whole paisa");
});

test("fresh install is empty — no sample menu, ingredients or recipes", () => {
  const fresh = createInstallState();
  assert.equal(fresh.ingredients.length, 0);
  assert.equal(fresh.recipes.length, 0);
  assert.equal(fresh.products.length, 0);
  assert.equal(fresh.deals.length, 0);
  assert.equal(fresh.categories.length, 0);
  assert.equal(fresh.orders.length, 0);
  assert.equal(fresh.customers.length, 0);
});

test("admin can add own ingredient and purchase it on a fresh install", () => {
  let state = createInstallState();
  const saved = saveIngredient(
    state,
    { id: "", name: "Mozzarella", unit: "g", kind: "ingredient", stockQty: 0, avgCostPaisa: 0, minQty: 0, active: true },
    "Owner",
  );
  assert.equal(saved.ok, true);
  if (!saved.ok) return;
  state = saved.state;
  assert.equal(state.ingredients.length, 1);
  const bought = postStock(
    state,
    { ingredientId: saved.value, type: "purchase", qty: 1000, adjustmentIn: true, unitCostPaisa: 0, totalCostPaisa: 90000, reason: "first purchase", partyId: null, method: "cash", day: businessDate() },
    "Owner",
  );
  assert.equal(bought.ok, true);
  if (!bought.ok) return;
  assert.equal(bought.state.ingredients[0]!.stockQty, 1000);
  assert.equal(bought.state.ingredients[0]!.avgCostPaisa, 90);
});

/* ------------------------------------------------------------------ */
/*  Universal engine + production tests (2.3)                          */
/* ------------------------------------------------------------------ */


test("product with modifier groups prices correctly and validates required selections", () => {
  let state = createInstallState();
  state.categories.push({ id: "cat-1", name: "Burgers", kind: "other", sort: 1, active: true });
  const product: import("./types.ts").Product = {
    id: "prod-burger",
    name: "Classic Burger",
    description: "Build your burger",
    sku: "BG-01",
    categoryId: "cat-1",
    type: "other",
    imageId: null,
    basePricePaisa: 45000,
    costPricePaisa: null,
    sizes: [],
    flavours: [],
    halfAndHalf: false,
    addons: [],
    modifierGroups: [
      {
        id: "grp-patty",
        name: "Patty",
        description: "",
        selectionMode: "single",
        required: true,
        minSelections: 1,
        maxSelections: 1,
        options: [
          { id: "opt-single", name: "Single", pricePaisa: 0, active: true, sort: 1, isDefault: true },
          { id: "opt-double", name: "Double", pricePaisa: 15000, active: true, sort: 2 },
        ],
        active: true,
        sort: 1,
      },
      {
        id: "grp-cheese",
        name: "Cheese",
        description: "",
        selectionMode: "multi",
        required: false,
        minSelections: 0,
        maxSelections: 2,
        options: [
          { id: "opt-cheddar", name: "Cheddar", pricePaisa: 5000, ingredientId: "ing-cheese", ingredientQty: 30, active: true, sort: 1 },
          { id: "opt-swiss", name: "Swiss", pricePaisa: 6000, active: true, sort: 2 },
        ],
        active: true,
        sort: 2,
      },
    ],
    trackStock: false,
    stockQty: 0,
    minStock: 0,
    active: true,
    sort: 1,
  };
  const saved = saveProduct(state, product, "Owner");
  assert.equal(saved.ok, true, saved.ok ? "" : (saved as any).error);
  if (!saved.ok) return;
  state = saved.state;

  const missing = cartTotals({
    ...state,
    cart: { ...state.cart, lines: [{ key: "1", kind: "product", refId: "prod-burger", qty: 1, notes: "", config: {} }] },
  });
  assert.ok(missing.error, "should require patty selection");

  const priced = cartTotals({
    ...state,
    cart: {
      ...state.cart,
      lines: [{
        key: "1", kind: "product", refId: "prod-burger", qty: 1, notes: "",
        config: {
          modifierSelections: [
            { groupId: "grp-patty", optionIds: ["opt-single"] },
            { groupId: "grp-cheese", optionIds: ["opt-cheddar"] },
          ],
        },
      }],
    },
  });
  assert.equal(priced.error, null);
  assert.equal(priced.subtotalPaisa, 50000);
});

test("modifier option with ingredientQty deducts stock on checkout", () => {
  let state = createInstallState();
  state.categories.push({ id: "cat-1", name: "Burgers", kind: "other", sort: 1, active: true });
  const ing = saveIngredient(
    state,
    { id: "ing-patty", name: "Beef Patty", unit: "pcs", kind: "ingredient", stockQty: 0, avgCostPaisa: 0, minQty: 0, active: true },
    "Owner",
  );
  assert.equal(ing.ok, true);
  if (!ing.ok) return;
  state = ing.state;
  const bought = postStock(
    state,
    { ingredientId: "ing-patty", type: "purchase", qty: 20, adjustmentIn: true, unitCostPaisa: 8000, totalCostPaisa: 160000, reason: "patties", partyId: null, method: "cash", day: businessDate() },
    "Owner",
  );
  assert.equal(bought.ok, true);
  if (!bought.ok) return;
  state = bought.state;

  const product: import("./types.ts").Product = {
    id: "prod-burger2", name: "Smash Burger", description: "", sku: "BG-02", categoryId: "cat-1", type: "other",
    imageId: null, basePricePaisa: 50000, costPricePaisa: null, sizes: [], flavours: [], halfAndHalf: false, addons: [],
    modifierGroups: [{
      id: "grp-size", name: "Size", description: "", selectionMode: "single", required: true, minSelections: 1, maxSelections: 1,
      options: [
        { id: "opt-s", name: "Single", pricePaisa: 0, ingredientId: "ing-patty", ingredientQty: 1, active: true, sort: 1 },
        { id: "opt-d", name: "Double", pricePaisa: 20000, ingredientId: "ing-patty", ingredientQty: 2, active: true, sort: 2 },
      ],
      active: true, sort: 1,
    }],
    trackStock: false, stockQty: 0, minStock: 0, active: true, sort: 1,
  };
  const saved = saveProduct(state, product, "Owner");
  assert.equal(saved.ok, true);
  if (!saved.ok) return;
  state = saved.state;

  const line: CartLine = {
    key: "b1", kind: "product", refId: "prod-burger2", qty: 1, notes: "",
    config: { modifierSelections: [{ groupId: "grp-size", optionIds: ["opt-d"] }] },
  };
  const result = sell(state, line, [{ method: "cash", tenderedPaisa: 100000 }]);
  assert.equal(result.ok, true, result.ok ? "" : (result as any).error);
  if (!result.ok) return;
  assert.equal(result.state.ingredients.find((i) => i.id === "ing-patty")!.stockQty, 18);
});

test("half-and-half applies base once and flavour recipes at 50%", () => {
  let state = createSeedState();
  const cheese = state.ingredients.find((i) => i.name.toLowerCase().includes("cheese"));
  assert.ok(cheese);
  const stocked = postStock(
    state,
    { ingredientId: cheese!.id, type: "purchase", qty: 2000, adjustmentIn: true, unitCostPaisa: 90, totalCostPaisa: 180000, reason: "test", partyId: null, method: "cash", day: businessDate() },
    "Owner",
  );
  assert.equal(stocked.ok, true);
  if (!stocked.ok) return;
  state = stocked.state;
  state.recipes = state.recipes.filter((r) => !(r.productId === "prod-pizza" && r.sizeName === "Large"));
  const sauce = state.ingredients.find((i) => i.name.toLowerCase().includes("sauce"))!;
  state.recipes.push(
    { id: "rec-base-l", productId: "prod-pizza", dealId: null, sizeName: "Large", flavourName: null, lines: [{ ingredientId: sauce.id, qty: 80 }], active: true, note: "shared", isAdjustment: false },
    { id: "rec-tikka-l", productId: "prod-pizza", dealId: null, sizeName: "Large", flavourName: "Tikka", lines: [{ ingredientId: cheese!.id, qty: 200 }], active: true, note: "tikka", isAdjustment: false },
    { id: "rec-fajita-l", productId: "prod-pizza", dealId: null, sizeName: "Large", flavourName: "Fajita", lines: [{ ingredientId: cheese!.id, qty: 180 }], active: true, note: "fajita", isAdjustment: false },
  );
  const cheeseBefore = state.ingredients.find((i) => i.id === cheese!.id)!.stockQty;
  const result = sell(state, pizzaLine("Large", ["Tikka", "Fajita"]), [{ method: "cash", tenderedPaisa: 200000 }]);
  assert.equal(result.ok, true, result.ok ? "" : (result as any).error);
  if (!result.ok) return;
  const used = cheeseBefore - result.state.ingredients.find((i) => i.id === cheese!.id)!.stockQty;
  assert.ok(Math.abs(used - 190) < 0.01, `expected ~190 got ${used}`);
});

test("legacy products without modifierGroups still work after normalize", async () => {
  const state = createSeedState();
  for (const p of state.products) delete (p as any).modifierGroups;
  const { normalizeState } = await import("./db.ts");
  const normalized = normalizeState(state);
  for (const p of normalized.products) {
    assert.ok(Array.isArray(p.modifierGroups));
  }
  const totals = cartTotals({ ...normalized, cart: { ...normalized.cart, lines: [pizzaLine("Large", ["Tikka"])] } });
  assert.equal(totals.error, null);
  assert.ok(totals.subtotalPaisa > 0);
});

test("production batch deducts raw and increases prepared stock", () => {
  let state = createInstallState();
  // Raw ingredients
  for (const [id, name, unit] of [["ing-tomato", "Tomato", "g"], ["ing-oil", "Oil", "ml"], ["ing-spice", "Spice Mix", "g"]] as const) {
    const r = saveIngredient(state, { id, name, unit, kind: "ingredient", stockQty: 0, avgCostPaisa: 0, minQty: 0, active: true }, "Owner");
    assert.equal(r.ok, true);
    if (!r.ok) return;
    state = r.state;
  }
  // Stock them
  for (const [id, qty, cost] of [["ing-tomato", 5000, 50], ["ing-oil", 2000, 20], ["ing-spice", 500, 100]] as const) {
    const r = postStock(state, { ingredientId: id, type: "purchase", qty, adjustmentIn: true, unitCostPaisa: cost, totalCostPaisa: qty * cost, reason: "stock", partyId: null, method: "cash", day: businessDate() }, "Owner");
    assert.equal(r.ok, true);
    if (!r.ok) return;
    state = r.state;
  }
  // Production recipe (for 1 unit of sauce: 400g tomato, 50ml oil, 10g spice)
  const recipe = {
    id: "rec-sauce", productId: null, dealId: null, sizeName: null, flavourName: null,
    lines: [
      { ingredientId: "ing-tomato", qty: 400 },
      { ingredientId: "ing-oil", qty: 50 },
      { ingredientId: "ing-spice", qty: 10 },
    ],
    active: true, note: "Pizza sauce recipe", isAdjustment: false,
  };
  state.recipes.push(recipe as any);
  // Prepared ingredient
  const prep = saveIngredient(state, {
    id: "ing-sauce-prep", name: "Pizza Sauce", unit: "kg", kind: "prepared",
    stockQty: 0, avgCostPaisa: 0, minQty: 0, active: true, productionRecipeId: "rec-sauce",
  }, "Owner");
  assert.equal(prep.ok, true);
  if (!prep.ok) return;
  state = prep.state;

  const preview = previewProduction(state, "ing-sauce-prep", 2);
  assert.equal(preview.ok, true);
  if (!preview.ok) return;
  assert.equal(preview.lines.length, 3);
  assert.equal(preview.totalCostPaisa, 2 * (400 * 50 + 50 * 20 + 10 * 100));

  const produced = produceBatch(state, "ing-sauce-prep", 2, "Morning batch", "Owner");
  assert.equal(produced.ok, true, produced.ok ? "" : (produced as any).error);
  if (!produced.ok) return;
  state = produced.state;
  assert.equal(state.ingredients.find((i) => i.id === "ing-sauce-prep")!.stockQty, 2);
  assert.equal(state.ingredients.find((i) => i.id === "ing-tomato")!.stockQty, 5000 - 800);
  assert.equal(state.productionBatches.length, 1);

  // Reverse
  const rev = reverseProductionBatch(state, produced.value, "Owner");
  assert.equal(rev.ok, true, rev.ok ? "" : (rev as any).error);
  if (!rev.ok) return;
  assert.equal(rev.state.ingredients.find((i) => i.id === "ing-sauce-prep")!.stockQty, 0);
  assert.equal(rev.state.ingredients.find((i) => i.id === "ing-tomato")!.stockQty, 5000);
  assert.equal(rev.state.productionBatches[0]!.reversed, true);
});

test("production blocks circular recipes and insufficient stock when protected", () => {
  let state = createInstallState();
  state.settings.blockNegativeStock = true;
  const r1 = saveIngredient(state, { id: "ing-a", name: "Raw A", unit: "g", kind: "ingredient", stockQty: 0, avgCostPaisa: 0, minQty: 0, active: true }, "Owner");
  assert.equal(r1.ok, true); if (!r1.ok) return; state = r1.state;
  const r2 = saveIngredient(state, { id: "ing-prep", name: "Prepared Mix", unit: "g", kind: "prepared", stockQty: 0, avgCostPaisa: 0, minQty: 0, active: true, productionRecipeId: "rec-circ" }, "Owner");
  assert.equal(r2.ok, true); if (!r2.ok) return; state = r2.state;
  state.recipes.push({
    id: "rec-circ", productId: null, dealId: null, sizeName: null, flavourName: null,
    lines: [{ ingredientId: "ing-prep", qty: 1 }], // circular
    active: true, note: "", isAdjustment: false,
  } as any);
  const preview = previewProduction(state, "ing-prep", 1);
  assert.equal(preview.ok, false);
});

/* ------------------------------------------------------------------ */
/*  Direct-sale stock linking & variants (2.5 upgrade)                 */
/* ------------------------------------------------------------------ */

test("product linkedStockId deducts exact stock variant on checkout", () => {
  let state = createInstallState();
  state.settings.blockNegativeStock = true;

  // Parent + 1.5L variant
  let r = saveIngredient(state, {
    id: "stk-7up-parent", name: "7UP", unit: "bottle", kind: "direct",
    stockQty: 0, avgCostPaisa: 0, minQty: 5, active: true, brand: "7UP",
  }, "Owner");
  assert.equal(r.ok, true); if (!r.ok) return; state = r.state;

  r = saveIngredient(state, {
    id: "stk-7up-15", name: "7UP", unit: "bottle", kind: "direct",
    stockQty: 0, avgCostPaisa: 0, minQty: 3, active: true,
    parentId: "stk-7up-parent", brand: "7UP", sizeLabel: "1.5L",
  }, "Owner");
  assert.equal(r.ok, true); if (!r.ok) return; state = r.state;

  // Purchase 10 bottles of 1.5L
  const buy = postStock(state, {
    ingredientId: "stk-7up-15", type: "purchase", qty: 10, adjustmentIn: true,
    unitCostPaisa: 12000, reason: "Opening stock 7UP 1.5L", partyId: null, method: "cash", day: localDate(),
  }, "Owner");
  assert.equal(buy.ok, true, buy.ok ? "" : (buy as any).error); if (!buy.ok) return; state = buy.state;
  assert.equal(state.ingredients.find((i) => i.id === "stk-7up-15")!.stockQty, 10);

  // Menu product linked to the 1.5L variant
  const catId = state.categories[0]?.id ?? "cat-1";
  if (!state.categories.length) {
    state.categories.push({ id: "cat-1", name: "Drinks", kind: "drinks", sort: 1, active: true });
  }
  const prod = saveProduct(state, {
    id: "prod-7up-15", name: "7UP 1.5L", description: "", sku: "7UP15",
    categoryId: state.categories[0]!.id, type: "drink", imageId: null,
    basePricePaisa: 15000, costPricePaisa: 12000, sizes: [], flavours: [], halfAndHalf: false,
    addons: [], modifierGroups: [], trackStock: false, stockQty: 0, minStock: 0, active: true, sort: 1,
    linkedStockId: "stk-7up-15",
  }, "Owner");
  assert.equal(prod.ok, true, prod.ok ? "" : (prod as any).error); if (!prod.ok) return; state = prod.state;

  // Sell 2
  state = {
    ...state,
    cart: {
      ...state.cart,
      lines: [{ key: "l1", kind: "product", refId: "prod-7up-15", qty: 2, notes: "", config: {} }],
      idempotencyKey: "idem-7up-1",
    },
  };
  const sold = checkout(state, {
    actorId: "owner", actorName: "Owner",
    tenders: [{ method: "cash", tenderedPaisa: 30000 }],
  });
  assert.equal(sold.ok, true, sold.ok ? "" : (sold as any).error); if (!sold.ok) return;
  state = sold.state;
  assert.equal(state.ingredients.find((i) => i.id === "stk-7up-15")!.stockQty, 8);
  // Parent stock unchanged
  assert.equal(state.ingredients.find((i) => i.id === "stk-7up-parent")!.stockQty, 0);
  // Audit records automatic deduction
  assert.ok(state.audit.some((e) => e.action === "Stock Deducted Automatically"));
});

test("size-level stock link deducts only the selected size variant", () => {
  let state = createInstallState();
  if (!state.categories.length) {
    state.categories.push({ id: "cat-d", name: "Drinks", kind: "drinks", sort: 1, active: true });
  }
  let r = saveIngredient(state, {
    id: "stk-pep-250", name: "Pepsi", unit: "bottle", kind: "direct",
    stockQty: 0, avgCostPaisa: 0, minQty: 0, active: true, brand: "Pepsi", sizeLabel: "250ml",
  }, "Owner");
  assert.equal(r.ok, true); if (!r.ok) return; state = r.state;
  r = saveIngredient(state, {
    id: "stk-pep-500", name: "Pepsi", unit: "bottle", kind: "direct",
    stockQty: 0, avgCostPaisa: 0, minQty: 0, active: true, brand: "Pepsi", sizeLabel: "500ml",
  }, "Owner");
  assert.equal(r.ok, true); if (!r.ok) return; state = r.state;

  for (const id of ["stk-pep-250", "stk-pep-500"]) {
    const buy = postStock(state, {
      ingredientId: id, type: "purchase", qty: 20, adjustmentIn: true,
      unitCostPaisa: 5000, reason: "Stock in", partyId: null, method: "cash", day: localDate(),
    }, "Owner");
    assert.equal(buy.ok, true); if (!buy.ok) return; state = buy.state;
  }

  const prod = saveProduct(state, {
    id: "prod-pepsi", name: "Pepsi", description: "", sku: "PEP",
    categoryId: state.categories[0]!.id, type: "drink", imageId: null,
    basePricePaisa: 0, costPricePaisa: null,
    sizes: [
      { id: "sz250", name: "250ml", pricePaisa: 8000, ingredientId: "stk-pep-250", extraQty: 1 },
      { id: "sz500", name: "500ml", pricePaisa: 12000, ingredientId: "stk-pep-500", extraQty: 1 },
    ],
    flavours: [], halfAndHalf: false, addons: [], modifierGroups: [],
    trackStock: false, stockQty: 0, minStock: 0, active: true, sort: 1,
  }, "Owner");
  assert.equal(prod.ok, true); if (!prod.ok) return; state = prod.state;

  state = {
    ...state,
    cart: {
      ...state.cart,
      lines: [{ key: "l1", kind: "product", refId: "prod-pepsi", qty: 3, notes: "", config: { sizeName: "500ml" } }],
      idempotencyKey: "idem-pep-500",
    },
  };
  const sold = checkout(state, {
    actorId: "owner", actorName: "Owner",
    tenders: [{ method: "cash", tenderedPaisa: 36000 }],
  });
  assert.equal(sold.ok, true, sold.ok ? "" : (sold as any).error); if (!sold.ok) return;
  state = sold.state;
  assert.equal(state.ingredients.find((i) => i.id === "stk-pep-500")!.stockQty, 17);
  assert.equal(state.ingredients.find((i) => i.id === "stk-pep-250")!.stockQty, 20);
});

test("parent with active variants is archived not deleted", () => {
  let state = createInstallState();
  let r = saveIngredient(state, {
    id: "p1", name: "Cola", unit: "bottle", kind: "direct",
    stockQty: 0, avgCostPaisa: 0, minQty: 0, active: true,
  }, "Owner");
  assert.equal(r.ok, true); if (!r.ok) return; state = r.state;
  r = saveIngredient(state, {
    id: "v1", name: "Cola", unit: "bottle", kind: "direct",
    stockQty: 0, avgCostPaisa: 0, minQty: 0, active: true, parentId: "p1", sizeLabel: "1L",
  }, "Owner");
  assert.equal(r.ok, true); if (!r.ok) return; state = r.state;

  const rem = removeIngredient(state, "p1", "Owner");
  assert.equal(rem.ok, true); if (!rem.ok) return;
  assert.equal(rem.value.archived, true);
  assert.equal(rem.state.ingredients.find((i) => i.id === "p1")!.active, false);
  // Variant still present
  assert.ok(rem.state.ingredients.some((i) => i.id === "v1"));
});

test("khata partial payment updates party balance correctly", () => {
  let state = createInstallState();
  if (!state.categories.length) {
    state.categories.push({ id: "cat-f", name: "Food", kind: "food", sort: 1, active: true });
  }
  const partyRes = saveParty(state, {
    name: "Ahmed Traders", kind: "sale", phone: "03001234567",
    address: "", notes: "", openingPaisa: 0,
  }, "Owner");
  assert.equal(partyRes.ok, true, partyRes.ok ? "" : (partyRes as any).error); if (!partyRes.ok) return;
  state = partyRes.state;
  const partyId = partyRes.value;
  const before = partyBalance(state, partyId);

  const prod = saveProduct(state, {
    id: "prod-plain", name: "Plain Item", description: "", sku: "PL1",
    categoryId: state.categories[0]!.id, type: "other", imageId: null,
    basePricePaisa: 10000, costPricePaisa: 4000, sizes: [], flavours: [], halfAndHalf: false,
    addons: [], modifierGroups: [], trackStock: false, stockQty: 0, minStock: 0, active: true, sort: 1,
  }, "Owner");
  assert.equal(prod.ok, true); if (!prod.ok) return; state = prod.state;

  state = {
    ...state,
    cart: {
      ...state.cart,
      lines: [{ key: "k1", kind: "product", refId: "prod-plain", qty: 1, notes: "", config: {} }],
      partyId,
      idempotencyKey: "khata-partial-1",
    },
  };
  const sold = checkout(state, {
    actorId: "owner", actorName: "Owner",
    tenders: [{ method: "cash", tenderedPaisa: 4000 }], // pay 40 of 100 → 60 on khata
  });
  assert.equal(sold.ok, true, sold.ok ? "" : (sold as any).error); if (!sold.ok) return;
  state = sold.state;
  const afterSale = partyBalance(state, partyId);
  assert.ok(afterSale > before, `expected balance to rise after partial cash credit sale (before=${before}, after=${afterSale})`);
});

test("recipe product still deducts ingredients when linkedStockId is absent", () => {
  let state = createInstallState();
  if (!state.categories.length) {
    state.categories.push({ id: "cat-f", name: "Food", kind: "food", sort: 1, active: true });
  }
  // Ingredient + recipe product
  let r = saveIngredient(state, {
    id: "ing-egg", name: "Eggs", unit: "pcs", kind: "ingredient",
    stockQty: 0, avgCostPaisa: 0, minQty: 0, active: true,
  }, "Owner");
  assert.equal(r.ok, true); if (!r.ok) return; state = r.state;
  const buy = postStock(state, {
    ingredientId: "ing-egg", type: "purchase", qty: 50, adjustmentIn: true,
    unitCostPaisa: 2000, reason: "Eggs in", partyId: null, method: "cash", day: localDate(),
  }, "Owner");
  assert.equal(buy.ok, true); if (!buy.ok) return; state = buy.state;

  const prod = saveProduct(state, {
    id: "prod-egg-burger", name: "Egg Burger", description: "", sku: "EB1",
    categoryId: state.categories[0]!.id, type: "other", imageId: null,
    basePricePaisa: 25000, costPricePaisa: 8000, sizes: [], flavours: [], halfAndHalf: false,
    addons: [], modifierGroups: [], trackStock: false, stockQty: 0, minStock: 0, active: true, sort: 1,
  }, "Owner");
  assert.equal(prod.ok, true); if (!prod.ok) return; state = prod.state;
  state.recipes.push({
    id: "rec-egg", productId: "prod-egg-burger", dealId: null, sizeName: null,
    lines: [{ ingredientId: "ing-egg", qty: 2 }],
    active: true, note: "", isAdjustment: false,
  } as any);

  const beforeQty = state.ingredients.find((i) => i.id === "ing-egg")!.stockQty;
  state = {
    ...state,
    cart: {
      ...state.cart,
      lines: [{ key: "r1", kind: "product", refId: "prod-egg-burger", qty: 2, notes: "", config: {} }],
      idempotencyKey: "recipe-reg-1",
    },
  };
  const sold = checkout(state, {
    actorId: "owner", actorName: "Owner",
    tenders: [{ method: "cash", tenderedPaisa: 50000 }],
  });
  assert.equal(sold.ok, true, sold.ok ? "" : (sold as any).error); if (!sold.ok) return;
  assert.equal(sold.state.ingredients.find((i) => i.id === "ing-egg")!.stockQty, beforeQty - 4);
});

// ─── Inventory integrity gate (requireCompleteRecipes) ───────────────────────

test("checkout rejects product with no recipe when requireCompleteRecipes is on", () => {
  let state = createSeedState();
  state.settings.requireCompleteRecipes = true;
  // Add a product with no recipe and no finished-stock link
  const added = saveProduct(state, {
    id: "prod-orphan",
    name: "Orphan Item",
    description: "",
    sku: "ORPH1",
    categoryId: state.categories[0]!.id,
    type: "other",
    imageId: null,
    basePricePaisa: 10000,
    costPricePaisa: null,
    sizes: [],
    flavours: [],
    halfAndHalf: false,
    addons: [],
    modifierGroups: [],
    trackStock: false,
    stockQty: 0,
    minStock: 0,
    active: true,
    sort: 99,
    trackMode: "recipe",
  }, "Owner");
  assert.equal(added.ok, true);
  if (!added.ok) return;
  state = added.state;
  state = {
    ...state,
    cart: {
      ...state.cart,
      lines: [{ key: "o1", kind: "product", refId: "prod-orphan", qty: 1, notes: "", config: {} }],
      idempotencyKey: "orphan-1",
    },
  };
  const result = checkout(state, {
    actorId: "owner",
    actorName: "Owner",
    tenders: [{ method: "cash", tenderedPaisa: 10000 }],
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.error, /no recipe/i);
});

test("checkout allows non-tracked product when trackMode is none", () => {
  let state = createSeedState();
  state.settings.requireCompleteRecipes = true;
  const added = saveProduct(state, {
    id: "prod-service",
    name: "Service Fee",
    description: "",
    sku: "SVC1",
    categoryId: state.categories[0]!.id,
    type: "other",
    imageId: null,
    basePricePaisa: 5000,
    costPricePaisa: null,
    sizes: [],
    flavours: [],
    halfAndHalf: false,
    addons: [],
    modifierGroups: [],
    trackStock: false,
    stockQty: 0,
    minStock: 0,
    active: true,
    sort: 99,
    trackMode: "none",
  }, "Owner");
  assert.equal(added.ok, true);
  if (!added.ok) return;
  state = added.state;
  state = {
    ...state,
    cart: decart(state, "prod-service", 5000),
  };
  const result = checkout(state, {
    actorId: "owner",
    actorName: "Owner",
    tenders: [{ method: "cash", tenderedPaisa: 5000 }],
  });
  assert.equal(result.ok, true, result.ok ? "" : (result as { error: string }).error);
});

function decart(state: AppState, refId: string, tendered: number) {
  return {
    ...state.cart,
    lines: [{ key: "x1", kind: "product" as const, refId, qty: 1, notes: "", config: {} }],
    idempotencyKey: `k-${refId}`,
  };
}

test("saveProduct mirrors sizes into independent variants with stable ids", () => {
  let state = createSeedState();
  const pizza = state.products.find((p) => p.id === "prod-pizza");
  assert.ok(pizza);
  const large = pizza!.sizes.find((s) => s.name === "Large");
  assert.ok(large);
  const saved = saveProduct(state, { ...pizza!, sizes: pizza!.sizes.map((s) => ({ ...s })) }, "Owner");
  assert.equal(saved.ok, true);
  if (!saved.ok) return;
  const updated = saved.state.products.find((p) => p.id === "prod-pizza")!;
  assert.ok(updated.variants && updated.variants.length === pizza!.sizes.length);
  const largeVar = updated.variants!.find((v) => v.name === "Large");
  assert.ok(largeVar);
  assert.equal(largeVar!.id, large!.id);
  // Change only Large price via sizes — other variant prices stay tied to their size rows
  const newSizes = updated.sizes.map((s) =>
    s.name === "Large" ? { ...s, pricePaisa: s.pricePaisa + 1000 } : s,
  );
  const saved2 = saveProduct(saved.state, { ...updated, sizes: newSizes }, "Owner");
  assert.equal(saved2.ok, true);
  if (!saved2.ok) return;
  const again = saved2.state.products.find((p) => p.id === "prod-pizza")!;
  const small = again.variants!.find((v) => v.name === "Small");
  const large2 = again.variants!.find((v) => v.name === "Large");
  assert.ok(small && large2);
  assert.equal(small!.pricePaisa, pizza!.sizes.find((s) => s.name === "Small")!.pricePaisa);
  assert.equal(large2!.pricePaisa, large!.pricePaisa + 1000);
});


test("park order creates open ticket without stock deduction", () => {
  let state = createSeedState();
  const cheese = state.ingredients.find((i) => i.name.toLowerCase().includes("cheese"));
  assert.ok(cheese);
  const cheeseBefore = cheese!.stockQty;
  state = {
    ...state,
    cart: {
      ...state.cart,
      channel: "dine-in",
      tableNo: "5",
      lines: [pizzaLine("Large", ["Tikka"])],
      idempotencyKey: "park-1",
    },
  };
  const parked = parkOrder(state, { actorId: "owner", actorName: "Owner" });
  assert.equal(parked.ok, true, parked.ok ? "" : (parked as { error: string }).error);
  if (!parked.ok) return;
  state = parked.state;
  const open = state.orders.filter((o) => o.status === "open");
  assert.equal(open.length, 1);
  assert.equal(open[0]!.tableNo, "5");
  assert.equal(state.ingredients.find((i) => i.id === cheese!.id)!.stockQty, cheeseBefore);
  assert.equal(state.cart.lines.length, 0);
});

test("void order lines restores stock and records refund", () => {
  let state = createSeedState();
  const cheese = state.ingredients.find((i) => i.name.toLowerCase().includes("cheese"));
  assert.ok(cheese);
  const sold = sell(state, pizzaLine("Large", ["Tikka"]));
  assert.equal(sold.ok, true);
  if (!sold.ok) return;
  state = sold.state;
  const afterSale = state.ingredients.find((i) => i.id === cheese!.id)!.stockQty;
  const order = state.orders.find((o) => o.status === "completed")!;
  const line = order.items[0]!;
  const voided = voidOrderLines(state, {
    orderId: order.id,
    lines: [{ lineId: line.id, qty: 1 }],
    method: "cash",
    reason: "Customer returned pizza",
    actor: "Owner",
    actorRole: "owner",
  });
  assert.equal(voided.ok, true, voided.ok ? "" : (voided as { error: string }).error);
  if (!voided.ok) return;
  state = voided.state;
  const afterVoid = state.ingredients.find((i) => i.id === cheese!.id)!.stockQty;
  assert.ok(afterVoid > afterSale, `stock should restore: before void ${afterSale}, after ${afterVoid}`);
  const updated = state.orders.find((o) => o.id === order.id)!;
  assert.equal(updated.items[0]!.voidedQty, 1);
  assert.ok(updated.refunds.length >= 1);
});
