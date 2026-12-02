import { assertPaisa, businessDate, dateAtNoon, inDateRange, localDate, roundQty, uid } from "./money.ts";
import { finishedLink, formatRecipeIssues, isExplicitMode, resolveTrackMode, validateCartRecipes } from "./recipe-validation.ts";
import { exactFlavourRecipe, hasFlavourRecipes, recipeForProduct, resolveVariantId } from "./recipe-resolve.ts";
import { emptyCart } from "./seed.ts";
import { cleanBranding, resolveBranding, validateBranding } from "./branding.ts";
import { isCountUnit } from "./stock-display.ts";
import { convertUnits, dimensionOf, validatePackRules } from "./units.ts";
import type {
  OrderLine,
  PrintLogEntry,
  PrintTransport,
  AppState,
  AuditEvent,
  Cart,
  CartLine,
  CartTotals,
  Customer,
  Deal,
  Expense,
  Ingredient,
  LedgerEntry,
  LineConfig,
  Order,
  Party,
  PayMethod,
  PricedLine,
  Product,
  ProductVariant,
  Recipe,
  Result,
  Role,
  StockMovement,
} from "./types.ts";

/** Completed orders required for automatic VIP status. */
export const VIP_ORDER_THRESHOLD = 4;

/**
 * Normalize a Pakistani / local phone for matching.
 * Strips spaces, dashes, parentheses; maps +92 / 0092 / 92 prefixes to leading 0.
 * Returns empty string if nothing useful remains.
 */
export function normalizePhone(raw: string): string {
  let s = (raw ?? "").trim().replace(/[\s\-().]/g, "");
  if (!s) return "";
  if (s.startsWith("+92")) s = "0" + s.slice(3);
  else if (s.startsWith("0092")) s = "0" + s.slice(4);
  else if (s.startsWith("92") && s.length >= 12) s = "0" + s.slice(2);
  // Keep only digits
  s = s.replace(/\D/g, "");
  return s;
}

/** Case-fold and collapse internal whitespace for name matching. */
export function normalizeName(raw: string): string {
  return (raw ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Exact customer identity = normalized name + normalized phone.
 * Both must match. Phone-only or name-only is never enough.
 */
/**
 * Exact customer identity = normalized name + normalized phone.
 * Both must be non-empty and equal. Name-only (empty phones) never merges.
 */
export function findCustomerByIdentity(
  customers: Customer[],
  name: string,
  phone: string,
): Customer | undefined {
  const nName = normalizeName(name);
  const nPhone = normalizePhone(phone);
  // Require BOTH name and phone — empty phone must not merge walk-ins by name alone.
  if (!nName || !nPhone) return undefined;
  return customers.find(
    (c) => normalizeName(c.name) === nName && normalizePhone(c.phone) === nPhone,
  );
}

/**
 * Accounting rules (shop point of view):
 * - Sale party balance = what they owe us. Credit sale increases it. Their payment decreases it.
 * - Purchase party balance = what we owe them. A credit purchase increases it. Our payment decreases it.
 * - A POS credit sale posts one ledger line. Collecting it later is only a party payment, never a second sale.
 * - Cancelled orders are not sales. Cash refunds are drawer movements, not negative sales.
 * - Estimated profit = (subtotal − discount) − snapshotted cost − operating expenses.
 *   Inventory purchases hit the drawer and stock value, not the expense list.
 * - Deal price is the deal's own price. Included items are not added again.
 *   A deal with its own recipe does not also deduct component recipes.
 */

function fail(error: string): Result<never> {
  return { ok: false, error };
}

/**
 * Convert a quantity entered in entryUnit into the ingredient's stored unit.
 * Delegates to the centralized units engine. Optional packagingFactor allows
 * pack↔count when the ingredient defines how many pieces are in one pack.
 */
export function convertToIngredientUnit(
  qty: number,
  entryUnit: string,
  ingredientUnit: string,
  packagingFactor?: number | null,
  packRules?: Ingredient["packRules"],
): { qty: number; error?: string } {
  return convertUnits(qty, entryUnit, ingredientUnit, packagingFactor, packRules);
}

function audit(
  state: AppState,
  actor: string,
  action: string,
  detail: string,
  extra?: Partial<Pick<AuditEvent, "role" | "itemName" | "previousValue" | "newValue" | "quantityChanged" | "orderId" | "reason">>,
) {
  // The audit trail is never trimmed: it is the owner's only proof of who did what.
  state.audit.unshift({
    id: uid(),
    at: new Date().toISOString(),
    actor,
    action,
    detail,
    ...extra,
  });
}

export function partyBalance(state: AppState, partyId: string): number {
  return state.ledger
    .filter((entry) => entry.partyId === partyId)
    .sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id))
    .reduce((sum, entry) => sum + (entry.direction === "increase" ? entry.amountPaisa : -entry.amountPaisa), 0);
}

export function orderPaid(order: Order): number {
  return order.payments.reduce((sum, payment) => sum + payment.amountPaisa, 0);
}

export function orderRefunded(order: Order): number {
  return order.refunds.reduce((sum, refund) => sum + refund.amountPaisa, 0);
}

export function orderDue(order: Order): number {
  if (order.status !== "completed") return 0;
  const netTotal = Math.max(0, order.totalPaisa - orderRefunded(order));
  return Math.max(0, netTotal - orderPaid(order));
}

/** Anonymous dues only. Party credit lives on the ledger so it is not counted twice. */
export function orderReceivable(order: Order): number {
  if (order.status !== "completed" || order.onAccountPaisa > 0) return 0;
  return orderDue(order);
}

function productById(state: AppState, id: string): Product | undefined {
  return state.products.find((product) => product.id === id);
}

function dealById(state: AppState, id: string): Deal | undefined {
  return state.deals.find((deal) => deal.id === id);
}

function addonLookup(state: AppState, id: string): { name: string; pricePaisa: number } | null {
  for (const product of state.products) {
    const addon = product.addons.find((item) => item.id === id);
    if (addon) return { name: addon.name, pricePaisa: addon.pricePaisa };
  }
  return null;
}

function flavourExtra(product: Product, name: string): number | null {
  const flavour = product.flavours.find((item) => item.name === name);
  return flavour ? flavour.pricePaisa : null;
}

export function priceConfig(state: AppState, kind: CartLine["kind"], refId: string, config: LineConfig): { price: number } | { error: string } {
  if (kind === "deal") {
    const deal = dealById(state, refId);
    if (!deal) return { error: "That deal is no longer on the menu." };
    if (!deal.active) return { error: `${deal.title} is off the menu.` };
    const today = localDate();
    if (deal.validFrom && today < deal.validFrom) return { error: `${deal.title} is not valid yet.` };
    if (deal.validTo && today > deal.validTo) return { error: `${deal.title} has expired.` };
    for (const slot of deal.slots) {
      const picks = (config.picks ?? []).filter((pick) => pick.slotId === slot.id);
      const covered = picks.reduce((sum, pick) => sum + pick.qty, 0);
      if (covered !== slot.qty) return { error: `Finish the choices for ${slot.label}.` };
      if (slot.flavourRequired && picks.some((pick) => !pick.flavour)) {
        return { error: `Choose a flavour for ${slot.label}.` };
      }
    }
    let extra = 0;
    for (const pick of config.picks ?? []) {
      const product = productById(state, pick.productId);
      if (pick.flavour && product) {
        const upcharge = flavourExtra(product, pick.flavour);
        if (upcharge === null) return { error: `Flavour “${pick.flavour}” is not on the menu.` };
        extra += upcharge * Math.max(1, pick.qty);
      }
    }
    for (const addonId of config.addonIds ?? []) {
      const addon = addonLookup(state, addonId);
      if (!addon) return { error: "An extra on this deal was removed from the menu." };
      extra += addon.pricePaisa;
    }
    return { price: deal.pricePaisa + extra };
  }

  const product = productById(state, refId);
  if (!product) return { error: "That item is no longer on the menu." };
  if (!product.active) return { error: `${product.name} is off the menu.` };
  let price = product.basePricePaisa;
  // Sizes/variants apply to any product that has them — not pizza-only.
  if (product.sizes.length > 0) {
    if (!config.sizeName) return { error: `Choose a size for ${product.name}.` };
    const size = product.sizes.find((item) => item.name === config.sizeName);
    if (!size) return { error: `${config.sizeName} is not a size of ${product.name}.` };
    price = size.pricePaisa;
  }
  if (product.basePricePaisa === 0 && product.sizes.length === 0) {
    return { error: `Set a selling price for ${product.name} before selling it on its own.` };
  }
  const flavours = config.flavours ?? [];
  // Options required only when the product actually lists them.
  if (product.flavours.length > 0 && flavours.length === 0) {
    return { error: `Choose an option for ${product.name}.` };
  }
  if (flavours.length > 1 && !product.halfAndHalf) return { error: `${product.name} does not allow two options.` };
  if (flavours.length > 2) return { error: "Pick at most two options." };
  for (const name of flavours) {
    const upcharge = flavourExtra(product, name);
    if (upcharge === null) return { error: `Option “${name}” is not on the menu.` };
    price += upcharge;
  }
  for (const addonId of config.addonIds ?? []) {
    const addon = product.addons.find((item) => item.id === addonId);
    if (!addon) return { error: "An extra was removed from this item." };
    price += addon.pricePaisa;
  }
  for (const sel of config.modifierSelections ?? []) {
    const group = (product.modifierGroups ?? []).find((g) => g.id === sel.groupId);
    if (!group || !group.active) return { error: "A customization group is no longer available." };
    if (group.required && sel.optionIds.length < group.minSelections) {
      return { error: `Select at least ${group.minSelections} option(s) for ${group.name}.` };
    }
    if (sel.optionIds.length > group.maxSelections) {
      return { error: `Select at most ${group.maxSelections} option(s) for ${group.name}.` };
    }
    for (const optId of sel.optionIds) {
      const opt = group.options.find((o) => o.id === optId && o.active);
      if (!opt) return { error: `An option in "${group.name}" is no longer available.` };
      price += opt.pricePaisa;
    }
  }
  for (const group of product.modifierGroups ?? []) {
    if (!group.active || !group.required) continue;
    const sel = (config.modifierSelections ?? []).find((s) => s.groupId === group.id);
    if (!sel || sel.optionIds.length < group.minSelections) {
      return { error: `Choose required options for ${group.name}.` };
    }
  }
  return { price };
}

export function describeLine(state: AppState, line: CartLine): string {
  const bits: string[] = [];
  if (line.config.sizeName) bits.push(line.config.sizeName);
  if (line.config.flavours?.length) bits.push(line.config.flavours.join(" / "));
  for (const pick of line.config.picks ?? []) {
    const flavour = pick.flavour ? ` · ${pick.flavour}` : "";
    const size = pick.sizeName ? ` ${pick.sizeName}` : "";
    const qty = pick.qty > 1 ? `${pick.qty}× ` : "";
    bits.push(`${qty}${pick.label}${size}${flavour}`.trim());
  }
  for (const addonId of line.config.addonIds ?? []) {
    const addon = addonLookup(state, addonId);
    if (addon) bits.push(addon.name);
  }
  if (line.kind === "product") {
    const product = productById(state, line.refId);
    for (const sel of line.config.modifierSelections ?? []) {
      const group = (product?.modifierGroups ?? []).find((g) => g.id === sel.groupId);
      if (!group) continue;
      for (const optId of sel.optionIds) {
        const opt = group.options.find((o) => o.id === optId);
        if (opt) bits.push(opt.name);
      }
    }
  }
  if (line.notes.trim()) bits.push(line.notes.trim());
  return bits.join(" · ");
}

export function lineName(state: AppState, line: CartLine): string {
  if (line.kind === "deal") return dealById(state, line.refId)?.title ?? "Deal";
  const product = productById(state, line.refId);
  if (!product) return "Item";
  if (line.config.sizeName) return `${product.name} · ${line.config.sizeName}`;
  return product.name;
}

export function cartTotals(state: AppState, cart: Cart = state.cart): CartTotals {
  const lines: PricedLine[] = [];
  let error: string | null = null;
  let subtotal = 0;
  for (const line of cart.lines) {
    if (!Number.isInteger(line.qty) || line.qty < 1) {
      error = "Quantity must be at least 1.";
      continue;
    }
    const priced = priceConfig(state, line.kind, line.refId, line.config);
    if ("error" in priced) {
      error = priced.error;
      continue;
    }
    const lineTotal = priced.price * line.qty;
    subtotal += lineTotal;
    lines.push({
      line,
      name: lineName(state, line),
      detail: describeLine(state, line),
      unitPricePaisa: priced.price,
      lineTotalPaisa: lineTotal,
    });
  }
  const discount = Math.min(Math.max(0, cart.discountPaisa), subtotal);
  const delivery =
    cart.channel === "delivery" ? Math.max(0, cart.deliveryChargePaisa || 0) : 0;
  const taxable = subtotal - discount;
  const tax = state.settings.taxEnabled ? Math.round((taxable * state.settings.taxBps) / 10_000) : 0;
  return {
    lines,
    subtotalPaisa: subtotal,
    discountPaisa: discount,
    deliveryChargePaisa: delivery,
    taxPaisa: tax,
    totalPaisa: taxable + tax + delivery,
    error,
  };
}

export function patchCart(state: AppState, cart: Cart): Result<Cart> {
  if (!Number.isInteger(cart.discountPaisa) || cart.discountPaisa < 0) {
    return fail("Discount can't be negative.");
  }
  if (!Number.isInteger(cart.deliveryChargePaisa) || cart.deliveryChargePaisa < 0) {
    return fail("Delivery charge can't be negative.");
  }
  const next = structuredClone(state);
  next.cart = cart;
  // Clear delivery charge when not a delivery order to avoid accidental carry-over
  if (next.cart.channel !== "delivery") next.cart.deliveryChargePaisa = 0;
  if (next.cart.lines.length > 0 && !next.cart.idempotencyKey) next.cart.idempotencyKey = uid();
  if (next.cart.lines.length === 0) next.cart.idempotencyKey = "";
  const totals = cartTotals(next);
  if (next.cart.discountPaisa > totals.subtotalPaisa && totals.subtotalPaisa > 0) {
    return fail("Discount is larger than the subtotal.");
  }
  return { ok: true, state: next, value: next.cart };
}

interface CheckoutInput {
  actorId: string;
  actorName: string;
  /** Set by the app. A cashier's discount is capped by settings; omitted/owner = no cap. */
  actorRole?: Role;
  /** Owner who approved a discount above the cashier limit (recorded in the audit trail). */
  approvedBy?: string;
  tenders: { method: PayMethod; tenderedPaisa: number }[];
  at?: string;
}

/** Collect adjustment recipes that match selected modifier option IDs. */
function adjustmentRecipesFor(
  state: AppState,
  productId: string,
  selectedOptionIds: string[],
): Recipe[] {
  if (!selectedOptionIds.length) return [];
  return state.recipes.filter((r) => {
    if (!r.active || !r.isAdjustment || r.productId !== productId) return false;
    const required = r.requiredModifierOptionIds ?? [];
    if (!required.length) return false;
    return required.every((id) => selectedOptionIds.includes(id));
  });
}

