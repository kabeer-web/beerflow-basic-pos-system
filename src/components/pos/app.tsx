import { useEffect, useState } from "react";
import {
  BookOpen,
  Boxes,
  ChartColumn,
  LayoutDashboard,
  LogOut,
  Menu,
  ReceiptText,
  Settings,
  ShoppingCart,
  Users,
  UtensilsCrossed,
  Wallet,
  X,
} from "lucide-react";
import { Toaster, toast } from "sonner";
import { formatPkr, localDate } from "@/lib/pos/money";
import { summarize } from "@/lib/pos/logic";
import { claimTillInstance } from "@/lib/pos/instance";
import { useLifecycle } from "@/lib/pos/lifecycle";
import { lastBackupAt, usePos } from "@/lib/pos/store";
import type { Order } from "@/lib/pos/types";
import { BeerflowIcon, BeerflowMark, BeerflowWordmark, Button, controlClass } from "@/components/pos/ui";
import { PosScreen } from "@/components/pos/pos";
import { DashboardScreen, OrdersScreen } from "@/components/pos/desk";
import { MenuScreen } from "@/components/pos/menu";
import { CustomersScreen, ExpensesScreen, InventoryScreen, PartiesScreen, ReportsScreen, SettingsScreen } from "@/components/pos/books";
import { ReceiptView } from "@/components/pos/receipt";
import { resolveBranding } from "@/lib/pos/branding";
import { canReprint, printedCopies } from "@/lib/pos/logic";
import { printOrderReceipt } from "@/lib/pos/print-service";
import { InstallScreen, UninstallFlow, UninstalledScreen } from "@/components/pos/lifecycle";

export type Page = "dashboard" | "pos" | "orders" | "menu" | "inventory" | "parties" | "customers" | "expenses" | "reports" | "settings";

const NAV: { group: string; owner?: boolean; items: { id: Page; label: string; icon: typeof LayoutDashboard }[] }[] = [
  { group: "Sell", items: [
    { id: "dashboard", label: "Dashboard", icon: LayoutDashboard },
    { id: "pos", label: "New order", icon: ShoppingCart },
    { id: "orders", label: "Orders", icon: ReceiptText },
  ]},
  { group: "Catalog", owner: true, items: [
    { id: "menu", label: "Menu & deals", icon: UtensilsCrossed },
    { id: "inventory", label: "Ingredients & Stock", icon: Boxes },
  ]},
  { group: "Books", items: [
    { id: "parties", label: "Parties & ledger", icon: BookOpen },
    { id: "customers", label: "Customers", icon: Users },
    { id: "expenses", label: "Expenses", icon: Wallet },
    { id: "reports", label: "Reports", icon: ChartColumn },
  ]},
  { group: "System", owner: true, items: [{ id: "settings", label: "Settings", icon: Settings }] },
];

export function PosApp() {
  const pos = usePos();
  const boot = usePos((store) => store.boot);
  const view = useLifecycle((store) => store.view);
  const detect = useLifecycle((store) => store.detect);
  useEffect(() => {
    void detect();
  }, [detect]);
  useEffect(() => {
    if (view === "app") void boot();
  }, [view, boot]);
  const [otherTabOpen, setOtherTabOpen] = useState(false);
  useEffect(() => {
    void claimTillInstance().then((granted) => setOtherTabOpen(!granted));
  }, []);
  if (otherTabOpen) {
    return (
      <main className="grid min-h-screen place-items-center bg-bg px-6 text-center text-fg">
        <div className="max-w-md">
          <BeerflowIcon className="mx-auto size-14" />
          <p className="mt-4 font-display text-3xl tracking-tight">BeerFlow POS is already open</p>
          <p className="mt-2 text-muted">
            The till is open in another window or tab on this computer. Two windows can overwrite each other's sales, so only one is allowed.
            Close the other one, then reload this page.
          </p>
          <Button className="mt-5" onClick={() => window.location.reload()}>Reload</Button>
        </div>
      </main>
    );
  }
  if (view === "install") return <InstallScreen />;
  if (view === "uninstalling") return <UninstallFlow />;
  if (view === "uninstalled") return <UninstalledScreen />;
  if (view === "checking" || !pos.ready || !pos.state) {
    return (
      <main className="grid min-h-screen place-items-center bg-bg px-6 text-center text-fg">
        <div>
          <BeerflowIcon className="mx-auto size-14" />
          <p className="mt-4 font-display text-3xl tracking-tight">BeerFlow POS</p>
          <p className="mt-2 text-muted">{pos.error || "Opening the till…"}</p>
        </div>
      </main>
    );
  }
  if (!pos.session) return <LoginScreen />;
  return <Shell />;
}

