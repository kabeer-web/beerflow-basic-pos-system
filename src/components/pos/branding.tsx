import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { ReceiptView } from "@/components/pos/receipt";
import { act, Button, controlClass, Field } from "@/components/pos/ui";
import { DEFAULT_SECTIONS, resolveBranding, validateBranding, validateLogoFile } from "@/lib/pos/branding";
import { getDesktopPrintApi, printOrderReceipt } from "@/lib/pos/print-service";
import { sampleOrder } from "@/lib/pos/receipt-model";
import { usePos } from "@/lib/pos/store";
import type { PrinterSettings, PrintTransport, ReceiptSections, RestaurantProfile, Settings } from "@/lib/pos/types";

type Tab = "profile" | "logo" | "layout" | "tax" | "printer" | "prefs";

const TABS: { id: Tab; label: string }[] = [
  { id: "profile", label: "Restaurant Profile" },
  { id: "logo", label: "Logo & Branding" },
  { id: "layout", label: "Receipt Layout" },
  { id: "tax", label: "Tax Information" },
  { id: "printer", label: "Printer Settings" },
  { id: "prefs", label: "Printing Preferences" },
];

const SECTION_LABELS: Record<keyof ReceiptSections, string> = {
  logo: "Logo",
  name: "Restaurant name",
  branch: "Branch",
  heading: "Receipt heading",
  address: "Address",
  phones: "Phone numbers",
  whatsapp: "WhatsApp number",
  email: "Email",
  website: "Website",
  social: "Social media",
  taxIds: "NTN / STRN / tax registration",
  extraInfo: "Additional business information",
  cashier: "Cashier name",
  customer: "Customer name & phone",
  table: "Table number",
  orderType: "Order type",
  unitPrice: "Unit price on each item",
  tax: "Tax line",
  footerContact: "Contact line in footer",
  thankYou: "Thank-you message",
  footer: "Footer message",
};

/** The settings this screen owns. Saving merges only these into the latest saved settings. */
const OWNED: (keyof Settings)[] = [
  "shopName", "branch", "address", "phones", "hours", "website", "receiptFooter", "receiptWidth",
  "logoImageId", "taxEnabled", "taxBps", "profile", "receiptLayout", "printer",
];