interface PlannedMove {
  ingredientId: string | null;
  productId: string | null;
  qty: number;
  unitCostPaisa: number;
  totalCostPaisa: number;
}

/** Planned moves plus any configuration errors found while planning (never swallowed). */
type MoveList = PlannedMove[] & { errors: string[]; recipeRefs: { recipeId: string; version: number }[] };

function newMoveList(): MoveList {
  return Object.assign([] as PlannedMove[], { errors: [] as string[], recipeRefs: [] as { recipeId: string; version: number }[] });
}

function pushMove(state: AppState, ingredientId: string, qty: number, into: MoveList, context: string) {
  const ingredient = state.ingredients.find((item) => item.id === ingredientId);
  if (!ingredient) {
    into.errors.push(`${context}: a stock item it uses was removed. Fix the recipe before selling.`);
    return;
  }
  const unit = ingredient.avgCostPaisa;
  into.push({
    ingredientId: ingredient.id,
    productId: null,
    qty,
    unitCostPaisa: unit,
    totalCostPaisa: Math.round(Math.abs(qty) * unit),
  });
}

function pushRecipeMoves(state: AppState, recipe: Recipe, times: number, into: MoveList, context = "A recipe") {
  into.recipeRefs.push({ recipeId: recipe.id, version: recipe.version ?? 1 });
  for (const line of recipe.lines) {
    pushMove(state, line.ingredientId, -roundQty(line.qty * times), into, context);
  }
}

/** Deduct extra ingredient quantities linked to selected add-ons (e.g. Extra Cheese +50g). */
function pushAddonMoves(state: AppState, product: Product | undefined, addonIds: string[] | undefined, times: number, into: MoveList) {
  if (!product || !addonIds?.length) return;
  for (const addonId of new Set(addonIds)) {
    const addon = product.addons.find((item) => item.id === addonId);
    if (!addon?.ingredientId || !(addon.extraQty && addon.extraQty > 0)) continue;
    pushMove(state, addon.ingredientId, -roundQty(addon.extraQty * times), into, `${product.name} · ${addon.name}`);
  }
}

/** Collect selected modifier option IDs from a line config. */
function selectedModifierOptionIds(config: LineConfig): string[] {
  const ids: string[] = [];
  for (const sel of config.modifierSelections ?? []) {
    ids.push(...sel.optionIds);
  }
  return [...new Set(ids)];
}

/**
 * Apply ingredient additions / removals coming from selected modifier options
 * and from legacy addons that carry ingredientId + extraQty.
 * Also applies qtyMultiplier against base recipe lines for the matched ingredient.
 */
function pushModifierAndAddonMoves(
  state: AppState,
  product: Product | undefined,
  config: LineConfig,
  times: number,
  into: MoveList,
  baseRecipe?: Recipe,
) {
  if (!product) return;
  pushAddonMoves(state, product, config.addonIds, times, into);
  const optionIds = selectedModifierOptionIds(config);
  if (!optionIds.length) return;
  for (const group of product.modifierGroups ?? []) {
    for (const opt of group.options) {
      if (!optionIds.includes(opt.id)) continue;
      const context = `${product.name} · ${opt.name}`;
      if (opt.ingredientId && opt.ingredientQty) {
        pushMove(state, opt.ingredientId, -roundQty(opt.ingredientQty * times), into, context);
      }
      // qtyMultiplier: extra (mult-1)× of the base recipe quantity for that ingredient
      if (opt.ingredientId && opt.qtyMultiplier && opt.qtyMultiplier !== 1 && baseRecipe) {
        const baseLine = baseRecipe.lines.find((l) => l.ingredientId === opt.ingredientId);
        if (!baseLine || !(baseLine.qty > 0)) continue;
        const extraFactor = opt.qtyMultiplier - 1;
        if (extraFactor === 0) continue;
        pushMove(state, opt.ingredientId, -roundQty(baseLine.qty * extraFactor * times), into, context);
      }
    }
  }
  for (const adj of adjustmentRecipesFor(state, product.id, optionIds)) {
    pushRecipeMoves(state, adj, times, into, `${product.name} adjustment`);
  }
}

/**
 * Plan stock for ONE product line according to its single tracking mode.
 *   none     → nothing
 *   recipe   → exact variant recipe only (half-and-half: base once + each flavour at 0.5×)
 *   finished → exact mapped stock item only
 * Modifier / add-on ingredients apply in recipe and finished modes.
 * Returns true when the line is intentionally or fully covered.
 */
function consumeProductLine(
  state: AppState,
  product: Product | undefined,
  config: LineConfig,
  times: number,
  into: MoveList,
): boolean {
  if (!product) return false;
  const sizeName = config.sizeName ?? null;
  const variantId = resolveVariantId(product, config);
  const mode = resolveTrackMode(product, sizeName, state, variantId);
  const label = `${product.name}${sizeName ? ` (${sizeName})` : ""}`;

  // Explicit "Not tracked" consumes nothing at all.
  if (mode === "none" && isExplicitMode(product, sizeName, variantId)) return true;

  let covered = false;
  let primaryRecipe: Recipe | undefined;

  if (mode === "recipe") {
    const flavours = config.flavours ?? [];
    if (flavours.length === 2 && product.halfAndHalf) {
      const base = recipeForProduct(state, product.id, sizeName, null, variantId);
      primaryRecipe = base;
      if (base) {
        pushRecipeMoves(state, base, times, into, label);
        covered = true;
      }
      if (hasFlavourRecipes(state, product.id, sizeName, variantId)) {
        for (const flavour of flavours) {
          const fr = exactFlavourRecipe(state, product.id, sizeName, flavour, variantId);
          if (!fr) {
            into.errors.push(`${label}: the “${flavour}” half has no recipe for this size.`);
            continue;
          }
          pushRecipeMoves(state, fr, times * 0.5, into, label);
          covered = true;
        }
      }
    } else {
      const recipe = recipeForProduct(state, product.id, sizeName, flavours[0] ?? null, variantId);
      primaryRecipe = recipe;
      if (recipe) {
        pushRecipeMoves(state, recipe, times, into, label);
        covered = true;
      }
    }
  } else if (mode === "finished") {
    const link = finishedLink(product, sizeName, variantId);
    if (link.ingredientId) {
      const ingredient = state.ingredients.find((i) => i.id === link.ingredientId && i.active !== false);
      if (!ingredient) {
        into.errors.push(`${label}: its linked stock item is missing or archived.`);
      } else {
        pushMove(state, ingredient.id, -roundQty(times * link.perUnit), into, label);
        covered = true;
      }
    } else if (product.trackStock) {
      const unit = product.costPricePaisa ?? 0;
      into.push({ ingredientId: null, productId: product.id, qty: -times, unitCostPaisa: unit, totalCostPaisa: unit * times });
      covered = true;
    }
  }

  const before = into.length;
  pushModifierAndAddonMoves(state, product, config, times, into, primaryRecipe);
  // Auto-detected "none" (nothing configured): only modifier / add-on ingredients can cover the line.
  if (mode === "none" && into.length > before) covered = true;
  return covered;
}

function aggregateMoves(moves: PlannedMove[]): PlannedMove[] {
  const aggregated = new Map<string, PlannedMove>();
  for (const move of moves) {
    const key = `${move.ingredientId ?? ""}|${move.productId ?? ""}|${move.unitCostPaisa}`;
    const existing = aggregated.get(key);
    if (existing) {
      existing.qty = roundQty(existing.qty + move.qty);
      existing.totalCostPaisa += move.totalCostPaisa;
    } else {
      aggregated.set(key, { ...move });
    }
  }
  return [...aggregated.values()];
}

/** Plan one cart line (product or deal). Deals consume EVERY component's own recipe / stock link. */
function planLine(state: AppState, priced: PricedLine, into: MoveList): boolean {
  const times = priced.line.qty;
  if (priced.line.kind === "deal") {
    let covered = false;
    // Optional deal-level recipe = extra items only (e.g. box, free sauce). Components are still consumed.
    const dealRecipe = state.recipes.find((item) => item.active && item.dealId === priced.line.refId && !item.isAdjustment);
    if (dealRecipe) {
      pushRecipeMoves(state, dealRecipe, times, into, "Deal extras");
      covered = true;
    }
    const picks = priced.line.config.picks ?? [];
    for (const pick of picks) {
      const product = productById(state, pick.productId);
      const portion = times * Math.max(1, pick.qty);
      const pickConfig: LineConfig = {
        sizeName: pick.sizeName ?? undefined,
        flavours: pick.flavour ? [pick.flavour] : undefined,
      };
      if (consumeProductLine(state, product, pickConfig, portion, into)) covered = true;
    }
    // Deal-level extras that carry stock (add-ons chosen on the deal line)
    for (const addonId of new Set(priced.line.config.addonIds ?? [])) {
      for (const product of state.products) {
        if (product.addons.some((a) => a.id === addonId && a.ingredientId && a.extraQty)) {
          pushAddonMoves(state, product, [addonId], times, into);
          break;
        }
      }
    }
    return covered;
  }
  const product = productById(state, priced.line.refId);
  return consumeProductLine(state, product, priced.line.config, times, into);
}

interface LinePlan {
  lineKey: string;
  moves: PlannedMove[];
  recipeRefs: { recipeId: string; version: number }[];
}

function planConsumption(
  state: AppState,
  lines: PricedLine[],
): { moves: PlannedMove[]; cogs: number; partial: boolean; errors: string[]; perLine: LinePlan[] } {
  const all: PlannedMove[] = [];
  const errors: string[] = [];
  const perLine: LinePlan[] = [];
  let partial = false;
  for (const priced of lines) {
    const list = newMoveList();
    const covered = planLine(state, priced, list);
    if (!covered) partial = true;
    errors.push(...list.errors);
    const own = aggregateMoves(list);
    perLine.push({ lineKey: priced.line.key, moves: own, recipeRefs: list.recipeRefs });
    all.push(...list);
  }
  const finalMoves = aggregateMoves(all);
  const cogs = finalMoves.reduce((sum, move) => sum + move.totalCostPaisa, 0);
  return { moves: finalMoves, cogs, partial, errors: [...new Set(errors)], perLine };
}

function applyMove(state: AppState, move: Omit<StockMovement, "id">): string {
  const id = uid();
  let balanceAfter: number | null = null;
  let balanceBefore: number | null = null;
  if (move.ingredientId) {
    const ingredient = state.ingredients.find((item) => item.id === move.ingredientId);
    if (ingredient) {
      balanceBefore = ingredient.stockQty;
      if ((move.type === "purchase" || move.type === "opening") && move.qty > 0) {
        // Weighted average costing — fractional precision kept (e.g. 4.5 paisa/g).
        // Negative stock counts as zero in the value pool.
        const baseQty = Math.max(ingredient.stockQty, 0);
        const purchaseQty = move.qty;
        const valuePool = baseQty * ingredient.avgCostPaisa + move.totalCostPaisa;
        const denom = baseQty + purchaseQty;
        if (denom > 0) ingredient.avgCostPaisa = valuePool / denom;
        ingredient.stockQty = roundQty(ingredient.stockQty + purchaseQty);
      } else {
        // Wastage, sale, adjustment, return: quantity changes, average cost is preserved.
        ingredient.stockQty = roundQty(ingredient.stockQty + move.qty);
      }
      balanceAfter = ingredient.stockQty;
    }
  }
  if (move.productId) {
    const product = productById(state, move.productId);
    if (product) {
      balanceBefore = product.stockQty;
      product.stockQty = roundQty(product.stockQty + move.qty);
      balanceAfter = product.stockQty;
    }
  }
  state.stockMovements.push({ ...move, id, balanceAfter, balanceBefore });
  return id;
}

function stockWouldGoNegative(state: AppState, moves: PlannedMove[]): string | null {
  const ingredientQty = new Map(state.ingredients.map((item) => [item.id, item.stockQty]));
  const productQty = new Map(state.products.map((item) => [item.id, item.stockQty]));
  for (const move of moves) {
    if (move.ingredientId) {
      const next = roundQty((ingredientQty.get(move.ingredientId) ?? 0) + move.qty);
      ingredientQty.set(move.ingredientId, next);
      if (next < -0.0001) {
        const name = state.ingredients.find((item) => item.id === move.ingredientId)?.name ?? "An ingredient";
        return `${name} would go below zero. Turn off “block negative stock” or receive stock first.`;
      }
    }
    if (move.productId) {
      const next = roundQty((productQty.get(move.productId) ?? 0) + move.qty);
      productQty.set(move.productId, next);
      if (next < -0.0001) {
        const name = productById(state, move.productId)?.name ?? "An item";
        return `${name} would go below zero.`;
      }
    }
  }
  return null;
}