function LoginScreen() {
  const login = usePos((store) => store.login);
  const staff = usePos((store) => store.state?.staff ?? []).filter((member) => member.active);
  const [userId, setUserId] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [recovering, setRecovering] = useState(false);
  const selectedId = staff.some((member) => member.id === userId) ? userId : (staff[0]?.id ?? "");
  return (
    <main className="login-shell text-fg">
      <div className="tablecloth" />
      <div className="mx-auto grid min-h-[calc(100vh-3px)] max-w-6xl items-center gap-10 px-5 py-10 lg:grid-cols-[1.1fr_0.9fr]">
        <div className="hidden lg:block">
          <div className="inline-flex items-center gap-3 rounded-2xl border border-border/70 bg-surface/50 px-4 py-3 backdrop-blur">
            <BeerflowIcon className="size-11" />
            <div>
              <BeerflowWordmark className="text-2xl" />
              <p className="text-[0.65rem] font-semibold uppercase tracking-[0.18em] text-muted">Restaurant &amp; Cafe POS</p>
            </div>
          </div>
          <h1 className="mt-8 max-w-lg font-display text-5xl leading-[1.05] tracking-tight">
            Sell faster.
            <span className="block bg-gradient-to-r from-primary to-accent bg-clip-text text-transparent">Stay offline.</span>
          </h1>
          <p className="mt-5 max-w-md text-base text-muted">
            Orders, stock, credit parties and day close — all on this till. Built for Pakistani restaurants and cafes by BeerFlow Technologies.
          </p>
          <ul className="mt-8 grid max-w-md gap-3 text-sm text-muted">
            <li className="flex items-center gap-2"><span className="size-1.5 rounded-full bg-accent" /> No internet required after install</li>
            <li className="flex items-center gap-2"><span className="size-1.5 rounded-full bg-accent" /> Your logo only on the customer bill</li>
            <li className="flex items-center gap-2"><span className="size-1.5 rounded-full bg-accent" /> Stock, recipes, khata and reports</li>
          </ul>
        </div>
        <form
          className="card mx-auto w-full max-w-md p-6 sm:p-8"
          onSubmit={(event) => {
            event.preventDefault();
            if (busy) return;
            setBusy(true);
            void login(selectedId, password).catch((error: unknown) => {
              toast.error(error instanceof Error ? error.message : "Could not sign in.");
            }).finally(() => setBusy(false));
          }}
        >
          <div className="mb-6 flex items-center gap-3 lg:hidden">
            <BeerflowIcon className="size-10" />
            <BeerflowWordmark className="text-xl" />
          </div>
          <h2 className="font-display text-3xl tracking-tight">Sign in</h2>
          <p className="mt-1 text-sm text-muted">Open the till with your owner or cashier password.</p>
          <div className="mt-6 grid gap-4">
            <label className="grid gap-1.5 text-sm">
              <span className="font-medium text-muted">Who is signing in?</span>
              <select
                className={controlClass}
                value={selectedId}
                onChange={(event) => {
                  setUserId(event.target.value);
                  setPassword("");
                }}
              >
                {staff.map((member) => (
                  <option key={member.id} value={member.id}>
                    {member.displayName} ({member.role === "owner" ? "Owner" : "Cashier"})
                  </option>
                ))}
              </select>
            </label>
            <label className="grid gap-1.5 text-sm">
              <span className="font-medium text-muted">Password</span>
              <input
                className={controlClass}
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                placeholder="Enter password"
              />
            </label>
            <Button type="submit" disabled={busy} className="mt-1 w-full">
              {busy ? "Opening…" : "Open the till"}
            </Button>
          </div>
          <button
            type="button"
            className="mt-4 text-left text-xs text-muted underline-offset-2 hover:text-fg hover:underline"
            onClick={() => setRecovering(true)}
          >
            Forgot password? Use your recovery key…
          </button>
          <div className="mt-6 border-t border-border/60 pt-4">
            <BeerflowMark />
          </div>
        </form>
      </div>
      {recovering ? <RecoveryDialog staff={staff} onClose={() => setRecovering(false)} /> : null}
      <Toaster theme="dark" />
    </main>
  );
}

