/**
 * Single, strict recipe resolver shared by checkout planning and the validation gate.
 *
 * Rules (no silent fallbacks):
 *  - A sized product only ever matches recipes bound to the SAME variant
 *    (variantId, or legacy size name when the recipe predates variant ids).
 *  - A product without sizes only matches size-less recipes.
 *  - With a flavour: the exact flavour recipe, else the variant's base recipe.
 *  - Without a flavour: the variant's base recipe only.
 *  - No match means undefined. The caller must report it; it must never borrow
 *    another size's recipe.
 */
import type { AppState, LineConfig, Product, Recipe } from "./types.ts";

export function resolveVariantId(product: Product | undefined, config: LineConfig): string | null {
  if (!product) return null;
  if (config.variantId) return config.variantId;
  if (config.sizeName && product.variants?.length) {
    const v = product.variants.find((x) => x.name === config.sizeName);
    if (v) return v.id;
  }
  if (config.sizeName && product.sizes.length) {
    const s = product.sizes.find((x) => x.name === config.sizeName);
    if (s?.id) return s.id;
  }
  return null;
}

export function isSizedProduct(product: Product | undefined): boolean {
  return !!product && (product.sizes.length > 0 || (product.variants?.length ?? 0) > 0);
}

/** All active base/flavour recipes that belong to exactly this product variant. */
export function variantRecipes(
  state: AppState,
  productId: string,
  sizeName: string | null,
  variantId?: string | null,
): Recipe[] {
  const product = state.products.find((p) => p.id === productId);
  const all = state.recipes.filter((r) => r.active && r.productId === productId && !r.isAdjustment && !r.dealId);
  if (!isSizedProduct(product)) return all.filter((r) => !r.variantId && !r.sizeName);
  return all.filter(
    (r) =>
      (!!variantId && r.variantId === variantId) ||
      (!r.variantId && !!sizeName && r.sizeName === sizeName),
  );
}

export function recipeForProduct(
  state: AppState,
  productId: string,
  sizeName: string | null,
  flavourName?: string | null,
  variantId?: string | null,
): Recipe | undefined {
  const candidates = variantRecipes(state, productId, sizeName, variantId);
  if (flavourName) {
    return (
      candidates.find((r) => (r.flavourName ?? null) === flavourName) ??
      candidates.find((r) => !r.flavourName)
    );
  }
  return candidates.find((r) => !r.flavourName);
}

/** True when this variant has at least one flavour-specific recipe. */
export function hasFlavourRecipes(
  state: AppState,
  productId: string,
  sizeName: string | null,
  variantId?: string | null,
): boolean {
  return variantRecipes(state, productId, sizeName, variantId).some((r) => !!r.flavourName);
}

/** Exact flavour recipe only (no base fallback). */
export function exactFlavourRecipe(
  state: AppState,
  productId: string,
  sizeName: string | null,
  flavourName: string,
  variantId?: string | null,
): Recipe | undefined {
  return variantRecipes(state, productId, sizeName, variantId).find((r) => r.flavourName === flavourName);
}
