/**
 * Mandatory recipe / inventory-track validation before checkout.
 * Runs in the business layer so UI, imports, and any alternate paths share one gate.
 */

import type {
  AppState,
  CartLine,
  Ingredient,
  LineConfig,
  PricedLine,
  Product,
  Recipe,
} from "./types.ts";
import { exactFlavourRecipe, hasFlavourRecipes, recipeForProduct, resolveVariantId, variantRecipes } from "./recipe-resolve.ts";

export type RecipeIssueCode =
  | "NO_PRODUCT"
  | "NO_VARIANT"
  | "NO_RECIPE"
  | "EMPTY_RECIPE"
  | "MISSING_INGREDIENT"
  | "BAD_QTY"
  | "INACTIVE_INGREDIENT"
  | "NO_LINKED_STOCK"
  | "MISSING_DEAL_COVERAGE";

export interface RecipeIssue {
  code: RecipeIssueCode;
  lineKey: string;
  productId?: string;
  productName?: string;
  variantName?: string | null;
  recipeId?: string;
  ingredientId?: string;
  ingredientName?: string;
  message: string;
}

function productById(state: AppState, id: string): Product | undefined {
  return state.products.find((p) => p.id === id);
}

function ingredientById(state: AppState, id: string): Ingredient | undefined {
  return state.ingredients.find((i) => i.id === id);
}

export type TrackMode = "recipe" | "finished" | "none";

/** The stock item a size/variant/product deducts in finished mode, plus qty per sale. */
export function finishedLink(
  product: Product,
  sizeName: string | null,
  variantId?: string | null,
): { ingredientId: string | null; perUnit: number } {
  const sizeRow = sizeName ? product.sizes.find((s) => s.name === sizeName) : undefined;
  if (sizeRow?.ingredientId?.trim()) {
    const perUnit = sizeRow.extraQty && sizeRow.extraQty > 0 ? sizeRow.extraQty : 1;
    return { ingredientId: sizeRow.ingredientId.trim(), perUnit };
  }
  const variant = product.variants?.find((v) => (variantId && v.id === variantId) || (sizeName && v.name === sizeName));
  if (variant?.linkedStockId?.trim()) return { ingredientId: variant.linkedStockId.trim(), perUnit: 1 };
  if (product.linkedStockId?.trim()) return { ingredientId: product.linkedStockId.trim(), perUnit: 1 };
  return { ingredientId: null, perUnit: 1 };
}

/**
 * ONE authoritative tracking mode per sold product/variant.
 *   recipe   → consume only the exact recipe (+ modifier ingredients)
 *   finished → consume only the mapped finished stock item (+ modifier ingredients)
 *   none     → consume nothing
 * Priority: explicit product mode → variant mode → legacy auto-detect.
 * A stale variant "recipe" that has no recipe but does have a stock link is treated as finished.
 */
export function resolveTrackMode(
  product: Product,
  sizeName: string | null,
  state?: AppState,
  variantId?: string | null,
): TrackMode {
  const valid = (m: unknown): m is TrackMode => m === "recipe" || m === "finished" || m === "none";
  if (valid(product.trackMode)) return product.trackMode;
  const variant = product.variants?.length
    ? product.variants.find((x) => (variantId && x.id === variantId) || (sizeName && (x.name === sizeName || x.id === sizeName))) ??
      (sizeName || variantId ? undefined : product.variants[0])
    : undefined;
  const link = finishedLink(product, sizeName, variantId).ingredientId;
  if (variant && valid(variant.trackMode)) {
    if (variant.trackMode === "recipe" && link && state) {
      const hasRecipe = variantRecipes(state, product.id, sizeName, variantId ?? variant.id).length > 0;
      if (!hasRecipe) return "finished";
    }
    return variant.trackMode;
  }
  if (link) return "finished";
  if (product.trackStock || product.trackFinishedStock) return "finished";
  if (state && state.recipes.some((r) => r.active && r.productId === product.id && !r.isAdjustment && !r.dealId)) {
    return "recipe";
  }
  return "none";
}

/** True when the owner explicitly chose this mode (product or variant), so "none" is intentional. */
export function isExplicitMode(product: Product, sizeName: string | null, variantId?: string | null): boolean {
  if (product.trackMode) return true;
  const v = product.variants?.find((x) => (variantId && x.id === variantId) || (sizeName && x.name === sizeName));
  return v?.trackMode === "none";
}

