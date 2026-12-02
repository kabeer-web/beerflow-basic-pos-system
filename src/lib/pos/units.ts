/**
 * Centralized unit conversion engine.
 *
 * Internal bases:
 *   mass   → grams (g)
 *   volume → millilitres (ml)
 *   count  → pieces (pcs)
 *   pack   → pack unit itself (packet/box/bag/can/bottle) — never auto-converted
 *            to count unless the ingredient has an explicit packagingFactor.
 *
 * Never assumes 1 packet = N pieces. That factor must be configured per ingredient.
 */

export type Dimension = "mass" | "volume" | "count" | "pack";

export interface UnitDef {
  code: string;
  dimension: Dimension;
  /** Multiply by this to get base units (g, ml, or pcs). Pack units use 1. */
  toBase: number;
  /** Pack units require ingredient.packagingFactor to convert to count. */
  requiresPackFactor?: boolean;
}

const UNIT_DEFS: Record<string, UnitDef> = {
  mg: { code: "mg", dimension: "mass", toBase: 0.001 },
  g: { code: "g", dimension: "mass", toBase: 1 },
  kg: { code: "kg", dimension: "mass", toBase: 1000 },
  ml: { code: "ml", dimension: "volume", toBase: 1 },
  l: { code: "l", dimension: "volume", toBase: 1000 },
  pcs: { code: "pcs", dimension: "count", toBase: 1 },
  dozen: { code: "dozen", dimension: "count", toBase: 12 },
  packet: { code: "packet", dimension: "pack", toBase: 1, requiresPackFactor: true },
  box: { code: "box", dimension: "pack", toBase: 1, requiresPackFactor: true },
  bag: { code: "bag", dimension: "pack", toBase: 1, requiresPackFactor: true },
  can: { code: "can", dimension: "pack", toBase: 1, requiresPackFactor: true },
  bottle: { code: "bottle", dimension: "pack", toBase: 1, requiresPackFactor: true },
  carton: { code: "carton", dimension: "pack", toBase: 1, requiresPackFactor: true },
};

const ALIASES: Record<string, string> = {
  g: "g",
  gram: "g",
  grams: "g",
  mg: "mg",
  milligram: "mg",
  milligrams: "mg",
  kg: "kg",
  kilo: "kg",
  kilogram: "kg",
  kilograms: "kg",
  ml: "ml",
  millilitre: "ml",
  millilitres: "ml",
  milliliter: "ml",
  milliliters: "ml",
  l: "l",
  lt: "l",
  litre: "l",
  liters: "l",
  liter: "l",
  litres: "l",
  pcs: "pcs",
  pc: "pcs",
  piece: "pcs",
  pieces: "pcs",
  dozen: "dozen",
  doz: "dozen",
  packet: "packet",
  pkt: "packet",
  pack: "packet",
  box: "box",
  bag: "bag",
  can: "can",
  bottle: "bottle",
  carton: "carton",
  ctn: "carton",
};

/**
 * Round a converted quantity to 6 decimal places. This is finer than the 3-decimal
 * stock precision on purpose: 0.4 mg = 0.0004 g must not collapse to 0.
 */
