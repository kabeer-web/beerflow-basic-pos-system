import { businessDate } from "./money.ts";
import { create } from "zustand";
import { deleteImage, exportBackup, importBackup, initDatabase, loadImages, requestPersistentStorage, saveImage, updateState, wipeDatabase, type InstallSetup } from "./db.ts";
import { uninstallEverything, useLifecycle } from "./lifecycle.ts";
import {
  archiveParty,
  cancelOrder,
  checkout,
  closeDay,
  collectOrderPayment,
  loadOpenOrderToCart,
  parkOrder,
  patchCart,
  postLedger,
  postStock,
  recordPrint,
  adjustStockTo,
  linkDrinkStock,
  removeDeal,
  removeIngredient,
  removeProduct,
  reopenDay,
  restoreParty,
  saveCategory,
  saveCustomer,
  saveDeal,
  saveExpense,
  saveIngredient,
  saveParty,
  saveProduct,
  saveRecipe,
  updateSettings,
  voidExpense,
  voidOrderLines,
} from "./logic.ts";
import { hashPassword, needsRehash, verifyPassword } from "./password.ts";
import { clearFailures, recordFailure, secondsLocked, type ThrottleStorage } from "./throttle.ts";
import type { AppState, Cart, CategoryKind, Customer, Deal, Expense, Ingredient, PayMethod, Product, Recipe, Result, Role, Session, Settings } from "./types.ts";
import { uid } from "./money.ts";

const SESSION_KEY = "bf-session";
const LAST_BACKUP_KEY = "bf-last-backup-at";
const AUTO_BACKUP_EVERY_MS = 6 * 60 * 60 * 1000;
/** Same-browser multi-tab guard — one writer tab at a time (IndexedDB is per-origin, not multi-device). */
const TAB_LOCK_KEY = "bf-pos-tab-lock";
const TAB_ID = typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `tab-${Date.now()}`;
let tabChannel: BroadcastChannel | null = null;
function claimTabLock(): void {
  try {
    const prev = localStorage.getItem(TAB_LOCK_KEY);
    localStorage.setItem(TAB_LOCK_KEY, TAB_ID);
    if (typeof BroadcastChannel !== "undefined") {
      tabChannel = new BroadcastChannel("beerflow-pos-tab");
      tabChannel.onmessage = (ev) => {
        if (ev.data?.type === "claim" && ev.data?.id !== TAB_ID) {
          console.warn("[BeerFlow POS] Another tab is using this till. Use one tab only to avoid split data.");
        }
      };
      tabChannel.postMessage({ type: "claim", id: TAB_ID });
    }
    if (prev && prev !== TAB_ID) {
      console.warn("[BeerFlow POS] Another tab was active. Prefer a single open till tab.");
    }
  } catch {
    /* storage blocked */
  }
}


const memoryThrottle = new Map<string, string>();
const fallbackStorage: ThrottleStorage = {
  getItem: (key) => memoryThrottle.get(key) ?? null,
  setItem: (key, value) => void memoryThrottle.set(key, value),
  removeItem: (key) => void memoryThrottle.delete(key),
};

function throttleStorage(): ThrottleStorage {
  try {
    return typeof sessionStorage !== "undefined" ? sessionStorage : fallbackStorage;
  } catch {
    return fallbackStorage;
  }
}

function assertNotLocked(key: string) {
  const wait = secondsLocked(throttleStorage(), key);
  if (wait > 0) throw new Error(`Too many wrong tries. Wait ${wait} seconds and try again.`);
}

/**
 * A cashier can borrow owner powers for ONE action by typing an owner's password
 * (manager override). Returns who acted and who approved, for the audit trail.
 */
