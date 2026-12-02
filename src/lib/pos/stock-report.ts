/**
 * Ledger-based stock reporting. ONE methodology:
 *   closing = opening + (every signed movement inside the range)
 * Sale deductions and their reversals are both shown, and net consumption = sales − reversals,
 * so a cancelled sale never counts as permanent usage.
 */
import { businessDate, roundQty } from "./money.ts";
import type { AppState, Order, StockMovement } from "./types.ts";

export interface DateRange {
  from: string;
  to: string;
}

export interface IngredientLedgerRow {
  id: string;
  name: string;
  unit: string;
  active: boolean;
  opening: number;
  openingEntries: number;
  purchases: number;
  purchaseReturns: number;
  saleDeductions: number;
  saleReversals: number;
  /** Net recorded consumption = saleDeductions − saleReversals (actual ledger consumption). */
  netConsumption: number;
  /** Consumption the sold recipes called for (from per-line sale snapshots, voids netted). */
  theoreticalConsumption: number;
  wastage: number;
  adjustments: number;
  production: number;
  closing: number;
  /** Live balance on the item today. */
  currentBalance: number;
  /** currentBalance − sum of ALL movements. Non-zero = stock that was never entered through the ledger. */
  unledgeredQty: number;
  /** actual − theoretical consumption in the range. */
  consumptionGap: number;
  lowStock: boolean;
  avgCostPaisa: number;
  missingCost: boolean;
}

const bucket = (type: StockMovement["type"]) => type;

export function ingredientLedgerReport(state: AppState, range: DateRange): IngredientLedgerRow[] {
  const theoretical = theoreticalConsumptionByItem(state, range);
  return state.ingredients.map((item) => {
    const moves = state.stockMovements.filter((m) => m.ingredientId === item.id);
    const sumAll = moves.reduce((s, m) => s + m.qty, 0);
    let opening = 0;
    const row = {
      openingEntries: 0,
      purchases: 0,
      purchaseReturns: 0,
      saleDeductions: 0,
      saleReversals: 0,
      wastage: 0,
      adjustments: 0,
      production: 0,
    };
    for (const m of moves) {
      const day = businessDate(m.at);
      if (day < range.from) {
        opening += m.qty;
        continue;
      }
      if (day > range.to) continue;
      switch (bucket(m.type)) {
        case "opening":
          row.openingEntries += m.qty;
          break;
        case "purchase":
          row.purchases += m.qty;
          break;
        case "purchase_return":
          row.purchaseReturns += Math.abs(m.qty);
          break;
        case "sale":
          row.saleDeductions += Math.abs(m.qty);
          break;
        case "reversal":
          row.saleReversals += m.qty;
          break;
        case "wastage":
        case "out":
          row.wastage += Math.abs(m.qty);
          break;
        case "production":
          row.production += m.qty;
          break;
        case "adjustment":
          row.adjustments += m.qty;
          break;
      }
    }
    const net = roundQty(row.saleDeductions - row.saleReversals);
    const closing = roundQty(
      opening + row.openingEntries + row.purchases - row.purchaseReturns - net - row.wastage + row.adjustments + row.production,
    );
    const theo = roundQty(theoretical.get(`i:${item.id}`) ?? 0);
    return {
      id: item.id,
      name: [item.brand, item.name, item.sizeLabel].filter(Boolean).join(" · ") || item.name,
      unit: item.unit,
      active: item.active,
      opening: roundQty(opening),
      openingEntries: roundQty(row.openingEntries),
      purchases: roundQty(row.purchases),
      purchaseReturns: roundQty(row.purchaseReturns),
      saleDeductions: roundQty(row.saleDeductions),
      saleReversals: roundQty(row.saleReversals),
      netConsumption: net,
      theoreticalConsumption: theo,
      wastage: roundQty(row.wastage),
      adjustments: roundQty(row.adjustments),
      production: roundQty(row.production),
      closing,
      currentBalance: item.stockQty,
      unledgeredQty: roundQty(item.stockQty - sumAll),
      consumptionGap: roundQty(net - theo),
      lowStock: item.active && item.minQty > 0 && item.stockQty <= item.minQty,
      avgCostPaisa: item.avgCostPaisa,
      missingCost: item.avgCostPaisa <= 0,
    };
  });
}

function orderInRange(order: Order, range: DateRange): boolean {
  const day = businessDate(order.createdAt);
  return day >= range.from && day <= range.to;
}

/** Net theoretical consumption per stock item from the sale snapshots of completed orders. */
function theoreticalConsumptionByItem(state: AppState, range: DateRange): Map<string, number> {
  const out = new Map<string, number>();
  for (const order of state.orders) {
    if (order.status !== "completed" || !orderInRange(order, range)) continue;
    for (const line of order.items) {
      if (!line.consumption) continue;
      const keep = (line.qty - (line.voidedQty ?? 0)) / line.qty;
      for (const c of line.consumption) {
        const key = c.ingredientId ? `i:${c.ingredientId}` : `p:${c.productId}`;
        out.set(key, (out.get(key) ?? 0) + -c.qty * keep);
      }
    }
  }
  return out;
}

