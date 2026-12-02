# Restaurant Branding & Thermal Receipt System: Delivery Report

Everything stated as tested below was actually executed. Items that could not be tested here are listed under "Not verified".

## 1. Architecture audit (before any code was changed)
| Area | What already existed | Decision |
|---|---|---|
| Settings | `Settings` (shopName, branch, tagline, address, phones, hours, website, receiptFooter, receiptWidth, logoImageId, tax). Edited in one long "Shop" form in `books.tsx`. | Extended with optional fields; moved the branding/tax/receipt fields into the new section (no duplicate screens). |
| Logo | `store.uploadImage` + `logoImageId` existed, but **Settings had no logo upload control**. | Added upload/replace/remove with validation; added `removeImage`. |
| Receipt | `ReceiptView` (proportional HTML) printed with `window.print()`. No thermal path, no printer selection, no error handling, no print history. | One shared receipt model + HTML renderer + ESC/POS renderer. |
| Electron | `main.cjs` had backup/wipe IPC only. **No printing.** | Added `pos:list-printers`, `pos:print-html`, `pos:print-raw-network`. |
| Persistence | One IndexedDB per install (settings inside the app state; images in an `images` store). | Reused. One install = one restaurant, so branding is isolated by design. |
| Cloud | **No Supabase code in the repo** (the app's migrations target Neon/PGLite). | Prepared SQL + mapping only; nothing wired to a live project. |

## 2. Files
**Created:** `src/lib/pos/branding.ts`, `receipt-model.ts`, `receipt-html.ts`, `escpos.ts`, `print-core.ts`, `print-service.ts`, `restaurant-config.ts`; `src/components/pos/branding.tsx`; `electron/print.cjs`; `supabase/migrations/20261201000000_restaurant_profiles.sql`; `docs/CLOUD-RESTAURANT-CONFIG.md`; tests `receipt.test.ts`, `printing.test.ts`, `branding.integration.test.ts`; this report.
**Modified:** `src/lib/pos/types.ts`, `logic.ts` (settings validation, print log, reprint permission), `store.ts` (`logPrint`, `removeImage`), `src/components/pos/receipt.tsx` (rewritten on the shared model), `books.tsx` (Settings screen), `app.tsx` (billing/print flow), `electron/main.cjs`, `electron/preload.cjs`, `package.json` (test scripts).

## 3. Database changes
No migration is needed. New settings keys (`profile`, `receiptLayout`, `printer`) and `printLog` are **optional**; older installs read them through `resolveBranding()` defaults. Existing records are untouched. The Supabase SQL is separate and not applied by this app.

## 4. What it does
- **Settings → Restaurant Profile & Branding**: six sections (Restaurant Profile, Logo & Branding, Receipt Layout, Tax Information, Printer Settings, Printing Preferences) with a live preview that updates on every edit, "Print preview", "Test print", validation messages, and "Unsaved changes / All changes saved".
- **Receipt** (one template for every restaurant): logo, name, branch, heading, address, phones, WhatsApp, email, website, social, NTN/STRN/tax text, receipt number, date/time, order type, table, cashier, customer/phone/delivery address, items with variant/extras/qty/unit price/total, subtotal, discount, delivery, tax (rate shown only when it matches the saved amount), total, each payment, balance due, refunds, notes, thank-you, footer. 21 sections can be switched on/off. **All amounts are read from the saved order; nothing is recomputed.** If a saved order's totals don't add up the receipt prints the saved figures and shows a warning.
- **Printing methods** (chosen per till): System print dialog; Installed printer (silent, through the Windows driver); Network thermal printer (raw ESC/POS over TCP, port 9100). A thermal method that can't run (e.g. in a browser) **reports an error and never falls back to a normal browser/A4 print**.
- **Billing:** the sale is saved first; auto-print (optional, thermal methods only) runs afterwards. A failure shows the reason and a "Try again" button; it never creates, changes or repeats a sale. Each attempt is written to a separate print log. Reprints are marked **DUPLICATE COPY #n**; cashier reprints can be switched off (owners always can).
- **Safety:** all receipt text is HTML-escaped; control characters are stripped on save and again before ESC/POS output, so stored text can't inject printer commands; only embedded/blob images are accepted in receipt HTML; printer host/port/printer name and payload size are validated in the Electron main process; settings from two forms are merged (only changed keys are saved), so one form can't overwrite the other.

## 5. Printer compatibility
| Capability | Status |
|---|---|
| ESC/POS command set used: `ESC @`, `ESC a`, `ESC E`, `GS !`, `GS v 0` (raster logo, sent in 128-row bands), `GS V B 3` (feed + partial cut), `ESC p` (drawer) | Output bytes unit-tested |
| Delivery of bytes to a LAN printer over TCP (fake printer on a real socket): success, connection refused, connection reset mid-print, invalid address, empty/oversized job | **Tested** |
| 58 mm = 32 columns / 384 dots; 80 mm = 48 columns / 576 dots | Layout tested; per-printer override "Characters per line" added because some 80 mm printers use 42 |
| Text encoding | ASCII only in ESC/POS text mode (accents/symbols transliterated, the rest "?"). **Urdu/Arabic cannot print in text mode**: the till warns and recommends the "Installed printer (driver)" method, which prints the page as drawn by Windows |
| USB / Bluetooth printers | Only through their Windows driver ("Installed printer"). No direct USB/serial/Bluetooth ESC/POS |
| Printer discovery | Lists printers installed in Windows via Electron (desktop app only); network printers are entered by IP |

## 6. Tests executed
| Suite | Result |
|---|---|
| `npm run test:pos` (all POS tests, old + new) | **188 / 188 pass** (before this task: 146) |
| New: `receipt.test.ts` | 26 pass: saving/validation, different restaurants, 58 & 80 mm width limits, long names, missing optional data, discount/tax/delivery, partial & full payment balances, reprint/cancelled banners, section toggles, HTML escaping, ESC/POS structure and command-injection check, Urdu detection, logo raster (aspect, width, transparency), logo file validation, cloud mapping |
| New: `printing.test.ts` | 15 pass: real TCP delivery, refused, reset, invalid targets, no-fallback rule, copies, driver/network errors, print log, copy numbering, reprint permission, log cap, **failed print leaves sale/payments/stock/ledger byte-identical**, **checkout retry after print failure creates no second sale** |
| New: `branding.integration.test.ts` | 1 (long) pass: real store + IndexedDB: save, **restart**, logo upload/replace/remove (incl. database deletion), validation, print-log persistence, cashier can't edit branding |
| `tsc --noEmit` | clean |
| `npm run build` | succeeds |
| `npm run lint` | 14 errors / 14 warnings, **identical to before my changes**; no errors in new files |
| `npm test` | App-data/auth tests pass. 16 tests in `scripts/*.test.mjs` fail **identically on the untouched original ZIP** (platform "og skill" scripts), unrelated to this work |

## 7. Not verified (be honest with customers)
- **No physical printer was used.** ESC/POS output, paper cutting, cash drawer, logo print quality and the exact characters-per-line of your models must be checked with a real Test print.
- **Electron silent printing (`webContents.print`) was written but not run**: this environment has no display/Electron and no Windows printer. Treat "Installed printer" as unverified until you test it on a till.
- **No browser rendering check**: a headless browser can't be downloaded here, so the on-screen/HTML receipt was verified at the line-model level (every line fits the column limit, HTML contains every line) but not by screenshot. The font size (2.4 mm for 58/80 mm) is chosen so a full line fits the printable width; confirm visually.
- Supabase: schema + mapping only; no client, no sync loop, not applied to any project.
- Service charge: orders have no service-charge field, so none is printed.
- "Receipt number" and "Order number" are the same value in this data model (`order.number`); it is printed once.

## 8. Manual test plan (do this on a real till)
1. Settings → Restaurant Profile & Branding: fill the profile, upload a PNG logo, watch the preview change. Save, close the app, reopen: everything is still there.
2. Printer Settings → pick the method. **Desktop app:** "Installed printer" → Find printers → choose your thermal printer → Test print. For a LAN printer: "Network thermal printer" → IP → Test print. If text wraps/cuts, set Characters per line (42 or 30) and print again.
3. Check both paper sizes: set Receipt Layout → Paper width to 58 then 80 and test print.
4. Switch off the printer (or unplug the cable) and take a payment: the sale must save, an error with "Try again" must appear, and Orders must show one sale only.
5. Orders → open a bill → Print again: the copy must say DUPLICATE COPY. Turn off "Cashiers may reprint" and confirm a cashier is refused.
6. Print a receipt containing Urdu text with the network method (shows "?" and a warning) and with the driver method (prints properly).

## 9. Known limitations
Automatic printing is unavailable with the system print dialog (a dialog always needs a click). Printer choice is per till and is not synced to the cloud. Existing installs keep the old "Print bill" popup behaviour until the owner picks a thermal method.