async function resolveApproval(
  state: AppState | null,
  session: Session,
  approvalPassword?: string,
): Promise<{ role: Role; approvedBy: string | null }> {
  if (session.role === "owner") return { role: "owner", approvedBy: null };
  const typed = approvalPassword?.trim();
  if (!typed) return { role: session.role, approvedBy: null };
  assertNotLocked("approval");
  for (const member of state?.staff.filter((item) => item.role === "owner" && item.active) ?? []) {
    if (await verifyPassword(typed, member.passwordHash)) {
      clearFailures(throttleStorage(), "approval");
      return { role: "owner", approvedBy: member.displayName };
    }
  }
  recordFailure(throttleStorage(), "approval");
  throw new Error("That owner password is wrong.");
}

const KEY_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"; // no 0/O/1/I/L lookalikes

function makeRecoveryKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  const chars = [...bytes].map((byte) => KEY_ALPHABET[byte % KEY_ALPHABET.length]);
  return [0, 5, 10, 15].map((start) => chars.slice(start, start + 5).join("")).join("-");
}

function normalizeRecoveryKey(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

type DesktopBackupApi = {
  isDesktop: boolean;
  saveBackup?: (json: string, fileName: string) => Promise<{ ok: boolean; path?: string; error?: string }>;
};

function desktopBackupApi(): DesktopBackupApi | null {
  if (typeof window === "undefined") return null;
  const api = (window as unknown as { beerflowDesktop?: DesktopBackupApi }).beerflowDesktop;
  return api?.isDesktop && typeof api.saveBackup === "function" ? api : null;
}

function shopSlug(name: string | undefined): string {
  return (name || "beerflow-pos").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "beerflow-pos";
}

export function lastBackupAt(): number {
  try {
    return Number(localStorage.getItem(LAST_BACKUP_KEY)) || 0;
  } catch {
    return 0;
  }
}

function markBackup() {
  try {
    localStorage.setItem(LAST_BACKUP_KEY, String(Date.now()));
  } catch {
    /* storage blocked */
  }
}

let autoBackupTimer: ReturnType<typeof setInterval> | null = null;

interface PosStore {
  ready: boolean;
  error: string;
  state: AppState | null;
  session: Session | null;
  imageUrls: Record<string, string>;
  boot: () => Promise<void>;
  /** `userKey` is a staff id or username. Each person signs in as themselves. */
  login: (userKey: string, password: string) => Promise<void>;
  logout: () => void;
  refreshImages: () => Promise<void>;
  uploadImage: (file: File) => Promise<string>;
  removeImage: (id: string) => Promise<void>;
  setCart: (cart: Cart) => Promise<void>;
  checkout: (tenders: { method: PayMethod; tenderedPaisa: number }[], approvalPassword?: string) => Promise<{ orderId: string; changePaisa: number; duplicate: boolean }>;
  collect: (orderId: string, method: PayMethod, amountPaisa: number) => Promise<void>;
  cancel: (orderId: string, reason: string, approvalPassword?: string) => Promise<void>;
  parkOrder: (existingOrderId?: string | null) => Promise<string>;
  loadOpenOrder: (orderId: string) => Promise<void>;
  voidLines: (
    orderId: string,
    lines: { lineId: string; qty: number }[],
    method: PayMethod,
    reason: string,
    approvalPassword?: string,
  ) => Promise<number>;
  saveProduct: (product: Product) => Promise<string>;
  removeProduct: (id: string) => Promise<boolean>;
  saveCategory: (input: { id?: string; name: string; kind: CategoryKind; sort?: number; active?: boolean }) => Promise<string>;
  saveDeal: (deal: Deal) => Promise<string>;
  removeDeal: (id: string) => Promise<boolean>;
  saveCustomer: (customer: Customer) => Promise<void>;
  saveParty: (input: Parameters<typeof saveParty>[1]) => Promise<void>;
  archiveParty: (partyId: string, force?: boolean) => Promise<void>;
  restoreParty: (partyId: string) => Promise<void>;
  postLedger: (input: Parameters<typeof postLedger>[1]) => Promise<void>;
  saveIngredient: (ingredient: Ingredient) => Promise<void>;
  removeIngredient: (id: string) => Promise<boolean>;
  postStock: (input: Parameters<typeof postStock>[1]) => Promise<void>;
  adjustStockTo: (input: Parameters<typeof adjustStockTo>[1]) => Promise<void>;
  linkDrinkStock: (productId: string) => Promise<void>;
  logPrint: (input: Parameters<typeof recordPrint>[1]) => Promise<void>;
  saveRecipe: (recipe: Recipe) => Promise<void>;
  saveExpense: (expense: Expense) => Promise<void>;
  voidExpense: (id: string, reason: string) => Promise<void>;
  saveSettings: (settings: Settings) => Promise<void>;
  closeDay: (input: { date: string; actualCashPaisa: number; notes: string }) => Promise<string>;
  reopenDay: (closedDayId: string, reason: string) => Promise<void>;
  addStaff: (input: { username: string; displayName: string; role: Role; password: string }) => Promise<void>;
  setStaffActive: (id: string, active: boolean) => Promise<void>;
  changePassword: (userId: string, nextPassword: string, oldPassword?: string) => Promise<void>;
  backup: () => Promise<void>;
  restore: (raw: unknown) => Promise<void>;
  resetAll: () => Promise<void>;
  install: (setup: InstallSetup) => Promise<void>;
  uninstall: () => Promise<void>;
  /** Owner only. Returns the key ONCE; only a hash is stored. */
  createRecoveryKey: () => Promise<string>;
  /** Works while signed out: reset a login using the recovery key. */
  resetWithRecovery: (recoveryKey: string, userId: string, newPassword: string) => Promise<void>;
  /** Desktop app only: write a dated backup copy to disk if one is due. */
  autoBackup: (force?: boolean) => Promise<void>;
}

function remember(session: Session | null) {
  if (session) sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
  else sessionStorage.removeItem(SESSION_KEY);
}

function readSession(): Session | null {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    return raw ? (JSON.parse(raw) as Session) : null;
  } catch {
    return null;
  }
}