export function checkout(state: AppState, input: CheckoutInput): Result<{ orderId: string; changePaisa: number; duplicate: boolean }> {
  const key = state.cart.idempotencyKey;
  if (key) {
    const existing = state.orders.find((order) => order.idempotencyKey === key);
    if (existing) {
      const next = structuredClone(state);
      next.cart = emptyCart();
      return { ok: true, state: next, value: { orderId: existing.id, changePaisa: 0, duplicate: true } };
    }
  }
  const totals = cartTotals(state);
  if (totals.error) return fail(totals.error);
  if (totals.lines.length === 0) return fail("The cart is empty.");
  if (state.cart.discountPaisa > totals.subtotalPaisa) return fail("Discount is larger than the subtotal.");
  const discountError = assertPaisa(state.cart.discountPaisa, "Discount");
  if (discountError) return fail(discountError);
  if (input.actorRole === "cashier" && state.cart.discountPaisa > 0) {
    const maxPercent = Math.max(0, Math.min(100, state.settings.cashierMaxDiscountPercent ?? 100));
    // integer maths: discount/subtotal > maxPercent/100
    if (state.cart.discountPaisa * 100 > totals.subtotalPaisa * maxPercent) {
      return fail(`Discount is above ${maxPercent}%. The owner must approve a bigger discount.`);
    }
  }
  const saleDay = businessDate(input.at ?? new Date().toISOString());
  if (isDayClosed(state, saleDay)) {
    return fail(`Day ${saleDay} is already closed. The owner must reopen the day before more sales.`);
  }
  if (state.cart.channel === "delivery" && !state.cart.phone.trim()) {
    return fail("Delivery needs a phone number.");
  }

  const enabled = new Set(state.settings.paymentMethods.filter((method) => method.enabled).map((method) => method.id));
  let remaining = totals.totalPaisa;
  let change = 0;
  const payments: Order["payments"] = [];
  const at = input.at ?? new Date().toISOString();
  const tenders = [...input.tenders].sort((a, b) => Number(a.method === "cash") - Number(b.method === "cash"));
  for (const tender of tenders) {
    const error = assertPaisa(tender.tenderedPaisa, "Payment");
    if (error) return fail(error);
    if (tender.tenderedPaisa === 0) continue;
    if (!enabled.has(tender.method)) return fail("That payment method is turned off.");
    const applied = Math.min(tender.tenderedPaisa, remaining);
    if (tender.method === "cash") change += tender.tenderedPaisa - applied;
    else if (tender.tenderedPaisa > remaining) return fail("Card and wallet can't be more than the amount due.");
    if (applied > 0) {
      payments.push({ id: uid(), method: tender.method, amountPaisa: applied, at });
      remaining -= applied;
    }
  }
  if (remaining > 0 && !state.cart.partyId && !state.cart.customerName.trim()) {
    return fail("Add a customer name, or choose a credit party, for the unpaid balance.");
  }
  if (remaining > 0 && state.cart.partyId) {
    const party = state.parties.find((item) => item.id === state.cart.partyId);
    if (!party || party.kind !== "sale") return fail("Put unpaid bills on a customer credit party, not a supplier.");
  }

  // Mandatory recipe / inventory integrity gate (business layer — not UI-only).
  const recipeGate = validateCartRecipes(state, totals.lines);
  if (!recipeGate.ok) {
    return fail(formatRecipeIssues(recipeGate.issues));
  }

  const planned = planConsumption(state, totals.lines);
  if (planned.errors.length) return fail(planned.errors.slice(0, 4).join(" "));
  if (state.settings.blockNegativeStock) {
    const blocked = stockWouldGoNegative(state, planned.moves);
    if (blocked) return fail(blocked);
  }

  const next = structuredClone(state);
  const orderId = uid();
  const number = `PP-${String(next.meta.nextOrder).padStart(4, "0")}`;
  next.meta.nextOrder += 1;
  let customerId = next.cart.customerId;
  if (!customerId && next.cart.customerName.trim()) {
    const name = next.cart.customerName.trim();
    const phone = next.cart.phone.trim();
    // Exact identity: normalized name + normalized phone. Never merge on phone alone.
    const found = findCustomerByIdentity(next.customers, name, phone);
    if (found) {
      customerId = found.id;
      // Optionally refresh address if the cart has a newer one and existing is empty
      if (next.cart.address.trim() && !found.address.trim()) {
        const idx = next.customers.findIndex((c) => c.id === found.id);
        if (idx >= 0) next.customers[idx] = { ...found, address: next.cart.address.trim() };
      }
    } else {
      customerId = uid();
      next.customers.push({
        id: customerId,
        name,
        phone,
        address: next.cart.address.trim(),
        notes: "",
        manualTags: [],
        partyId: next.cart.partyId,
        createdAt: at,
      });
    }
  }

  const order: Order = {
    id: orderId,
    number,
    createdAt: at,
    status: "completed",
    channel: next.cart.channel,
    tableNo: next.cart.tableNo.trim(),
    customerId,
    customerName: next.cart.customerName.trim(),
    phone: next.cart.phone.trim(),
    address: next.cart.address.trim(),
    notes: next.cart.notes.trim(),
    partyId: remaining > 0 ? next.cart.partyId : null,
    onAccountPaisa: remaining > 0 && next.cart.partyId ? remaining : 0,
    subtotalPaisa: totals.subtotalPaisa,
    discountPaisa: totals.discountPaisa,
    deliveryChargePaisa: totals.deliveryChargePaisa,
    taxPaisa: totals.taxPaisa,
    totalPaisa: totals.totalPaisa,
    cogsPaisa: planned.cogs,
    cogsPartial: planned.partial,
    items: totals.lines.map((priced) => {
      const own = planned.perLine.find((entry) => entry.lineKey === priced.line.key);
      return {
      id: uid(),
      consumption: (own?.moves ?? []).map((m) => ({ ...m })),
      recipeRefs: own?.recipeRefs ?? [],
      kind: priced.line.kind,
      refId: priced.line.refId,
      name: priced.name,
      qty: priced.line.qty,
      unitPricePaisa: priced.unitPricePaisa,
      lineTotalPaisa: priced.lineTotalPaisa,
      notes: priced.line.notes,
      detail: priced.detail,
      config: priced.line.config,
    };
    }),
    payments,
    refunds: [],
    cashierId: input.actorId,
    cashierName: input.actorName,
    idempotencyKey: key || uid(),
    cancelReason: "",
    cancelledAt: null,
  };
  next.orders.push(order);
  const deductionParts: string[] = [];
  for (const move of planned.moves) {
    applyMove(next, {
      at,
      ingredientId: move.ingredientId,
      productId: move.productId,
      type: "sale",
      qty: move.qty,
      unitCostPaisa: move.unitCostPaisa,
      totalCostPaisa: move.totalCostPaisa,
      method: "none",
      partyId: null,
      orderId,
      reason: `Sale ${number}`,
      actor: input.actorName,
    });
    const ing = move.ingredientId ? next.ingredients.find((i) => i.id === move.ingredientId) : null;
    const prod = move.productId ? next.products.find((p) => p.id === move.productId) : null;
    const name = ing
      ? [ing.brand, ing.name, ing.sizeLabel].filter(Boolean).join(" · ") || ing.name
      : prod?.name ?? "Item";
    const unit = ing?.unit ?? "";
    deductionParts.push(`${name}: ${move.qty} ${unit}`.trim());
  }
  if (order.onAccountPaisa > 0 && order.partyId) {
    next.ledger.push({
      id: uid(),
      partyId: order.partyId,
      at,
      type: "credit_sale",
      direction: "increase",
      amountPaisa: order.onAccountPaisa,
      method: "none",
      description: `Credit sale ${number}`,
      orderId,
      reversalOf: null,
      reversed: false,
    });
  }
  // Primary sale audit — action must stay "sale" so till approval / recovery tests and reports find it.
  // Approver is the real owner displayName from resolveApproval (never a hardcoded "Owner").
  const saleDetail = input.approvedBy
    ? `${number} · ${order.totalPaisa} · approved by ${input.approvedBy}`
    : `${number} · ${order.totalPaisa}`;
  audit(next, input.actorName, "sale", saleDetail, {
    orderId,
    itemName: order.items.map((i) => i.name).slice(0, 3).join(", "),
    reason: input.approvedBy ? `Discount approved by ${input.approvedBy}` : "POS Sale",
    role: input.actorRole,
  });
  if (deductionParts.length > 0) {
    audit(next, input.actorName, "Stock Deducted Automatically", `Order ${number} · ${deductionParts.slice(0, 6).join("; ")}${input.approvedBy ? ` · approved by ${input.approvedBy}` : ""}`, {
      orderId,
      itemName: order.items.map((i) => i.name).slice(0, 3).join(", "),
      quantityChanged: deductionParts.slice(0, 6).join("; "),
      reason: "POS Sale",
    });
  }
  next.cart = emptyCart();
  return { ok: true, state: next, value: { orderId, changePaisa: change, duplicate: false } };
}

export function collectOrderPayment(
  state: AppState,
  orderId: string,
  method: PayMethod,
  amountPaisa: number,
  actor: string,
): Result<string> {
  const error = assertPaisa(amountPaisa, "Payment");
  if (error) return fail(error);
  if (amountPaisa === 0) return fail("Enter an amount.");
  const payDay = businessDate();
  if (isDayClosed(state, payDay)) return fail(`Day ${payDay} is already closed. The owner must reopen it first.`);
  const next = structuredClone(state);
  const order = next.orders.find((item) => item.id === orderId);
  if (!order || order.status !== "completed") return fail("That bill can't take a payment.");
  if (order.onAccountPaisa > 0) return fail("This balance is on the party ledger. Receive it there so it isn't counted twice.");
  const due = orderDue(order);
  if (amountPaisa > due) return fail("That is more than the balance due.");
  order.payments.push({ id: uid(), method, amountPaisa, at: new Date().toISOString() });
  audit(next, actor, "payment", `${order.number} · ${amountPaisa}`);
  return { ok: true, state: next, value: order.id };
}


const moveKey = (m: { ingredientId: string | null; productId: string | null }) => `${m.ingredientId ?? ""}|${m.productId ?? ""}`;

/** Restore whatever stock of an order has been sold but not yet reversed. Idempotent. */
function reverseOutstandingSale(next: AppState, orderId: string, at: string, reason: string, actor: string) {
  const sales = next.stockMovements.filter((m) => m.orderId === orderId && m.type === "sale");
  const pending = new Map<string, number>();
  for (const sale of sales) pending.set(moveKey(sale), roundQty((pending.get(moveKey(sale)) ?? 0) - sale.qty));
  for (const rev of next.stockMovements.filter((m) => m.orderId === orderId && m.type === "reversal")) {
    pending.set(moveKey(rev), roundQty((pending.get(moveKey(rev)) ?? 0) - rev.qty));
  }
  for (const sale of sales) {
    const key = moveKey(sale);
    const want = -sale.qty;
    const take = Math.min(want, pending.get(key) ?? 0);
    if (!(take > 0.0000001)) continue;
    pending.set(key, roundQty((pending.get(key) ?? 0) - take));
    applyMove(next, {
      at,
      ingredientId: sale.ingredientId,
      productId: sale.productId,
      type: "reversal",
      qty: roundQty(take),
      unitCostPaisa: sale.unitCostPaisa,
      totalCostPaisa: Math.round((sale.totalCostPaisa * take) / want),
      method: "none",
      partyId: null,
      orderId,
      reason,
      reversalOf: sale.id,
      actor,
    });
  }
}

/**
 * Restore the stock of voided units from the line's ORIGINAL consumption snapshot.
 * Cumulative maths guarantees that voiding every unit restores the exact original total.
 */
function restoreFromSnapshot(
  next: AppState,
  order: Order,
  line: OrderLine,
  qtyBefore: number,
  qtyAfter: number,
  at: string,
  reason: string,
  actor: string,
): number {
  let costBack = 0;
  for (const entry of line.consumption ?? []) {
    const cum = (k: number) => roundQty((-entry.qty * k) / line.qty);
    const delta = roundQty(cum(qtyAfter) - cum(qtyBefore));
    if (!(delta > 0)) continue;
    const original = next.stockMovements.find(
      (m) => m.orderId === order.id && m.type === "sale" && moveKey(m) === moveKey(entry) && m.unitCostPaisa === entry.unitCostPaisa,
    );
    const total = Math.round(delta * entry.unitCostPaisa);
    costBack += total;
    applyMove(next, {
      at,
      ingredientId: entry.ingredientId,
      productId: entry.productId,
      type: "reversal",
      qty: delta,
      unitCostPaisa: entry.unitCostPaisa,
      totalCostPaisa: total,
      method: "none",
      partyId: null,
      orderId: order.id,
      reason,
      reversalOf: original?.id ?? null,
      lineId: line.id,
      actor,
    });
  }
  return costBack;
}

export function cancelOrder(
  state: AppState,
  orderId: string,
  reason: string,
  actor: string,
  actorRole?: Role,
): Result<string> {
  const clean = reason.trim();
  if (clean.length < 3) return fail("Say why this bill is being cancelled.");
  if (actorRole === "cashier" && state.settings.cashierCanCancel === false) {
    return fail("Only the owner can cancel a bill. Ask the owner to approve it.");
  }
  const next = structuredClone(state);
  const order = next.orders.find((item) => item.id === orderId);
  if (!order) return fail("Bill not found.");
  if (order.status === "cancelled") return fail("This bill is already cancelled.");
  const orderDay = localDate(order.createdAt);
  if (isDayClosed(state, orderDay)) {
    return fail(`Day ${orderDay} is closed. Reopen the day first (owner) before cancelling this bill.`);
  }
  const at = new Date().toISOString();
  const wasOpen = order.status === "open";
  order.status = "cancelled";
  order.cancelReason = clean;
  order.cancelledAt = at;
  // Open tickets never took payment or stock — just close them.
  if (!wasOpen) {
    // Refund only what has not already been refunded by earlier partial voids.
    let outstanding =
      order.payments.reduce((sum, payment) => sum + payment.amountPaisa, 0) -
      order.refunds.reduce((sum, refund) => sum + refund.amountPaisa, 0);
    for (const payment of order.payments) {
      const give = Math.min(payment.amountPaisa, Math.max(0, outstanding));
      if (give <= 0) continue;
      order.refunds.push({ id: uid(), method: payment.method, amountPaisa: give, at });
      outstanding -= give;
    }
    // Restore exactly what is still outstanding from THIS order's sale movements
    // (sold minus anything already restored by earlier line voids). Never uses the current recipe.
    reverseOutstandingSale(next, order.id, at, `Cancel ${order.number}: ${clean}`, actor);
    for (const entry of next.ledger.filter((item) => item.orderId === order.id && !item.reversed)) {
      entry.reversed = true;
      next.ledger.push({
        id: uid(),
        partyId: entry.partyId,
        at,
        type: "refund",
        direction: entry.direction === "increase" ? "decrease" : "increase",
        amountPaisa: entry.amountPaisa,
        method: "none",
        description: `Reversal of ${order.number}`,
        orderId: order.id,
        reversalOf: entry.id,
        reversed: false,
      });
    }
  }
  audit(
    next,
    actor,
    wasOpen ? "Open ticket cancelled" : "Order cancelled — stock restored",
    `${order.number}: ${clean}`,
    {
      orderId: order.id,
      itemName: order.items.map((i) => i.name).slice(0, 3).join(", "),
      reason: clean,
    },
  );
  return { ok: true, state: next, value: order.id };
}

/**
 * Park the current cart as an open ticket (dine-in table / hold).
 * No payment, no stock deduction, not counted in sales until settled.
 */
export function parkOrder(
  state: AppState,
  input: { actorId: string; actorName: string; existingOrderId?: string | null },
): Result<string> {
  const totals = cartTotals(state);
  if (totals.error) return fail(totals.error);
  if (totals.lines.length === 0) return fail("The cart is empty.");
  const saleDay = businessDate();
  if (isDayClosed(state, saleDay)) {
    return fail(`Day ${saleDay} is already closed. The owner must reopen the day first.`);
  }
  const next = structuredClone(state);
  const at = new Date().toISOString();
  const items = totals.lines.map((priced) => ({
    id: uid(),
    kind: priced.line.kind,
    refId: priced.line.refId,
    name: priced.name,
    qty: priced.line.qty,
    unitPricePaisa: priced.unitPricePaisa,
    lineTotalPaisa: priced.lineTotalPaisa,
    notes: priced.line.notes,
    detail: priced.detail,
    config: priced.line.config,
    voidedQty: 0,
  }));

  if (input.existingOrderId) {
    const order = next.orders.find((o) => o.id === input.existingOrderId);
    if (!order) return fail("Open ticket not found.");
    if (order.status !== "open") return fail("Only an open ticket can be updated this way.");
    order.items = items;
    order.subtotalPaisa = totals.subtotalPaisa;
    order.discountPaisa = totals.discountPaisa;
    order.deliveryChargePaisa = totals.deliveryChargePaisa;
    order.taxPaisa = totals.taxPaisa;
    order.totalPaisa = totals.totalPaisa;
    order.channel = next.cart.channel;
    order.tableNo = next.cart.tableNo.trim();
    order.customerName = next.cart.customerName.trim();
    order.phone = next.cart.phone.trim();
    order.address = next.cart.address.trim();
    order.notes = next.cart.notes.trim();
    order.partyId = next.cart.partyId;
    order.updatedAt = at;
    order.cashierId = input.actorId;
    order.cashierName = input.actorName;
    next.cart = emptyCart();
    audit(next, input.actorName, "Open ticket updated", `${order.number} · ${order.tableNo || "no table"}`);
    return { ok: true, state: next, value: order.id };
  }

  const orderId = uid();
  const number = `PP-${String(next.meta.nextOrder).padStart(4, "0")}`;
  next.meta.nextOrder += 1;
  next.orders.push({
    id: orderId,
    number,
    createdAt: at,
    updatedAt: at,
    settledAt: null,
    status: "open",
    channel: next.cart.channel,
    tableNo: next.cart.tableNo.trim(),
    customerId: next.cart.customerId,
    customerName: next.cart.customerName.trim(),
    phone: next.cart.phone.trim(),
    address: next.cart.address.trim(),
    notes: next.cart.notes.trim(),
    partyId: next.cart.partyId,
    onAccountPaisa: 0,
    subtotalPaisa: totals.subtotalPaisa,
    discountPaisa: totals.discountPaisa,
    deliveryChargePaisa: totals.deliveryChargePaisa,
    taxPaisa: totals.taxPaisa,
    totalPaisa: totals.totalPaisa,
    cogsPaisa: 0,
    cogsPartial: false,
    items,
    payments: [],
    refunds: [],
    cashierId: input.actorId,
    cashierName: input.actorName,
    idempotencyKey: next.cart.idempotencyKey || uid(),
    cancelReason: "",
    cancelledAt: null,
  });
  next.cart = emptyCart();
  audit(next, input.actorName, "Open ticket parked", `${number} · ${next.orders.at(-1)?.tableNo || "no table"}`);
  return { ok: true, state: next, value: orderId };
}