export function roundUnitQty(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

/** Normalize a free-text unit string to a canonical code, or the trimmed lower form. */
export function canonicalUnit(raw: string): string {
  const u = raw.trim().toLowerCase().replace(/\./g, "");
  return ALIASES[u] ?? u;
}

export function unitDef(codeOrRaw: string): UnitDef | null {
  const code = canonicalUnit(codeOrRaw);
  return UNIT_DEFS[code] ?? null;
}

export function dimensionOf(codeOrRaw: string): Dimension | null {
  return unitDef(codeOrRaw)?.dimension ?? null;
}

/**
 * Convert quantity into the base unit of its dimension (g / ml / pcs).
 * Pack units stay as pack counts unless packagingFactor is supplied (then → pcs).
 */
export function toBase(
  qty: number,
  unit: string,
  packagingFactor?: number | null,
): { qty: number; baseUnit: string; error?: string } {
  if (!(qty > 0) || !Number.isFinite(qty)) {
    return { qty: 0, baseUnit: "", error: "Quantity must be greater than zero." };
  }
  const def = unitDef(unit);
  if (!def) {
    return { qty: 0, baseUnit: "", error: `Unknown unit “${unit}”.` };
  }
  if (def.dimension === "pack") {
    if (packagingFactor != null && packagingFactor > 0) {
      return { qty: roundUnitQty(qty * packagingFactor), baseUnit: "pcs" };
    }
    return { qty: roundUnitQty(qty), baseUnit: def.code };
  }
  const baseUnit = def.dimension === "mass" ? "g" : def.dimension === "volume" ? "ml" : "pcs";
  return { qty: roundUnitQty(qty * def.toBase), baseUnit };
}

/** Convert a base-unit quantity into a display/stock unit of the same dimension. */
export function fromBase(
  qtyBase: number,
  targetUnit: string,
  packagingFactor?: number | null,
): { qty: number; error?: string } {
  if (!Number.isFinite(qtyBase)) {
    return { qty: 0, error: "Invalid quantity." };
  }
  const def = unitDef(targetUnit);
  if (!def) return { qty: 0, error: `Unknown unit “${targetUnit}”.` };
  if (def.dimension === "pack") {
    if (packagingFactor != null && packagingFactor > 0) {
      // qtyBase is pcs → packs
      return { qty: roundUnitQty(qtyBase / packagingFactor) };
    }
    return { qty: roundUnitQty(qtyBase) };
  }
  return { qty: roundUnitQty(qtyBase / def.toBase) };
}

/**
 * Convert qty from entryUnit into ingredientUnit.
 * Same-dimension only. Pack ↔ count only with explicit packagingFactor.
 */
export function convertUnits(
  qty: number,
  entryUnit: string,
  ingredientUnit: string,
  packagingFactor?: number | null,
  rules?: PackRule[] | null,
): { qty: number; error?: string } {
  if (!(qty > 0) || !Number.isFinite(qty)) {
    return { qty: 0, error: "Quantity must be greater than zero." };
  }
  if (rules?.length) {
    const viaRules = convertWithRules(qty, entryUnit, ingredientUnit, rules);
    if (!viaRules.error) return viaRules;
    // A genuinely invalid rule set must surface; "no path" falls back to the legacy checks below.
    if (validatePackRules(rules)) return viaRules;
  }
  const from = canonicalUnit(entryUnit);
  const to = canonicalUnit(ingredientUnit);
  if (from === to) return { qty: roundUnitQty(qty) };

  const fromDef = unitDef(from);
  const toDef = unitDef(to);
  if (!fromDef || !toDef) {
    return {
      qty: 0,
      error: `Cannot convert ${entryUnit} → ${ingredientUnit}. Unknown unit.`,
    };
  }

  // Pack only converts to itself, or to count with explicit factor
  if (fromDef.dimension === "pack" || toDef.dimension === "pack") {
    if (fromDef.dimension === "pack" && toDef.dimension === "count") {
      if (packagingFactor != null && packagingFactor > 0) {
        return { qty: roundUnitQty(qty * packagingFactor * (toDef.code === "dozen" ? 1 / 12 : 1)) };
      }
      return {
        qty: 0,
        error: "Packet/box conversion needs an explicit packaging factor on the ingredient.",
      };
    }
    if (fromDef.dimension === "count" && toDef.dimension === "pack") {
      if (packagingFactor != null && packagingFactor > 0) {
        const pcs = fromDef.code === "dozen" ? qty * 12 : qty;
        return { qty: roundUnitQty(pcs / packagingFactor) };
      }
      return {
        qty: 0,
        error: "Packet/box conversion needs an explicit packaging factor on the ingredient.",
      };
    }
    if (fromDef.dimension === "pack" && toDef.dimension === "pack" && from !== to) {
      return {
        qty: 0,
        error: "Packet/box ka conversion nahi ho sakta, stock unit wahi select karo.",
      };
    }
    return {
      qty: 0,
      error: "Packet/box ka conversion nahi ho sakta, stock unit wahi select karo.",
    };
  }

  if (fromDef.dimension !== toDef.dimension) {
    return {
      qty: 0,
      error: `Cannot convert ${entryUnit} → ${ingredientUnit}. Use matching families only: kg/g/mg, litre/ml, or pcs/dozen.`,
    };
  }

  const base = qty * fromDef.toBase;
  return { qty: roundUnitQty(base / toDef.toBase) };
}


/* ------------------------------------------------------------------ */
/*  Multi-level packaging rules (exact rational arithmetic)            */
/* ------------------------------------------------------------------ */

/** "1 <unit> contains <contains> <containsUnit>", e.g. 1 carton = 12 bottle, 1 bottle = 1500 ml. */
export interface PackRule {
  unit: string;
  contains: number;
  containsUnit: string;
}

type Ratio = { n: bigint; d: bigint };

function gcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y) [x, y] = [y, x % y];
  return x || 1n;
}

function ratio(n: bigint, d: bigint): Ratio {
  const g = gcd(n, d);
  return { n: n / g, d: d / g };
}

function mul(a: Ratio, b: Ratio): Ratio {
  return ratio(a.n * b.n, a.d * b.d);
}

/** Exact ratio from a finite decimal number (no binary float error). */
function toRatio(value: number): Ratio {
  const text = Number.isInteger(value) ? String(value) : value.toFixed(9).replace(/0+$/, "");
  const [whole = "0", frac = ""] = text.split(".");
  const negative = whole.startsWith("-");
  const digits = BigInt(whole.replace("-", "") + frac);
  const denom = 10n ** BigInt(frac.length);
  return ratio(negative ? -digits : digits, denom);
}