function resolveVariantName(product: Product, config: LineConfig): string | null {
  if (config.variantId && product.variants?.length) {
    const v = product.variants.find((x) => x.id === config.variantId);
    if (v) return v.name;
  }
  return config.sizeName ?? null;
}

function validateRecipeLines(
  state: AppState,
  recipe: Recipe,
  lineKey: string,
  productName: string,
  variantName: string | null,
  issues: RecipeIssue[],
): void {
  if (!recipe.lines.length) {
    issues.push({
      code: "EMPTY_RECIPE",
      lineKey,
      productId: recipe.productId ?? undefined,
      productName,
      variantName,
      recipeId: recipe.id,
      message: `${productName}${variantName ? ` (${variantName})` : ""} has an empty recipe.`,
    });
    return;
  }
  for (const line of recipe.lines) {
    if (!recipe.isAdjustment && !(line.qty > 0)) {
      issues.push({
        code: "BAD_QTY",
        lineKey,
        productName,
        variantName,
        recipeId: recipe.id,
        ingredientId: line.ingredientId,
        message: `${productName}: recipe quantity must be greater than zero.`,
      });
      continue;
    }
    if (recipe.isAdjustment && line.qty === 0) {
      issues.push({
        code: "BAD_QTY",
        lineKey,
        productName,
        variantName,
        recipeId: recipe.id,
        ingredientId: line.ingredientId,
        message: `${productName}: adjustment quantity cannot be zero.`,
      });
      continue;
    }
    const ing = ingredientById(state, line.ingredientId);
    if (!ing) {
      issues.push({
        code: "MISSING_INGREDIENT",
        lineKey,
        productName,
        variantName,
        recipeId: recipe.id,
        ingredientId: line.ingredientId,
        message: `${productName}${variantName ? ` (${variantName})` : ""}: ingredient missing from inventory.`,
      });
      continue;
    }
    if (ing.active === false) {
      issues.push({
        code: "INACTIVE_INGREDIENT",
        lineKey,
        productName,
        variantName,
        recipeId: recipe.id,
        ingredientId: ing.id,
        ingredientName: ing.name,
        message: `${productName}: ingredient “${ing.name}” is archived.`,
      });
    }
  }
}

function validateProductLine(
  state: AppState,
  line: CartLine,
  product: Product,
  issues: RecipeIssue[],
): void {
  const sizeName = line.config.sizeName ?? null;
  const variantName = resolveVariantName(product, line.config);
  const variantId = resolveVariantId(product, line.config);
  const mode = resolveTrackMode(product, sizeName, state, variantId);
  const label = `${product.name}${variantName ? ` (${variantName})` : ""}`;

  if (product.sizes.length > 0 && !sizeName && !variantId) {
    issues.push({
      code: "NO_VARIANT",
      lineKey: line.key,
      productId: product.id,
      productName: product.name,
      message: `Choose a size for ${product.name}.`,
    });
    return;
  }

  if (mode === "none") return;

  if (mode === "finished") {
    const { ingredientId } = finishedLink(product, sizeName, variantId);
    if (ingredientId) {
      const ing = ingredientById(state, ingredientId);
      if (!ing) {
        issues.push({
          code: "NO_LINKED_STOCK",
          lineKey: line.key,
          productId: product.id,
          productName: product.name,
          variantName,
          message: `${label}: linked stock item is missing.`,
        });
      } else if (ing.active === false) {
        issues.push({
          code: "INACTIVE_INGREDIENT",
          lineKey: line.key,
          productId: product.id,
          productName: product.name,
          variantName,
          ingredientId: ing.id,
          ingredientName: ing.name,
          message: `${label}: stock item “${ing.name}” is archived.`,
        });
      }
      return;
    }
    if (product.trackStock) return;
    issues.push({
      code: "NO_LINKED_STOCK",
      lineKey: line.key,
      productId: product.id,
      productName: product.name,
      variantName,
      message: `${label} is set to finished stock but no stock item is linked. Link a stock item or change the tracking mode.`,
    });
    return;
  }

  // mode === "recipe"
  const flavours = line.config.flavours ?? [];
  if (flavours.length === 2 && product.halfAndHalf) {
    const base = recipeForProduct(state, product.id, sizeName, null, variantId);
    const flavourSpecific = hasFlavourRecipes(state, product.id, sizeName, variantId);
    if (!base && !flavourSpecific) {
      issues.push({
        code: "NO_RECIPE",
        lineKey: line.key,
        productId: product.id,
        productName: product.name,
        variantName,
        message: `${label} has no recipe. Add a recipe or mark the item as not tracked.`,
      });
      return;
    }
    if (base) validateRecipeLines(state, base, line.key, product.name, variantName, issues);
    if (flavourSpecific) {
      for (const flavour of flavours) {
        const fr = exactFlavourRecipe(state, product.id, sizeName, flavour, variantId);
        if (!fr) {
          issues.push({
            code: "NO_RECIPE",
            lineKey: line.key,
            productId: product.id,
            productName: product.name,
            variantName,
            message: `${label}: the “${flavour}” half has no recipe. Add a ${flavour} recipe for this size.`,
          });
        } else {
          validateRecipeLines(state, fr, line.key, product.name, variantName, issues);
        }
      }
    }
    return;
  }

  const flavour = flavours[0] ?? null;
  const recipe = recipeForProduct(state, product.id, sizeName, flavour, variantId);
  if (!recipe) {
    issues.push({
      code: "NO_RECIPE",
      lineKey: line.key,
      productId: product.id,
      productName: product.name,
      variantName,
      message: `${label}${flavour ? ` · ${flavour}` : ""} has no recipe for this exact size. Add one in Stock → Recipes, or set tracking to Finished stock / Not tracked.`,
    });
    return;
  }
  validateRecipeLines(state, recipe, line.key, product.name, variantName, issues);
}