/** Load an open ticket back into the cart for editing. */
export function loadOpenOrderToCart(state: AppState, orderId: string): Result<string> {
  const next = structuredClone(state);
  const order = next.orders.find((o) => o.id === orderId);
  if (!order) return fail("Ticket not found.");
  if (order.status !== "open") return fail("Only open tickets can be loaded into the cart.");
  if (next.cart.lines.length > 0) return fail("Clear or park the current cart first.");
  next.cart = {
    lines: order.items.map((item) => ({
      key: uid(),
      kind: item.kind,
      refId: item.refId,
      qty: item.qty,
      notes: item.notes,
      config: item.config,
    })),
    channel: order.channel,
    tableNo: order.tableNo,
    customerId: order.customerId,
    customerName: order.customerName,
    phone: order.phone,
    address: order.address,
    notes: order.notes,
    discountPaisa: order.discountPaisa,
    deliveryChargePaisa: order.deliveryChargePaisa,
    partyId: order.partyId,
    idempotencyKey: order.idempotencyKey || uid(),
  };
  // Remove open shell — will be re-parked or settled as a new completion from cart
  order.status = "cancelled";
  order.cancelReason = "Merged back into cart for editing";
  order.cancelledAt = new Date().toISOString();
  audit(next, "system", "Open ticket loaded to cart", order.number, { orderId: order.id });
  return { ok: true, state: next, value: order.id };
}

/**
 * Void part of a completed order: restore stock for those lines, record refund.
 * Does not require cancelling the whole bill.
 */
export function voidOrderLines(
  state: AppState,
  input: {
    orderId: string;
    lines: { lineId: string; qty: number }[];
    method: PayMethod;
    reason: string;
    actor: string;
    actorRole?: Role;
  },
): Result<{ refundPaisa: number }> {
  const clean = input.reason.trim();
  if (clean.length < 3) return fail("Say why items are being voided.");
  if (input.actorRole === "cashier" && state.settings.cashierCanCancel === false) {
    return fail("Only the owner can void items. Ask the owner to approve it.");
  }
  const next = structuredClone(state);
  const order = next.orders.find((o) => o.id === input.orderId);
  if (!order) return fail("Bill not found.");
  if (order.status !== "completed") return fail("Only a completed bill can have line voids.");
  const orderDay = localDate(order.createdAt);
  if (isDayClosed(state, orderDay)) {
    return fail(`Day ${orderDay} is closed. Reopen the day first before voiding items.`);
  }

  let refundPaisa = 0;
  const at = new Date().toISOString();
  const voidPriced: PricedLine[] = [];
  const seenLines = new Set<string>();

  for (const req of input.lines) {
    if (seenLines.has(req.lineId)) return fail("The same line was listed twice. Combine the quantities.");
    seenLines.add(req.lineId);
    if (!Number.isInteger(req.qty) || req.qty < 1) return fail("Void quantity must be at least 1.");
    const line = order.items.find((i) => i.id === req.lineId);
    if (!line) return fail("Line not found on this bill.");
    const already = line.voidedQty ?? 0;
    const remaining = line.qty - already;
    if (req.qty > remaining) return fail(`Cannot void more than ${remaining} of ${line.name}.`);
    line.voidedQty = already + req.qty;
    const portion = req.qty / line.qty;
    refundPaisa += Math.round(line.lineTotalPaisa * portion);
    voidPriced.push({
      line: {
        key: line.id,
        kind: line.kind,
        refId: line.refId,
        qty: req.qty,
        notes: line.notes,
        config: line.config,
      },
      name: line.name,
      detail: line.detail,
      unitPricePaisa: line.unitPricePaisa,
      lineTotalPaisa: Math.round(line.lineTotalPaisa * portion),
    });
  }

  if (refundPaisa <= 0) return fail("Nothing to refund.");
  const paid = orderPaid(order);
  const alreadyRefunded = order.refunds.reduce((s, r) => s + r.amountPaisa, 0);
  if (refundPaisa > paid - alreadyRefunded + order.onAccountPaisa) {
    // Allow refund up to amount still economically on the bill
  }

  // Restore stock for voided quantities only, from each line's ORIGINAL sale snapshot.
  let cogsBack = 0;
  let legacyLines = 0;
  for (const req of input.lines) {
    const line = order.items.find((i) => i.id === req.lineId)!;
    if (line.consumption) {
      cogsBack += restoreFromSnapshot(next, order, line, line.voidedQty! - req.qty, line.voidedQty!, at, `Void lines ${order.number}: ${clean}`, input.actor);
    } else {
      legacyLines += 1;
    }
  }
  if (legacyLines > 0) {
    // Orders sold before snapshots existed: best effort from the current recipe, flagged in the audit trail.
    const legacyPriced = voidPriced.filter((p) => !order.items.find((i) => i.id === p.line.key)?.consumption);
    const planned = planConsumption(next, legacyPriced);
    for (const move of planned.moves) {
      applyMove(next, {
        at,
        ingredientId: move.ingredientId,
        productId: move.productId,
        type: "reversal",
        qty: -move.qty,
        unitCostPaisa: move.unitCostPaisa,
        totalCostPaisa: move.totalCostPaisa,
        method: "none",
        partyId: null,
        orderId: order.id,
        reason: `Void lines ${order.number} (older bill, restored from current recipe): ${clean}`,
        actor: input.actor,
      });
    }
    cogsBack += planned.cogs;
    audit(next, input.actor, "Legacy void restored from current recipe", `${order.number}: bill predates exact stock snapshots`, { orderId: order.id });
  }
  order.cogsPaisa = Math.max(0, order.cogsPaisa - cogsBack);

  order.refunds.push({
    id: uid(),
    method: input.method,
    amountPaisa: refundPaisa,
    at,
    note: clean,
  });

  // If credit sale, reduce party receivable proportionally when voiding
  if (order.onAccountPaisa > 0 && order.partyId) {
    const creditCut = Math.min(order.onAccountPaisa, refundPaisa);
    if (creditCut > 0) {
      order.onAccountPaisa -= creditCut;
      next.ledger.push({
        id: uid(),
        partyId: order.partyId,
        at,
        type: "refund",
        direction: "decrease",
        amountPaisa: creditCut,
        method: "none",
        description: `Line void ${order.number}: ${clean}`,
        orderId: order.id,
        reversalOf: null,
        reversed: false,
      });
    }
  }

  audit(next, input.actor, "Line void — stock restored", `${order.number} · refund ${refundPaisa} · ${clean}`, {
    orderId: order.id,
    reason: clean,
    quantityChanged: input.lines.map((l) => `${l.qty}`).join(","),
  });
  return { ok: true, state: next, value: { refundPaisa } };
}

function skuTaken(state: AppState, sku: string, exceptId: string): boolean {
  return state.products.some((product) => product.sku.toLowerCase() === sku.toLowerCase() && product.id !== exceptId);
}

export function saveProduct(state: AppState, product: Product, actor: string): Result<string> {
  const name = product.name.trim();
  if (name.length < 2) return fail("Give the item a name.");
  if (!state.categories.some((category) => category.id === product.categoryId)) return fail("Pick a category.");
  const priceError = assertPaisa(product.basePricePaisa, "Price");
  if (priceError) return fail(priceError);
  if (product.costPricePaisa !== null) {
    const costError = assertPaisa(product.costPricePaisa, "Cost");
    if (costError) return fail(costError);
  }
  for (const size of product.sizes) {
    if (!size.name.trim()) return fail("Every size needs a name.");
    const error = assertPaisa(size.pricePaisa, size.name);
    if (error) return fail(error);
  }
  for (const flavour of product.flavours) {
    if (!flavour.name.trim()) return fail("Every flavour needs a name.");
    const error = assertPaisa(flavour.pricePaisa, flavour.name);
    if (error) return fail(error);
  }
  for (const addon of product.addons) {
    if (!addon.name.trim()) return fail("Every extra needs a name.");
    const error = assertPaisa(addon.pricePaisa, addon.name);
    if (error) return fail(error);
  }
  // Any product may have sizes / options / addons — not pizza-only.
  // If sizes are listed, at least one is required; otherwise a plain selling price is fine.
  if (product.sizes.length === 0 && product.basePricePaisa === 0) {
    return fail("Set a selling price, or add at least one size/variant with a price.");
  }
  const next = structuredClone(state);
  const id = product.id || uid();
  const sku = product.sku.trim() || `IT-${id.slice(0, 6).toUpperCase()}`;
  if (skuTaken(next, sku, id)) return fail("That item code is already used.");
  const duplicate = next.products.find(
    (item) => item.id !== id && item.categoryId === product.categoryId && item.name.trim().toLowerCase() === name.toLowerCase(),
  );
  if (duplicate) return fail("An item in this category already uses that name.");
  for (const group of product.modifierGroups ?? []) {
    if (!group.name.trim()) return fail("Every customization group needs a name.");
    if (group.minSelections < 0 || group.maxSelections < group.minSelections) {
      return fail(`Invalid selection limits on group "${group.name}".`);
    }
    for (const opt of group.options) {
      if (!opt.name.trim()) return fail(`Every option in "${group.name}" needs a name.`);
      const err = assertPaisa(opt.pricePaisa, opt.name);
      if (err) return fail(err);
    }
  }
  // Drinks are stocked as whole bottles (NO.), never as ml. Validate stock links on drink sizes.
  const prevProduct = next.products.find((item) => item.id === id);
  const drinkSizes = product.sizes.map((size) => ({ ...size }));
  if (product.type === "drink") {
    const prevLink = (sizeId: string) => prevProduct?.sizes.find((x) => x.id === sizeId)?.ingredientId ?? null;
    for (const size of drinkSizes) {
      if (!size.ingredientId) continue;
      const stockItem = next.ingredients.find((i) => i.id === size.ingredientId);
      if (!stockItem) return fail(`${size.name}: the linked stock item no longer exists.`);
      const changed = prevLink(size.id) !== size.ingredientId;
      const dim = dimensionOf(stockItem.unit);
      if (changed && (dim === "mass" || dim === "volume")) {
        return fail(`${size.name}: bottles are stocked in NO., not ${stockItem.unit}. Pick a quantity-based item such as “${[stockItem.brand, stockItem.name, size.name].filter(Boolean).join(" ")}” or add one in Stock.`);
      }
      if (isCountUnit(stockItem.unit) && size.extraQty !== undefined && !Number.isInteger(size.extraQty)) {
        return fail(`${size.name}: pieces per sale must be a whole number (1 for a single bottle).`);
      }
    }
    // New drink (or new size) with no link: create / reuse the stock item for this brand + size, once.
    const hasRecipe = state.recipes.some((r) => r.active && r.productId === id);
    if (!product.trackMode && !hasRecipe && !product.linkedStockId) {
      for (const size of drinkSizes) {
        if (size.ingredientId || prevProduct?.sizes.some((x) => x.id === size.id)) continue;
        const made = findOrCreateDrinkIngredient(next, name, size.name.trim(), size.pricePaisa);
        if (!made.ok) return fail(made.error);
        size.ingredientId = made.id;
        size.extraQty = undefined;
      }
      if (product.sizes.length === 0 && !prevProduct) {
        const made = findOrCreateDrinkIngredient(next, name, "", product.basePricePaisa);
        if (!made.ok) return fail(made.error);
        product = { ...product, linkedStockId: made.id };
      }
    }
  }
  product = { ...product, sizes: drinkSizes };
  // Keep sizes and first-class variants in sync (stable ids from NamedPrice.id).
  const variants: ProductVariant[] = (product.sizes ?? []).map((size, index) => {
    const existing = product.variants?.find((v) => v.id === size.id || v.name === size.name);
    const linked = size.ingredientId ?? existing?.linkedStockId ?? product.linkedStockId ?? null;
    // Recomputed on every save so it can't go stale: explicit product mode wins, then a stock link, else recipe.
    const inferredMode =
      product.trackMode ??
      (linked ? "finished" : product.trackStock ? "finished" : (existing?.trackMode === "none" ? "none" : "recipe"));
    return {
      id: size.id || existing?.id || uid(),
      productId: id,
      name: size.name.trim(),
      sku: existing?.sku || `${sku}-${size.name.trim().toUpperCase().replace(/\s+/g, "").slice(0, 8) || index}`,
      pricePaisa: size.pricePaisa,
      costPricePaisa: existing?.costPricePaisa ?? product.costPricePaisa,
      trackMode: inferredMode,
      linkedStockId: linked,
      sort: existing?.sort ?? index,
      active: existing?.active ?? true,
    };
  });
  const saved: Product = {
    ...product,
    id,
    name,
    sku,
    description: product.description.trim(),
    sizes: product.sizes,
    variants,
    flavours: product.flavours,
    halfAndHalf: product.halfAndHalf && product.flavours.length > 0,
    addons: product.addons,
    modifierGroups: product.modifierGroups ?? [],
    stockQty: product.trackStock ? product.stockQty : 0,
    prepNotes: product.prepNotes?.trim() || undefined,
    linkedStockId: product.linkedStockId?.trim() || null,
    trackMode: product.trackMode,
  };
  const index = next.products.findIndex((item) => item.id === id);
  if (index >= 0) {
    const previous = next.products[index]!;
    if (saved.trackStock && saved.stockQty !== previous.stockQty) {
      next.stockMovements.push({
        id: uid(),
        at: new Date().toISOString(),
        ingredientId: null,
        productId: id,
        type: "adjustment",
        qty: roundQty(saved.stockQty - previous.stockQty),
        unitCostPaisa: saved.costPricePaisa ?? 0,
        totalCostPaisa: 0,
        method: "none",
        partyId: null,
        orderId: null,
        reason: "Count updated on the item form",
      });
    }
    next.products[index] = saved;
  } else {
    if (saved.trackStock && saved.stockQty !== 0) {
      next.stockMovements.push({
        id: uid(),
        at: new Date().toISOString(),
        ingredientId: null,
        productId: id,
        type: "adjustment",
        qty: saved.stockQty,
        unitCostPaisa: saved.costPricePaisa ?? 0,
        totalCostPaisa: 0,
        method: "none",
        partyId: null,
        orderId: null,
        reason: "Opening count on the item form",
      });
    }
    next.products.push(saved);
  }
  audit(next, actor, index >= 0 ? "edit-item" : "add-item", name);
  return { ok: true, state: next, value: id };
}