function RecoveryDialog({ staff, onClose }: { staff: { id: string; displayName: string; role: string }[]; onClose: () => void }) {
  const resetWithRecovery = usePos((store) => store.resetWithRecovery);
  const [userId, setUserId] = useState(staff.find((member) => member.role === "owner")?.id ?? staff[0]?.id ?? "");
  const [key, setKey] = useState("");
  const [next, setNext] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <div className="fixed inset-0 z-40 grid place-items-center bg-bg/80 p-4">
      <form
        className="w-full max-w-md rounded-2xl border border-border bg-surface p-5"
        onSubmit={(event) => {
          event.preventDefault();
          if (busy) return;
          setBusy(true);
          void resetWithRecovery(key, userId, next)
            .then(() => {
              toast.success("Password changed. Sign in with the new password.");
              onClose();
            })
            .catch((error: unknown) => toast.error(error instanceof Error ? error.message : "Could not reset."))
            .finally(() => setBusy(false));
        }}
      >
        <h2 className="font-display text-2xl">Reset a password</h2>
        <p className="mt-1 text-sm text-muted">
          Enter the recovery key the owner saved in Settings. Your sales, stock and parties are not touched.
          No key saved? Contact BeerFlow support — do not wipe the till.
        </p>
        <div className="mt-4 grid gap-3">
          <select className={controlClass} value={userId} onChange={(event) => setUserId(event.target.value)}>
            {staff.map((member) => <option key={member.id} value={member.id}>{member.displayName} ({member.role})</option>)}
          </select>
          <input className={controlClass} placeholder="XXXXX-XXXXX-XXXXX-XXXXX" value={key} onChange={(event) => setKey(event.target.value)} autoComplete="off" />
          <input className={controlClass} type="password" placeholder="New password" value={next} onChange={(event) => setNext(event.target.value)} autoComplete="new-password" />
        </div>
        <div className="mt-4 flex gap-2">
          <Button type="submit" disabled={busy}>{busy ? "Checking…" : "Reset password"}</Button>
          <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
        </div>
      </form>
    </div>
  );
}

