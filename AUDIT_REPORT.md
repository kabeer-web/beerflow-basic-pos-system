# BeerFlow POS — Inventory / Recipe / Stock Audit & Repair Report

All results below come from commands actually executed on the code in this ZIP.

## Verification (final run)
| Check | Result |
|---|---|
| `npm run test:pos` (logic, safety, store/IndexedDB integration, units, audit, engine) | **129 / 129 pass** |
| `tsc --noEmit` | clean |
| `npm run build` | succeeds |
| `npm run lint` | 14 errors, 14 warnings. **Same 14 errors existed before my changes**; none are in files I added. |
| Baseline before changes | 72 existing tests passed; my evidence suite initially had 11 of 16 failing (each failure = a confirmed bug) |

## Confirmed bug register (all reproduced by a failing test, then fixed)
| ID | Sev | Where | Problem | Fix |
|---|---|---|---|---|
| AUD-01 | P0 | `recipeForProduct` (logic.ts + duplicate in recipe-validation.ts) | Missing recipe for a size silently used another size's recipe (`matches[0]`); validator shared the flaw | One strict resolver `recipe-resolve.ts`: only the same variant (id, or legacy size name) matches; no match = explicit error |
| AUD-02 | P0 | `voidOrderLines` | Refund restored stock from the *current* recipe | Each order line stores its exact consumption at sale time (`OrderLine.consumption`); refunds restore from it (cumulative maths, exact on full void) |
| AUD-03 | P0 | `cancelOrder` | Cancel after a partial void restored the voided stock twice | Cancel restores only what is still outstanding per item; reversals link to the sale movement (`reversalOf`) |
| AUD-04 | P0 | `consumeProductLine` | Tracking mode ignored: recipe + linked stock both deducted | One mode per sale: recipe / finished / none; modifiers still apply; explicit "Not tracked" deducts nothing |
| AUD-05 | P1 | `recipe-validation.ts` | Half-and-half only failed if *both* flavours lacked recipes | Each selected flavour must have its recipe when flavour recipes exist |
| AUD-06/07 | P1 | `saveRecipe` | Duplicate ingredient lines and several active recipes per variant allowed | Rejected with plain messages; size is mandatory for sized products; variant must belong to the product |
| AUD-08 | P1 | `saveIngredient` | Opening quantity on a new item silently discarded | Saved as an `opening` ledger movement with cost |
| AUD-09 | P1 | stock ledger | No link from reversal to original, no balance after, no actor/reference | Added `reversalOf`, `lineId`, `balanceAfter`, `actor`, `reference`, new types `opening`, `purchase_return` |
| AUD-10 | P1 | `units.ts` | bottle/carton could not convert to ml; no multi-level rules | `packRules` (1 carton = 12 bottle, 1 bottle = 1500 ml), exact rational arithmetic, cycle/zero/negative/incompatible rejection |
| AUD-11 | P2 | `units.ts` | 0.4 mg rounded to 0 g | 6-decimal conversion precision |
| AUD-12 | P1 | `pushRecipeMoves` | Missing ingredient silently skipped (`continue`) | Planning collects errors; checkout fails with a clear message |
| AUD-13 | P1 | `removeIngredient` | Deleting a used item silently stripped it from recipes | Refused while recipes/products/modifiers use it (items with history are still archived, never erased) |
| AUD-14 | **P0 (money)** | `cancelOrder` | Cancel after partial refund refunded the full payment again (Rs 900 refunded on a Rs 600 bill) | Refund only the outstanding amount |
| AUD-15 | P1 | `books.tsx` | Usage report counted only sales and ignored reversals; cancelled sales still showed as usage | Ledger report (see below) |
| AUD-16 | P1 | Deals | A deal-level recipe replaced component recipes | Deal recipe = extras only; every component consumes its own recipe/stock link; shared ingredients aggregate |
| AUD-17 | P2 | `saveProduct` / UI | Variant tracking mode went stale and had no UI | Recomputed on every save; "Stock tracking" selector added in the Menu product form |

## What changed for users
- **Recipe screen:** pick product → size (shows "✓ has recipe / no recipe yet") → flavour; each ingredient line has its own unit (type 0.25 kg → stored 250 g); errors are shown (previously the form silently did nothing).
- **Ingredient form:** packing rules editor; opening quantity + cost for new items.
- **Stock movement:** "Return to supplier"; pack units from the item's rules appear in the unit list.
- **Reports:** ledger-based table (opening, purchased, net usage, expected-by-recipes, returned, wastage, adjustments, closing, on hand), product consumption, food cost with explicit "incomplete" warnings, and a warning for stock that was never entered through the ledger.
- New module `stock-report.ts` also provides purchase and variance reports (functions + tests; variance and purchase reports have no screen yet).

## Database / migration
No table or schema migration. Everything added is optional on existing records. Old bills (without snapshots) still work: refunds on them fall back to the current recipe and write an audit entry "Legacy void restored from current recipe". `package-lock.json` is intentionally not included.