function productReferenced(state: AppState, id: string): boolean {
  if (state.orders.some((order) => order.items.some((item) => item.refId === id))) return true;
  if (state.deals.some((deal) => deal.slots.some((slot) => slot.productId === id || slot.choiceProductIds.includes(id)))) {
    return true;
  }
  return state.recipes.some((recipe) => recipe.productId === id);
}

export function removeProduct(state: AppState, id: string, actor: string): Result<{ archived: boolean }> {
  const next = structuredClone(state);
  const product = next.products.find((item) => item.id === id);
  if (!product) return fail("Item not found.");
  if (productReferenced(next, id)) {
    product.active = false;
    audit(next, actor, "archive-item", product.name);
    return { ok: true, state: next, value: { archived: true } };
  }
  next.products = next.products.filter((item) => item.id !== id);
  audit(next, actor, "delete-item", product.name);
  return { ok: true, state: next, value: { archived: false } };
}

/** Create or update a menu category. Kind drives POS tab grouping. */
export function saveCategory(
  state: AppState,
  input: { id?: string; name: string; kind: import("./types.ts").CategoryKind; sort?: number; active?: boolean },
  actor: string,
): Result<string> {
  const name = (input.name ?? "").trim();
  if (name.length < 2) return fail("Category name must be at least 2 characters.");
  const kind = input.kind || "other";
  const next = structuredClone(state);
  const id = input.id?.trim() || uid();
  const existing = next.categories.find((c) => c.id === id);
  if (existing) {
    existing.name = name;
    existing.kind = kind;
    if (input.sort !== undefined) existing.sort = input.sort;
    if (input.active !== undefined) existing.active = input.active;
    audit(next, actor, "edit-category", name);
  } else {
    if (next.categories.some((c) => c.name.trim().toLowerCase() === name.toLowerCase())) {
      return fail("A category with that name already exists.");
    }
    next.categories.push({
      id,
      name,
      kind,
      sort: input.sort ?? next.categories.length + 1,
      active: input.active ?? true,
    });
    audit(next, actor, "add-category", name);
  }
  return { ok: true, state: next, value: id };
}

/** Soft-hide a category (does not delete products). */
export function archiveCategory(state: AppState, id: string, actor: string): Result<string> {
  const next = structuredClone(state);
  const cat = next.categories.find((c) => c.id === id);
  if (!cat) return fail("Category not found.");
  cat.active = false;
  audit(next, actor, "archive-category", cat.name);
  return { ok: true, state: next, value: id };
}

export function saveDeal(state: AppState, deal: Deal, actor: string): Result<string> {
  const title = deal.title.trim();
  if (title.length < 2) return fail("Give the deal a title.");
  const priceError = assertPaisa(deal.pricePaisa, "Deal price");
  if (priceError) return fail(priceError);
  if (deal.compareAtPaisa !== null) {
    const compareError = assertPaisa(deal.compareAtPaisa, "Compare price");
    if (compareError) return fail(compareError);
  }
  if (deal.slots.length === 0) return fail("Add what the deal includes.");
  for (const slot of deal.slots) {
    if (!slot.label.trim()) return fail("Each included row needs a label.");
    if (!Number.isInteger(slot.qty) || slot.qty < 1) return fail("Included quantity must be at least 1.");
    if (slot.mode === "fixed" && !slot.productId) return fail(`Pick the item for “${slot.label}”.`);
    if (slot.mode === "pizza" && !slot.sizeName) return fail(`Pick a size for “${slot.label}”.`);
    if (slot.mode === "choice" && slot.choiceProductIds.length === 0) return fail(`Add choices for “${slot.label}”.`);
  }
  if (deal.validFrom && deal.validTo && deal.validFrom > deal.validTo) return fail("The end date is before the start date.");
  const next = structuredClone(state);
  const id = deal.id || uid();
  const duplicate = next.deals.find((item) => item.id !== id && item.title.trim().toLowerCase() === title.toLowerCase());
  if (duplicate) return fail("A deal with that title already exists.");
  const saved: Deal = { ...deal, id, title, description: deal.description.trim(), notes: deal.notes.trim() };
  const index = next.deals.findIndex((item) => item.id === id);
  if (index >= 0) next.deals[index] = saved;
  else next.deals.push(saved);
  audit(next, actor, index >= 0 ? "edit-deal" : "add-deal", title);
  return { ok: true, state: next, value: id };
}

export function removeDeal(state: AppState, id: string, actor: string): Result<{ archived: boolean }> {
  const next = structuredClone(state);
  const deal = next.deals.find((item) => item.id === id);
  if (!deal) return fail("Deal not found.");
  const used = next.orders.some((order) => order.items.some((item) => item.refId === id));
  if (used) {
    deal.active = false;
    audit(next, actor, "archive-deal", deal.title);
    return { ok: true, state: next, value: { archived: true } };
  }
  next.deals = next.deals.filter((item) => item.id !== id);
  next.recipes = next.recipes.filter((recipe) => recipe.dealId !== id);
  audit(next, actor, "delete-deal", deal.title);
  return { ok: true, state: next, value: { archived: false } };
}

export function saveCustomer(state: AppState, customer: Customer, actor: string): Result<string> {
  const name = customer.name.trim();
  if (name.length < 2) return fail("Customer name is required.");
  const next = structuredClone(state);
  const id = customer.id || uid();
  const nName = normalizeName(name);
  const nPhone = normalizePhone(customer.phone);
  // Conflict only when both name and phone match another record (exact identity).
  // Same phone with a different name is allowed — they are different people.
  if (nName && nPhone) {
    const clash = next.customers.find(
      (item) =>
        item.id !== id &&
        normalizeName(item.name) === nName &&
        normalizePhone(item.phone) === nPhone,
    );
    if (clash) return fail("A customer with that exact name and phone already exists.");
  }
  // Strip any manually forced VIP tag — VIP is derived from completed order count only.
  const manualTags = (customer.manualTags ?? []).filter((t) => t.toUpperCase() !== "VIP");
  const saved: Customer = {
    ...customer,
    id,
    name,
    phone: customer.phone.trim(),
    address: customer.address.trim(),
    notes: customer.notes.trim(),
    manualTags,
    createdAt: customer.createdAt || new Date().toISOString(),
  };
  const index = next.customers.findIndex((item) => item.id === id);
  if (index >= 0) next.customers[index] = saved;
  else next.customers.push(saved);
  audit(next, actor, "customer", name);
  return { ok: true, state: next, value: id };
}

/** True when the customer has at least VIP_ORDER_THRESHOLD completed (non-cancelled) orders. */
export function isVipCustomer(state: AppState, customerId: string | null | undefined): boolean {
  if (!customerId) return false;
  const completed = state.orders.filter(
    (order) => order.status === "completed" && order.customerId === customerId,
  ).length;
  return completed >= VIP_ORDER_THRESHOLD;
}

export function customerStats(state: AppState, customerId: string, now = new Date()) {
  const settings = state.settings;
  const orders = state.orders.filter((order) => order.status === "completed" && order.customerId === customerId);
  const days = new Set(orders.map((order) => businessDate(order.createdAt)));
  const spend = orders.reduce((sum, order) => sum + order.subtotalPaisa - order.discountPaisa, 0);
  const sorted = [...orders].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const first = sorted[0]?.createdAt ?? null;
  const last = sorted[sorted.length - 1]?.createdAt ?? null;
  const windowStart = new Date(now);
  windowStart.setDate(windowStart.getDate() - settings.tagFrequentDays);
  const recentDays = new Set(
    orders.filter((order) => new Date(order.createdAt) >= windowStart).map((order) => businessDate(order.createdAt)),
  );
  const counts = new Map<string, number>();
  for (const order of orders) {
    for (const item of order.items) counts.set(item.name, (counts.get(item.name) ?? 0) + item.qty);
  }
  const favourite = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
  const customer = state.customers.find((item) => item.id === customerId);
  const tags = new Set((customer?.manualTags ?? []).filter((t) => t.toUpperCase() !== "VIP"));
  // VIP is strictly derived from completed order count (4+). Not spend, not manual tags.
  if (orders.length >= VIP_ORDER_THRESHOLD) tags.add("VIP");
  if (recentDays.size >= settings.tagFrequentMinDays) tags.add("Frequent");
  const inactiveCutoff = new Date(now);
  inactiveCutoff.setDate(inactiveCutoff.getDate() - settings.tagInactiveDays);
  if (last && new Date(last) < inactiveCutoff) tags.add("Inactive");
  const newCutoff = new Date(now);
  newCutoff.setDate(newCutoff.getDate() - settings.tagNewDays);
  if (!first || new Date(first) >= newCutoff) tags.add("New");
  return {
    visits: orders.length,
    distinctDays: days.size,
    recentDays: recentDays.size,
    spendPaisa: spend,
    first,
    last,
    favourite,
    tags: [...tags],
  };
}

export function saveParty(
  state: AppState,
  input: { id?: string; name: string; kind: Party["kind"]; phone: string; address: string; notes: string; openingPaisa: number },
  actor: string,
): Result<string> {
  const name = input.name.trim();
  if (name.length < 2) return fail("Party name is required.");
  const openingError = assertPaisa(Math.abs(input.openingPaisa), "Opening balance");
  if (!Number.isInteger(input.openingPaisa) || openingError) return fail(openingError ?? "Opening balance is invalid.");
  const next = structuredClone(state);
  const existing = input.id ? next.parties.find((party) => party.id === input.id) : undefined;
  if (existing) {
    if (existing.kind !== input.kind && next.ledger.some((entry) => entry.partyId === existing.id)) {
      return fail("This party already has ledger history, so its type can't change.");
    }
    existing.name = name;
    existing.kind = input.kind;
    existing.phone = input.phone.trim();
    existing.address = input.address.trim();
    existing.notes = input.notes.trim();
    audit(next, actor, "edit-party", name);
    return { ok: true, state: next, value: existing.id };
  }
  const id = uid();
  const party: Party = {
    id,
    name,
    kind: input.kind,
    phone: input.phone.trim(),
    address: input.address.trim(),
    notes: input.notes.trim(),
    createdAt: new Date().toISOString(),
    active: true,
  };
  next.parties.push(party);
  if (input.openingPaisa !== 0) {
    next.ledger.push({
      id: uid(),
      partyId: id,
      at: party.createdAt,
      type: "opening",
      direction: input.openingPaisa > 0 ? "increase" : "decrease",
      amountPaisa: Math.abs(input.openingPaisa),
      method: "none",
      description: "Opening balance",
      orderId: null,
      reversalOf: null,
      reversed: false,
    });
  }
  audit(next, actor, "add-party", name);
  return { ok: true, state: next, value: id };
}

/** Archive a party. Ledger history and balance are kept. Cannot archive if balance is non-zero unless forced by owner note. */
export function archiveParty(state: AppState, partyId: string, actor: string, force = false): Result<string> {
  const next = structuredClone(state);
  const party = next.parties.find((p) => p.id === partyId);
  if (!party) return fail("Party not found.");
  if (party.active === false) return fail("Already archived.");
  const balance = partyBalance(next, partyId);
  if (balance !== 0 && !force) {
    return fail(
      `Balance is still ${balance > 0 ? "outstanding" : "in credit"} (${Math.abs(balance) / 100} Rs). Clear the balance first, or force-archive as owner.`,
    );
  }
  party.active = false;
  audit(next, actor, "archive-party", party.name);
  return { ok: true, state: next, value: partyId };
}

export function restoreParty(state: AppState, partyId: string, actor: string): Result<string> {
  const next = structuredClone(state);
  const party = next.parties.find((p) => p.id === partyId);
  if (!party) return fail("Party not found.");
  if (party.active !== false) return fail("Party is already active.");
  party.active = true;
  audit(next, actor, "restore-party", party.name);
  return { ok: true, state: next, value: partyId };
}

export function postLedger(
  state: AppState,
  input: {
    partyId: string;
    type: "customer_payment" | "supplier_payment" | "purchase" | "credit_sale" | "adjustment";
    amountPaisa: number;
    method: LedgerEntry["method"];
    description: string;
    day: string;
    direction?: "increase" | "decrease";
  },
  actor: string,
): Result<string> {
  const amountError = assertPaisa(input.amountPaisa, "Amount");
  if (amountError) return fail(amountError);
  if (input.amountPaisa === 0) return fail("Enter an amount.");
  if (input.description.trim().length < 3) return fail("Add a short note so this entry can be traced.");
  const at = dateAtNoon(input.day);
  if (!at) return fail("That date is not valid.");
  if (isDayClosed(state, input.day)) return fail(`Day ${input.day} is closed. Reopen it first (owner).`);
  const next = structuredClone(state);
  const party = next.parties.find((item) => item.id === input.partyId);
  if (!party) return fail("Party not found.");
  let direction: LedgerEntry["direction"];
  if (input.type === "customer_payment") {
    if (party.kind !== "sale") return fail("Customer payments belong on a sale party.");
    direction = "decrease";
  } else if (input.type === "supplier_payment") {
    if (party.kind !== "purchase") return fail("Supplier payments belong on a purchase party.");
    direction = "decrease";
  } else if (input.type === "purchase" || input.type === "credit_sale") {
    if (input.type === "purchase" && party.kind !== "purchase") return fail("Purchases belong on a supplier.");
    if (input.type === "credit_sale" && party.kind !== "sale") return fail("Credit sales belong on a customer party.");
    direction = "increase";
  } else {
    if (!input.direction) return fail("Choose whether this adjustment increases or decreases the balance.");
    direction = input.direction;
  }
  if (direction === "decrease" && (input.type === "customer_payment" || input.type === "supplier_payment")) {
    const balance = partyBalance(next, party.id);
    if (input.amountPaisa > balance) return fail("That payment is more than the current balance. Use an adjustment if you mean to go past zero.");
  }
  const id = uid();
  next.ledger.push({
    id,
    partyId: party.id,
    at,
    type: input.type,
    direction,
    amountPaisa: input.amountPaisa,
    method: input.method,
    description: input.description.trim(),
    orderId: null,
    reversalOf: null,
    reversed: false,
  });
  audit(next, actor, input.type, `${party.name} · ${input.amountPaisa}`);
  return { ok: true, state: next, value: id };
}

const normText = (value?: string | null) => (value ?? "").trim().toLowerCase().replace(/\s+/g, " ");

/** Stock identity: brand (or name) + size. Pepsi 500ml and Pepsi 1.5L are different; two "Pepsi 500ml" are not allowed. */
const ingredientIdentity = (item: Pick<Ingredient, "name" | "brand" | "sizeLabel">) =>
  `${normText(item.brand || item.name)}|${normText(item.name)}|${normText(item.sizeLabel)}`;

