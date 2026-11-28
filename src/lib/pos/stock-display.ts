/**
 * Human-readable stock helpers. Stock is STORED in the base unit (g, ml, NO.);
 * these helpers only decide how it is SHOWN (e.g. 9500 g → 9.5 KG, 48 pcs → 48 NO.).
 */
import { canonicalUnit, dimensionOf } from "./units.ts";
import type { Ingredient } from "./types.ts";

const COUNT_UNITS = new Set(["pcs", "piece", "pieces", "no", "no.", "nos", "bottle", "can", "packet", "box", "carton"]);

/** Units that can only hold whole numbers (you cannot own 1.5 eggs or 0.3 of a bottle). */
export function isCountUnit(unit: string): boolean {
  const u = unit.trim().toLowerCase();
  return COUNT_UNITS.has(u) || dimensionOf(u) === "count" || dimensionOf(u) === "pack";
}

export type InventoryType = "weight" | "quantity" | "volume" | "other";

export function inventoryTypeOf(unit: string): InventoryType {
  const dim = dimensionOf(unit);
  if (dim === "mass") return "weight";
  if (dim === "volume") return "volume";
  if (isCountUnit(unit)) return "quantity";
  return "other";
}

const trim = (n: number, dp = 3) => String(Math.round(n * 10 ** dp) / 10 ** dp);

/** Display a base-unit quantity the way a restaurant reads it. */
export function formatStock(qty: number, unit: string, opts: { bottles?: boolean } = {}): string {
  const u = canonicalUnit(unit);
  if (u === "g") return Math.abs(qty) >= 1000 ? `${trim(qty / 1000)} KG` : `${trim(qty)} g`;
  if (u === "mg") return Math.abs(qty) >= 1_000_000 ? `${trim(qty / 1_000_000)} KG` : `${trim(qty)} mg`;
  if (u === "kg") return `${trim(qty)} KG`;
  if (u === "ml") return Math.abs(qty) >= 1000 ? `${trim(qty / 1000)} L` : `${trim(qty)} ml`;
  if (u === "l") return `${trim(qty)} L`;
  if (isCountUnit(unit)) return `${trim(qty, 0)} ${opts.bottles ? "Bottles" : "NO."}`;
  return `${trim(qty)} ${unit}`;
}

/** Brand · name · size without repeating words (e.g. name "Pepsi" + brand "Pepsi" → "Pepsi · 500ml"). */
export function ingredientLabel(item: Pick<Ingredient, "name" | "brand" | "sizeLabel">): string {
  const parts: string[] = [];
  const seen = (s: string) => parts.some((p) => p.toLowerCase().includes(s.toLowerCase()));
  for (const part of [item.brand, item.name, item.sizeLabel]) {
    const text = part?.trim();
    if (text && !seen(text)) parts.push(text);
  }
  return parts.join(" · ") || item.name;
}

export function formatIngredientStock(item: Ingredient, qty: number = item.stockQty): string {
  return formatStock(qty, item.unit, { bottles: item.kind === "direct" && Boolean(item.brand || item.sizeLabel) });
}
