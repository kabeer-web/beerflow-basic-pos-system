import { Fragment, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { formatPkr, formatUnitCost, formatWhen, localDate, parseQty, rupeesToPaisa } from "@/lib/pos/money";
import { convertToIngredientUnit, customerStats, partyBalance, summarize } from "@/lib/pos/logic";
import { formatIngredientStock, ingredientLabel } from "@/lib/pos/stock-display";
import { foodCostReport, ingredientLedgerReport, productConsumptionReport } from "@/lib/pos/stock-report";
import { dimensionOf, validatePackRules } from "@/lib/pos/units";
import { usePos } from "@/lib/pos/store";
import { useLifecycle } from "@/lib/pos/lifecycle";
import type { Customer, Expense, Ingredient, LedgerEntry, Party, PayMethod, Recipe } from "@/lib/pos/types";
import { act, BeerflowMark, Button, controlClass, Empty, Field, Modal, Stat } from "@/components/pos/ui";

export function InventoryScreen() {
  const pos = usePos();
  const state = pos.state!;
  const [ingredient, setIngredient] = useState<Ingredient | null>(null);
  const [moveOpen, setMoveOpen] = useState(false);
  const [recipeOpen, setRecipeOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [filterKind, setFilterKind] = useState<"all" | "ingredient" | "direct" | "packaging" | "prepared" | "low">("all");
  const [showHistory, setShowHistory] = useState(false);

  const activeItems = state.ingredients.filter((item) => item.active);
  const value = activeItems.reduce((sum, item) => sum + Math.round(Math.max(0, item.stockQty) * item.avgCostPaisa), 0);
  const lowItems = activeItems.filter((item) => item.minQty > 0 && item.stockQty <= item.minQty);
  const outItems = activeItems.filter((item) => item.stockQty <= 0);
  const totalPurchased = state.stockMovements.filter((m) => m.type === "purchase").reduce((s, m) => s + Math.abs(m.qty), 0);
  // Net consumption = sale deductions minus their reversals (a cancelled sale is not usage).
  const totalConsumed = state.stockMovements.filter((m) => m.type === "sale" || m.type === "reversal").reduce((s, m) => s - m.qty, 0);
  const totalWasted = state.stockMovements.filter((m) => m.type === "wastage").reduce((s, m) => s + Math.abs(m.qty), 0);

  const q = search.trim().toLowerCase();
  const filtered = activeItems.filter((item) => {
    if (filterKind === "low" && !(item.minQty > 0 && item.stockQty <= item.minQty)) return false;
    if (filterKind !== "all" && filterKind !== "low" && item.kind !== filterKind) return false;
    if (!q) return true;
    const hay = [item.name, item.brand, item.sizeLabel, item.category, item.sku, item.barcode, item.supplier].filter(Boolean).join(" ").toLowerCase();
    return hay.includes(q);
  });

  // Group: parents first, then their variants indented
  const parents = filtered.filter((item) => !item.parentId);
  const variantsOf = (parentId: string) => filtered.filter((item) => item.parentId === parentId);

  function displayName(item: Ingredient) {
    return ingredientLabel(item);
  }

  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="font-display text-2xl">Ingredients & Stock</h2>
          <p className="max-w-xl text-sm text-muted">One place for raw ingredients and direct-sale items (drinks, packaged goods). Stock value uses weighted average purchase cost. Sales deduct recipes automatically.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" onClick={() => setIngredient({ id: "", name: "", unit: "g", kind: "ingredient", stockQty: 0, avgCostPaisa: 0, minQty: 0, active: true })}>Add stock item</Button>
          <Button variant="outline" onClick={() => setMoveOpen(true)}>Stock movement</Button>
          <Button variant="outline" onClick={() => setRecipeOpen(true)}>Recipe</Button>
          <Button variant="outline" onClick={() => setShowHistory((v) => !v)}>{showHistory ? "Hide history" : "Activity History"}</Button>
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Stock value (cost)" value={formatPkr(value)} note="Weighted average purchase cost" />
        <Stat label="Active items" value={String(activeItems.length)} note={`${lowItems.length} low · ${outItems.length} out`} />
        <Stat label="Consumed (all time)" value={String(Math.round(totalConsumed))} note="Recipe + direct sales" />
        <Stat label="Wasted" value={String(Math.round(totalWasted))} note={`Purchased: ${Math.round(totalPurchased)}`} />
      </div>

      {lowItems.length > 0 && (
        <div className="rounded-2xl border border-amber-500/40 bg-amber-500/10 p-4 text-sm">
          <p className="font-semibold text-amber-200">Low stock ({lowItems.length})</p>
          <ul className="mt-2 grid gap-1 sm:grid-cols-2">
            {lowItems.slice(0, 12).map((item) => (
              <li key={item.id}>{displayName(item)}: {formatIngredientStock(item)} (min {formatIngredientStock(item, item.minQty)})</li>
            ))}
          </ul>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <input
          className={controlClass + " max-w-xs"}
          placeholder="Search name, brand, size, SKU…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <select className={controlClass + " max-w-[10rem]"} value={filterKind} onChange={(e) => setFilterKind(e.target.value as typeof filterKind)}>
          <option value="all">All types</option>
          <option value="ingredient">Ingredients</option>
          <option value="direct">Direct sale</option>
          <option value="packaging">Packaging</option>
          <option value="prepared">Prepared</option>
          <option value="low">Low stock only</option>
        </select>
      </div>

      <div className="overflow-auto rounded-2xl border border-border">
        <table className="w-full min-w-[48rem] text-left text-sm">
          <thead className="bg-surface text-muted">
            <tr>
              <th className="p-3">Item</th>
              <th className="p-3">Type</th>
              <th className="p-3">Current</th>
              <th className="p-3">Avg cost</th>
              <th className="p-3">Min</th>
              <th className="p-3"></th>
            </tr>
          </thead>
          <tbody>
            {parents.length === 0 && (
              <tr><td colSpan={6} className="p-6 text-center text-muted">No stock items match. Add an ingredient or direct-sale item.</td></tr>
            )}
            {parents.map((item) => {
              const kids = variantsOf(item.id);
              return (
                <Fragment key={item.id}>
                  <tr className="border-t border-border">
                    <td className="p-3 font-semibold">
                      {displayName(item)}
                      {item.supplier && <span className="block text-xs text-muted">Supplier: {item.supplier}</span>}
                    </td>
                    <td className="p-3 text-muted">{item.kind}{item.brand ? ` · ${item.brand}` : ""}</td>
                    <td className="p-3">{formatIngredientStock(item)}</td>
                    <td className="p-3">{formatUnitCost(item.avgCostPaisa)}</td>
                    <td className="p-3">{item.minQty || "—"}</td>
                    <td className="p-3">
                      <div className="flex flex-wrap gap-1">
                        <Button variant="ghost" onClick={() => setIngredient(item)}>Edit</Button>
                        <Button variant="ghost" onClick={() => setIngredient({
                          id: "", name: item.name, unit: item.unit, kind: item.kind || "direct",
                          stockQty: 0, avgCostPaisa: 0, minQty: 0, active: true,
                          parentId: item.id, brand: item.brand || item.name, sizeLabel: "",
                        })}>+ Variant</Button>
                        <Button variant="ghost" onClick={() => {
                          const hasHistory = state.stockMovements.some((move) => move.ingredientId === item.id);
                          const ask = hasHistory
                            ? `${displayName(item)} has stock history, so it will be hidden (history is kept). Continue?`
                            : `Delete ${displayName(item)}? It will also be removed from any recipe.`;
                          if (!window.confirm(ask)) return;
                          void act(() => pos.removeIngredient(item.id), hasHistory ? "Item archived" : "Item deleted");
                        }}>Delete</Button>
                      </div>
                    </td>
                  </tr>
                  {kids.map((child) => (
                    <tr key={child.id} className="border-t border-border/60 bg-surface/40">
                      <td className="p-3 pl-8">
                        <span className="text-muted">↳ </span>
                        <span className="font-medium">{child.sizeLabel || child.name}</span>
                        {child.brand && <span className="text-xs text-muted"> · {child.brand}</span>}
                      </td>
                      <td className="p-3 text-muted">variant</td>
                      <td className="p-3">{formatIngredientStock(child)}</td>
                      <td className="p-3">{formatUnitCost(child.avgCostPaisa)}</td>
                      <td className="p-3">{child.minQty || "—"}</td>
                      <td className="p-3">
                        <div className="flex gap-1">
                          <Button variant="ghost" onClick={() => setIngredient(child)}>Edit</Button>
                          <Button variant="ghost" onClick={() => {
                            if (!window.confirm(`Delete variant ${displayName(child)}?`)) return;
                            void act(() => pos.removeIngredient(child.id), "Variant removed");
                          }}>Delete</Button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>

      {showHistory && (
        <section className="rounded-2xl border border-border p-4">
          <h2 className="font-display text-2xl">Activity History</h2>
          <p className="mt-1 text-sm text-muted">Every stock change, sale deduction, and important action. Not editable by cashiers.</p>
          {state.audit.length === 0 ? (
            <p className="mt-3 text-sm text-muted">No activity recorded yet.</p>
          ) : (
            <ul className="mt-3 max-h-96 space-y-2 overflow-auto">
              {state.audit.slice(0, 100).map((ev) => (
                <li key={ev.id} className="rounded-xl bg-surface px-3 py-2 text-sm">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="font-medium">{ev.action}</span>
                    <span className="text-xs text-muted">{formatWhen(ev.at)}</span>
                  </div>
                  <p className="text-muted">{ev.detail}</p>
                  <p className="text-xs text-muted">
                    {ev.actor}
                    {ev.itemName ? ` · ${ev.itemName}` : ""}
                    {ev.quantityChanged ? ` · ${ev.quantityChanged}` : ""}
                    {ev.orderId ? ` · Order ${ev.orderId}` : ""}
                    {ev.reason ? ` · ${ev.reason}` : ""}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      <section className="rounded-2xl border border-border p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-display text-2xl">Stock reports</h2>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => {
              const headers = ["Item", "Brand", "Size", "Kind", "Category", "Unit", "On hand", "Avg cost (paisa)", "Value (paisa)", "Min"];
              const rows = activeItems.map((item) => {
                const label = ingredientLabel(item);
                const val = Math.round(Math.max(0, item.stockQty) * item.avgCostPaisa);
                return [label, item.brand || "", item.sizeLabel || "", item.kind, String(item.category || ""), item.unit, String(item.stockQty), String(item.avgCostPaisa), String(val), String(item.minQty)];
              });
              downloadCsv(`stock-valuation-${localDate()}.csv`, headers, rows);
            }}>Export valuation CSV</Button>
            <Button variant="outline" onClick={() => {
              const headers = ["When", "Type", "Item", "Qty", "Unit", "Unit cost", "Total cost", "Reason", "Order"];
              const rows = [...state.stockMovements].reverse().map((move) => {
                const ing = state.ingredients.find((i) => i.id === move.ingredientId);
                const name = ing
                  ? ingredientLabel(ing)
                  : state.products.find((p) => p.id === move.productId)?.name ?? "Item";
                return [move.at, move.type, name, String(move.qty), ing?.unit || "", String(move.unitCostPaisa), String(move.totalCostPaisa), move.reason, move.orderId || ""];
              });
              downloadCsv(`stock-movements-${localDate()}.csv`, headers, rows);
            }}>Export movements CSV</Button>
          </div>
        </div>
        <p className="mt-1 text-sm text-muted">Valuation uses weighted average purchase cost. Consumption = sales + out. Reports use the live ledger.</p>
        <div className="mt-3 grid gap-3 sm:grid-cols-3">
          <div className="rounded-xl bg-surface p-3 text-sm">
            <p className="font-semibold">By category (value)</p>
            <ul className="mt-2 space-y-1">
              {Object.entries(activeItems.reduce((acc: Record<string, number>, item) => {
                const key = String(item.category || item.kind || "other");
                acc[key] = (acc[key] || 0) + Math.round(Math.max(0, item.stockQty) * item.avgCostPaisa);
                return acc;
              }, {})).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([cat, val]) => (
                <li key={cat} className="flex justify-between gap-2"><span>{cat}</span><span>{formatPkr(val)}</span></li>
              ))}
            </ul>
          </div>
          <div className="rounded-xl bg-surface p-3 text-sm">
            <p className="font-semibold">Most consumed (ledger)</p>
            <ul className="mt-2 space-y-1">
              {Object.entries(state.stockMovements.filter((m) => m.type === "sale" || m.type === "reversal").reduce((acc: Record<string, number>, m) => {
                const id = m.ingredientId || m.productId || "?";
                acc[id] = (acc[id] || 0) - m.qty;
                return acc;
              }, {})).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([id, qty]) => {
                const ing = state.ingredients.find((i) => i.id === id);
                const name = ing ? ingredientLabel(ing) : state.products.find((p) => p.id === id)?.name || id;
                return <li key={id} className="flex justify-between gap-2"><span className="truncate">{name}</span><span>{Math.round(qty)}</span></li>;
              })}
            </ul>
          </div>
          <div className="rounded-xl bg-surface p-3 text-sm">
            <p className="font-semibold">Recent purchases</p>
            <ul className="mt-2 space-y-1">
              {state.stockMovements.filter((m) => m.type === "purchase").slice().reverse().slice(0, 8).map((m) => {
                const ing = state.ingredients.find((i) => i.id === m.ingredientId);
                const name = ing ? ingredientLabel(ing) : "Item";
                return <li key={m.id} className="flex justify-between gap-2"><span className="truncate">{name}</span><span>+{m.qty}</span></li>;
              })}
            </ul>
          </div>
        </div>
        <h3 className="mt-4 font-display text-xl">Recent movements</h3>
        {state.stockMovements.length === 0 ? <p className="mt-2 text-sm text-muted">No stock movements yet. Counts stay at zero until you receive stock.</p> : (
          <ul className="mt-2 grid gap-2">
            {[...state.stockMovements].reverse().slice(0, 30).map((move) => {
              const ing = state.ingredients.find((item) => item.id === move.ingredientId);
              const name = ing
                ? ingredientLabel(ing)
                : state.products.find((item) => item.id === move.productId)?.name
                ?? "Item";
              const label =
                move.type === "sale" ? "Used in Sales"
                : move.type === "purchase" ? "Purchased"
                : move.type === "wastage" ? "Wasted"
                : move.type === "reversal" ? "Reversed"
                : move.type === "adjustment" ? "Adjustment"
                : move.type === "out" ? "Taken out"
                : move.type === "opening" ? "Opening stock"
                : move.type === "purchase_return" ? "Returned to supplier"
                : move.type;
              const unit = ing?.unit ?? "";
              return (
                <li key={move.id} className="flex justify-between gap-3 rounded-xl bg-surface px-3 py-2 text-sm">
                  <span>
                    {name} · {label} · {ing ? `${move.qty > 0 ? "+" : "−"}${formatIngredientStock(ing, Math.abs(move.qty))}` : `${move.qty > 0 ? "+" : ""}${move.qty} ${unit}`}
                    {ing && move.balanceBefore != null && move.balanceAfter != null ? ` (${formatIngredientStock(ing, move.balanceBefore)} → ${formatIngredientStock(ing, move.balanceAfter)})` : ""}
                  </span>
                  <span className="text-muted">{move.at.slice(0, 16).replace("T", " ")}{move.actor ? ` · ${move.actor}` : ""} · {move.reason}</span>
                </li>
              );
            })}
          </ul>
        )}
      </section>
      <IngredientForm ingredient={ingredient} onClose={() => setIngredient(null)} />
      <MovementForm open={moveOpen} onClose={() => setMoveOpen(false)} />
      <RecipeForm open={recipeOpen} onClose={() => setRecipeOpen(false)} />
    </div>
  );
}

function IngredientForm({ ingredient, onClose }: { ingredient: Ingredient | null; onClose: () => void }) {
  const pos = usePos();
  const [draft, setDraft] = useState<Ingredient | null>(null);
  const [seen, setSeen] = useState<string | null>(null);
  const [invType, setInvType] = useState<"weight" | "quantity" | "drink" | "other">("weight");
  const [customBrand, setCustomBrand] = useState(false);
  const [customSize, setCustomSize] = useState(false);
  if (ingredient && seen !== ingredient.id + (ingredient.name || "") + (ingredient.sizeLabel || "")) {
    setSeen(ingredient.id + (ingredient.name || "") + (ingredient.sizeLabel || ""));
    setDraft(ingredient);
    setInvType("weight");
    setCustomBrand(false);
    setCustomSize(false);
  }
  if (!ingredient || !draft) return null;
  const isVariant = Boolean(draft.parentId);
  const typed = !draft.id && !isVariant;
  const BRANDS = ["Pepsi", "Coca-Cola", "Sprite", "7UP", "Fanta", "Mirinda", "Mountain Dew", "Sting"];
  const SIZES = ["250ml", "300ml", "345ml", "500ml", "1L", "1.5L", "2.25L"];
  function pickType(next: typeof invType) {
    setInvType(next);
    if (next === "weight") setDraft({ ...draft!, unit: "g", purchaseUnit: "kg", conversionFactor: 1000, kind: "ingredient", category: undefined, brand: undefined, sizeLabel: undefined, packRules: undefined });
    else if (next === "quantity") setDraft({ ...draft!, unit: "pcs", purchaseUnit: "pcs", conversionFactor: 1, kind: "ingredient", category: undefined, brand: undefined, sizeLabel: undefined, packRules: undefined });
    else if (next === "drink") setDraft({ ...draft!, unit: "pcs", purchaseUnit: "pcs", conversionFactor: 1, kind: "direct", category: "Drinks", name: draft!.brand || "", packRules: undefined });
  }
  return (
    <Modal open title={draft.id ? (isVariant ? "Edit variant" : "Edit stock item") : (isVariant ? "New size / variant" : "New stock item")} onClose={onClose}>
      <div className="grid gap-3">
        {typed ? (
          <Field label="Inventory type">
            <select className={controlClass} value={invType} onChange={(event) => pickType(event.target.value as typeof invType)}>
              <option value="weight">Weight based (buy in KG, used in grams)</option>
              <option value="quantity">Quantity based (NO.: eggs, buns, cups)</option>
              <option value="drink">Drink (brand + size, counted in bottles)</option>
              <option value="other">Other (liquids / custom unit)</option>
            </select>
          </Field>
        ) : null}
        {typed && invType === "drink" ? (
          <div className="grid gap-3">
            <div className="grid grid-cols-2 gap-3">
              <Field label="Brand">
                <select className={controlClass} value={customBrand ? "__other" : draft.brand || ""} onChange={(event) => {
                  if (event.target.value === "__other") { setCustomBrand(true); setDraft({ ...draft, brand: "", name: "" }); }
                  else { setCustomBrand(false); setDraft({ ...draft, brand: event.target.value, name: event.target.value }); }
                }}>
                  <option value="">Choose brand</option>
                  {BRANDS.map((b) => <option key={b} value={b}>{b}</option>)}
                  <option value="__other">Other…</option>
                </select>
                {customBrand ? <input className={`${controlClass} mt-2`} value={draft.brand || ""} placeholder="Brand name" onChange={(event) => setDraft({ ...draft, brand: event.target.value, name: event.target.value })} /> : null}
              </Field>
              <Field label="Size">
                <select className={controlClass} value={customSize ? "__other" : draft.sizeLabel || ""} onChange={(event) => {
                  if (event.target.value === "__other") { setCustomSize(true); setDraft({ ...draft, sizeLabel: "" }); }
                  else { setCustomSize(false); setDraft({ ...draft, sizeLabel: event.target.value }); }
                }}>
                  <option value="">Choose size</option>
                  {SIZES.map((z) => <option key={z} value={z}>{z}</option>)}
                  <option value="__other">Other…</option>
                </select>
                {customSize ? <input className={`${controlClass} mt-2`} value={draft.sizeLabel || ""} placeholder="e.g. 400ml" onChange={(event) => setDraft({ ...draft, sizeLabel: event.target.value })} /> : null}
              </Field>
            </div>
            <Field label="Selling rate per bottle (Rs)">
              <input className={controlClass} inputMode="decimal" value={draft.sellingPricePaisa ? String(draft.sellingPricePaisa / 100) : ""} placeholder="0" onChange={(event) => setDraft({ ...draft, sellingPricePaisa: Math.round((Number(event.target.value) || 0) * 100) })} />
            </Field>
            <p className="text-xs text-muted">Each brand + size is its own stock item (Pepsi 500ml and Pepsi 1.5L are never mixed). Stock is counted in bottles, not ml.</p>
          </div>
        ) : (
          <>
        <Field label="Name">
          <input className={controlClass} value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} placeholder="e.g. Eggs or 7UP" />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Brand (optional)">
            <input className={controlClass} value={draft.brand || ""} onChange={(event) => setDraft({ ...draft, brand: event.target.value })} placeholder="e.g. 7UP, Pepsi" />
          </Field>
          <Field label="Size / variant">
            <input className={controlClass} value={draft.sizeLabel || ""} onChange={(event) => setDraft({ ...draft, sizeLabel: event.target.value })} placeholder="e.g. 250ml, 1.5L" />
          </Field>
        </div>
          </>
        )}
        {typed && invType !== "other" ? (
          <p className="rounded-xl bg-surface-2 p-3 text-sm">
            {invType === "weight" ? "Buy in KG, stored and deducted in grams (1 KG = 1000 g)." : invType === "drink" ? "Counted in bottles (NO.). One sale deducts exactly the bottles sold." : "Counted in pieces (NO.). One recipe use deducts exactly that many."}
          </p>
        ) : (
          <>
        <Field label="Unit">
          <select className={controlClass} value={draft.unit} onChange={(event) => setDraft({ ...draft, unit: event.target.value })}>
            <option value="g">grams (g)</option>
            <option value="kg">kilograms (kg)</option>
            <option value="ml">millilitres (ml)</option>
            <option value="l">litres (l)</option>
            <option value="pcs">pieces (pcs)</option>
            <option value="dozen">dozen</option>
            <option value="bottle">bottle</option>
            <option value="carton">carton</option>
            <option value="can">can</option>
            <option value="packet">packet</option>
            <option value="box">box</option>
          </select>
        </Field>
        <div className="grid gap-2 rounded-xl border border-border p-3">
          <p className="text-sm font-medium">Packing (optional)</p>
          <p className="text-xs text-muted">Tell the system what one pack holds so purchases convert exactly, e.g. 1 carton = 12 bottle, then 1 bottle = 1500 ml. Grams and ml are never mixed without a rule.</p>
          {(draft.packRules ?? []).map((rule, index) => (
            <div key={index} className="grid grid-cols-[auto_5rem_auto_6rem_auto] items-center gap-2 text-sm">
              <span>1</span>
              <input className={controlClass} value={rule.unit} placeholder="carton" onChange={(event) => setDraft({ ...draft, packRules: (draft.packRules ?? []).map((r, i) => (i === index ? { ...r, unit: event.target.value } : r)) })} />
              <span>=</span>
              <input className={controlClass} inputMode="decimal" value={String(rule.contains || "")} placeholder="12" onChange={(event) => setDraft({ ...draft, packRules: (draft.packRules ?? []).map((r, i) => (i === index ? { ...r, contains: Number(event.target.value) || 0 } : r)) })} />
              <input className={controlClass} value={rule.containsUnit} placeholder="bottle" onChange={(event) => setDraft({ ...draft, packRules: (draft.packRules ?? []).map((r, i) => (i === index ? { ...r, containsUnit: event.target.value } : r)) })} />
              <Button variant="ghost" onClick={() => setDraft({ ...draft, packRules: (draft.packRules ?? []).filter((_, i) => i !== index) })}>Remove</Button>
            </div>
          ))}
          {validatePackRules(draft.packRules) ? <p className="text-sm text-danger">{validatePackRules(draft.packRules)}</p> : null}
          <Button variant="outline" onClick={() => setDraft({ ...draft, packRules: [...(draft.packRules ?? []), { unit: "", contains: 0, containsUnit: "" }] })}>Add packing rule</Button>
        </div>
          </>
        )}
        {!draft.id ? (
          <div className="grid grid-cols-2 gap-3">
            <Field label={`Opening quantity (${typed && invType === "weight" ? "KG" : draft.unit === "pcs" ? (invType === "drink" ? "bottles" : "NO.") : draft.unit})`}>
              <input className={controlClass} inputMode="decimal" value={draft.stockQty ? String(typed && invType === "weight" ? draft.stockQty / 1000 : draft.stockQty) : ""} placeholder="0" onChange={(event) => setDraft({ ...draft, stockQty: typed && invType === "weight" ? Math.round((Number(event.target.value) || 0) * 1000 * 1000) / 1000 : Number(event.target.value) || 0 })} />
            </Field>
            {typed && invType === "weight" ? (
              <Field label="Purchase rate per KG (Rs)">
                <input className={controlClass} inputMode="decimal" value={draft.avgCostPaisa ? String((draft.avgCostPaisa * 1000) / 100) : ""} placeholder="0" onChange={(event) => setDraft({ ...draft, avgCostPaisa: ((Number(event.target.value) || 0) * 100) / 1000 })} />
              </Field>
            ) : (
              <Field label={typed && invType === "drink" ? "Purchase rate per bottle (Rs)" : `Cost per ${draft.unit} (Rs)`}>
                <input className={controlClass} inputMode="decimal" value={draft.avgCostPaisa ? String(draft.avgCostPaisa / 100) : ""} placeholder="0" onChange={(event) => setDraft({ ...draft, avgCostPaisa: Math.round((Number(event.target.value) || 0) * 100 * 1000) / 1000 })} />
              </Field>
            )}
          </div>
        ) : null}
        <p className="text-xs text-muted">Keep one base unit per item. 1 kg = 1000 g, 1 l = 1000 ml, 1 dozen = 12 pcs.</p>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Low stock alert">
            <input className={controlClass} value={String(draft.minQty)} onChange={(event) => setDraft({ ...draft, minQty: Number(event.target.value) || 0 })} />
          </Field>
          <Field label="Type">
            <select className={controlClass} value={draft.kind} onChange={(event) => setDraft({ ...draft, kind: event.target.value as Ingredient["kind"] })}>
              <option value="ingredient">Ingredient (recipe)</option>
              <option value="direct">Direct sale (drinks, snacks)</option>
              <option value="packaging">Packaging</option>
              <option value="prepared">Prepared in-house</option>
            </select>
          </Field>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Supplier (optional)">
            <input className={controlClass} value={draft.supplier || ""} onChange={(event) => setDraft({ ...draft, supplier: event.target.value })} />
          </Field>
          <Field label="SKU / barcode">
            <input className={controlClass} value={draft.barcode || draft.sku || ""} onChange={(event) => setDraft({ ...draft, barcode: event.target.value, sku: event.target.value })} />
          </Field>
        </div>
        <Field label="Notes">
          <input className={controlClass} value={draft.notes || ""} onChange={(event) => setDraft({ ...draft, notes: event.target.value })} />
        </Field>
        <p className="text-xs text-muted">{draft.id ? "To change the quantity of an existing item, use a Stock movement so every change is recorded." : "Opening quantity is saved as an Opening stock movement in the ledger."}</p>
        <Button onClick={() => void act(() => pos.saveIngredient(draft), "Saved").then(onClose)}>Save</Button>
      </div>
    </Modal>
  );
}

function MovementForm({ open, onClose }: { open: boolean; onClose: () => void }) {
  const pos = usePos();
  const state = pos.state!;
  const activeIngredients = state.ingredients.filter((item) => item.active);
  const [ingredientId, setIngredientId] = useState("");
  const [type, setType] = useState<"purchase" | "purchase_return" | "out" | "wastage" | "adjustment" | "count">("purchase");
  const [qty, setQty] = useState("");
  const [entryUnit, setEntryUnit] = useState("");
  const [cost, setCost] = useState("");
  const [reason, setReason] = useState("");
  const [method, setMethod] = useState<"cash" | "card" | "credit" | "none">("cash");
  const [partyId, setPartyId] = useState("");
  const [day, setDay] = useState(localDate());
  const [adjustmentIn, setAdjustmentIn] = useState(true);

  // When modal opens, pick a valid active ingredient (avoids stale / empty id → "Ingredient not found")
  useEffect(() => {
    if (!open) return;
    setDay(localDate());
    setQty("");
    setCost("");
    setReason("");
    setEntryUnit("");
    const stillValid = activeIngredients.some((item) => item.id === ingredientId);
    if (!stillValid) {
      setIngredientId(activeIngredients[0]?.id ?? "");
    }
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const selected = activeIngredients.find((item) => item.id === ingredientId) ?? null;
  const stockUnit = (selected?.unit ?? "g").trim().toLowerCase() || "g";
  const effectiveEntryUnit = (entryUnit || stockUnit).trim().toLowerCase();

  const parsedQty = parseQty(qty);
  const converted =
    parsedQty !== null && parsedQty > 0
      ? convertToIngredientUnit(parsedQty, effectiveEntryUnit, stockUnit, selected?.packagingFactor, selected?.packRules)
      : null;
  const totalPaidPaisa = type === "purchase" ? rupeesToPaisa(cost || "") : null;
  // Precise unit cost (may be fractional, e.g. 4.5 paisa/g) — never round before dividing.
  const unitCostPaisa =
    converted && !converted.error && converted.qty > 0 && totalPaidPaisa !== null && totalPaidPaisa > 0
      ? totalPaidPaisa / converted.qty
      : 0;

  // Preview new weighted average after this purchase (fractional precision)
  let previewNewAvg: number | null = null;
  if (selected && type === "purchase" && converted && !converted.error && totalPaidPaisa !== null && totalPaidPaisa > 0) {
    const baseQty = Math.max(selected.stockQty, 0);
    const purchaseQty = converted.qty;
    const denom = baseQty + purchaseQty;
    if (denom > 0) {
      previewNewAvg = (baseQty * selected.avgCostPaisa + totalPaidPaisa) / denom;
    }
  }

  return (
    <Modal open={open} title="Stock movement" onClose={onClose}>
      <div className="grid gap-3">
        {activeIngredients.length === 0 ? (
          <p className="note-box note-warn">
            No active ingredients. First add an ingredient (e.g. Cheese, unit = g), then add stock.
          </p>
        ) : null}

        <Field label="Ingredient">
          <select
            className={controlClass}
            value={ingredientId}
            onChange={(event) => {
              setIngredientId(event.target.value);
              setEntryUnit("");
            }}
          >
            <option value="">— Select ingredient —</option>
            {activeIngredients.map((item) => (
              <option key={item.id} value={item.id}>
                {ingredientLabel(item)} (stock unit: {item.unit}) · on hand {formatIngredientStock(item)}
              </option>
            ))}
          </select>
        </Field>

        <select className={controlClass} value={type} onChange={(event) => setType(event.target.value as typeof type)}>
          <option value="purchase">Purchase in</option>
          <option value="purchase_return">Return to supplier</option>
          <option value="out">Remove stock (used / out)</option>
          <option value="wastage">Wastage</option>
          <option value="count">Correct stock: enter the actual counted quantity</option>
          <option value="adjustment">Adjustment (add / remove an amount)</option>
        </select>
        {type === "count" && selected ? (
          <p className="rounded-xl border border-border bg-surface-2 px-3 py-2 text-sm">
            System has <strong>{formatIngredientStock(selected)}</strong>.{" "}
            {converted && !converted.error ? (
              <>
                You counted <strong>{formatIngredientStock(selected, converted.qty)}</strong> → difference{" "}
                <strong>{converted.qty - selected.stockQty > 0 ? "+" : ""}{formatIngredientStock(selected, Math.round((converted.qty - selected.stockQty) * 1000) / 1000)}</strong>
              </>
            ) : (
              "Enter the quantity you actually counted below."
            )}
          </p>
        ) : null}
        {type === "adjustment" ? (
          <label className="text-sm">
            <input type="checkbox" checked={adjustmentIn} onChange={(event) => setAdjustmentIn(event.target.checked)} /> Add stock
            (uncheck to remove)
          </label>
        ) : null}

        <div className="grid grid-cols-[1fr_7rem] gap-2">
          <Field label="Quantity">
            <input className={controlClass} inputMode="decimal" value={qty} onChange={(event) => setQty(event.target.value)} placeholder="e.g. 5" />
          </Field>
          <Field label="Unit">
            <select className={controlClass} value={effectiveEntryUnit} onChange={(event) => setEntryUnit(event.target.value)}>
              <option value="g">g (grams)</option>
              <option value="kg">kg</option>
              <option value="ml">ml</option>
              <option value="l">litre (l)</option>
              <option value="pcs">pcs</option>
              <option value="dozen">dozen</option>
              <option value="packet">packet</option>
              <option value="box">box</option>
              {[...new Set((selected?.packRules ?? []).map((rule) => rule.unit.trim().toLowerCase()))]
                .filter((unit) => !["g", "kg", "ml", "l", "pcs", "dozen", "packet", "box"].includes(unit))
                .map((unit) => <option key={unit} value={unit}>{unit}</option>)}
            </select>
          </Field>
        </div>

        {/* Live conversion preview — stops kg/g confusion */}
        {selected && converted && !converted.error ? (
          <p className="rounded-xl border border-border bg-surface-2 px-3 py-2 text-sm">
            <strong>
              {parsedQty} {effectiveEntryUnit}
            </strong>{" "}
            → will store{" "}
            <strong>
              {converted.qty} {stockUnit}
            </strong>
            {effectiveEntryUnit !== stockUnit ? (
              <span className="text-muted"> (converted to ingredient stock unit)</span>
            ) : null}
          </p>
        ) : null}
        {converted?.error ? <p className="text-sm text-danger">{converted.error}</p> : null}
        <p className="text-xs text-muted">
          Ingredient is stocked in <strong>{stockUnit}</strong>. Recipe quantities must use the same unit. Example: cheese
          in <strong>g</strong> → enter purchase as 5 kg → saves 5,000 g; recipe of 100 g deducts 100 g.
        </p>

        {type === "purchase" ? (
          <Field label="Total paid (Rs)" hint="Full invoice amount for this quantity — NOT the price per gram/kg.">
            <input className={controlClass} inputMode="decimal" value={cost} onChange={(event) => setCost(event.target.value)} placeholder="e.g. 2000" />
          </Field>
        ) : null}

        {/* Cost preview */}
        {type === "purchase" && selected && unitCostPaisa > 0 && converted && !converted.error ? (
          <div className="note-box note-ok">
            <p>
              Cost per {stockUnit}: <strong>{formatUnitCost(unitCostPaisa)}</strong>
            </p>
            <p>
              Current avg: {formatUnitCost(selected.avgCostPaisa)}/{stockUnit}
              {previewNewAvg !== null ? (
                <>
                  {" "}
                  → new avg after save: <strong>{formatUnitCost(previewNewAvg)}/{stockUnit}</strong>
                </>
              ) : null}
            </p>
            <p className="text-xs opacity-80">
              Orders will deduct recipe qty × this average cost automatically (e.g. using 100 {stockUnit} costs {formatPkr(Math.round(100 * (previewNewAvg ?? unitCostPaisa)))}).
            </p>
          </div>
        ) : null}

        {type === "purchase" ? (
          <select className={controlClass} value={method} onChange={(event) => setMethod(event.target.value as typeof method)}>
            <option value="cash">Paid cash</option>
            <option value="card">Paid card</option>
            <option value="credit">On supplier account</option>
          </select>
        ) : null}
        {method === "credit" ? (
          <select className={controlClass} value={partyId} onChange={(event) => setPartyId(event.target.value)}>
            <option value="">Supplier</option>
            {state.parties
              .filter((party) => party.kind === "purchase")
              .map((party) => (
                <option key={party.id} value={party.id}>
                  {party.name}
                </option>
              ))}
          </select>
        ) : null}

        <Field label="Reason">
          <input className={controlClass} value={reason} onChange={(event) => setReason(event.target.value)} placeholder="e.g. Weekly cheese purchase" />
        </Field>
        <input className={controlClass} type="date" value={day} onChange={(event) => setDay(event.target.value)} />

        <Button
          onClick={() => {
            if (!ingredientId || !selected) {
              window.alert("Select an ingredient first. If the list is empty, add an ingredient before stocking.");
              return;
            }
            if (parsedQty === null || parsedQty <= 0) {
              window.alert("Enter a valid quantity (e.g. 5 or 1.5).");
              return;
            }
            if (!converted || converted.error) {
              window.alert(converted?.error ?? "Cannot convert units.");
              return;
            }
            if (converted.qty <= 0) {
              window.alert("Quantity must be greater than zero after conversion.");
              return;
            }
            let unitCost = 0;
            let totalCost: number | undefined;
            if (type === "purchase") {
              if (totalPaidPaisa === null || totalPaidPaisa <= 0) {
                window.alert("Enter the total amount paid in Rs for this whole quantity (not per gram).");
                return;
              }
              totalCost = totalPaidPaisa;
              unitCost = totalPaidPaisa / converted.qty;
              if (!(unitCost > 0)) {
                window.alert("Unit cost came out zero — check quantity and total paid.");
                return;
              }
            }
            if (reason.trim().length < 3) {
              window.alert("Write a short reason (at least 3 characters).");
              return;
            }
            if (type === "count") {
              void act(
                () => pos.adjustStockTo({ ingredientId: selected.id, actualQty: converted.qty, reason: reason.trim(), day }),
                "Stock corrected",
              ).then((ok) => {
                if (ok !== null) onClose();
              });
              return;
            }
            void act(
              () =>
                pos.postStock({
                  ingredientId: selected.id,
                  type: type as Exclude<typeof type, "count">,
                  qty: converted.qty,
                  adjustmentIn,
                  unitCostPaisa: unitCost,
                  totalCostPaisa: totalCost,
                  reason: reason.trim(),
                  partyId: partyId || null,
                  method: type === "purchase" ? method : "none",
                  day,
                }),
              "Stock updated",
            ).then((ok) => {
              if (ok !== null) onClose();
            });
          }}
        >
          Save movement
        </Button>
      </div>
    </Modal>
  );
}

function recipeUnitChoices(ing: Ingredient | undefined): string[] {
  if (!ing) return [];
  const dim = dimensionOf(ing.unit);
  const base = dim === "mass" ? ["g", "kg", "mg"] : dim === "volume" ? ["ml", "l"] : dim === "count" ? ["pcs", "dozen"] : [ing.unit];
  const fromRules = (ing.packRules ?? []).flatMap((rule) => [rule.unit.trim().toLowerCase()]);
  return [...new Set([ing.unit.trim().toLowerCase(), ...base, ...fromRules])];
}

function RecipeForm({ open, onClose }: { open: boolean; onClose: () => void }) {
  const pos = usePos();
  const state = pos.state!;
  const firstIng = state.ingredients.find((item) => item.active)?.id ?? "";
  type Line = { ingredientId: string; qty: string; unit: string };
  const blankLine = (): Line => ({ ingredientId: firstIng, qty: "", unit: state.ingredients.find((i) => i.id === firstIng)?.unit ?? "" });
  const firstProduct = state.products[0];
  const [recipeId, setRecipeId] = useState("");
  const [target, setTarget] = useState(firstProduct?.id ?? "");
  const [kind, setKind] = useState<"product" | "deal">("product");
  const [sizeName, setSizeName] = useState(firstProduct?.sizes[0]?.name ?? "");
  const [flavour, setFlavour] = useState("");
  const [lines, setLines] = useState<Line[]>([blankLine()]);
  const [active, setActive] = useState(true);
  const product = kind === "product" ? state.products.find((item) => item.id === target) : null;
  const sizes = product?.sizes.map((s) => s.name) ?? [];

  const findExisting = (k: "product" | "deal", id: string, size: string, fl: string) =>
    state.recipes.find(
      (r) =>
        r.active &&
        !r.isAdjustment &&
        (k === "product" ? r.productId === id : r.dealId === id) &&
        (r.sizeName ?? "") === size &&
        (r.flavourName ?? "") === fl,
    );
  const hasRecipeFor = (size: string) => Boolean(findExisting("product", target, size, ""));

  function showRecipe(k: "product" | "deal", id: string, size: string, fl: string) {
    const recipe = findExisting(k, id, size, fl);
    if (!recipe) {
      setRecipeId("");
      setLines([blankLine()]);
      setActive(true);
      return;
    }
    setRecipeId(recipe.id);
    setActive(recipe.active);
    setLines(
      recipe.lines.map((line) => {
        const ing = state.ingredients.find((i) => i.id === line.ingredientId);
        return { ingredientId: line.ingredientId, qty: String(line.qty), unit: ing?.unit ?? "" };
      }),
    );
  }

  function choose(k: "product" | "deal", id: string, size: string, fl: string) {
    setKind(k);
    setTarget(id);
    setSizeName(size);
    setFlavour(fl);
    showRecipe(k, id, size, fl);
  }

  function onTarget(k: "product" | "deal", id: string) {
    const p = k === "product" ? state.products.find((x) => x.id === id) : null;
    choose(k, id, p?.sizes[0]?.name ?? "", "");
  }

  function save() {
    if (!target) return void act(() => Promise.reject(new Error("Choose a product or deal first.")));
    if (lines.length === 0) return void act(() => Promise.reject(new Error("Add at least one ingredient.")));
    const parsed: Recipe["lines"] = [];
    for (const line of lines) {
      const ing = state.ingredients.find((i) => i.id === line.ingredientId);
      const q = parseQty(line.qty);
      if (!ing) return void act(() => Promise.reject(new Error("Choose an ingredient on every line.")));
      if (q === null || !(q > 0)) return void act(() => Promise.reject(new Error(`Enter a quantity above zero for ${ing.name}.`)));
      const unit = (line.unit || ing.unit).trim().toLowerCase();
      parsed.push(unit === ing.unit.trim().toLowerCase() ? { ingredientId: ing.id, qty: q } : { ingredientId: ing.id, qty: q, entryQty: q, entryUnit: unit });
    }
    const recipe: Recipe = {
      id: recipeId || "",
      productId: kind === "product" ? target : null,
      dealId: kind === "deal" ? target : null,
      sizeName: kind === "product" ? sizeName.trim() || null : null,
      flavourName: flavour || null,
      lines: parsed,
      active,
      note: "",
    };
    void act(() => pos.saveRecipe(recipe), "Recipe saved").then((ok) => {
      if (ok !== null) onClose();
    });
  }

  function labelFor(recipe: Recipe) {
    const name =
      (recipe.productId && state.products.find((p) => p.id === recipe.productId)?.name) ||
      (recipe.dealId && state.deals.find((d) => d.id === recipe.dealId)?.title) ||
      "Recipe";
    const size = recipe.sizeName ? ` · ${recipe.sizeName}` : "";
    const fl = recipe.flavourName ? ` · ${recipe.flavourName}` : "";
    return `${recipe.active ? "●" : "○"} ${name}${size}${fl} (${recipe.lines.length} lines)`;
  }

  return (
    <Modal open={open} title="Recipe" onClose={onClose} wide>
      <div className="grid gap-3">
        <p className="text-sm text-muted">
          Each size has its <strong>own</strong> recipe. Pick the product, then the size, then enter what one serving uses. You can type any compatible unit (for example 0.25 kg); it is converted to the stock unit automatically.
        </p>
        {state.recipes.length > 0 ? (
          <Field label="Jump to an existing recipe">
            <select
              className={controlClass}
              value={recipeId}
              onChange={(event) => {
                const r = state.recipes.find((item) => item.id === event.target.value);
                if (r) choose(r.productId ? "product" : "deal", r.productId ?? r.dealId ?? "", r.sizeName ?? "", r.flavourName ?? "");
              }}
            >
              <option value="">— Choose —</option>
              {state.recipes.map((recipe) => (
                <option key={recipe.id} value={recipe.id}>{labelFor(recipe)}</option>
              ))}
            </select>
          </Field>
        ) : null}
        <select className={controlClass} value={kind} onChange={(event) => { const k = event.target.value as typeof kind; onTarget(k, (k === "product" ? state.products : state.deals)[0]?.id ?? ""); }}>
          <option value="product">Product</option>
          <option value="deal">Deal (extras only: components use their own recipes)</option>
        </select>
        <select className={controlClass} value={target} onChange={(event) => onTarget(kind, event.target.value)}>
          {(kind === "product" ? state.products : state.deals).map((item) => (
            <option key={item.id} value={item.id}>{"name" in item ? item.name : item.title}</option>
          ))}
        </select>
        {kind === "product" && sizes.length > 0 ? (
          <Field label="Size / variant">
            <select className={controlClass} value={sizeName} onChange={(event) => choose(kind, target, event.target.value, flavour)}>
              {sizes.map((name) => <option key={name} value={name}>{name}{hasRecipeFor(name) ? " ✓ has recipe" : " · no recipe yet"}</option>)}
            </select>
          </Field>
        ) : null}
        {kind === "product" && (product?.flavours.length ?? 0) > 0 ? (
          <Field label="Flavour">
            <select className={controlClass} value={flavour} onChange={(event) => choose(kind, target, sizeName, event.target.value)}>
              <option value="">Base recipe (used when a flavour has none)</option>
              {product!.flavours.map((f) => <option key={f.id} value={f.name}>{f.name} only</option>)}
            </select>
          </Field>
        ) : null}
        <p className="text-xs font-medium text-muted">{recipeId ? "Editing the saved recipe for this selection" : "No recipe saved yet for this selection"}</p>
        {lines.map((line, index) => {
          const ing = state.ingredients.find((item) => item.id === line.ingredientId);
          const choices = recipeUnitChoices(ing);
          const patch = (change: Partial<Line>) => setLines(lines.map((item, i) => (i === index ? { ...item, ...change } : item)));
          return (
            <div key={index} className="grid grid-cols-[1fr_5rem_5rem_auto] items-center gap-2">
              <select className={controlClass} value={line.ingredientId} onChange={(event) => patch({ ingredientId: event.target.value, unit: state.ingredients.find((i) => i.id === event.target.value)?.unit ?? "" })}>
                {state.ingredients.filter((item) => item.active).map((item) => (
                  <option key={item.id} value={item.id}>{item.name} (stock: {item.unit})</option>
                ))}
              </select>
              <input className={controlClass} value={line.qty} inputMode="decimal" placeholder="qty" onChange={(event) => patch({ qty: event.target.value })} />
              <select className={controlClass} value={line.unit || ing?.unit || ""} onChange={(event) => patch({ unit: event.target.value })}>
                {choices.map((u) => <option key={u} value={u}>{u}</option>)}
              </select>
              <Button variant="ghost" onClick={() => setLines(lines.filter((_, i) => i !== index))}>Remove</Button>
            </div>
          );
        })}
        <Button variant="outline" onClick={() => setLines([...lines, blankLine()])}>Add ingredient</Button>
        <label className="text-sm"><input type="checkbox" checked={active} onChange={(event) => setActive(event.target.checked)} /> Recipe is active</label>
        <p className="text-xs text-muted">Changing a recipe only affects future sales. Past sales keep the exact quantities they used.</p>
        <Button onClick={save}>{recipeId ? "Update recipe" : "Save recipe"}</Button>
      </div>
    </Modal>
  );
}

export function PartiesScreen() {
  const pos = usePos();
  const state = pos.state!;
  const [kind, setKind] = useState<Party["kind"]>("sale");
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [from, setFrom] = useState("");
  const [query, setQuery] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const q = query.trim().toLowerCase();
  const parties = state.parties.filter((party) => {
    if (party.kind !== kind) return false;
    if (!showArchived && party.active === false) return false;
    if (showArchived && party.active !== false) return false;
    if (!q) return true;
    return party.name.toLowerCase().includes(q) || party.phone.toLowerCase().includes(q);
  });
  const party = state.parties.find((item) => item.id === selected) ?? null;
  const entries = state.ledger.filter((entry) => entry.partyId === party?.id && (!from || localDate(entry.at) >= from)).sort((a, b) => a.at.localeCompare(b.at));
  let running = 0;
  const rows = entries.map((entry) => {
    running += entry.direction === "increase" ? entry.amountPaisa : -entry.amountPaisa;
    return { entry, running };
  });
  return (
    <div className="grid gap-4 lg:grid-cols-[18rem_minmax(0,1fr)]">
      <section>
        <div className="mb-2 grid grid-cols-2 gap-2">
          <button className={`min-h-11 rounded-xl text-sm font-semibold ${kind === "sale" ? "bg-accent text-accent-fg" : "bg-surface"}`} onClick={() => { setKind("sale"); setSelected(null); }}>Customers on credit</button>
          <button className={`min-h-11 rounded-xl text-sm font-semibold ${kind === "purchase" ? "bg-accent text-accent-fg" : "bg-surface"}`} onClick={() => { setKind("purchase"); setSelected(null); }}>Suppliers</button>
        </div>
        <input className={`${controlClass} mb-2`} placeholder="Search name or phone" value={query} onChange={(event) => setQuery(event.target.value)} />
        <div className="mb-2 flex gap-2">
          <Button className="flex-1" onClick={() => setCreating(true)}>Add party</Button>
          <Button variant="outline" onClick={() => { setShowArchived((v) => !v); setSelected(null); }}>
            {showArchived ? "Active" : "Archived"}
          </Button>
        </div>
        <div className="grid gap-2">
          {parties.map((item) => (
            <button key={item.id} className="rounded-xl bg-surface px-3 py-3 text-left" onClick={() => setSelected(item.id)}>
              <span className="block font-semibold">{item.name}{item.active === false ? " (archived)" : ""}</span>
              <span className="text-sm text-accent">{formatPkr(partyBalance(state, item.id))}</span>
              {item.phone ? <span className="block text-xs text-muted">{item.phone}</span> : null}
            </button>
          ))}
          {parties.length === 0 ? <Empty title={showArchived ? "No archived parties" : "No parties yet"} body={kind === "sale" ? "Add a shop or family that buys on credit." : "Add a supplier you pay later."} /> : null}
        </div>
      </section>
      <section className="rounded-2xl border border-border bg-surface p-4">
        {!party ? <p className="text-sm text-muted">Choose a party to see what is owed.</p> : (
          <PartyDetail party={party} rows={rows} from={from} setFrom={setFrom} />
        )}
      </section>
      <PartyCreate open={creating} kind={kind} onClose={() => setCreating(false)} />
    </div>
  );
}

function PartyDetail({ party, rows, from, setFrom }: { party: Party; rows: { entry: LedgerEntry; running: number }[]; from: string; setFrom: (value: string) => void }) {
  const pos = usePos();
  const state = pos.state!;
  const balance = partyBalance(state, party.id);
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [day, setDay] = useState(localDate());
  const [method, setMethod] = useState<LedgerEntry["method"]>("cash");
  const [editing, setEditing] = useState(false);
  const label = party.kind === "sale" ? "They owe you" : "You owe them";
  function post(type: "customer_payment" | "supplier_payment" | "purchase" | "credit_sale") {
    const paisa = rupeesToPaisa(amount);
    if (paisa === null) return;
    const description =
      note.trim().length >= 3
        ? note.trim()
        : type === "customer_payment"
          ? "Payment received"
          : type === "supplier_payment"
            ? "Supplier payment"
            : type === "credit_sale"
              ? "Manual credit sale"
              : "Purchase on account";
    void act(() => pos.postLedger({ partyId: party.id, type, amountPaisa: paisa, method, description, day }), "Saved");
    setAmount("");
    setNote("");
  }
  return (
    <div className="print-area">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="font-display text-3xl">{party.name}</h2>
          <p className="text-sm text-muted">{party.phone || "No phone"}{party.address ? ` · ${party.address}` : ""}</p>
          {party.notes ? <p className="text-sm text-muted">{party.notes}</p> : null}
        </div>
        <div className="flex flex-wrap gap-2 no-print">
          <Button variant="outline" onClick={() => setEditing(true)}>Edit party</Button>
          {party.active !== false ? (
            <Button
              variant="ghost"
              onClick={() => {
                const bal = partyBalance(state, party.id);
                if (bal !== 0) {
                  if (!window.confirm(`Balance is still ${formatPkr(Math.abs(bal))}. Archive (hide) anyway? History will be kept.`)) return;
                  void act(() => pos.archiveParty(party.id, true), "Party archived");
                } else {
                  if (!window.confirm(`Archive ${party.name}? History and balance stay safe. You can restore later.`)) return;
                  void act(() => pos.archiveParty(party.id, false), "Party archived");
                }
              }}
            >
              Delete / Archive
            </Button>
          ) : (
            <Button variant="outline" onClick={() => void act(() => pos.restoreParty(party.id), "Party restored")}>
              Restore
            </Button>
          )}
        </div>
      </div>
      <p className="mt-2 text-sm text-muted">{label}</p>
      <p className="font-display text-4xl text-accent">{formatPkr(balance)}</p>
      <div className="mt-4 grid gap-2 sm:grid-cols-2 no-print">
        <Field label="Amount (Rs)"><input className={controlClass} value={amount} onChange={(event) => setAmount(event.target.value)} /></Field>
        <Field label="Date"><input className={controlClass} type="date" value={day} onChange={(event) => setDay(event.target.value)} /></Field>
        <Field label="Note"><input className={controlClass} value={note} onChange={(event) => setNote(event.target.value)} placeholder="Optional" /></Field>
        <Field label="Cash or other">
          <select className={controlClass} value={method} onChange={(event) => setMethod(event.target.value as LedgerEntry["method"])}>
            <option value="cash">Cash</option>
            <option value="card">Card</option>
            <option value="wallet">Wallet</option>
            <option value="none">Not cash</option>
          </select>
        </Field>
      </div>
      <div className="mt-3 flex flex-wrap gap-2 no-print">
        {party.kind === "sale" ? <Button onClick={() => post("customer_payment")}>Receive payment</Button> : <Button onClick={() => post("supplier_payment")}>Pay supplier</Button>}
        {party.kind === "sale" ? <Button variant="outline" onClick={() => post("credit_sale")}>Record credit sale</Button> : <Button variant="outline" onClick={() => post("purchase")}>Record purchase</Button>}
        <Button variant="ghost" onClick={() => window.print()}>Print statement</Button>
        <Button variant="ghost" onClick={() => downloadCsv(`${party.name}-ledger.csv`, ["Date", "Type", "Note", "Amount", "Balance"], rows.map((row) => [localDate(row.entry.at), row.entry.type, row.entry.description, String(row.entry.amountPaisa / 100), String(row.running / 100)]))}>CSV</Button>
      </div>
      <PartyEdit open={editing} party={party} onClose={() => setEditing(false)} />
      <input className={`${controlClass} mt-3 max-w-xs`} type="date" value={from} onChange={(event) => setFrom(event.target.value)} />
      <ul className="mt-3 grid gap-2">
        {rows.map((row) => (
          <li key={row.entry.id} className="grid grid-cols-[1fr_auto_auto] gap-2 text-sm">
            <span>{formatWhen(row.entry.at, state.settings.dateFormat)} · {plainType(row.entry.type)}<span className="block text-muted">{row.entry.description}</span></span>
            <span>{row.entry.direction === "increase" ? "+" : "−"}{formatPkr(row.entry.amountPaisa)}</span>
            <span>{formatPkr(row.running)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function plainType(type: LedgerEntry["type"]) {
  const labels: Record<LedgerEntry["type"], string> = {
    opening: "Opening",
    credit_sale: "Credit sale",
    customer_payment: "Payment received",
    purchase: "Purchase",
    supplier_payment: "Supplier paid",
    refund: "Reversal",
    adjustment: "Adjustment",
  };
  return labels[type];
}

function PartyCreate({ open, kind, onClose }: { open: boolean; kind: Party["kind"]; onClose: () => void }) {
  const pos = usePos();
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [address, setAddress] = useState("");
  const [opening, setOpening] = useState("");
  return (
    <Modal open={open} title={kind === "sale" ? "Credit customer" : "Supplier"} onClose={onClose}>
      <div className="grid gap-3">
        <Field label="Name"><input className={controlClass} value={name} onChange={(event) => setName(event.target.value)} /></Field>
        <Field label="Phone"><input className={controlClass} value={phone} onChange={(event) => setPhone(event.target.value)} /></Field>
        <Field label="Address"><input className={controlClass} value={address} onChange={(event) => setAddress(event.target.value)} /></Field>
        <Field label="Opening balance (Rs)" hint={kind === "sale" ? "What they already owe you." : "What you already owe them."}>
          <input className={controlClass} value={opening} onChange={(event) => setOpening(event.target.value)} />
        </Field>
        <Button onClick={() => {
          const openingPaisa = opening.trim() ? rupeesToPaisa(opening) : 0;
          if (openingPaisa === null) return;
          void act(() => pos.saveParty({ name, kind, phone, address, notes: "", openingPaisa }), "Party saved").then(onClose);
        }}>Save</Button>
      </div>
    </Modal>
  );
}

function PartyEdit({ open, party, onClose }: { open: boolean; party: Party; onClose: () => void }) {
  const pos = usePos();
  const [name, setName] = useState(party.name);
  const [phone, setPhone] = useState(party.phone);
  const [address, setAddress] = useState(party.address);
  const [notes, setNotes] = useState(party.notes);
  useEffect(() => {
    if (!open) return;
    setName(party.name);
    setPhone(party.phone);
    setAddress(party.address);
    setNotes(party.notes);
  }, [open, party.id, party.name, party.phone, party.address, party.notes]);
  return (
    <Modal open={open} title="Edit party" onClose={onClose}>
      <div className="grid gap-3">
        <Field label="Name"><input className={controlClass} value={name} onChange={(e) => setName(e.target.value)} /></Field>
        <Field label="Phone"><input className={controlClass} value={phone} onChange={(e) => setPhone(e.target.value)} /></Field>
        <Field label="Address"><input className={controlClass} value={address} onChange={(e) => setAddress(e.target.value)} /></Field>
        <Field label="Notes"><input className={controlClass} value={notes} onChange={(e) => setNotes(e.target.value)} /></Field>
        <p className="text-xs text-muted">Opening balance is not changed here. Use ledger payments or adjustments for money.</p>
        <Button
          onClick={() => {
            void act(
              () =>
                pos.saveParty({
                  id: party.id,
                  name,
                  kind: party.kind,
                  phone,
                  address,
                  notes,
                  openingPaisa: 0,
                }),
              "Party updated",
            ).then(onClose);
          }}
        >
          Save changes
        </Button>
      </div>
    </Modal>
  );
}

export function CustomersScreen() {
  const pos = usePos();
  const state = pos.state!;
  const [query, setQuery] = useState("");
  const [draft, setDraft] = useState<Customer | null>(null);
  const now = useMemo(() => new Date(), []);
  const rows = state.customers.filter((customer) => `${customer.name} ${customer.phone}`.toLowerCase().includes(query.toLowerCase()));
  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap gap-2">
        <input className={`${controlClass} max-w-sm`} placeholder="Search name or phone" value={query} onChange={(event) => setQuery(event.target.value)} />
        <Button onClick={() => setDraft({ id: "", name: "", phone: "", address: "", notes: "", manualTags: [], partyId: null, createdAt: "" })}>Add customer</Button>
      </div>
      {rows.length === 0 ? <Empty title="No saved customers" body="Walk-in cash sales do not need a phone. Add someone when you want their history." /> : (
        <div className="overflow-auto rounded-2xl border border-border">
          <table className="w-full min-w-[40rem] text-left text-sm">
            <thead className="bg-surface text-muted"><tr><th className="p-3">Name</th><th className="p-3">Phone</th><th className="p-3">Visits</th><th className="p-3">Spent</th><th className="p-3">Tags</th></tr></thead>
            <tbody>
              {rows.map((customer) => {
                const stats = customerStats(state, customer.id, now);
                const isVip = stats.tags.includes("VIP");
                return (
                  <tr key={customer.id} className="cursor-pointer border-t border-border" onClick={() => setDraft(customer)}>
                    <td className="p-3 font-semibold">
                      <span className="inline-flex items-center gap-1.5">
                        {customer.name}
                        {isVip ? (
                          <span className="vip-badge" title="VIP — 4+ completed orders">
                            👑 VIP
                          </span>
                        ) : null}
                      </span>
                    </td>
                    <td className="p-3">{customer.phone || "—"}</td>
                    <td className="p-3">{stats.visits}</td>
                    <td className="p-3">{formatPkr(stats.spendPaisa)}</td>
                    <td className="p-3">{stats.tags.filter((t) => t !== "VIP").join(", ") || "—"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <Modal open={!!draft} title="Customer" onClose={() => setDraft(null)}>
        {draft ? (
          <div className="grid gap-3">
            <Field label="Name"><input className={controlClass} value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} /></Field>
            <Field label="Phone"><input className={controlClass} value={draft.phone} onChange={(event) => setDraft({ ...draft, phone: event.target.value })} /></Field>
            <Field label="Address"><input className={controlClass} value={draft.address} onChange={(event) => setDraft({ ...draft, address: event.target.value })} /></Field>
            <Field label="Notes"><textarea className={controlClass} value={draft.notes} onChange={(event) => setDraft({ ...draft, notes: event.target.value })} /></Field>
            <Field label="Manual tags" hint="Comma separated. VIP is automatic after 4 completed orders and cannot be set manually.">
              <input className={controlClass} value={draft.manualTags.filter((t) => t.toUpperCase() !== "VIP").join(", ")} onChange={(event) => setDraft({ ...draft, manualTags: event.target.value.split(",").map((tag) => tag.trim()).filter(Boolean).filter((t) => t.toUpperCase() !== "VIP") })} />
            </Field>
            {draft.id ? <CustomerFacts id={draft.id} /> : null}
            <Button onClick={() => void act(() => pos.saveCustomer(draft), "Customer saved").then(() => setDraft(null))}>Save</Button>
          </div>
        ) : null}
      </Modal>
    </div>
  );
}

function CustomerFacts({ id }: { id: string }) {
  const state = usePos((store) => store.state)!;
  const stats = customerStats(state, id);
  const isVip = stats.tags.includes("VIP");
  return (
    <p className="text-sm text-muted">
      {isVip ? <span className="vip-badge mr-1">👑 VIP</span> : null}
      {stats.visits} completed orders · {stats.distinctDays} different days · favourite {stats.favourite || "—"} · last {stats.last ? formatWhen(stats.last, state.settings.dateFormat) : "—"}
    </p>
  );
}

export function ExpensesScreen() {
  const pos = usePos();
  const state = pos.state!;
  const today = localDate();
  const summary = summarize(state, { from: today, to: today });
  const [category, setCategory] = useState(state.settings.expenseCategories[0] ?? "Other");
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState<Expense["method"]>("cash");
  const [description, setDescription] = useState("");
  const [reference, setReference] = useState("");
  const [day, setDay] = useState(today);
  const [opening, setOpening] = useState(state.settings.openingCashPaisa ? String(state.settings.openingCashPaisa / 100) : "");
  return (
    <div className="grid gap-4">
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Stat label="Opening cash" value={formatPkr(summary.cash.openingPaisa)} />
        <Stat label="Cash taken" value={formatPkr(summary.cash.salesPaisa)} note="Includes bills later cancelled, then refunds come off." />
        <Stat label="Cash expenses" value={formatPkr(summary.cash.expensePaisa)} />
        <Stat label="Cash that should be in drawer" value={formatPkr(summary.cash.expectedPaisa)} note="Opening cash + cash taken − cash spent" />
      </div>
      <section className="grid gap-3 rounded-2xl border border-border bg-surface p-4 md:grid-cols-2">
        <h2 className="font-display text-2xl md:col-span-2">New expense</h2>
        <select className={controlClass} value={category} onChange={(event) => setCategory(event.target.value)}>
          {state.settings.expenseCategories.map((item) => <option key={item}>{item}</option>)}
        </select>
        <input className={controlClass} placeholder="Amount (Rs)" value={amount} onChange={(event) => setAmount(event.target.value)} />
        <select className={controlClass} value={method} onChange={(event) => setMethod(event.target.value as Expense["method"])}>
          <option value="cash">Cash</option>
          <option value="card">Card</option>
          <option value="other">Other</option>
        </select>
        <input className={controlClass} type="date" value={day} onChange={(event) => setDay(event.target.value)} />
        <input className={controlClass} placeholder="What was it for?" value={description} onChange={(event) => setDescription(event.target.value)} />
        <input className={controlClass} placeholder="Receipt number" value={reference} onChange={(event) => setReference(event.target.value)} />
        <Button onClick={() => {
          const paisa = rupeesToPaisa(amount);
          if (paisa === null) return;
          const at = new Date(`${day}T12:00:00`).toISOString();
          void act(() => pos.saveExpense({ id: "", at, category, amountPaisa: paisa, method, description, partyId: null, reference, voided: false, voidReason: "" }), "Expense saved");
          setAmount(""); setDescription("");
        }}>Save expense</Button>
        <div className="flex gap-2">
          <input className={controlClass} placeholder="Today's opening cash" value={opening} onChange={(event) => setOpening(event.target.value)} />
          <Button variant="outline" onClick={() => {
            const paisa = rupeesToPaisa(opening || "0");
            if (paisa === null) return;
            void act(() => pos.saveSettings({ ...state.settings, openingCashPaisa: paisa, openingCashDate: today }), "Opening cash saved");
          }}>Set</Button>
        </div>
      </section>
      <ul className="grid gap-2">
        {[...state.expenses].reverse().map((expense) => (
          <li key={expense.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-surface px-3 py-3 text-sm">
            <span>{expense.category} · {expense.description}{expense.voided ? " · void" : ""}</span>
            <span>{formatPkr(expense.amountPaisa)}</span>
            {!expense.voided ? <Button variant="ghost" onClick={() => void act(() => pos.voidExpense(expense.id, "Entered in error"), "Voided")}>Void</Button> : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function ReportsScreen() {
  const pos = usePos();
  const state = pos.state!;
  const session = pos.session;
  const [from, setFrom] = useState(localDate());
  const [to, setTo] = useState(localDate());
  const summary = summarize(state, { from, to });
  const today = localDate();
  const todaySummary = summarize(state, { from: today, to: today });
  const todayClosed = (state.closedDays ?? []).find((d) => d.date === today && !d.reopened);
  const [actualCash, setActualCash] = useState("");
  const [closeNotes, setCloseNotes] = useState("");
  const [closeOpen, setCloseOpen] = useState(false);
  const orders = state.orders.filter((order) => {
    const day = localDate(order.createdAt);
    return day >= from && day <= to;
  });
  return (
    <div className="grid gap-4 print-area">
      {/* ── SAVE TODAY & CLOSE DAY ── */}
      <section className="rounded-2xl border-2 border-accent/50 bg-accent/5 p-4">
        <h2 className="font-display text-2xl text-accent">Save Today & Close Day</h2>
        <p className="mt-1 text-sm text-muted">
          Close the business day after counting the cash drawer. This saves a permanent record.
          Stock, parties and old bills are never deleted.
        </p>
        {todayClosed ? (
          <div className="mt-3 rounded-xl bg-surface p-3 text-sm">
            <p className="font-semibold">Today ({today}) is already closed.</p>
            <p>Expected: {formatPkr(todayClosed.expectedCashPaisa)} · Counted: {formatPkr(todayClosed.actualCashPaisa)} · Difference: {formatPkr(todayClosed.differencePaisa)}</p>
            <p className="text-muted">Closed by {todayClosed.closedByName} at {formatWhen(todayClosed.closedAt, state.settings.dateFormat)}</p>
            {session?.role === "owner" ? (
              <Button
                className="mt-2"
                variant="outline"
                onClick={() => {
                  const reason = window.prompt("Why reopen this day?");
                  if (!reason || reason.trim().length < 5) return;
                  void act(() => pos.reopenDay(todayClosed.id, reason.trim()), "Day reopened");
                }}
              >
                Reopen day (owner)
              </Button>
            ) : null}
          </div>
        ) : (
          <>
            <div className="mt-3 grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
              <Stat label="Orders today" value={String(todaySummary.orderCount)} />
              <Stat label="Sales today" value={formatPkr(todaySummary.salesPaisa)} />
              <Stat label="Cash that should be there" value={formatPkr(todaySummary.cash.expectedPaisa)} />
              <Stat label="Delivery charges" value={formatPkr(todaySummary.deliveryChargePaisa)} />
              <Stat label="Credit sales" value={formatPkr(todaySummary.creditSalesPaisa)} />
              <Stat label="Party payments received" value={formatPkr(todaySummary.partyPaymentsPaisa)} />
              <Stat label="Expenses" value={formatPkr(todaySummary.expensesPaisa)} />
              <Stat label="Refunds" value={formatPkr(todaySummary.refundPaisa)} />
            </div>
            <div className="mt-3 flex flex-wrap items-end gap-2">
              <label className="text-sm">
                Actual cash counted (Rs)
                <input
                  className={`${controlClass} mt-1`}
                  inputMode="decimal"
                  placeholder="Count the drawer"
                  value={actualCash}
                  onChange={(e) => setActualCash(e.target.value)}
                />
              </label>
              <label className="text-sm flex-1 min-w-[12rem]">
                Notes (optional)
                <input className={`${controlClass} mt-1`} value={closeNotes} onChange={(e) => setCloseNotes(e.target.value)} placeholder="Any shortage or surplus note" />
              </label>
              <Button
                onClick={() => {
                  const paisa = rupeesToPaisa(actualCash || "0");
                  if (paisa === null) return;
                  if (!window.confirm(`Close ${today}?\n\nExpected drawer: ${formatPkr(todaySummary.cash.expectedPaisa)}\nYou counted: ${formatPkr(paisa)}\nDifference: ${formatPkr(paisa - todaySummary.cash.expectedPaisa)}\n\nThis does NOT delete any bills or stock.`)) return;
                  void act(
                    () => pos.closeDay({ date: today, actualCashPaisa: paisa, notes: closeNotes }),
                    "Day closed & saved",
                  ).then(() => {
                    setActualCash("");
                    setCloseNotes("");
                    setCloseOpen(false);
                  });
                }}
              >
                SAVE TODAY & CLOSE DAY
              </Button>
            </div>
          </>
        )}
        {(state.closedDays ?? []).filter((d) => !d.reopened).length > 0 ? (
          <div className="mt-4">
            <h3 className="font-semibold text-sm text-muted">Previously closed days</h3>
            <ul className="mt-1 max-h-40 overflow-auto text-sm">
              {[...(state.closedDays ?? [])].filter((d) => !d.reopened).reverse().slice(0, 10).map((d) => (
                <li key={d.id} className="flex flex-wrap gap-2 border-t border-border py-1">
                  <span className="font-semibold">{d.date}</span>
                  <span>Sales {formatPkr(d.summary.salesPaisa)}</span>
                  <span>Diff {formatPkr(d.differencePaisa)}</span>
                  <span className="text-muted">{d.closedByName}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </section>

      <div className="flex flex-wrap gap-2">
        <input className={controlClass} type="date" value={from} onChange={(event) => setFrom(event.target.value)} />
        <input className={controlClass} type="date" value={to} onChange={(event) => setTo(event.target.value)} />
        <Button variant="outline" onClick={() => downloadCsv(`sales-${from}.csv`, ["Bill", "Status", "Total", "Discount", "Tax", "Channel"], orders.map((order) => [order.number, order.status, String(order.totalPaisa / 100), String(order.discountPaisa / 100), String(order.taxPaisa / 100), order.channel]))}>Sales CSV</Button>
        <Button variant="outline" onClick={() => void downloadPdf(state.settings.shopName, from, to, summary)}>PDF</Button>
        <Button variant="ghost" onClick={() => window.print()}>Print</Button>
      </div>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        <Stat label="Sales" value={formatPkr(summary.salesPaisa)} note="Completed bills only" />
        <Stat label="Revenue before tax" value={formatPkr(summary.revenuePaisa)} />
        <Stat label="Food cost (approx)" value={formatPkr(summary.cogsPaisa)} note={summary.cogsPartial ? "Some items have no cost set" : "From recipes / cost price"} />
        <Stat label="Expenses" value={formatPkr(summary.expensesPaisa)} />
        <Stat label="Approx profit" value={formatPkr(summary.netPaisa)} note="Sales minus food cost and expenses" />
        <Stat label="Refunds" value={formatPkr(summary.refundPaisa)} note={`${summary.cancelledCount} cancelled`} />
        <Stat label="Delivery charges" value={formatPkr(summary.deliveryChargePaisa)} />
        <Stat label="Credit sales" value={formatPkr(summary.creditSalesPaisa)} />
        <Stat label="Receivables" value={formatPkr(summary.receivablesPaisa)} />
        <Stat label="Payables" value={formatPkr(summary.payablesPaisa)} />
      </div>
      <section className="rounded-2xl border border-border bg-surface p-4">
        <h2 className="font-display text-2xl">Payments on completed bills</h2>
        <p className="text-sm">Cash {formatPkr(summary.byMethod.cash)} · Card {formatPkr(summary.byMethod.card)} · Wallet {formatPkr(summary.byMethod.wallet)}</p>
        <h2 className="mt-4 font-display text-2xl">Low stock</h2>
        {summary.lowStock.length === 0 ? <p className="text-sm text-muted">Nothing is under its minimum. Set a minimum before this list fills.</p> : summary.lowStock.map((item) => <p key={item.id} className="text-sm">{item.name}: {item.qty} {item.unit} (min {item.min})</p>)}
      </section>
      <section className="rounded-2xl border border-border bg-surface p-4">
        <h2 className="font-display text-2xl">Ingredient stock & usage</h2>
        <p className="mb-3 text-sm text-muted">Built from the stock ledger for the selected dates: opening + purchases − net usage − wastage ± adjustments = closing. Cancelled or refunded sales are returned, not counted as usage.</p>
        {(() => {
          const rows = ingredientLedgerReport(state, { from, to }).filter((row) => row.active);
          const food = foodCostReport(state, { from, to });
          const gaps = rows.filter((row) => row.unledgeredQty !== 0);
          const fmt = (n: number) => (Math.round(n * 1000) / 1000).toString();
          return (
            <>
              {gaps.length > 0 ? (
                <p className="note-box note-warn mb-3">
                  {gaps.length} item{gaps.length === 1 ? "" : "s"} hold stock that was never entered through the ledger (for example {gaps[0]!.name}: {fmt(gaps[0]!.unledgeredQty)} {gaps[0]!.unit}). Their opening/closing figures include that amount only in “On hand”. Post an Opening stock or Adjustment to fix it.
                </p>
              ) : null}
              {!food.complete ? (
                <p className="note-box note-warn mb-3">
                  Food cost is incomplete: {food.incompleteOrders > 0 ? `${food.incompleteOrders} sale(s) had no stock cost recorded` : ""}{food.incompleteOrders > 0 && food.zeroCostItems.length > 0 ? "; " : ""}{food.zeroCostItems.length > 0 ? `no purchase cost for ${food.zeroCostItems.slice(0, 4).join(", ")}` : ""}.
                </p>
              ) : null}
              <div className="overflow-auto">
                <table className="w-full min-w-[56rem] text-left text-sm">
                  <thead className="text-muted">
                    <tr>
                      <th className="p-2">Ingredient</th><th className="p-2">Opening</th><th className="p-2">Purchased</th><th className="p-2">Used (net)</th>
                      <th className="p-2">Expected (recipes)</th><th className="p-2">Returned</th><th className="p-2">Wastage</th><th className="p-2">Adjust</th><th className="p-2">Closing</th><th className="p-2">On hand</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row) => (
                      <tr key={row.id} className="border-t border-border">
                        <td className="p-2 font-semibold">{row.name}</td>
                        <td className="p-2">{fmt(row.opening + row.openingEntries)}</td>
                        <td className="p-2">{fmt(row.purchases - row.purchaseReturns)}</td>
                        <td className="p-2">{fmt(row.netConsumption)} {row.unit}</td>
                        <td className={row.consumptionGap !== 0 ? "p-2 text-danger" : "p-2"}>{fmt(row.theoreticalConsumption)}</td>
                        <td className="p-2">{fmt(row.saleReversals)}</td>
                        <td className="p-2">{fmt(row.wastage)}</td>
                        <td className="p-2">{fmt(row.adjustments)}</td>
                        <td className="p-2">{fmt(row.closing)}</td>
                        <td className="p-2">{fmt(row.currentBalance)} {row.unit}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <h3 className="mt-5 font-display text-xl">Product consumption</h3>
              <div className="overflow-auto">
                <table className="w-full min-w-[32rem] text-left text-sm">
                  <thead className="text-muted"><tr><th className="p-2">Product · size</th><th className="p-2">Sold</th><th className="p-2">Stock used</th><th className="p-2">Cost</th></tr></thead>
                  <tbody>
                    {productConsumptionReport(state, { from, to }).map((row) => (
                      <tr key={row.key} className="border-t border-border align-top">
                        <td className="p-2 font-semibold">{row.product}{row.variant ? ` · ${row.variant}` : ""}{row.incomplete ? " ⚠" : ""}</td>
                        <td className="p-2">{row.qtySold}</td>
                        <td className="p-2">{row.consumption.map((c) => `${c.name} ${fmt(c.qty)}${c.unit}`).join(", ") || "—"}</td>
                        <td className="p-2">{formatPkr(row.costPaisa)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="mt-2 text-sm text-muted">Revenue {formatPkr(food.revenuePaisa)} · Ingredient cost {formatPkr(food.cogsPaisa)} · Food cost {food.foodCostPercent === null ? "—" : `${food.foodCostPercent}%`}{food.complete ? "" : " (incomplete)"}</p>
            </>
          );
        })()}
      </section>
    </div>
  );
}

async function downloadPdf(shop: string, from: string, to: string, summary: ReturnType<typeof summarize>) {
  const { jsPDF } = await import("jspdf");
  const doc = new jsPDF();
  const lines = [
    shop,
    `Sales report ${from} to ${to}`,
    `Completed sales: ${formatPkr(summary.salesPaisa)}`,
    `Orders: ${summary.orderCount}`,
    `Revenue before tax: ${formatPkr(summary.revenuePaisa)}`,
    `Food cost (approx): ${formatPkr(summary.cogsPaisa)}`,
    `Expenses: ${formatPkr(summary.expensesPaisa)}`,
    `Approx profit: ${formatPkr(summary.netPaisa)}`,
    `Cash: ${formatPkr(summary.byMethod.cash)}`,
    `Card: ${formatPkr(summary.byMethod.card)}`,
    `Wallet: ${formatPkr(summary.byMethod.wallet)}`,
    `Receivables: ${formatPkr(summary.receivablesPaisa)}`,
    `Payables: ${formatPkr(summary.payablesPaisa)}`,
    "Profit is revenue after discount, minus cost and expenses. It is not cash.",
    "Powered by BeerFlow Technologies",
  ];
  lines.forEach((line, index) => doc.text(line, 14, 20 + index * 8));
  doc.save(`beerflow-pos-${from}.pdf`);
}

export function downloadCsv(filename: string, headers: string[], rows: string[][]) {
  const escape = (value: string) => /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
  const body = [headers, ...rows].map((row) => row.map(escape).join(",")).join("\n");
  const blob = new Blob([body], { type: "text/csv" });
  const anchor = document.createElement("a");
  anchor.href = URL.createObjectURL(blob);
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(anchor.href);
}

export function SettingsScreen() {
  const pos = usePos();
  const state = pos.state!;
  const session = pos.session!;
  const [settings, setSettings] = useState(state.settings);
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState<"cashier" | "owner">("cashier");
  const [oldPassword, setOldPassword] = useState("");
  const [nextPassword, setNextPassword] = useState("");
  const [confirmReset, setConfirmReset] = useState("");
  const [recoveryKey, setRecoveryKey] = useState("");
  return (
    <div className="grid max-w-3xl gap-6">
      <section className="grid gap-3 rounded-2xl border border-border bg-surface p-4">
        <h2 className="font-display text-2xl">Shop</h2>
        <Field label="Name"><input className={controlClass} value={settings.shopName} onChange={(event) => setSettings({ ...settings, shopName: event.target.value })} /></Field>
        <Field label="Branch"><input className={controlClass} value={settings.branch} onChange={(event) => setSettings({ ...settings, branch: event.target.value })} /></Field>
        <Field label="Address"><textarea className={controlClass} value={settings.address} onChange={(event) => setSettings({ ...settings, address: event.target.value })} /></Field>
        <Field label="Phones" hint="Separate with commas."><input className={controlClass} value={settings.phones.join(", ")} onChange={(event) => setSettings({ ...settings, phones: event.target.value.split(",").map((phone) => phone.trim()).filter(Boolean) })} /></Field>
        <Field label="Hours"><input className={controlClass} value={settings.hours} onChange={(event) => setSettings({ ...settings, hours: event.target.value })} /></Field>
        <Field label="Receipt footer"><input className={controlClass} value={settings.receiptFooter} onChange={(event) => setSettings({ ...settings, receiptFooter: event.target.value })} /></Field>
        <Field label="Receipt width">
          <select className={controlClass} value={settings.receiptWidth} onChange={(event) => setSettings({ ...settings, receiptWidth: event.target.value as "58" | "80" })}>
            <option value="80">80 mm</option>
            <option value="58">58 mm</option>
          </select>
        </Field>
        <Field label="Date format">
          <select className={controlClass} value={settings.dateFormat} onChange={(event) => setSettings({ ...settings, dateFormat: event.target.value as "dmy" | "mdy" })}>
            <option value="dmy">30 Oct 2026</option>
            <option value="mdy">Oct 30, 2026</option>
          </select>
        </Field>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={settings.taxEnabled} onChange={(event) => setSettings({ ...settings, taxEnabled: event.target.checked })} /> Charge tax</label>
        <Field label="Tax percent"><input className={controlClass} value={String(settings.taxBps / 100)} onChange={(event) => setSettings({ ...settings, taxBps: Math.round(Number(event.target.value || 0) * 100) })} /></Field>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={settings.blockNegativeStock} onChange={(event) => setSettings({ ...settings, blockNegativeStock: event.target.checked })} /> Block a sale if a recipe would take stock below zero</label>
        <p className="note-box">
          <strong>Cashier limits.</strong> These protect you from cash theft. A cashier can still cancel or give a bigger discount if an owner types their password on the spot.
        </p>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={settings.cashierCanCancel} onChange={(event) => setSettings({ ...settings, cashierCanCancel: event.target.checked })} /> Cashiers can cancel bills without the owner</label>
        <Field label="Biggest discount a cashier can give alone (percent)">
          <input className={controlClass} inputMode="decimal" value={String(settings.cashierMaxDiscountPercent)} onChange={(event) => setSettings({ ...settings, cashierMaxDiscountPercent: Math.max(0, Math.min(100, Number(event.target.value) || 0)) })} />
        </Field>
        <Field label="Frequent: days window"><input className={controlClass} value={String(settings.tagFrequentDays)} onChange={(event) => setSettings({ ...settings, tagFrequentDays: Number(event.target.value) || 0 })} /></Field>
        <Field label="Frequent: minimum different days"><input className={controlClass} value={String(settings.tagFrequentMinDays)} onChange={(event) => setSettings({ ...settings, tagFrequentMinDays: Number(event.target.value) || 0 })} /></Field>
        <Field label="Inactive after days"><input className={controlClass} value={String(settings.tagInactiveDays)} onChange={(event) => setSettings({ ...settings, tagInactiveDays: Number(event.target.value) || 0 })} /></Field>
        <p className="note-box note-warn">
          👑 VIP is automatic after <strong>4 completed orders</strong> (cancelled bills do not count). The spend field below is legacy and no longer controls VIP.
        </p>
        <Field label="Legacy VIP spend (Rs) — unused"><input className={controlClass} value={String(settings.tagVipSpendPaisa / 100)} onChange={(event) => setSettings({ ...settings, tagVipSpendPaisa: Math.round(Number(event.target.value || 0) * 100) })} /></Field>
        <Button onClick={() => void act(() => pos.saveSettings(settings), "Settings saved")}>Save settings</Button>
      </section>
      <section className="grid gap-3 rounded-2xl border border-border bg-surface p-4">
        <h2 className="font-display text-2xl">Till logins</h2>
        <ul className="grid gap-2 text-sm">
          {state.staff.map((member) => (
            <li key={member.id} className="flex items-center justify-between gap-2">
              <span>{member.displayName} · {member.username} · {member.role}{member.active ? "" : " · off"}</span>
              <Button variant="ghost" onClick={() => void act(() => pos.setStaffActive(member.id, !member.active))}>{member.active ? "Turn off" : "Turn on"}</Button>
            </li>
          ))}
        </ul>
        <div className="grid gap-2 sm:grid-cols-2">
          <input className={controlClass} placeholder="Username" value={username} onChange={(event) => setUsername(event.target.value)} />
          <input className={controlClass} placeholder="Display name" value={displayName} onChange={(event) => setDisplayName(event.target.value)} />
          <input className={controlClass} placeholder="Password" type="password" value={password} onChange={(event) => setPassword(event.target.value)} />
          <select className={controlClass} value={role} onChange={(event) => setRole(event.target.value as typeof role)}>
            <option value="cashier">Cashier</option>
            <option value="owner">Owner</option>
          </select>
        </div>
        <Button variant="outline" onClick={() => void act(() => pos.addStaff({ username, displayName, password, role }), "Login added")}>Add login</Button>
        <Field label="Your current password"><input className={controlClass} type="password" value={oldPassword} onChange={(event) => setOldPassword(event.target.value)} /></Field>
        <Field label="New password"><input className={controlClass} type="password" value={nextPassword} onChange={(event) => setNextPassword(event.target.value)} /></Field>
        <Button variant="outline" onClick={() => void act(() => pos.changePassword(session.userId, nextPassword, oldPassword), "Password changed")}>Change my password</Button>
      </section>
      <section className="grid gap-3 rounded-2xl border border-border bg-surface p-4">
        <h2 className="font-display text-2xl">Recovery key</h2>
        <p className="text-sm text-muted">
          If the owner forgets the password, this key resets it <strong>without deleting anything</strong>. It is shown only once. Write it down or print it and keep it somewhere safe (not on the till).
          {state.meta.recoveryAt ? ` A key was created on ${new Date(state.meta.recoveryAt).toLocaleDateString()}; making a new one cancels the old one.` : " No key has been created yet."}
        </p>
        {recoveryKey ? (
          <div className="rounded-xl border border-accent/50 bg-accent/10 p-4">
            <p className="font-mono text-2xl tracking-wider text-accent">{recoveryKey}</p>
            <p className="mt-2 text-xs text-muted">This will not be shown again. Anyone with this key can reset a till password.</p>
            <div className="mt-3 flex gap-2">
              <Button variant="outline" onClick={() => void navigator.clipboard?.writeText(recoveryKey).then(() => toast.success("Copied"))}>Copy</Button>
              <Button variant="outline" onClick={() => window.print()}>Print</Button>
              <Button variant="ghost" onClick={() => setRecoveryKey("")}>I saved it</Button>
            </div>
          </div>
        ) : (
          <Button variant="outline" onClick={() => void act(async () => { setRecoveryKey(await pos.createRecoveryKey()); })}>
            {state.meta.recoveryAt ? "Make a new recovery key" : "Create recovery key"}
          </Button>
        )}
      </section>
      <section className="grid gap-3 rounded-2xl border border-border bg-surface p-4">
        <h2 className="font-display text-2xl">Backup</h2>
        <p className="text-sm text-muted">The backup file holds the till database and uploaded photos. Keep a copy before a big change. Restore replaces everything on this device.</p>
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => void act(() => pos.backup(), "Backup downloaded")}>Download backup</Button>
          <label className="inline-flex min-h-11 cursor-pointer items-center rounded-xl border border-border px-4 text-sm font-semibold">
            Restore backup
            <input className="sr-only" type="file" accept="application/json" onChange={(event) => {
              const file = event.target.files?.[0];
              if (!file) return;
              void file.text().then((text) => act(() => pos.restore(JSON.parse(text) as unknown), "Backup restored"));
            }} />
          </label>
        </div>
        <Field label="Type RESET to wipe this device and load the starter menu again">
          <input className={controlClass} value={confirmReset} onChange={(event) => setConfirmReset(event.target.value)} />
        </Field>
        <Button variant="outline" disabled={confirmReset !== "RESET"} onClick={() => void act(() => pos.resetAll())}>Reset till</Button>
      </section>
      <section className="grid gap-3 rounded-2xl border border-border bg-surface p-4">
        <h2 className="font-display text-2xl">Uninstall</h2>
        <p className="text-sm text-muted">Remove BeerFlow POS and all of its data from this device. You will be guided through saving a backup first.</p>
        <div><Button variant="outline" onClick={() => useLifecycle.getState().setView("uninstalling")}>Uninstall BeerFlow POS…</Button></div>
      </section>
      <section className="rounded-2xl border border-border bg-surface p-4 text-sm">
        <h2 className="font-display text-2xl">About</h2>
        <p className="mt-2">BeerFlow POS · by BeerFlow Technologies · v2.4.0</p>
        <p className="mt-2 text-muted">Currency is Pakistani rupees, stored as paisa so totals do not drift. Bills keep the names and prices from the moment they were saved.</p>
        <div className="mt-4"><BeerflowMark /></div>
      </section>
    </div>
  );
}