function findDrinkIngredient(state: AppState, brand: string, size: string): Ingredient | undefined {
  return state.ingredients.find(
    (item) => normText(item.brand || item.name) === normText(brand) && normText(item.sizeLabel) === normText(size),
  );
}

/**
 * Find the stock item for a drink brand + size, or create it (quantity-based, NO./bottles, zero stock).
 * Idempotent: saving the same drink again never creates a second record. Returns an error if the
 * matching item exists but is archived (restore it instead of duplicating).
 */
function findOrCreateDrinkIngredient(
  next: AppState,
  brand: string,
  size: string,
  sellingPricePaisa: number | null,
): { ok: true; id: string; created: boolean } | { ok: false; error: string } {
  const existing = findDrinkIngredient(next, brand, size);
  if (existing) {
    if (existing.active === false) return { ok: false, error: `${brand} ${size} already exists in stock but is archived. Restore it instead of creating another.` };
    return { ok: true, id: existing.id, created: false };
  }
  const id = uid();
  next.ingredients.push({
    id,
    name: brand.trim(),
    brand: brand.trim(),
    sizeLabel: size.trim() || undefined,
    unit: "pcs",
    purchaseUnit: "pcs",
    kind: "direct",
    category: "Drinks",
    stockQty: 0,
    avgCostPaisa: 0,
    minQty: 0,
    active: true,
    sellingPricePaisa,
    parentId: null,
  });
  return { ok: true, id, created: true };
}

/**
 * One-click helper for an EXISTING drink: create (or reuse) the bottle stock item for every size
 * that has no stock link yet, and link it. Safe to press repeatedly: no duplicates are created.
 */
export function linkDrinkStock(state: AppState, productId: string, actor: string): Result<number> {
  const next = structuredClone(state);
  const product = next.products.find((p) => p.id === productId);
  if (!product) return fail("That menu item no longer exists.");
  if (next.recipes.some((r) => r.active && r.productId === productId)) {
    return fail("This item has a recipe. Remove the recipe first, or keep it as a recipe item.");
  }
  let linked = 0;
  if (product.sizes.length === 0) {
    if (product.linkedStockId) return fail("This drink is already linked to a stock item.");
    const made = findOrCreateDrinkIngredient(next, product.name, "", product.basePricePaisa);
    if (!made.ok) return fail(made.error);
    product.linkedStockId = made.id;
    linked = 1;
  } else {
    for (const size of product.sizes) {
      if (size.ingredientId) continue;
      const made = findOrCreateDrinkIngredient(next, product.name, size.name.trim(), size.pricePaisa);
      if (!made.ok) return fail(made.error);
      size.ingredientId = made.id;
      size.extraQty = undefined;
      const variant = product.variants?.find((v) => v.id === size.id || v.name === size.name);
      if (variant) {
        variant.linkedStockId = made.id;
        if (!product.trackMode) variant.trackMode = "finished";
      }
      linked += 1;
    }
  }
  if (linked === 0) return fail("Every size already has a stock item.");
  audit(next, actor, "drink stock linked", `${product.name}: ${linked} size(s) linked to bottle stock`, { itemName: product.name });
  return { ok: true, state: next, value: linked };
}

export function saveIngredient(state: AppState, ingredient: Ingredient, actor: string): Result<string> {
  const name = ingredient.name.trim();
  if (name.length < 2) return fail("Ingredient name is required.");
  if (!ingredient.unit.trim()) return fail("Add a unit, such as g or pcs.");
  if (ingredient.conversionFactor !== undefined && ingredient.conversionFactor <= 0) {
    return fail("Conversion factor must be greater than zero.");
  }
  if (ingredient.packagingFactor != null && !(ingredient.packagingFactor > 0)) {
    return fail("Packaging factor must be greater than zero.");
  }
  const packError = validatePackRules(ingredient.packRules);
  if (packError) return fail(packError);
  if (!Number.isFinite(ingredient.stockQty) || ingredient.stockQty < 0) {
    return fail("Opening quantity can't be negative.");
  }
  if (!(ingredient.avgCostPaisa >= 0) || !Number.isFinite(ingredient.avgCostPaisa)) {
    return fail("Cost can't be negative.");
  }
  // Unit sanity: purchase unit and stock unit must measure the same kind of thing.
  const purchaseUnit = ingredient.purchaseUnit?.trim();
  if (purchaseUnit) {
    const a = dimensionOf(ingredient.unit);
    const b = dimensionOf(purchaseUnit);
    if (a && b && a !== "pack" && b !== "pack" && a !== b) {
      return fail(`Purchase unit (${purchaseUnit}) and stock unit (${ingredient.unit}) don't match. Weight items use KG → g; piece items use NO. → NO.`);
    }
  }
  if (isCountUnit(ingredient.unit) && !Number.isInteger(ingredient.stockQty)) {
    return fail("Piece-based items (NO., bottles, eggs) must be whole numbers.");
  }
  const next = structuredClone(state);
  const id = ingredient.id || uid();
  const isNew = !next.ingredients.some((item) => item.id === id);
  const previous = next.ingredients.find((item) => item.id === id);
  // One stock record per brand + name + size.
  if (isNew || (previous && ingredientIdentity(previous) !== ingredientIdentity({ name, brand: ingredient.brand, sizeLabel: ingredient.sizeLabel }))) {
    const key = ingredientIdentity({ name, brand: ingredient.brand, sizeLabel: ingredient.sizeLabel });
    const clash = next.ingredients.find((item) => item.id !== id && ingredientIdentity(item) === key);
    if (clash) {
      return fail(`${[clash.brand, clash.name, clash.sizeLabel].filter(Boolean).join(" ")} already exists${clash.active === false ? " (archived — restore it)" : ""}. Use that item or change the brand / size.`);
    }
  }
  // A unit change after stock was recorded would silently turn 10 KG into 10 g.
  if (previous && previous.unit.trim() !== ingredient.unit.trim() && next.stockMovements.some((m) => m.ingredientId === id)) {
    return fail("The unit can't be changed after stock has been recorded. Create a new item with the right unit.");
  }
  const saved: Ingredient = {
    ...ingredient,
    id,
    name,
    unit: ingredient.unit.trim(),
    purchaseUnit: ingredient.purchaseUnit?.trim() || undefined,
    conversionFactor: ingredient.conversionFactor,
    category: ingredient.category,
    kind: ingredient.kind || "ingredient",
    sku: ingredient.sku?.trim() || undefined,
    notes: ingredient.notes?.trim() || undefined,
    stockQty: roundQty(ingredient.stockQty),
    reorderLevel: ingredient.reorderLevel,
    productionRecipeId: ingredient.productionRecipeId ?? null,
    parentId: ingredient.parentId ?? null,
    brand: ingredient.brand?.trim() || undefined,
    sizeLabel: ingredient.sizeLabel?.trim() || undefined,
    sellingPricePaisa: ingredient.sellingPricePaisa ?? null,
    supplier: ingredient.supplier?.trim() || undefined,
    barcode: ingredient.barcode?.trim() || undefined,
    expiryDate: ingredient.expiryDate || null,
  };
  const index = next.ingredients.findIndex((item) => item.id === id);
  if (index >= 0) {
    // Never overwrite live stock or weighted-average cost from the form.
    saved.stockQty = next.ingredients[index]!.stockQty;
    saved.avgCostPaisa = next.ingredients[index]!.avgCostPaisa;
    next.ingredients[index] = saved;
  } else {
    const openingQty = roundQty(ingredient.stockQty);
    const openingCost = ingredient.avgCostPaisa;
    saved.stockQty = 0;
    saved.avgCostPaisa = 0;
    next.ingredients.push(saved);
    // Quantity typed on a NEW item is real opening stock: it goes through the ledger, never straight into the balance.
    if (openingQty > 0) {
      applyMove(next, {
        at: new Date().toISOString(),
        ingredientId: id,
        productId: null,
        type: "opening",
        qty: openingQty,
        unitCostPaisa: openingCost,
        totalCostPaisa: Math.round(openingQty * openingCost),
        method: "none",
        partyId: null,
        orderId: null,
        reason: "Opening stock",
        actor,
      });
    }
  }
  const label = [saved.brand, saved.name, saved.sizeLabel].filter(Boolean).join(" · ") || name;
  audit(next, actor, isNew ? "Stock item created" : "Stock item edited", label, {
    itemName: label,
    previousValue: previous ? `${previous.unit} · min ${previous.minQty}` : undefined,
    newValue: `${saved.unit} · min ${saved.minQty}`,
    reason: isNew ? "New stock item" : "Details updated",
  });
  return { ok: true, state: next, value: id };
}

/** Names of recipes / products / modifiers that still reference this stock item. */
export function ingredientUsage(state: AppState, id: string): string[] {
  const out: string[] = [];
  for (const r of state.recipes) {
    if (r.lines.some((l) => l.ingredientId === id)) {
      const name = r.productId ? state.products.find((p) => p.id === r.productId)?.name : state.deals.find((d) => d.id === r.dealId)?.title;
      out.push(`recipe ${name ?? r.id}${r.sizeName ? ` (${r.sizeName})` : ""}`);
    }
  }
  for (const p of state.products) {
    if (p.linkedStockId === id || p.sizes.some((x) => x.ingredientId === id) || p.addons.some((a) => a.ingredientId === id)) out.push(`product ${p.name}`);
    else if (p.modifierGroups?.some((g) => g.options.some((o) => o.ingredientId === id))) out.push(`product ${p.name}`);
  }
  return out;
}

export function removeIngredient(state: AppState, id: string, actor: string): Result<{ archived: boolean }> {
  const next = structuredClone(state);
  const ingredient = next.ingredients.find((item) => item.id === id);
  if (!ingredient) return fail("Ingredient not found.");
  const label = [ingredient.brand, ingredient.name, ingredient.sizeLabel].filter(Boolean).join(" · ") || ingredient.name;
  const usedBy = ingredientUsage(next, id);
  const hasHistory = next.stockMovements.some((move) => move.ingredientId === id);
  if (usedBy.length > 0 && !hasHistory) {
    return fail(`${label} is still used by ${usedBy.slice(0, 3).join(", ")}${usedBy.length > 3 ? ` and ${usedBy.length - 3} more` : ""}. Remove it there first.`);
  }
  // Also protect if any variant still points at this parent.
  const hasChildren = next.ingredients.some((item) => item.parentId === id && item.active);
  if (hasHistory || hasChildren) {
    // Past stock records (or live variants) point at this item, so hide it instead of erasing history.
    ingredient.active = false;
    audit(next, actor, "Stock item archived", label, {
      itemName: label,
      reason: hasChildren ? "Has active variants" : "Has stock movement history",
    });
    return { ok: true, state: next, value: { archived: true } };
  }
  next.ingredients = next.ingredients.filter((item) => item.id !== id);
  for (const recipe of next.recipes) {
    recipe.lines = recipe.lines.filter((line) => line.ingredientId !== id);
  }
  audit(next, actor, "Stock item deleted", label, { itemName: label, reason: "Permanently removed" });
  return { ok: true, state: next, value: { archived: false } };
}

/**
 * Correct a stock discrepancy: the user enters the ACTUAL counted quantity (in the item's stock unit).
 * The system records previous quantity, new quantity, difference and reason as one ledger movement.
 */
export function adjustStockTo(
  state: AppState,
  input: { ingredientId: string; actualQty: number; reason: string; day: string },
  actor: string,
): Result<{ previousQty: number; newQty: number; difference: number }> {
  const item = state.ingredients.find((i) => i.id === input.ingredientId);
  if (!item) return fail("Choose a stock item first.");
  if (!Number.isFinite(input.actualQty) || input.actualQty < 0) return fail("The counted quantity can't be negative.");
  const actual = roundQty(input.actualQty);
  const difference = roundQty(actual - item.stockQty);
  if (difference === 0) return fail("The counted quantity matches the system. Nothing to adjust.");
  const result = postStock(
    state,
    {
      ingredientId: item.id,
      type: "adjustment",
      qty: Math.abs(difference),
      adjustmentIn: difference > 0,
      unitCostPaisa: 0,
      reason: `${input.reason.trim()} (counted ${actual}, system had ${item.stockQty})`,
      partyId: null,
      method: "none",
      day: input.day,
    },
    actor,
  );
  if (!result.ok) return result as Result<never>;
  return { ok: true, state: result.state, value: { previousQty: item.stockQty, newQty: actual, difference } };
}

export function postStock(
  state: AppState,
  input: {
    ingredientId: string;
    type: "purchase" | "purchase_return" | "out" | "wastage" | "adjustment";
    qty: number;
    adjustmentIn: boolean;
    /** Supplier invoice / purchase reference. */
    reference?: string;
    unitCostPaisa: number;
    /** Exact total paid for this purchase (paisa). Preferred over qty * unitCost to avoid rounding drift. */
    totalCostPaisa?: number;
    reason: string;
    partyId: string | null;
    method: StockMovement["method"];
    day: string;
  },
  actor: string,
): Result<string> {
  if (!(input.qty > 0)) return fail("Quantity must be greater than zero.");
  if (input.reason.trim().length < 3) return fail("A reason is required for every stock change.");
  const at = dateAtNoon(input.day);
  if (!at) return fail("That date is not valid.");

  const next = structuredClone(state);
  if (!input.ingredientId || !input.ingredientId.trim()) {
    return fail("Select an ingredient before saving stock.");
  }
  const ingredient = next.ingredients.find((item) => item.id === input.ingredientId);
  if (!ingredient) {
    return fail("Ingredient not found. It may have been removed — refresh the list and pick an active ingredient.");
  }
  if (!ingredient.active) {
    return fail(`${ingredient.name} is archived. Restore it before adding stock.`);
  }
  if (isCountUnit(ingredient.unit) && !Number.isInteger(input.qty)) {
    return fail(`${ingredient.name} is counted in whole pieces. Enter a whole number.`);
  }
  let qty = roundQty(input.qty);
  const type: StockMovement["type"] = input.type;
  if (input.type === "out" || input.type === "wastage" || input.type === "purchase_return") qty = -qty;
  if (input.type === "adjustment") qty = input.adjustmentIn ? qty : -qty;

  // Purchase total: prefer exact totalCostPaisa from the UI (what was actually paid).
  // Never recompute total as round(unitCost) * qty — that drifts (e.g. Rs 225 → Rs 250).
  let total: number;
  let unitCost: number;
  if (input.type === "purchase") {
    if (input.totalCostPaisa !== undefined && input.totalCostPaisa !== null) {
      const totalError = assertPaisa(input.totalCostPaisa, "Total paid");
      if (totalError) return fail(totalError);
      if (input.totalCostPaisa <= 0) return fail("Enter the total amount paid.");
      total = input.totalCostPaisa;
      unitCost = total / Math.abs(qty);
    } else {
      const costError = assertPaisa(input.unitCostPaisa, "Unit cost");
      if (costError || input.unitCostPaisa === 0) return fail(costError ?? "Enter the unit cost.");
      unitCost = input.unitCostPaisa;
      total = Math.round(Math.abs(qty) * unitCost);
    }
    if (unitCost > 10_000_000) {
      return fail("Unit cost looks too high. Enter total paid for the whole quantity, not a per-gram price in the wrong unit.");
    }
    if (total > 500_000_000) {
      return fail("Purchase total exceeds Rs 50,00,000 — check quantity units (kg vs g) and amount.");
    }
  } else {
    unitCost = ingredient.avgCostPaisa;
    total = Math.round(Math.abs(qty) * unitCost);
  }
  if (qty < 0 && next.settings.blockNegativeStock && ingredient.stockQty + qty < -0.0001) {
    return fail(`${ingredient.name} would go below zero.`);
  }
  if (input.method === "credit") {
    if (!input.partyId) return fail("Choose the supplier this credit purchase is from.");
    const party = next.parties.find((item) => item.id === input.partyId);
    if (!party || party.kind !== "purchase") return fail("Credit purchases must use a supplier party.");
    next.ledger.push({
      id: uid(),
      partyId: party.id,
      at,
      type: "purchase",
      direction: "increase",
      amountPaisa: total,
      method: "none",
      description: input.reason.trim(),
      orderId: null,
      reversalOf: null,
      reversed: false,
    });
  }
  applyMove(next, {
    at,
    ingredientId: ingredient.id,
    productId: null,
    type,
    qty,
    unitCostPaisa: unitCost,
    totalCostPaisa: input.type === "purchase" ? total : 0,
    method: input.method,
    partyId: input.partyId,
    orderId: null,
    reason: input.reason.trim(),
    reference: input.reference?.trim() || undefined,
    actor,
  });
  const label = [ingredient.brand, ingredient.name, ingredient.sizeLabel].filter(Boolean).join(" · ") || ingredient.name;
  const actionLabel =
    input.type === "purchase"
      ? "Stock purchased"
      : input.type === "purchase_return"
        ? "Purchase returned to supplier"
        : input.type === "wastage"
        ? "Stock wasted"
        : input.type === "out"
          ? "Stock decreased"
          : input.adjustmentIn
            ? "Stock adjusted up"
            : "Stock adjusted down";
  audit(next, actor, actionLabel, `${label}: ${qty > 0 ? "+" : ""}${qty} ${ingredient.unit}`, {
    itemName: label,
    quantityChanged: `${qty > 0 ? "+" : ""}${qty} ${ingredient.unit}`,
    reason: input.reason.trim(),
  });
  return { ok: true, state: next, value: ingredient.id };
}