function Shell() {
  const pos = usePos();
  const state = pos.state!;
  const session = pos.session!;
  const [page, setPage] = useState<Page>("pos");
  const [navOpen, setNavOpen] = useState(false);
  const [printOrder, setPrintOrder] = useState<Order | null>(null);
  const [layout, setLayout] = useState<"58" | "80" | "a4">(state.settings.receiptWidth);
  const [done, setDone] = useState<{ order: Order; change: number } | null>(null);
  const [printing, setPrinting] = useState(false);
  const owner = session.role === "owner";
  const printSetup = resolveBranding(state.settings).printer;

  /**
   * Print a saved receipt. This only reads the order: a print failure can never create, change or
   * repeat a sale. The attempt is written to the print log; a retry just prints again.
   */
  async function printNow(order: Order, kind: "auto" | "manual") {
    const store = usePos.getState();
    const current = store.state!;
    const copies = printedCopies(current, order.id);
    const effective: "auto" | "manual" | "reprint" = copies > 0 && kind !== "auto" ? "reprint" : kind;
    if (effective === "reprint" && !canReprint(current.settings, store.session!.role)) {
      toast.error("Only the owner can reprint receipts on this till.");
      return;
    }
    const logoUrl = current.settings.logoImageId ? store.imageUrls[current.settings.logoImageId] ?? null : null;
    setPrinting(true);
    const outcome = await printOrderReceipt({ order, settings: current.settings, logoUrl, copyNo: copies + 1, openDialog: () => window.print() });
    setPrinting(false);
    try {
      await store.logPrint({ orderId: order.id, kind: effective, status: outcome.ok ? (outcome.confirmed ? "ok" : "dialog") : "failed", via: outcome.via, error: outcome.ok ? undefined : outcome.error });
    } catch {
      /* the print log is a convenience; the receipt result below is what matters */
    }
    if (outcome.ok) {
      if (outcome.warning) toast.warning(outcome.warning, { duration: 10000 });
      else if (outcome.confirmed) toast.success("Receipt sent to the printer.");
      else toast.message("Print dialog opened. The till cannot confirm the printer took the page.");
    } else {
      toast.error(outcome.error, { duration: 15000, action: { label: "Try again", onClick: () => void printNow(order, kind) } });
    }
  }
  const today = summarize(state, { from: localDate(), to: localDate() });
  function go(next: Page) {
    const ownerOnly: Page[] = ["menu", "inventory", "parties", "expenses", "reports", "settings"];
    if (!owner && ownerOnly.includes(next)) {
      toast.error("Only the owner can open that.");
      return;
    }
    setPage(next);
    setNavOpen(false);
  }
  const title = NAV.flatMap((group) => group.items).find((item) => item.id === page)?.label ?? "Till";
  return (
    <div className="app-shell min-h-screen bg-bg text-fg md:grid md:grid-cols-[16rem_minmax(0,1fr)]">
      <aside className={`${navOpen ? "fixed inset-0 z-30 flex" : "hidden"} flex-col bg-surface md:static md:flex`}>
        <div className="flex items-center gap-3 border-b border-border/80 p-4">
          <BeerflowIcon className="size-11 shrink-0" />
          <div className="min-w-0">
            <p className="truncate font-display text-lg leading-none tracking-tight">{state.settings.shopName || "BeerFlow POS"}</p>
            <p className="mt-0.5 truncate text-xs text-muted">{state.settings.branch || "BeerFlow Technologies"}</p>
          </div>
          <button className="ml-auto grid size-10 place-items-center rounded-xl hover:bg-surface-2 md:hidden" aria-label="Close menu" onClick={() => setNavOpen(false)}><X className="size-5" /></button>
        </div>
        <nav className="flex-1 overflow-auto p-3">
          {NAV.filter((group) => owner || !group.owner).map((group) => (
            <div key={group.group} className="mb-5">
              <p className="px-2 text-[0.65rem] font-semibold uppercase tracking-[0.14em] text-muted">{group.group}</p>
              <div className="mt-1.5 grid gap-1">
              {group.items.filter((item) => owner || !["parties", "expenses", "reports"].includes(item.id)).map((item) => {
                const Icon = item.icon;
                const active = page === item.id;
                return (
                  <button key={item.id} className={`nav-item ${active ? "is-active" : ""}`} onClick={() => go(item.id)}>
                    <Icon className="size-4 shrink-0 opacity-90" /> {item.label}
                  </button>
                );
              })}
              </div>
            </div>
          ))}
        </nav>
        <div className="border-t border-border/80 p-4">
          <p className="text-sm font-semibold">Today {formatPkr(today.salesPaisa)}</p>
          <p className="text-xs text-muted">{session.displayName} · {session.role}</p>
          <button className="nav-item mt-2" onClick={() => pos.logout()}><LogOut className="size-4" /> Sign out</button>
          <div className="mt-4 opacity-90"><BeerflowMark /></div>
        </div>
      </aside>
      <div className="min-w-0">
        <header className="sticky top-0 z-10 flex items-center gap-3 border-b border-border/80 bg-bg/90 px-4 py-3 backdrop-blur-md">
          <button className="grid size-11 place-items-center rounded-xl border border-border/60 bg-surface md:hidden" aria-label="Open menu" onClick={() => setNavOpen(true)}><Menu className="size-5" /></button>
          <h1 className="font-display text-2xl tracking-tight">{title}</h1>
        </header>
        {owner && Date.now() - Math.max(lastBackupAt(), Date.parse(state.meta.createdAt) || 0) > 7 * 24 * 60 * 60 * 1000 ? (
          <button
            type="button"
            className="note-box note-warn mx-4 mt-3 block w-[calc(100%-2rem)] text-left"
            onClick={() => go("settings")}
          >
            ⚠️ No backup in the last 7 days. If this computer fails, sales and stock are lost. Tap here to open Settings → Backup.
          </button>
        ) : null}
        <div className="px-4 py-4 pb-24 md:pb-6">
          {page === "dashboard" ? <DashboardScreen onOpen={go} /> : null}
          {page === "pos" ? <PosScreen onDone={(orderId, change) => {
            const order = usePos.getState().state?.orders.find((item) => item.id === orderId);
            if (order) {
              setDone({ order, change });
              // Automatic printing runs after the sale is already saved; failure only shows a retry.
              const setup = resolveBranding(usePos.getState().state!.settings).printer;
              if (setup.autoPrint && setup.transport !== "browser") void printNow(order, "auto");
            }
          }} /> : null}
          {page === "orders" ? <OrdersScreen onPrint={setPrintOrder} /> : null}
          {page === "menu" && owner ? <MenuScreen /> : null}
          {page === "inventory" && owner ? <InventoryScreen /> : null}
          {page === "parties" && owner ? <PartiesScreen /> : null}
          {page === "customers" ? <CustomersScreen /> : null}
          {page === "expenses" && owner ? <ExpensesScreen /> : null}
          {page === "reports" && owner ? <ReportsScreen /> : null}
          {page === "settings" && owner ? <SettingsScreen /> : null}
        </div>
      </div>
      {done ? (
        <div className="fixed inset-0 z-40 grid place-items-center bg-bg/80 p-4">
          <div className="w-full max-w-md rounded-2xl border border-border bg-surface p-5">
            <h2 className="font-display text-3xl">Sale saved</h2>
            <p className="mt-2">{done.order.number} · {formatPkr(done.order.totalPaisa)}</p>
            {done.change > 0 ? <p className="text-accent">Change {formatPkr(done.change)}</p> : null}
            <div className="mt-4 flex gap-2">
              <Button
                disabled={printing}
                onClick={() => {
                  if (printSetup.transport === "browser") { setPrintOrder(done.order); setDone(null); }
                  else void printNow(done.order, "manual");
                }}
              >
                {printedCopies(state, done.order.id) > 0 ? "Print another copy" : "Print bill"}
              </Button>
              {printSetup.transport !== "browser" ? <Button variant="outline" onClick={() => { setPrintOrder(done.order); setDone(null); }}>Preview</Button> : null}
              <Button variant="outline" onClick={() => setDone(null)}>New sale</Button>
            </div>
          </div>
        </div>
      ) : null}
      {printOrder ? (
        <div className="receipt-overlay fixed inset-0 z-40 overflow-auto bg-bg/80 p-4">
          {/* Roll width comes from the printer driver; zero page margin lets the receipt use the full printable width. */}
          <style>{layout === "a4" ? "@page { size: A4; margin: 10mm; }" : "@page { margin: 0; }"}</style>
          <div className="receipt-card mx-auto max-w-3xl rounded-2xl border border-border bg-surface p-4">
            <div className="receipt-toolbar mb-3 flex flex-wrap gap-2">
              {(["58", "80", "a4"] as const).map((item) => (
                <button key={item} className={`min-h-11 rounded-full px-4 text-sm font-semibold ${layout === item ? "bg-accent text-accent-fg" : "bg-surface-2"}`} onClick={() => setLayout(item)}>{item === "a4" ? "A4" : `${item} mm`}</button>
              ))}
              <Button disabled={printing} onClick={() => void printNow(printOrder, "manual")}>
                {printedCopies(state, printOrder.id) > 0 ? "Reprint (marked duplicate)" : "Print"}
              </Button>
              {printSetup.transport !== "browser" ? <span className="self-center text-xs text-muted">Prints on the {state.settings.receiptWidth} mm paper chosen in Settings.</span> : null}
              <Button variant="ghost" onClick={() => setPrintOrder(null)}>Close</Button>
            </div>
            <div className="print-area overflow-auto rounded-xl">
              <ReceiptView order={printOrder} settings={state.settings} logoUrl={state.settings.logoImageId ? pos.imageUrls[state.settings.logoImageId] : null} layout={layout} copyNo={printedCopies(state, printOrder.id) + 1} />
            </div>
          </div>
        </div>
      ) : null}
      <Toaster theme="dark" />
    </div>
  );
}