function ratioToNumber(r: Ratio): number {
  // Scale to 6 decimals using integer division, then round half up.
  const scaled = (r.n * 1_000_000n * 2n + r.d) / (r.d * 2n);
  return Number(scaled) / 1_000_000;
}

/** Built-in same-family edges (all expressed as: 1 unit = factor × base). */
function builtInEdges(): { from: string; to: string; factor: Ratio }[] {
  return [
    { from: "kg", to: "g", factor: toRatio(1000) },
    { from: "g", to: "mg", factor: toRatio(1000) },
    { from: "l", to: "ml", factor: toRatio(1000) },
    { from: "dozen", to: "pcs", factor: toRatio(12) },
  ];
}

/** Validate user-supplied pack rules. Returns a readable error or null. */
export function validatePackRules(rules: PackRule[] | undefined | null): string | null {
  if (!rules?.length) return null;
  const seen = new Map<string, number>();
  const edges = new Map<string, string[]>();
  for (const rule of rules) {
    const from = canonicalUnit(rule.unit);
    const to = canonicalUnit(rule.containsUnit);
    if (!from || !to) return "Each packing rule needs two units.";
    if (!unitDef(from) || !unitDef(to)) return `Unknown unit in packing rule “${rule.unit} → ${rule.containsUnit}”.`;
    if (from === to) return `A packing rule cannot point to itself (${rule.unit}).`;
    if (!(rule.contains > 0) || !Number.isFinite(rule.contains)) {
      return `Packing rule “1 ${rule.unit} = ${rule.contains} ${rule.containsUnit}” must have a number above zero.`;
    }
    const key = `${from}>${to}`;
    const prev = seen.get(key);
    if (prev !== undefined && prev !== rule.contains) {
      return `Two different values are set for 1 ${rule.unit} in ${rule.containsUnit}.`;
    }
    seen.set(key, rule.contains);
    edges.set(from, [...(edges.get(from) ?? []), to]);
  }
  // Cycle check (e.g. carton → bottle → carton).
  const state = new Map<string, 1 | 2>();
  const visit = (node: string): boolean => {
    if (state.get(node) === 1) return true;
    if (state.get(node) === 2) return false;
    state.set(node, 1);
    for (const next of edges.get(node) ?? []) if (visit(next)) return true;
    state.set(node, 2);
    return false;
  };
  for (const node of edges.keys()) {
    if (visit(node)) return "Packing rules loop back on themselves (for example carton → bottle → carton).";
  }
  return null;
}

/**
 * Convert using built-in unit families plus the item's own packing rules.
 * Finds a path through the rule graph; no path means the units are incompatible
 * (for example grams ↔ ml without a rule, or pieces ↔ grams) and an error is returned.
 */
export function convertWithRules(
  qty: number,
  fromUnit: string,
  toUnit: string,
  rules: PackRule[] | undefined | null,
): { qty: number; error?: string } {
  if (!(qty > 0) || !Number.isFinite(qty)) return { qty: 0, error: "Quantity must be greater than zero." };
  const ruleError = validatePackRules(rules);
  if (ruleError) return { qty: 0, error: ruleError };
  const from = canonicalUnit(fromUnit);
  const to = canonicalUnit(toUnit);
  if (from === to) return { qty: roundUnitQty(qty) };

  // Graph: edge a→b with factor f means 1 a = f b; the reverse edge is 1/f.
  const graph = new Map<string, { to: string; factor: Ratio }[]>();
  const add = (a: string, b: string, factor: Ratio) => {
    graph.set(a, [...(graph.get(a) ?? []), { to: b, factor }]);
    graph.set(b, [...(graph.get(b) ?? []), { to: a, factor: ratio(factor.d, factor.n) }]);
  };
  for (const e of builtInEdges()) add(e.from, e.to, e.factor);
  for (const rule of rules ?? []) {
    add(canonicalUnit(rule.unit), canonicalUnit(rule.containsUnit), toRatio(rule.contains));
  }

  const best = new Map<string, Ratio>([[from, ratio(1n, 1n)]]);
  const queue = [from];
  while (queue.length) {
    const node = queue.shift()!;
    for (const edge of graph.get(node) ?? []) {
      if (best.has(edge.to)) continue;
      best.set(edge.to, mul(best.get(node)!, edge.factor));
      queue.push(edge.to);
    }
  }
  const factor = best.get(to);
  if (!factor) {
    return {
      qty: 0,
      error: `Cannot convert ${fromUnit} → ${toUnit}: no packing rule connects them. Add a rule such as “1 ${fromUnit} = N ${toUnit}” on the stock item.`,
    };
  }
  const result = mul(toRatio(qty), factor);
  const out = ratioToNumber(result);
  if (!(out > 0)) return { qty: 0, error: `${qty} ${fromUnit} is too small to express in ${toUnit}.` };
  return { qty: out };
}