export function saveRecipe(state: AppState, recipe: Recipe, actor: string): Result<string> {
  if (!recipe.productId && !recipe.dealId) return fail("Attach the recipe to a product or a deal.");
  if (recipe.productId && recipe.dealId) return fail("A recipe is for a product or a deal, not both.");
  if (recipe.lines.length === 0) return fail("Add at least one ingredient.");
  const product = recipe.productId ? state.products.find((p) => p.id === recipe.productId) : undefined;
  if (recipe.productId && !product) return fail("That menu product no longer exists.");
  if (recipe.dealId && !state.deals.some((d) => d.id === recipe.dealId)) return fail("That deal no longer exists.");

  // Resolve the variant this recipe belongs to (stable id, never just a display name).
  let variantId = recipe.variantId ?? null;
  if (product) {
    if (variantId && !(product.variants ?? []).some((v) => v.id === variantId) && !product.sizes.some((x) => x.id === variantId)) {
      return fail(`That size does not belong to ${product.name}.`);
    }
    if (!variantId && recipe.sizeName) {
      const v = product.variants?.find((x) => x.name === recipe.sizeName) ?? undefined;
      const s2 = product.sizes.find((x) => x.name === recipe.sizeName);
      variantId = v?.id ?? s2?.id ?? null;
      if (!variantId) return fail(`${recipe.sizeName} is not a size of ${product.name}.`);
    }
    if (!variantId && !recipe.isAdjustment && (product.sizes.length > 0 || (product.variants?.length ?? 0) > 0)) {
      return fail(`Choose which size of ${product.name} this recipe is for. Each size needs its own recipe.`);
    }
  }

  // Lines: known ingredient, positive qty, one line per ingredient, explicit unit converted to the stock unit.
  const seen = new Set<string>();
  const lines: Recipe["lines"] = [];
  for (const line of recipe.lines) {
    const ingredient = state.ingredients.find((item) => item.id === line.ingredientId);
    if (!ingredient) return fail("An ingredient on this recipe was removed.");
    if (seen.has(line.ingredientId)) {
      return fail(`${ingredient.name} is listed twice. Combine it into one line so the quantity is clear.`);
    }
    seen.add(line.ingredientId);
    let qty = line.qty;
    let entryQty = line.entryQty;
    let entryUnit = line.entryUnit;
    if (entryUnit && entryQty !== undefined) {
      const converted = convertToIngredientUnit(entryQty, entryUnit, ingredient.unit, ingredient.packagingFactor, ingredient.packRules);
      if (converted.error) return fail(`${ingredient.name}: ${converted.error}`);
      qty = converted.qty;
    } else {
      entryQty = undefined;
      entryUnit = undefined;
    }
    if (!recipe.isAdjustment && !(qty > 0)) return fail("Recipe quantities must be greater than zero.");
    if (recipe.isAdjustment && qty === 0) return fail("Adjustment quantity cannot be zero.");
    if (!Number.isFinite(qty)) return fail("Recipe quantities must be numbers.");
    lines.push({ ...line, qty: roundQty(qty), entryQty, entryUnit });
  }

  const id = recipe.id || uid();
  // Only one active recipe per product + size + flavour (or deal) + modifier combination.
  const comboKey = (r: Recipe, vId: string | null) =>
    [r.productId ?? "", r.dealId ?? "", vId ?? r.sizeName ?? "", r.flavourName ?? "", r.isAdjustment ? "adj" : "base", [...(r.requiredModifierOptionIds ?? [])].sort().join(",")].join("|");
  if (recipe.active) {
    const mine = comboKey(recipe, variantId);
    const clash = state.recipes.find((r) => r.active && r.id !== id && comboKey(r, r.variantId ?? null) === mine);
    if (clash) {
      return fail(
        `There is already an active recipe for ${product?.name ?? "this deal"}${recipe.sizeName ? ` (${recipe.sizeName})` : ""}${recipe.flavourName ? ` · ${recipe.flavourName}` : ""}. Edit that one instead.`,
      );
    }
  }
  const next = structuredClone(state);
  const prev = next.recipes.find((item) => item.id === id);
  const saved: Recipe = {
    ...recipe,
    id,
    variantId,
    flavourName: recipe.flavourName ?? null,
    requiredModifierOptionIds: recipe.requiredModifierOptionIds ?? [],
    isAdjustment: !!recipe.isAdjustment,
    lines,
    note: recipe.note.trim(),
    version: prev ? (prev.version ?? 1) + 1 : 1,
  };
  const index = next.recipes.findIndex((item) => item.id === id);
  if (index >= 0) next.recipes[index] = saved;
  else next.recipes.push(saved);
  audit(next, actor, "recipe", `${product?.name ?? "Deal"}${recipe.sizeName ? ` (${recipe.sizeName})` : ""} v${saved.version}`, {
    itemName: product?.name,
    previousValue: prev ? prev.lines.map((l) => `${l.ingredientId}:${l.qty}`).join(", ") : undefined,
    newValue: lines.map((l) => `${l.ingredientId}:${l.qty}`).join(", "),
    reason: prev ? "Recipe updated (past sales keep their own snapshot)" : "Recipe created",
  });
  return { ok: true, state: next, value: id };
}

/* ------------------------------------------------------------------ */
/*  PREPARED INGREDIENT PRODUCTION BATCHES                             */
/* ------------------------------------------------------------------ */

/**
 * Preview what a production batch would consume and cost.
 * Does not mutate state.
 */
export function previewProduction(
  state: AppState,
  preparedIngredientId: string,
  quantity: number,
): { ok: true; lines: { ingredientId: string; name: string; qty: number; unit: string; costPaisa: number }[]; totalCostPaisa: number; missing: string[] } | { ok: false; error: string } {
  if (!(quantity > 0)) return { ok: false, error: "Production quantity must be greater than zero." };
  const prepared = state.ingredients.find((i) => i.id === preparedIngredientId);
  if (!prepared) return { ok: false, error: "Prepared ingredient not found." };
  if (prepared.kind !== "prepared") return { ok: false, error: "Only prepared ingredients can be produced in batches." };
  const recipeId = prepared.productionRecipeId;
  if (!recipeId) return { ok: false, error: "This prepared item has no production recipe assigned." };
  const recipe = state.recipes.find((r) => r.id === recipeId && r.active);
  if (!recipe) return { ok: false, error: "Production recipe is missing or inactive." };
  // Detect circular dependency: prepared item appears in its own recipe
  if (recipe.lines.some((l) => l.ingredientId === preparedIngredientId)) {
    return { ok: false, error: "Circular recipe: prepared item cannot consume itself." };
  }
  const lines: { ingredientId: string; name: string; qty: number; unit: string; costPaisa: number }[] = [];
  const missing: string[] = [];
  let totalCost = 0;
  for (const line of recipe.lines) {
    const ing = state.ingredients.find((i) => i.id === line.ingredientId);
    if (!ing) {
      missing.push(line.ingredientId);
      continue;
    }
    const qty = roundQty(line.qty * quantity);
    const cost = Math.round(qty * ing.avgCostPaisa);
    lines.push({ ingredientId: ing.id, name: ing.name, qty, unit: ing.unit, costPaisa: cost });
    totalCost += cost;
    if (ing.stockQty + 0.0001 < qty) {
      missing.push(`${ing.name} (need ${qty} ${ing.unit}, have ${ing.stockQty})`);
    }
  }
  return { ok: true, lines, totalCostPaisa: totalCost, missing };
}

/**
 * Execute a production batch: deduct raw ingredients, increase prepared stock,
 * record movements and a ProductionBatch record.
 */
export function produceBatch(
  state: AppState,
  preparedIngredientId: string,
  quantity: number,
  notes: string,
  actor: string,
): Result<string> {
  const preview = previewProduction(state, preparedIngredientId, quantity);
  if (!preview.ok) return fail(preview.error);
  if (preview.missing.length > 0 && state.settings.blockNegativeStock) {
    return fail(`Insufficient stock: ${preview.missing.join("; ")}`);
  }
  const next = structuredClone(state);
  if (!Array.isArray(next.productionBatches)) next.productionBatches = [];
  const prepared = next.ingredients.find((i) => i.id === preparedIngredientId)!;
  const batchId = uid();
  const at = new Date().toISOString();
  const movementIds: string[] = [];

  // Deduct raw ingredients
  for (const line of preview.lines) {
    const moveId = uid();
    movementIds.push(moveId);
    next.stockMovements.push({
      id: moveId,
      at,
      ingredientId: line.ingredientId,
      productId: null,
      type: "production",
      qty: -line.qty,
      unitCostPaisa: line.costPaisa / (line.qty || 1),
      totalCostPaisa: line.costPaisa,
      method: "none",
      partyId: null,
      orderId: null,
      reason: `Production batch → ${prepared.name}`,
      productionBatchId: batchId,
    });
    const ing = next.ingredients.find((i) => i.id === line.ingredientId)!;
    ing.stockQty = roundQty(ing.stockQty - line.qty);
  }

  // Increase prepared stock with weighted average cost
  const baseQty = Math.max(prepared.stockQty, 0);
  const addQty = quantity;
  const valuePool = baseQty * prepared.avgCostPaisa + preview.totalCostPaisa;
  const denom = baseQty + addQty;
  if (denom > 0) prepared.avgCostPaisa = valuePool / denom;
  prepared.stockQty = roundQty(prepared.stockQty + addQty);

  const producedMoveId = uid();
  movementIds.push(producedMoveId);
  next.stockMovements.push({
    id: producedMoveId,
    at,
    ingredientId: prepared.id,
    productId: null,
    type: "production",
    qty: addQty,
    unitCostPaisa: preview.totalCostPaisa / (addQty || 1),
    totalCostPaisa: preview.totalCostPaisa,
    method: "none",
    partyId: null,
    orderId: null,
    reason: `Produced ${addQty} ${prepared.unit} of ${prepared.name}`,
    productionBatchId: batchId,
  });

  next.productionBatches.push({
    id: batchId,
    preparedIngredientId,
    quantity: addQty,
    unit: prepared.unit,
    producedAt: at,
    producedBy: actor,
    rawCostPaisa: preview.totalCostPaisa,
    notes: notes.trim(),
    movementIds,
    reversed: false,
    reversedAt: null,
    reversedBy: null,
  });
  audit(next, actor, "production", `${prepared.name} × ${addQty}`);
  return { ok: true, state: next, value: batchId };
}

/**
 * Reverse a production batch (restore raw ingredients, reduce prepared stock).
 */
export function reverseProductionBatch(
  state: AppState,
  batchId: string,
  actor: string,
): Result<string> {
  const next = structuredClone(state);
  if (!Array.isArray(next.productionBatches)) next.productionBatches = [];
  const batch = next.productionBatches.find((b) => b.id === batchId);
  if (!batch) return fail("Production batch not found.");
  if (batch.reversed) return fail("This batch has already been reversed.");
  const prepared = next.ingredients.find((i) => i.id === batch.preparedIngredientId);
  if (!prepared) return fail("Prepared ingredient no longer exists.");
  if (prepared.stockQty + 0.0001 < batch.quantity) {
    return fail(`Cannot reverse: only ${prepared.stockQty} ${prepared.unit} of ${prepared.name} remains.`);
  }
  const at = new Date().toISOString();
  // Reverse each movement
  for (const mid of batch.movementIds ?? []) {
    const orig = next.stockMovements.find((m) => m.id === mid);
    if (!orig || !orig.ingredientId) continue;
    const ing = next.ingredients.find((i) => i.id === orig.ingredientId);
    if (!ing) continue;
    const revQty = -orig.qty; // opposite of original
    next.stockMovements.push({
      id: uid(),
      at,
      ingredientId: orig.ingredientId,
      productId: null,
      type: "reversal",
      qty: revQty,
      unitCostPaisa: orig.unitCostPaisa,
      totalCostPaisa: orig.totalCostPaisa,
      method: "none",
      partyId: null,
      orderId: null,
      reason: `Reversal of production batch ${batchId}`,
      productionBatchId: batchId,
    });
    ing.stockQty = roundQty(ing.stockQty + revQty);
  }
  batch.reversed = true;
  batch.reversedAt = at;
  batch.reversedBy = actor;
  audit(next, actor, "reverse-production", batchId);
  return { ok: true, state: next, value: batchId };
}