export function BrandingSettings() {
  const pos = usePos();
  const state = pos.state!;
  const [tab, setTab] = useState<Tab>("profile");
  const [draft, setDraft] = useState<Settings>(state.settings);
  const [printers, setPrinters] = useState<{ name: string; displayName: string; isDefault: boolean }[]>([]);
  const [printerNote, setPrinterNote] = useState("");
  const [testNote, setTestNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [logoError, setLogoError] = useState("");
  const [busy, setBusy] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const savedLogo = useRef<string | null>(state.settings.logoImageId);
  const fileInput = useRef<HTMLInputElement>(null);
  const desktop = getDesktopPrintApi();
  const branding = resolveBranding(draft);
  const { profile, layout, printer } = branding;
  const error = validateBranding(draft);
  const dirty = OWNED.some((key) => JSON.stringify(draft[key]) !== JSON.stringify(state.settings[key]));
  const logoUrl = draft.logoImageId ? pos.imageUrls[draft.logoImageId] ?? null : null;

  // If another screen saves settings while this one is untouched, follow the saved values.
  useEffect(() => {
    if (!dirty) setDraft(state.settings);
  }, [state.settings]); // eslint-disable-line react-hooks/exhaustive-deps

  const setProfile = (patch: Partial<RestaurantProfile>) => setDraft({ ...draft, profile: { ...profile, ...patch } });
  const setPrinter = (patch: Partial<PrinterSettings>) => setDraft({ ...draft, printer: { ...printer, ...patch } });
  const setSection = (key: keyof ReceiptSections, value: boolean) =>
    setDraft({ ...draft, receiptLayout: { ...layout, sections: { ...layout.sections, [key]: value } } });

  async function pickLogo(file: File | undefined) {
    if (!file) return;
    setLogoError("");
    const problem = validateLogoFile(file);
    if (problem) return setLogoError(problem);
    const objectUrl = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = objectUrl;
      await img.decode();
      if (img.naturalWidth < 32 || img.naturalHeight < 32) return setLogoError("That image is too small. Use at least 32 × 32 pixels.");
    } catch {
      return setLogoError("That file isn't a readable image.");
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
    try {
      const id = await pos.uploadImage(file);
      // A replaced, never-saved upload is not kept.
      if (draft.logoImageId && draft.logoImageId !== savedLogo.current) void pos.removeImage(draft.logoImageId).catch(() => undefined);
      setDraft((d) => ({ ...d, logoImageId: id }));
    } catch (e) {
      setLogoError(e instanceof Error ? e.message : "The logo could not be saved.");
    }
  }

  function removeLogo() {
    if (draft.logoImageId && draft.logoImageId !== savedLogo.current) void pos.removeImage(draft.logoImageId).catch(() => undefined);
    setDraft({ ...draft, logoImageId: null });
    setLogoError("");
  }

  async function save() {
    if (error) return toast.error(error);
    const latest = pos.state!.settings;
    const merged = { ...latest } as Record<string, unknown>;
    for (const key of OWNED) merged[key] = draft[key];
    const ok = await act(() => pos.saveSettings(merged as unknown as Settings), "Restaurant profile saved");
    if (ok === null) return;
    const old = savedLogo.current;
    if (old && old !== draft.logoImageId) void pos.removeImage(old).catch(() => undefined);
    savedLogo.current = draft.logoImageId;
  }

  async function findPrinters() {
    if (!desktop) return setPrinterNote("Finding printers works in the BeerFlow desktop app. In a browser, use the system print dialog.");
    setPrinterNote("Looking for printers…");
    const res = await desktop.listPrinters();
    if (!res.ok) return setPrinterNote(res.error);
    setPrinters(res.printers);
    setPrinterNote(res.printers.length ? `${res.printers.length} printer(s) found.` : "No printers found. Install the printer driver in Windows, switch the printer on, then try again.");
    if (!printer.printerName) {
      const def = res.printers.find((p) => p.isDefault) ?? res.printers[0];
      if (def) setPrinter({ printerName: def.name });
    }
  }

  async function testPrint() {
    if (error) return setTestNote({ ok: false, text: error });
    setBusy(true);
    setTestNote(null);
    const outcome = await printOrderReceipt({
      order: sampleOrder(draft),
      settings: draft,
      logoUrl,
      copyNo: 1,
      test: true,
      openDialog: () => setPreviewOpen(true),
    });
    setBusy(false);
    if (outcome.ok) {
      setTestNote({ ok: true, text: outcome.via === "browser" ? "Opened the print preview. Use Print there to send it to a printer." : "Test receipt sent to the printer. Check the paper." });
      if (outcome.warning) setTestNote({ ok: true, text: `${outcome.warning}` });
    } else {
      setTestNote({ ok: false, text: outcome.error });
    }
  }

  const transportHint: Record<PrintTransport, string> = {
    browser: "Opens the normal print window each time. Works everywhere, but the till can't confirm the printer printed.",
    driver: "Prints straight to a printer installed in Windows, with no print window. Prints Urdu and logos exactly as previewed. Needs the desktop app.",
    network: "Sends thermal-printer commands (ESC/POS) directly to a printer on your network. Fastest for 58/80 mm printers. Needs the desktop app.",
  };

  return (
    <section className="grid gap-4 rounded-2xl border border-border bg-surface p-4">
      <div>
        <h2 className="font-display text-2xl">Restaurant Profile & Branding</h2>
        <p className="text-sm text-muted">Your restaurant's name, logo and receipt. Everything here is saved on this till only.</p>
      </div>
      <div className="flex flex-wrap gap-2" role="tablist">
        {TABS.map((item) => (
          <button key={item.id} role="tab" aria-selected={tab === item.id} className={`min-h-10 rounded-full px-4 text-sm font-semibold ${tab === item.id ? "bg-accent text-accent-fg" : "bg-surface-2"}`} onClick={() => setTab(item.id)}>
            {item.label}
          </button>
        ))}
      </div>

      <div className="grid gap-5 lg:grid-cols-[1fr_21rem]">
        <div className="grid content-start gap-3">
          {tab === "profile" ? (
            <>
              <Field label="Restaurant / business name"><input className={controlClass} value={draft.shopName} maxLength={80} onChange={(e) => setDraft({ ...draft, shopName: e.target.value })} /></Field>
              <Field label="Branch (optional)"><input className={controlClass} value={draft.branch} maxLength={60} onChange={(e) => setDraft({ ...draft, branch: e.target.value })} /></Field>
              <Field label="Complete address"><textarea className={controlClass} value={draft.address} maxLength={200} onChange={(e) => setDraft({ ...draft, address: e.target.value })} /></Field>
              <Field label="Phone numbers" hint="Separate with commas (up to 5)."><input className={controlClass} value={draft.phones.join(", ")} onChange={(e) => setDraft({ ...draft, phones: e.target.value.split(",").map((p) => p.trim()).filter(Boolean) })} /></Field>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="WhatsApp number"><input className={controlClass} value={profile.whatsapp} onChange={(e) => setProfile({ whatsapp: e.target.value })} /></Field>
                <Field label="Email"><input className={controlClass} type="email" value={profile.email} onChange={(e) => setProfile({ email: e.target.value })} /></Field>
              </div>
              <Field label="Website"><input className={controlClass} value={draft.website} onChange={(e) => setDraft({ ...draft, website: e.target.value })} placeholder="www.example.com" /></Field>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Facebook"><input className={controlClass} value={profile.facebook} onChange={(e) => setProfile({ facebook: e.target.value })} /></Field>
                <Field label="Instagram"><input className={controlClass} value={profile.instagram} onChange={(e) => setProfile({ instagram: e.target.value })} /></Field>
                <Field label="TikTok"><input className={controlClass} value={profile.tiktok} onChange={(e) => setProfile({ tiktok: e.target.value })} /></Field>
                <Field label="Other social / link"><input className={controlClass} value={profile.otherSocial} onChange={(e) => setProfile({ otherSocial: e.target.value })} /></Field>
              </div>
              <Field label="Opening hours (not printed)"><input className={controlClass} value={draft.hours} onChange={(e) => setDraft({ ...draft, hours: e.target.value })} /></Field>
              <Field label="Additional business information"><textarea className={controlClass} value={profile.extraInfo} maxLength={200} onChange={(e) => setProfile({ extraInfo: e.target.value })} /></Field>
            </>
          ) : null}

          {tab === "logo" ? (
            <>
              <div className="grid gap-2 rounded-xl border border-border p-3">
                <p className="text-sm font-medium">Restaurant logo</p>
                {logoUrl ? <img src={logoUrl} alt="Your logo" className="h-24 w-24 rounded-lg bg-white object-contain p-1" /> : <p className="text-sm text-muted">No logo yet. Receipts print the name only.</p>}
                <input ref={fileInput} type="file" accept="image/png,image/jpeg,image/webp" className="hidden" onChange={(e) => { void pickLogo(e.target.files?.[0]); e.target.value = ""; }} />
                <div className="flex flex-wrap gap-2">
                  <Button variant="outline" onClick={() => fileInput.current?.click()}>{logoUrl ? "Replace logo" : "Upload logo"}</Button>
                  {draft.logoImageId ? <Button variant="ghost" onClick={removeLogo}>Remove logo</Button> : null}
                </div>
                {logoError ? <p className="text-sm text-danger">{logoError}</p> : null}
                <p className="text-xs text-muted">PNG, JPG or WebP, under 1.5 MB. A simple dark logo on a plain background prints best on thermal paper.</p>
              </div>
              <Field label={`Printed logo height: ${layout.logoHeightMm} mm`} hint="Smaller logos keep receipts short.">
                <input type="range" min={8} max={30} value={layout.logoHeightMm} onChange={(e) => setDraft({ ...draft, receiptLayout: { ...layout, logoHeightMm: Number(e.target.value) } })} />
              </Field>
              <Field label="Receipt heading (under the name)"><input className={controlClass} value={profile.receiptHeading} maxLength={60} onChange={(e) => setProfile({ receiptHeading: e.target.value })} placeholder="e.g. Fresh. Hot. Fast." /></Field>
              <Field label="Thank-you message"><input className={controlClass} value={profile.thankYou} maxLength={120} onChange={(e) => setProfile({ thankYou: e.target.value })} placeholder="e.g. Thank you for dining with us!" /></Field>
              <Field label="Footer message"><input className={controlClass} value={draft.receiptFooter} maxLength={160} onChange={(e) => setDraft({ ...draft, receiptFooter: e.target.value })} /></Field>
            </>
          ) : null}

          {tab === "layout" ? (
            <>
              <Field label="Paper width">
                <select className={controlClass} value={draft.receiptWidth} onChange={(e) => setDraft({ ...draft, receiptWidth: e.target.value as "58" | "80" })}>
                  <option value="80">80 mm (48 characters per line)</option>
                  <option value="58">58 mm (32 characters per line)</option>
                </select>
              </Field>
              <p className="text-sm font-medium">Show on the receipt</p>
              <div className="grid gap-1 sm:grid-cols-2">
                {(Object.keys(DEFAULT_SECTIONS) as (keyof ReceiptSections)[]).map((key) => (
                  <label key={key} className="flex items-center gap-2 text-sm">
                    <input type="checkbox" checked={layout.sections[key]} onChange={(e) => setSection(key, e.target.checked)} /> {SECTION_LABELS[key]}
                  </label>
                ))}
              </div>
            </>
          ) : null}

          {tab === "tax" ? (
            <>
              <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={draft.taxEnabled} onChange={(e) => setDraft({ ...draft, taxEnabled: e.target.checked })} /> Charge tax on sales</label>
              <Field label="Tax percent"><input className={controlClass} inputMode="decimal" value={String(draft.taxBps / 100)} onChange={(e) => setDraft({ ...draft, taxBps: Math.round(Number(e.target.value || 0) * 100) })} /></Field>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="NTN"><input className={controlClass} value={profile.ntn} onChange={(e) => setProfile({ ntn: e.target.value })} /></Field>
                <Field label="STRN"><input className={controlClass} value={profile.strn} onChange={(e) => setProfile({ strn: e.target.value })} /></Field>
              </div>
              <Field label="Other tax registration details"><input className={controlClass} value={profile.taxRegistration} maxLength={120} onChange={(e) => setProfile({ taxRegistration: e.target.value })} placeholder="e.g. PRA / SRB registration" /></Field>
              <p className="text-xs text-muted">Use “Receipt Layout” to choose whether tax numbers and the tax line are printed. Tax amounts on receipts always come from the sale itself.</p>
            </>
          ) : null}

          {tab === "printer" ? (
            <>
              <Field label="How does this till print?">
                <select className={controlClass} value={printer.transport} onChange={(e) => setPrinter({ transport: e.target.value as PrintTransport, ...(e.target.value === "browser" ? { autoPrint: false } : {}) })}>
                  <option value="browser">System print dialog</option>
                  <option value="driver">Installed printer (driver), no dialog</option>
                  <option value="network">Network thermal printer (ESC/POS)</option>
                </select>
              </Field>
              <p className="note-box text-sm">{transportHint[printer.transport]}</p>
              {printer.transport !== "browser" && !desktop ? <p className="note-box note-warn text-sm">This method needs the BeerFlow desktop app. In a browser, printing will report an error instead of using a different printer.</p> : null}
              {printer.transport === "driver" ? (
                <div className="grid gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Button variant="outline" onClick={() => void findPrinters()}>Find printers</Button>
                    <span className="text-sm text-muted">{printerNote}</span>
                  </div>
                  <Field label="Printer">
                    <select className={controlClass} value={printer.printerName} onChange={(e) => setPrinter({ printerName: e.target.value })}>
                      <option value="">Choose a printer</option>
                      {printer.printerName && !printers.some((p) => p.name === printer.printerName) ? <option value={printer.printerName}>{printer.printerName} (saved)</option> : null}
                      {printers.map((p) => <option key={p.name} value={p.name}>{p.displayName}{p.isDefault ? " (default)" : ""}</option>)}
                    </select>
                  </Field>
                </div>
              ) : null}
              {printer.transport === "network" ? (
                <div className="grid gap-3 sm:grid-cols-[1fr_8rem]">
                  <Field label="Printer IP address"><input className={controlClass} value={printer.networkHost} onChange={(e) => setPrinter({ networkHost: e.target.value })} placeholder="192.168.1.50" /></Field>
                  <Field label="Port"><input className={controlClass} inputMode="numeric" value={String(printer.networkPort)} onChange={(e) => setPrinter({ networkPort: Number(e.target.value) || 0 })} /></Field>
                </div>
              ) : null}
              {printer.transport === "network" ? (
                <Field label="Characters per line (0 = automatic)" hint="If lines wrap or get cut on your printer, try 42 (80 mm) or 30 (58 mm). Print a test receipt to check.">
                  <input className={controlClass} inputMode="numeric" value={String(printer.columns)} onChange={(e) => setPrinter({ columns: Number(e.target.value) || 0 })} />
                </Field>
              ) : null}
              <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={printer.cutPaper} onChange={(e) => setPrinter({ cutPaper: e.target.checked })} /> Cut the paper after each receipt</label>
              <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={printer.openDrawer} onChange={(e) => setPrinter({ openDrawer: e.target.checked })} /> Open the cash drawer (network printers)</label>
              <div className="flex flex-wrap items-center gap-2">
                <Button disabled={busy} onClick={() => void testPrint()}>Test print</Button>
                {testNote ? <span className={`text-sm ${testNote.ok ? "text-accent" : "text-danger"}`}>{testNote.text}</span> : null}
              </div>
              <p className="text-xs text-muted">Test print uses the settings on this screen, even before you save.</p>
            </>
          ) : null}

          {tab === "prefs" ? (
            <>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" disabled={printer.transport === "browser"} checked={printer.autoPrint && printer.transport !== "browser"} onChange={(e) => setPrinter({ autoPrint: e.target.checked })} /> Print automatically after every paid sale
              </label>
              {printer.transport === "browser" ? <p className="text-xs text-muted">Automatic printing needs “Installed printer” or “Network thermal printer” (the system print dialog always needs a click).</p> : null}
              <Field label="Copies per receipt">
                <select className={controlClass} value={printer.copies} onChange={(e) => setPrinter({ copies: Number(e.target.value) })}>
                  <option value={1}>1</option><option value={2}>2</option><option value={3}>3</option>
                </select>
              </Field>
              <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={printer.cashierCanReprint} onChange={(e) => setPrinter({ cashierCanReprint: e.target.checked })} /> Cashiers may reprint old receipts</label>
              <p className="text-xs text-muted">Every reprint is marked “DUPLICATE COPY” and recorded. A failed print never changes the sale.</p>
            </>
          ) : null}

          {error ? <p className="text-sm text-danger">{error}</p> : null}
          <div className="flex flex-wrap items-center gap-2">
            <Button disabled={!dirty || Boolean(error)} onClick={() => void save()}>Save settings</Button>
            <Button variant="outline" onClick={() => setPreviewOpen(true)}>Print preview</Button>
            {dirty ? <span className="text-sm text-muted">Unsaved changes</span> : <span className="text-sm text-muted">All changes saved</span>}
          </div>
        </div>

        <aside className="grid content-start gap-2 lg:sticky lg:top-4">
          <p className="text-sm font-medium">Live preview ({draft.receiptWidth} mm, sample order)</p>
          <div className="overflow-auto rounded-xl bg-white p-2">
            <ReceiptView order={sampleOrder(draft)} settings={draft} logoUrl={logoUrl} layout={draft.receiptWidth} test />
          </div>
        </aside>
      </div>

      {previewOpen ? (
        <div className="receipt-overlay fixed inset-0 z-40 overflow-auto bg-bg/80 p-4">
          <style>{"@page { margin: 0; }"}</style>
          <div className="receipt-card mx-auto max-w-3xl rounded-2xl border border-border bg-surface p-4">
            <div className="receipt-toolbar mb-3 flex flex-wrap gap-2">
              <Button onClick={() => window.print()}>Print</Button>
              <Button variant="ghost" onClick={() => setPreviewOpen(false)}>Close</Button>
            </div>
            <div className="print-area overflow-auto rounded-xl">
              <ReceiptView order={sampleOrder(draft)} settings={draft} logoUrl={logoUrl} layout={draft.receiptWidth} test />
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