export interface ProductConsumptionRow {
  key: string;
  product: string;
  variant: string;
  qtySold: number;
  consumption: { ingredientId: string; name: string; unit: string; qty: number; costPaisa: number }[];
  costPaisa: number;
  incomplete: boolean;
}

export function productConsumptionReport(state: AppState, range: DateRange): ProductConsumptionRow[] {
  const rows = new Map<string, ProductConsumptionRow>();
  for (const order of state.orders) {
    if (order.status !== "completed" || !orderInRange(order, range)) continue;
    for (const line of order.items) {
      const netQty = line.qty - (line.voidedQty ?? 0);
      if (netQty <= 0) continue;
      const variant = line.config.sizeName ?? "";
      const key = `${line.kind}:${line.refId}:${variant}`;
      const row = rows.get(key) ?? {
        key,
        product: line.name,
        variant,
        qtySold: 0,
        consumption: [],
        costPaisa: 0,
        incomplete: false,
      };
      row.qtySold += netQty;
      if (!line.consumption || line.consumption.length === 0) row.incomplete = true;
      const keep = netQty / line.qty;
      for (const c of line.consumption ?? []) {
        if (!c.ingredientId) continue;
        const ing = state.ingredients.find((i) => i.id === c.ingredientId);
        const qty = -c.qty * keep;
        const cost = Math.round(qty * c.unitCostPaisa);
        if (c.unitCostPaisa <= 0) row.incomplete = true;
        const existing = row.consumption.find((e) => e.ingredientId === c.ingredientId);
        if (existing) {
          existing.qty = roundQty(existing.qty + qty);
          existing.costPaisa += cost;
        } else {
          row.consumption.push({ ingredientId: c.ingredientId, name: ing?.name ?? "Removed item", unit: ing?.unit ?? "", qty: roundQty(qty), costPaisa: cost });
        }
        row.costPaisa += cost;
      }
      rows.set(key, row);
    }
  }
  return [...rows.values()].sort((a, b) => b.qtySold - a.qtySold);
}

export interface FoodCostReport {
  revenuePaisa: number;
  cogsPaisa: number;
  foodCostPercent: number | null;
  incompleteOrders: number;
  zeroCostItems: string[];
  /** false whenever any warning applies — never present incomplete costing as exact. */
  complete: boolean;
}

export function foodCostReport(state: AppState, range: DateRange): FoodCostReport {
  const orders = state.orders.filter((o) => o.status === "completed" && orderInRange(o, range));
  const revenuePaisa = orders.reduce((s, o) => s + o.subtotalPaisa - o.discountPaisa, 0);
  const cogsPaisa = orders.reduce((s, o) => s + o.cogsPaisa, 0);
  const incompleteOrders = orders.filter((o) => o.cogsPartial).length;
  const zero = new Set<string>();
  for (const o of orders) {
    for (const line of o.items) {
      for (const c of line.consumption ?? []) {
        if (c.ingredientId && c.unitCostPaisa <= 0) zero.add(state.ingredients.find((i) => i.id === c.ingredientId)?.name ?? c.ingredientId);
      }
    }
  }
  return {
    revenuePaisa,
    cogsPaisa,
    foodCostPercent: revenuePaisa > 0 ? Math.round((cogsPaisa / revenuePaisa) * 1000) / 10 : null,
    incompleteOrders,
    zeroCostItems: [...zero],
    complete: incompleteOrders === 0 && zero.size === 0,
  };
}

export interface VarianceRow {
  id: string;
  name: string;
  unit: string;
  theoretical: number;
  physical: number;
  difference: number;
  differencePercent: number | null;
}

/** Compare the system balance with a physical count. */
export function stockVarianceReport(state: AppState, counts: Record<string, number>): VarianceRow[] {
  const rows: VarianceRow[] = [];
  for (const item of state.ingredients) {
    const physical = counts[item.id];
    if (physical === undefined || !Number.isFinite(physical)) continue;
    const difference = roundQty(physical - item.stockQty);
    rows.push({
      id: item.id,
      name: item.name,
      unit: item.unit,
      theoretical: item.stockQty,
      physical,
      difference,
      differencePercent: item.stockQty > 0 ? Math.round((difference / item.stockQty) * 1000) / 10 : null,
    });
  }
  return rows;
}

/** Purchase report from the ledger (supplier, reference, normalised qty, total). */
export function purchaseReport(state: AppState, range: DateRange) {
  return state.stockMovements
    .filter((m) => m.type === "purchase" && m.ingredientId && businessDate(m.at) >= range.from && businessDate(m.at) <= range.to)
    .map((m) => {
      const ing = state.ingredients.find((i) => i.id === m.ingredientId);
      const supplier = state.parties.find((p) => p.id === m.partyId)?.name ?? ing?.supplier ?? "";
      return {
        id: m.id,
        at: m.at,
        supplier,
        reference: m.reference ?? "",
        item: ing?.name ?? "Removed item",
        qty: m.qty,
        unit: ing?.unit ?? "",
        unitCostPaisa: m.unitCostPaisa,
        totalPaisa: m.totalCostPaisa,
      };
    });
}