export function saveExpense(state: AppState, expense: Expense, actor: string): Result<string> {
  const amountError = assertPaisa(expense.amountPaisa, "Amount");
  if (amountError) return fail(amountError);
  if (expense.amountPaisa === 0) return fail("Enter an amount.");
  if (!expense.category.trim()) return fail("Pick a category.");
  if (expense.description.trim().length < 3) return fail("Add a short description.");
  const expenseDay = businessDate(expense.at || new Date().toISOString());
  if (isDayClosed(state, expenseDay)) return fail(`Day ${expenseDay} is closed. Reopen it first (owner).`);
  const earlier = state.expenses.find((item) => item.id === expense.id);
  if (earlier && isDayClosed(state, businessDate(earlier.at))) {
    return fail(`Day ${businessDate(earlier.at)} is closed. Reopen it first (owner).`);
  }
  const next = structuredClone(state);
  const id = expense.id || uid();
  const saved: Expense = {
    ...expense,
    id,
    category: expense.category.trim(),
    description: expense.description.trim(),
    reference: expense.reference.trim(),
    at: expense.at || new Date().toISOString(),
  };
  const index = next.expenses.findIndex((item) => item.id === id);
  if (index >= 0) next.expenses[index] = saved;
  else next.expenses.push(saved);
  audit(next, actor, "expense", `${saved.category} · ${saved.amountPaisa}`);
  return { ok: true, state: next, value: id };
}

export function voidExpense(state: AppState, id: string, reason: string, actor: string): Result<string> {
  if (reason.trim().length < 3) return fail("Say why this expense is being voided.");
  const next = structuredClone(state);
  const expense = next.expenses.find((item) => item.id === id);
  if (!expense) return fail("Expense not found.");
  if (isDayClosed(state, businessDate(expense.at))) {
    return fail(`Day ${businessDate(expense.at)} is closed. Reopen it first (owner).`);
  }
  expense.voided = true;
  expense.voidReason = reason.trim();
  audit(next, actor, "void-expense", expense.description);
  return { ok: true, state: next, value: id };
}

export interface Summary {
  salesPaisa: number;
  revenuePaisa: number;
  orderCount: number;
  cancelledCount: number;
  refundPaisa: number;
  byMethod: Record<PayMethod, number>;
  receivablesPaisa: number;
  payablesPaisa: number;
  expensesPaisa: number;
  cogsPaisa: number;
  grossProfitPaisa: number;
  netPaisa: number;
  cogsPartial: boolean;
  deliveryChargePaisa: number;
  creditSalesPaisa: number;
  partyPaymentsPaisa: number;
  lowStock: { id: string; name: string; qty: number; min: number; unit: string }[];
  recent: Order[];
  best: { name: string; qty: number; revenuePaisa: number }[];
  cash: {
    openingPaisa: number;
    salesPaisa: number;
    accountInPaisa: number;
    purchasePaisa: number;
    expensePaisa: number;
    refundPaisa: number;
    supplierPaidPaisa: number;
    expectedPaisa: number;
  };
}

export function summarize(state: AppState, range: { from: string; to: string }): Summary {
  const orders = state.orders.filter((order) => inDateRange(order.createdAt, range.from, range.to));
  const completed = orders.filter((order) => order.status === "completed");
  const cancelled = orders.filter((order) => order.status === "cancelled");
  const byMethod: Record<PayMethod, number> = { cash: 0, card: 0, wallet: 0 };
  for (const order of completed) {
    for (const payment of order.payments) {
      if (inDateRange(payment.at, range.from, range.to)) byMethod[payment.method] += payment.amountPaisa;
    }
  }
  const salesPaisa = completed.reduce((sum, order) => sum + order.totalPaisa, 0);
  const revenuePaisa = completed.reduce((sum, order) => sum + order.subtotalPaisa - order.discountPaisa, 0);
  const cogsPaisa = completed.reduce((sum, order) => sum + order.cogsPaisa, 0);
  const deliveryChargePaisa = completed.reduce((sum, order) => sum + (order.deliveryChargePaisa ?? 0), 0);
  const creditSalesPaisa = completed.reduce((sum, order) => sum + (order.onAccountPaisa || 0), 0);
  const partyPaymentsPaisa = state.ledger
    .filter(
      (entry) =>
        entry.type === "customer_payment" &&
        entry.direction === "decrease" &&
        inDateRange(entry.at, range.from, range.to),
    )
    .reduce((sum, entry) => sum + entry.amountPaisa, 0);
  const expenses = state.expenses.filter((expense) => !expense.voided && inDateRange(expense.at, range.from, range.to));
  const expensesPaisa = expenses.reduce((sum, expense) => sum + expense.amountPaisa, 0);
  const receivablesPaisa =
    state.parties
      .filter((party) => party.kind === "sale")
      .reduce((sum, party) => sum + partyBalance(state, party.id), 0) +
    state.orders.reduce((sum, order) => sum + orderReceivable(order), 0);
  const payablesPaisa = state.parties
    .filter((party) => party.kind === "purchase")
    .reduce((sum, party) => sum + partyBalance(state, party.id), 0);
  const counts = new Map<string, { qty: number; revenuePaisa: number }>();
  for (const order of completed) {
    for (const item of order.items) {
      const current = counts.get(item.name) ?? { qty: 0, revenuePaisa: 0 };
      current.qty += item.qty;
      current.revenuePaisa += item.lineTotalPaisa;
      counts.set(item.name, current);
    }
  }
  const lowStock = [
    ...state.ingredients
      .filter((item) => item.active && item.minQty > 0 && item.stockQty <= item.minQty)
      .map((item) => ({ id: item.id, name: item.name, qty: item.stockQty, min: item.minQty, unit: item.unit })),
    ...state.products
      .filter((item) => item.trackStock && item.active && item.minStock > 0 && item.stockQty <= item.minStock)
      .map((item) => ({ id: item.id, name: item.name, qty: item.stockQty, min: item.minStock, unit: "pcs" })),
  ];
  const refunds = state.orders.flatMap((order) => order.refunds.map((refund) => ({ refund, order })));
  const refundPaisa = refunds
    .filter((item) => inDateRange(item.refund.at, range.from, range.to))
    .reduce((sum, item) => sum + item.refund.amountPaisa, 0);
  const cashSales = state.orders
    .flatMap((order) => order.payments.filter((payment) => payment.method === "cash").map((payment) => payment))
    .filter((payment) => inDateRange(payment.at, range.from, range.to))
    .reduce((sum, payment) => sum + payment.amountPaisa, 0);
  const cashRefund = refunds
    .filter((item) => item.refund.method === "cash" && inDateRange(item.refund.at, range.from, range.to))
    .reduce((sum, item) => sum + item.refund.amountPaisa, 0);
  const accountIn = state.ledger
    .filter(
      (entry) =>
        entry.type === "customer_payment" &&
        entry.method === "cash" &&
        entry.direction === "decrease" &&
        inDateRange(entry.at, range.from, range.to),
    )
    .reduce((sum, entry) => sum + entry.amountPaisa, 0);
  const supplierPaid = state.ledger
    .filter(
      (entry) =>
        entry.type === "supplier_payment" &&
        entry.method === "cash" &&
        entry.direction === "decrease" &&
        inDateRange(entry.at, range.from, range.to),
    )
    .reduce((sum, entry) => sum + entry.amountPaisa, 0);
  const purchaseCash = state.stockMovements
    .filter((move) => move.type === "purchase" && move.method === "cash" && inDateRange(move.at, range.from, range.to))
    .reduce((sum, move) => sum + move.totalCostPaisa, 0);
  const expenseCash = expenses.filter((expense) => expense.method === "cash").reduce((sum, expense) => sum + expense.amountPaisa, 0);
  const opening = state.settings.openingCashDate >= range.from && state.settings.openingCashDate <= range.to ? state.settings.openingCashPaisa : 0;
  return {
    salesPaisa,
    revenuePaisa,
    orderCount: completed.length,
    cancelledCount: cancelled.length,
    refundPaisa,
    byMethod,
    receivablesPaisa,
    payablesPaisa,
    expensesPaisa,
    cogsPaisa,
    grossProfitPaisa: revenuePaisa - cogsPaisa,
    netPaisa: revenuePaisa - cogsPaisa - expensesPaisa,
    cogsPartial: completed.some((order) => order.cogsPartial),
    deliveryChargePaisa,
    creditSalesPaisa,
    partyPaymentsPaisa,
    lowStock,
    recent: [...orders].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 8),
    best: [...counts.entries()]
      .map(([name, value]) => ({ name, ...value }))
      .sort((a, b) => b.qty - a.qty)
      .slice(0, 5),
    cash: {
      openingPaisa: opening,
      salesPaisa: cashSales,
      accountInPaisa: accountIn,
      purchasePaisa: purchaseCash,
      expensePaisa: expenseCash,
      refundPaisa: cashRefund,
      supplierPaidPaisa: supplierPaid,
      expectedPaisa: opening + cashSales + accountIn - purchaseCash - expenseCash - cashRefund - supplierPaid,
    },
  };
}

export function dailySeries(state: AppState, range: { from: string; to: string }): { day: string; totalPaisa: number }[] {
  const days: string[] = [];
  const cursor = new Date(`${range.from}T12:00:00`);
  const end = new Date(`${range.to}T12:00:00`);
  if (Number.isNaN(cursor.getTime()) || Number.isNaN(end.getTime())) return [];
  while (cursor <= end && days.length < 62) {
    days.push(localDate(cursor));
    cursor.setDate(cursor.getDate() + 1);
  }
  return days.map((day) => ({
    day,
    totalPaisa: state.orders
      .filter((order) => order.status === "completed" && localDate(order.createdAt) === day)
      .reduce((sum, order) => sum + order.totalPaisa, 0),
  }));
}

/** Who may print an old receipt again. Owners always; cashiers only if the owner allows it. */
export function canReprint(settings: AppState["settings"], role: "owner" | "cashier"): boolean {
  return role === "owner" || resolveBranding(settings).printer.cashierCanReprint;
}

/** Number of copies already handed to a printer for this order (failed attempts don't count). */
export function printedCopies(state: AppState, orderId: string): number {
  return (state.printLog ?? []).filter((entry) => entry.orderId === orderId && entry.status !== "failed" && entry.kind !== "test").length;
}

/**
 * Record a print attempt. This only appends to the print log: it never edits the order, payments,
 * stock or ledger, so a failed print can't change or duplicate a sale.
 */
export function recordPrint(
  state: AppState,
  input: { orderId: string | null; kind: PrintLogEntry["kind"]; status: PrintLogEntry["status"]; via: PrintTransport; error?: string },
  actor: { name: string; role: "owner" | "cashier" },
): Result<PrintLogEntry> {
  const order = input.orderId ? state.orders.find((o) => o.id === input.orderId) : null;
  if (input.orderId && !order) return fail("That receipt no longer exists.");
  if (input.kind === "reprint" && !canReprint(state.settings, actor.role)) {
    return fail("Only the owner can reprint receipts on this till.");
  }
  const next = structuredClone(state);
  const entry: PrintLogEntry = {
    id: uid(),
    orderId: input.orderId,
    orderNumber: order?.number ?? "TEST",
    at: new Date().toISOString(),
    by: actor.name,
    kind: input.kind,
    status: input.status,
    via: input.via,
    copyNo: input.status === "failed" || input.kind === "test" || !order ? 0 : printedCopies(state, order.id) + 1,
    error: input.error?.slice(0, 300),
  };
  next.printLog = [...(next.printLog ?? []), entry].slice(-1000);
  return { ok: true, state: next, value: entry };
}

export function updateSettings(state: AppState, settings: AppState["settings"], actor: string): Result<true> {
  if (!settings.shopName.trim()) return fail("Shop name is required.");
  if (settings.taxEnabled && (!Number.isInteger(settings.taxBps) || settings.taxBps < 0 || settings.taxBps > 10_000)) {
    return fail("Tax percent looks wrong.");
  }
  const openingError = assertPaisa(settings.openingCashPaisa, "Opening cash");
  if (openingError) return fail(openingError);
  // Validate branding only when it was edited, so an old install with odd legacy values can still save unrelated settings.
  const brandingOf = (x: AppState["settings"]) =>
    JSON.stringify([x.shopName, x.branch, x.address, x.phones, x.website, x.tagline, x.receiptFooter, x.profile, x.receiptLayout, x.printer]);
  if (brandingOf(settings) !== brandingOf(state.settings)) {
    const brandingError = validateBranding(settings);
    if (brandingError) return fail(brandingError);
  }
  const next = structuredClone(state);
  next.settings = { ...cleanBranding(settings), shopName: settings.shopName.trim(), currency: "PKR" };
  audit(next, actor, "settings", "Shop settings saved");
  return { ok: true, state: next, value: true };
}

/** Close a business day. Does NOT delete orders, stock, parties or balances. */
export function closeDay(
  state: AppState,
  input: {
    date: string;
    actualCashPaisa: number;
    notes: string;
    actorId: string;
    actorName: string;
  },
): Result<string> {
  const date = input.date.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return fail("Pick a valid day.");
  const cashError = assertPaisa(input.actualCashPaisa, "Actual cash");
  if (cashError) return fail(cashError);

  const already = state.closedDays.find((d) => d.date === date && !d.reopened);
  if (already) return fail(`Day ${date} is already closed. Reopen it first if you need to change it.`);

  const summary = summarize(state, { from: date, to: date });
  const expected = summary.cash.expectedPaisa;
  const difference = input.actualCashPaisa - expected;

  const next = structuredClone(state);
  if (!next.closedDays) next.closedDays = [];
  const id = uid();
  next.closedDays.push({
    id,
    date,
    closedAt: new Date().toISOString(),
    closedBy: input.actorId,
    closedByName: input.actorName,
    actualCashPaisa: input.actualCashPaisa,
    expectedCashPaisa: expected,
    differencePaisa: difference,
    notes: input.notes.trim(),
    summary: {
      orderCount: summary.orderCount,
      salesPaisa: summary.salesPaisa,
      cashSalesPaisa: summary.cash.salesPaisa,
      cardWalletPaisa: summary.byMethod.card + summary.byMethod.wallet,
      creditSalesPaisa: summary.creditSalesPaisa,
      partyPaymentsPaisa: summary.partyPaymentsPaisa,
      expensesPaisa: summary.expensesPaisa,
      refundPaisa: summary.refundPaisa,
      deliveryChargePaisa: summary.deliveryChargePaisa,
      revenuePaisa: summary.revenuePaisa,
      cogsPaisa: summary.cogsPaisa,
    },
    reopened: false,
    reopenedAt: null,
    reopenedBy: null,
    reopenReason: "",
  });
  audit(
    next,
    input.actorName,
    "close-day",
    `${date} · expected ${expected} · actual ${input.actualCashPaisa} · diff ${difference}`,
  );
  return { ok: true, state: next, value: id };
}

/** Owner can reopen a closed day with a reason (audit trail kept). */
export function reopenDay(
  state: AppState,
  closedDayId: string,
  reason: string,
  actorId: string,
  actorName: string,
): Result<string> {
  if (reason.trim().length < 5) return fail("Write a short reason (at least 5 characters).");
  const next = structuredClone(state);
  if (!next.closedDays) next.closedDays = [];
  const day = next.closedDays.find((d) => d.id === closedDayId);
  if (!day) return fail("Closed day not found.");
  if (day.reopened) return fail("This day is already open again.");
  day.reopened = true;
  day.reopenedAt = new Date().toISOString();
  day.reopenedBy = actorId;
  day.reopenReason = reason.trim();
  audit(next, actorName, "reopen-day", `${day.date} · ${reason.trim()}`);
  return { ok: true, state: next, value: closedDayId };
}

export function isDayClosed(state: AppState, date: string): boolean {
  return (state.closedDays ?? []).some((d) => d.date === date && !d.reopened);
}