let seenRevision = 0;

function publish(state: AppState, revision: number, set: (partial: Partial<PosStore>) => void) {
  if (revision < seenRevision) return;
  seenRevision = revision;
  set({ state });
}

async function apply<T>(
  maker: (state: AppState) => Result<T> | Promise<Result<T>>,
  set: (partial: Partial<PosStore>) => void,
): Promise<T> {
  const packed = await updateState(async (current) => {
    const result = await maker(current);
    if (!result.ok) throw new Error(result.error);
    return { state: result.state, value: result.value };
  });
  publish(packed.state, packed.revision, set);
  return packed.value;
}

function owner(session: Session | null) {
  if (!session || session.role !== "owner") throw new Error("Only the owner can do that.");
  return session;
}

function actor(session: Session | null): Session {
  if (!session) throw new Error("Sign in first.");
  return session;
}

let cartTimer: ReturnType<typeof setTimeout> | null = null;
let pendingCart: import("./types.ts").Cart | null = null;
let cartFlush: Promise<void> = Promise.resolve();

async function flushPendingCart(set: (partial: Partial<PosStore>) => void): Promise<void> {
  if (cartTimer) {
    clearTimeout(cartTimer);
    cartTimer = null;
  }
  if (!pendingCart) return;
  const cart = pendingCart;
  pendingCart = null;
  cartFlush = (async () => {
    const packed = await updateState(async (current) => {
      const result = patchCart(current, cart);
      if (!result.ok) throw new Error(result.error);
      return { state: result.state, value: result.value };
    });
    // Don't overwrite newer keystrokes that happened while IDB was writing.
    if (pendingCart) return;
    const live = usePos.getState().state;
    if (live && live.cart !== cart && JSON.stringify(live.cart) !== JSON.stringify(cart)) {
      // Keep live optimistic cart, but persist completed write's non-cart fields if any.
      publish({ ...packed.state, cart: live.cart }, packed.revision, set);
      return;
    }
    publish(packed.state, packed.revision, set);
  })();
  await cartFlush;
}