## Test mapping (40 requirements)
Executed and passing: 1–5 (units, rules), 6–12 (S/M/L, variant selection, missing variant, flavours, half-and-half), 13–14 (extra cheese, extras), 15–19 (drink sizes, separate stock items, deal), 20–21 (duplicate lines, duplicate modifiers), 22–24 (track modes), 25 (shortage, no partial deduction), 27–29 (cancel, partial refund, duplicate reversal), 30–33 (purchase return, wastage, adjustment, weighted average), 34–35 (history), 36–38 (reconciliation, negative policy), 40 (legacy bill). Test files: `inventory-audit.test.ts`, `inventory-engine.test.ts`, `units.test.ts`, `logic.test.ts`, `safety.test.ts`.

## Remaining limitations (honest)
- **26 Concurrency:** the till's write queue re-reads the latest saved state for each sale, so one till/tab cannot sell the last stock twice (tested sequentially on latest state, not with real parallel threads). Two separate devices each with their own local database cannot be locked without a server.
- **39 Offline/restart:** covered by the existing IndexedDB persistence test (passes). I did not add a separate round-trip test for the new fields (they are plain JSON).
- UI changes were verified by typecheck, lint and production build, **not by clicking through them in a browser**. Please test the Recipe, Ingredient and Stock screens manually once.
- Costs remain fractional paisa floats (weighted average), as before; quantities use exact arithmetic for conversions and 3-decimal stock precision.
- Product-level `linkedStockId` still deducts exactly 1 unit; variable drink volumes must use the per-size link + quantity (already supported).
- Existing lint errors (14) were not part of this task.

## Files changed
Changed: `package.json`, `src/lib/pos/logic.ts`, `types.ts`, `units.ts`, `recipe-validation.ts`, `logic.test.ts`, `src/components/pos/books.tsx`, `menu.tsx`.
New: `src/lib/pos/recipe-resolve.ts`, `stock-report.ts`, `inventory-audit.test.ts`, `inventory-engine.test.ts`, `AUDIT_REPORT.md`.
Existing tests edited (3): deal-recipe test (new approved semantics), delete-ingredient test (now refuses while used), plus nothing else.

---

# Addendum: weight / quantity / drink stock types

## Existing architecture found (kept)
Stock items are `Ingredient` rows (`unit` = base unit, optional `brand`, `sizeLabel`, `parentId`). Menu drink sizes already carry `ingredientId` (+ `extraQty`), and the checkout planner deducts from that link. The recipe deduction engine was **not changed** in this round; all 129 earlier tests, including every food-recipe test, still pass.

## Changes
| Requirement | Implementation |
|---|---|
| Weight vs quantity | New-item form has "Inventory type": Weight (buy KG, stored g), Quantity (NO.), Drink (brand + size, bottles), Other. Existing items keep their units. |
| No incompatible units | Purchase unit must match the stock-unit family (g with pcs is rejected). Unit cannot be changed once stock movements exist (stops 10 KG turning into 10 g). Piece items only accept whole numbers (no 1.5 eggs). |
| Drinks brand + size | Brand and size dropdowns (+ "Other…"), purchase rate, selling rate. One stock identity per brand + name + size (case/space-insensitive); duplicates are rejected. |
| Menu → stock link | Saving a **new** drink (or a new size) creates/reuses one bottle stock item per size (unit NO., 0 stock) and links it. Re-saving never duplicates. Existing drinks get a "Create & link bottle stock" button (safe to repeat). Menu edits never touch ingredient stock or purchase cost. |
| Bottles, never ml | A drink size can't be newly linked to a g/ml stock item. Deduction = bottles sold (1 per unit, whole number). |
| Stock OUT / adjust | "Remove stock" and "Correct stock: enter actual counted quantity". Adjustment records previous, new, difference, reason, date and user (`balanceBefore/After`, `actor`). Stock functions are owner-only. |
| Display | 9500 g shows "9.5 KG"; 48 bottles "48 Bottles"; eggs "95 NO."; history shows before → after. |
| Delete safety | Unchanged: used items are archived, history is never deleted, unused items refused while recipes/menu reference them. |

## Tests (stock-types.test.ts, 17 tests, all pass)
Your 16 numbered scenarios: cheese 10 KG - 50 g, eggs, Pepsi 500ml, independent Pepsi 500ml/1.5L, Pepsi vs Coca-Cola, +100 bottles, remove 5 bottles, remove 500 g, drink via Menu (no duplicates, stock kept), deal with two bottles, cancelled/failed sale, retried checkout (same key = one deduction), archive keeps history, existing recipe tests. Plus guards: duplicate identity, ml link rejected, unit mismatch/lock, actual-count adjustment, display formats.
Final run: `test:pos` **146/146**, `tsc` clean, `build` ok, lint unchanged (same 14 pre-existing errors).

## Things to know
- **Conflict with the earlier brief:** the first brief asked for ml-based drink deduction; this one says bottles only. I followed this one for new links. Existing ml-based drink setups keep working (no data changed), they just can't be newly created.
- A brand-new drink starts at 0 bottles, so it cannot be sold until stock is added (the sale is blocked with the item's name, not silently).
- Existing drinks are not auto-linked (that would suddenly block sales on tills that never tracked them); use the "Create & link bottle stock" button per drink.
- The Deals screen has no way to create drinks; deals pick existing menu drinks, so their mapping comes from the drink's size link.
- UI was checked by typecheck, lint and build only, not clicked through in a browser.

New/changed files this round: `stock-display.ts`, `stock-types.test.ts` (new); `logic.ts`, `types.ts`, `store.ts`, `books.tsx`, `menu.tsx`, `package.json` (changed).