/**
 * Validate every cart line that should affect inventory/COGS.
 * When settings.requireCompleteRecipes is true (default for new installs),
 * missing recipes block checkout.
 */
export function validateCartRecipes(
  state: AppState,
  lines: PricedLine[] | CartLine[],
): { ok: true } | { ok: false; issues: RecipeIssue[] } {
  const require = state.settings.requireCompleteRecipes !== false;
  // If explicitly disabled, still validate broken ingredient refs on existing recipes
  const issues: RecipeIssue[] = [];

  for (const entry of lines) {
    const line: CartLine = "line" in entry ? entry.line : entry;

    if (line.kind === "deal") {
      const dealRecipe = state.recipes.find(
        (r) => r.active && r.dealId === line.refId && !r.isAdjustment,
      );
      // A deal-level recipe only covers extras; every component is validated as well.
      if (dealRecipe) validateRecipeLines(state, dealRecipe, line.key, "Deal", null, issues);
      let covered = false;
      for (const pick of line.config.picks ?? []) {
        const product = productById(state, pick.productId);
        if (!product) {
          issues.push({
            code: "NO_PRODUCT",
            lineKey: line.key,
            productId: pick.productId,
            message: `Deal item is missing from the menu.`,
          });
          continue;
        }
        const pickLine: CartLine = {
          key: `${line.key}:${pick.slotId}:${pick.productId}`,
          kind: "product",
          refId: pick.productId,
          qty: pick.qty,
          notes: "",
          config: {
            sizeName: pick.sizeName ?? undefined,
            flavours: pick.flavour ? [pick.flavour] : undefined,
          },
        };
        const before = issues.length;
        validateProductLine(state, pickLine, product, issues);
        if (issues.length === before) covered = true;
      }
      if (!covered && !dealRecipe && (line.config.picks ?? []).length === 0 && require) {
        issues.push({
          code: "MISSING_DEAL_COVERAGE",
          lineKey: line.key,
          message: `Deal has no recipe and no component picks to consume stock.`,
        });
      }
      continue;
    }

    const product = productById(state, line.refId);
    if (!product) {
      issues.push({
        code: "NO_PRODUCT",
        lineKey: line.key,
        productId: line.refId,
        message: `Item is no longer on the menu.`,
      });
      continue;
    }
    validateProductLine(state, line, product, issues);
  }

  // When requireCompleteRecipes is false, only block on hard corruption (missing ingredient refs on recipes that exist)
  const blocking = require
    ? issues
    : issues.filter((i) =>
        i.code === "MISSING_INGREDIENT" ||
        i.code === "BAD_QTY" ||
        i.code === "NO_PRODUCT" ||
        i.code === "NO_LINKED_STOCK",
      );

  if (blocking.length === 0) return { ok: true };
  return { ok: false, issues: blocking };
}

export function formatRecipeIssues(issues: RecipeIssue[]): string {
  const lines = issues.slice(0, 5).map((i) => i.message);
  if (issues.length > 5) lines.push(`…and ${issues.length - 5} more issue(s).`);
  return lines.join(" ");
}