export const usePos = create<PosStore>((set, get) => ({
  ready: false,
  error: "",
  state: null,
  session: null,
  imageUrls: {},
  boot: async () => {
    try {
      const state = await initDatabase();
      const saved = readSession();
      const user = saved ? state.staff.find((member) => member.id === saved.userId && member.active) : undefined;
      set({
        ready: true,
        state,
        error: "",
        session: user ? { userId: user.id, username: user.username, displayName: user.displayName, role: user.role } : null,
      });
      await get().refreshImages();
      void requestPersistentStorage();
      if (!autoBackupTimer && desktopBackupApi()) {
        void get().autoBackup();
        autoBackupTimer = setInterval(() => void get().autoBackup(), 30 * 60 * 1000);
      }
    } catch (error) {
      set({ ready: true, error: error instanceof Error ? error.message : "The till could not start." });
    }
  },
  refreshImages: async () => {
    const images = await loadImages();
    const next: Record<string, string> = {};
    for (const image of images) next[image.id] = URL.createObjectURL(image.blob);
    const previous = get().imageUrls;
    for (const url of Object.values(previous)) URL.revokeObjectURL(url);
    set({ imageUrls: next });
  },
  login: async (userKey, password) => {
    const state = get().state;
    if (!state) throw new Error("The till is not ready yet.");
    const lockKey = `login:${userKey}`;
    assertNotLocked(lockKey);
    const wanted = userKey.trim().toLowerCase();
    const user = state.staff.find((member) => member.active && (member.id === userKey || member.username.toLowerCase() === wanted));
    // Each person signs in as themselves: we only ever check THAT login's password.
    if (!user || !(await verifyPassword(password, user.passwordHash))) {
      recordFailure(throttleStorage(), lockKey);
      throw new Error("Wrong password for that account.");
    }
    clearFailures(throttleStorage(), lockKey);
    const session = { userId: user.id, username: user.username, displayName: user.displayName, role: user.role };
    remember(session);
    set({ session });
    // Quietly upgrade an old, weaker password hash now that we know the password.
    if (needsRehash(user.passwordHash)) {
      try {
        const upgraded = await hashPassword(password);
        await apply((current) => {
          const next = structuredClone(current);
          const found = next.staff.find((member) => member.id === user.id);
          if (!found) return { ok: false, error: "Login not found." };
          found.passwordHash = upgraded;
          return { ok: true, state: next, value: true };
        }, set);
      } catch {
        /* sign-in already worked; the upgrade will be retried next time */
      }
    }
  },
  logout: () => {
    if (cartTimer) {
      clearTimeout(cartTimer);
      cartTimer = null;
    }
    pendingCart = null;
    remember(null);
    set({ session: null });
  },
  removeImage: async (id) => {
    owner(get().session);
    await deleteImage(id);
    const urls = { ...get().imageUrls };
    if (urls[id]) URL.revokeObjectURL(urls[id]);
    delete urls[id];
    set({ imageUrls: urls });
  },
  uploadImage: async (file) => {
    owner(get().session);
    const allowed = ["image/jpeg", "image/png", "image/webp"];
    if (!allowed.includes(file.type)) throw new Error("Use a JPG, PNG, or WebP image.");
    if (file.size > 1_500_000) throw new Error("Image must be under 1.5 MB.");
    const id = uid();
    await saveImage(id, file.type, file);
    const url = URL.createObjectURL(file);
    set({ imageUrls: { ...get().imageUrls, [id]: url } });
    return id;
  },
  setCart: async (cart) => {
    actor(get().session);
    const state = get().state;
    if (!state) throw new Error("The till is not ready yet.");
    // Instant UI update — no IndexedDB on every keystroke (was causing freezes).
    set({ state: { ...state, cart } });
    pendingCart = cart;
    if (cartTimer) clearTimeout(cartTimer);
    cartTimer = setTimeout(() => {
      void flushPendingCart(set).catch(() => undefined);
    }, 280);
  },
  checkout: async (tenders, approvalPassword) => {
    const session = actor(get().session);
    const approval = await resolveApproval(get().state, session, approvalPassword);
    await flushPendingCart(set);
    return apply(
      (current) =>
        checkout(current, {
          actorId: session.userId,
          actorName: session.displayName,
          actorRole: approval.role,
          approvedBy: approval.approvedBy ?? undefined,
          tenders,
        }),
      set,
    );
  },
  collect: async (orderId, method, amount) => {
    const session = actor(get().session);
    await apply((current) => collectOrderPayment(current, orderId, method, amount, session.displayName), set);
  },
  cancel: async (orderId, reason, approvalPassword) => {
    const session = actor(get().session);
    const approval = await resolveApproval(get().state, session, approvalPassword);
    const who = approval.approvedBy ? `${session.displayName} (approved by ${approval.approvedBy})` : session.displayName;
    await apply((current) => cancelOrder(current, orderId, reason, who, approval.role), set);
  },
  parkOrder: async (existingOrderId) => {
    const session = actor(get().session);
    await flushPendingCart(set);
    return apply(
      (current) =>
        parkOrder(current, {
          actorId: session.userId,
          actorName: session.displayName,
          existingOrderId: existingOrderId ?? null,
        }),
      set,
    );
  },
  loadOpenOrder: async (orderId) => {
    actor(get().session);
    await flushPendingCart(set);
    await apply((current) => loadOpenOrderToCart(current, orderId), set);
  },
  voidLines: async (orderId, lines, method, reason, approvalPassword) => {
    const session = actor(get().session);
    const approval = await resolveApproval(get().state, session, approvalPassword);
    const who = approval.approvedBy ? `${session.displayName} (approved by ${approval.approvedBy})` : session.displayName;
    const value = await apply(
      (current) =>
        voidOrderLines(current, {
          orderId,
          lines,
          method,
          reason,
          actor: who,
          actorRole: approval.role,
        }),
      set,
    );
    return value.refundPaisa;
  },
  saveProduct: async (product) => {
    const session = owner(get().session);
    return apply((current) => saveProduct(current, product, session.displayName), set);
  },
  removeProduct: async (id) => {
    const session = owner(get().session);
    const value = await apply((current) => removeProduct(current, id, session.displayName), set);
    return value.archived;
  },
  saveCategory: async (input) => {
    const session = owner(get().session);
    return apply((current) => saveCategory(current, input, session.displayName), set);
  },
  saveDeal: async (deal) => {
    const session = owner(get().session);
    return apply((current) => saveDeal(current, deal, session.displayName), set);
  },
  removeDeal: async (id) => {
    const session = owner(get().session);
    const value = await apply((current) => removeDeal(current, id, session.displayName), set);
    return value.archived;
  },
  saveCustomer: async (customer) => {
    const session = actor(get().session);
    await apply((current) => saveCustomer(current, customer, session.displayName), set);
  },
  saveParty: async (input) => {
    const session = owner(get().session);
    await apply((current) => saveParty(current, input, session.displayName), set);
  },
  archiveParty: async (partyId, force = false) => {
    const session = owner(get().session);
    await apply((current) => archiveParty(current, partyId, session.displayName, force), set);
  },
  restoreParty: async (partyId) => {
    const session = owner(get().session);
    await apply((current) => restoreParty(current, partyId, session.displayName), set);
  },
  postLedger: async (input) => {
    const session = owner(get().session);
    await apply((current) => postLedger(current, input, session.displayName), set);
  },
  removeIngredient: async (id) => {
    const session = owner(get().session);
    const value = await apply((current) => removeIngredient(current, id, session.displayName), set);
    return value.archived;
  },
  saveIngredient: async (ingredient) => {
    const session = owner(get().session);
    await apply((current) => saveIngredient(current, ingredient, session.displayName), set);
  },
  postStock: async (input) => {
    const session = owner(get().session);
    await apply((current) => postStock(current, input, session.displayName), set);
  },
  adjustStockTo: async (input) => {
    const session = owner(get().session);
    await apply((current) => adjustStockTo(current, input, session.displayName), set);
  },
  logPrint: async (input) => {
    const session = actor(get().session);
    await apply((current) => recordPrint(current, input, { name: session.displayName, role: session.role }), set);
  },
  linkDrinkStock: async (productId) => {
    const session = owner(get().session);
    await apply((current) => linkDrinkStock(current, productId, session.displayName), set);
  },
  saveRecipe: async (recipe) => {
    const session = owner(get().session);
    await apply((current) => saveRecipe(current, recipe, session.displayName), set);
  },
  saveExpense: async (expense) => {
    const session = owner(get().session);
    await apply((current) => saveExpense(current, expense, session.displayName), set);
  },
  voidExpense: async (id, reason) => {
    const session = owner(get().session);
    await apply((current) => voidExpense(current, id, reason, session.displayName), set);
  },
  saveSettings: async (settings) => {
    const session = owner(get().session);
    await apply((current) => updateSettings(current, settings, session.displayName), set);
  },
  closeDay: async (input) => {
    const session = owner(get().session);
    let id = "";
    await apply((current) => {
      const result = closeDay(current, {
        ...input,
        actorId: session.userId,
        actorName: session.displayName,
      });
      if (result.ok) id = result.value;
      return result;
    }, set);
    return id;
  },
  reopenDay: async (closedDayId, reason) => {
    const session = owner(get().session);
    await apply(
      (current) => reopenDay(current, closedDayId, reason, session.userId, session.displayName),
      set,
    );
  },
  addStaff: async (input) => {
    const session = owner(get().session);
    if (input.password.length < 4) throw new Error("Use at least 4 characters.");
    if (!/^[a-z0-9._-]{3,20}$/i.test(input.username)) throw new Error("Username should be 3–20 letters or numbers.");
    const passwordHash = await hashPassword(input.password);
    await apply((current) => {
      const next = structuredClone(current);
      if (next.staff.some((member) => member.username.toLowerCase() === input.username.toLowerCase())) {
        return { ok: false, error: "That username is taken." };
      }
      next.staff.push({
        id: uid(),
        username: input.username.trim(),
        displayName: input.displayName.trim() || input.username.trim(),
        role: input.role,
        passwordHash,
        active: true,
        createdAt: new Date().toISOString(),
      });
      next.audit.unshift({ id: uid(), at: new Date().toISOString(), actor: session.displayName, action: "staff", detail: input.username });
      return { ok: true, state: next, value: true };
    }, set);
  },
  setStaffActive: async (id, active) => {
    const session = owner(get().session);
    await apply((current) => {
      const next = structuredClone(current);
      const user = next.staff.find((member) => member.id === id);
      if (!user) return { ok: false, error: "Login not found." };
      const owners = next.staff.filter((member) => member.role === "owner" && member.active && member.id !== id);
      if (user.role === "owner" && !active && owners.length === 0) return { ok: false, error: "Keep at least one active owner." };
      user.active = active;
      next.audit.unshift({ id: uid(), at: new Date().toISOString(), actor: session.displayName, action: "staff", detail: user.username });
      return { ok: true, state: next, value: true };
    }, set);
  },
  changePassword: async (userId, nextPassword, oldPassword) => {
    const session = actor(get().session);
    if (nextPassword.length < 4) throw new Error("Use at least 4 characters.");
    const known = get().state?.staff.find((member) => member.id === userId);
    if (!known) throw new Error("Login not found.");
    const self = session.userId === userId;
    if (!self && session.role !== "owner") throw new Error("Only the owner can reset another login.");
    if (self && !(await verifyPassword(oldPassword ?? "", known.passwordHash))) throw new Error("Current password is wrong.");
    const passwordHash = await hashPassword(nextPassword);
    await apply((current) => {
      const next = structuredClone(current);
      const user = next.staff.find((member) => member.id === userId);
      if (!user) return { ok: false, error: "Login not found." };
      user.passwordHash = passwordHash;
      next.audit.unshift({ id: uid(), at: new Date().toISOString(), actor: session.displayName, action: "password", detail: user.username });
      return { ok: true, state: next, value: true };
    }, set);
  },
  backup: async () => {
    owner(get().session);
    const file = await exportBackup();
    const blob = new Blob([JSON.stringify(file)], { type: "application/json" });
    const anchor = document.createElement("a");
    anchor.href = URL.createObjectURL(blob);
    const shop = (get().state?.settings.shopName || "beerflow-pos")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 40);
    const day = businessDate();
    anchor.download = `${shop}-backup-${day}.json`;
    anchor.click();
    URL.revokeObjectURL(anchor.href);
    markBackup();
  },
  restore: async (raw) => {
    owner(get().session);
    const state = await importBackup(raw);
    set({ state });
    await get().refreshImages();
  },
  install: async (setup) => {
    const state = await initDatabase(setup);
    remember(null);
    set({ ready: true, state, error: "", session: null });
    await get().refreshImages();
  },
  uninstall: async () => {
    owner(get().session);
    await uninstallEverything();
    for (const url of Object.values(get().imageUrls)) URL.revokeObjectURL(url);
    set({ ready: false, state: null, session: null, imageUrls: {}, error: "" });
  },
  resetAll: async () => {
    owner(get().session);
    await wipeDatabase();
    try {
      localStorage.removeItem("beerflow-pos-install");
    } catch {
      /* ignore */
    }
    remember(null);
    for (const url of Object.values(get().imageUrls)) URL.revokeObjectURL(url);
    set({ ready: false, state: null, session: null, imageUrls: {}, error: "" });
    // Back to the setup wizard so the owner chooses fresh passwords (no default logins).
    useLifecycle.getState().setView("install");
  },
  createRecoveryKey: async () => {
    const session = owner(get().session);
    const key = makeRecoveryKey();
    const hash = await hashPassword(normalizeRecoveryKey(key));
    await apply((current) => {
      const next = structuredClone(current);
      next.meta.recoveryHash = hash;
      next.meta.recoveryAt = new Date().toISOString();
      next.audit.unshift({ id: uid(), at: new Date().toISOString(), actor: session.displayName, action: "recovery-key", detail: "Recovery key created" });
      return { ok: true, state: next, value: true };
    }, set);
    return key;
  },
  resetWithRecovery: async (recoveryKey, userId, newPassword) => {
    const state = get().state;
    if (!state) throw new Error("The till is not ready yet.");
    if (!state.meta.recoveryHash) throw new Error("No recovery key was created on this till. Contact BeerFlow support.");
    if (newPassword.length < 4) throw new Error("Use at least 4 characters.");
    assertNotLocked("recovery");
    if (!(await verifyPassword(normalizeRecoveryKey(recoveryKey), state.meta.recoveryHash))) {
      recordFailure(throttleStorage(), "recovery");
      throw new Error("That recovery key is wrong.");
    }
    clearFailures(throttleStorage(), "recovery");
    const passwordHash = await hashPassword(newPassword);
    await apply((current) => {
      const next = structuredClone(current);
      const user = next.staff.find((member) => member.id === userId);
      if (!user) return { ok: false, error: "Login not found." };
      user.passwordHash = passwordHash;
      user.active = true;
      next.audit.unshift({ id: uid(), at: new Date().toISOString(), actor: "Recovery key", action: "password", detail: `${user.username} reset with recovery key` });
      return { ok: true, state: next, value: true };
    }, set);
  },
  autoBackup: async (force = false) => {
    const api = desktopBackupApi();
    if (!api?.saveBackup || !get().state) return;
    if (!force && Date.now() - lastBackupAt() < AUTO_BACKUP_EVERY_MS) return;
    try {
      const file = await exportBackup();
      const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 16);
      const result = await api.saveBackup(JSON.stringify(file), `${shopSlug(get().state?.settings.shopName)}-auto-${stamp}.json`);
      if (result.ok) markBackup();
    } catch {
      /* A failed auto-backup must never interrupt selling; it is retried on the next tick. */
    }
  },
}));

export async function runMutation(work: () => Promise<void>, setError?: (message: string) => void) {
  try {
    await work();
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Something went wrong.";
    setError?.(message);
    return false;
  }
}
