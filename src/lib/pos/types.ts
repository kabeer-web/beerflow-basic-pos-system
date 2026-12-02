export type Role = "owner" | "cashier";
export type PayMethod = "cash" | "card" | "wallet";
export type Channel = "dine-in" | "takeaway" | "delivery";
export type ProductType = "pizza" | "drink" | "side" | "extra" | "other" | "generic";
export type CategoryKind = "deals" | "pizza" | "drinks" | "sides" | "extras" | "other" | "food" | "beverages" | "desserts" | "bakery";

export interface StaffUser {
  id: string;
  username: string;
  displayName: string;
  role: Role;
  passwordHash: string;
  active: boolean;
  createdAt: string;
}

export interface PayMethodSetting {
  id: PayMethod;
  label: string;
  enabled: boolean;
}

/** Business details printed on receipts. All optional text, never hardcoded to one restaurant. */
export interface RestaurantProfile {
  whatsapp: string;
  email: string;
  facebook: string;
  instagram: string;
  tiktok: string;
  otherSocial: string;
  ntn: string;
  strn: string;
  /** Any other tax registration text (e.g. PRA / SRB / FBR POS id). */
  taxRegistration: string;
  receiptHeading: string;
  thankYou: string;
  extraInfo: string;
}

export interface ReceiptSections {
  logo: boolean;
  name: boolean;
  branch: boolean;
  heading: boolean;
  address: boolean;
  phones: boolean;
  whatsapp: boolean;
  email: boolean;
  website: boolean;
  social: boolean;
  taxIds: boolean;
  extraInfo: boolean;
  cashier: boolean;
  customer: boolean;
  table: boolean;
  orderType: boolean;
  unitPrice: boolean;
  tax: boolean;
  footerContact: boolean;
  thankYou: boolean;
  footer: boolean;
}

export interface ReceiptLayout {
  sections: ReceiptSections;
  /** Printed logo height in millimetres (keeps receipts short). */
  logoHeightMm: number;
}

/** browser = system print dialog (NOT direct thermal); driver = silent print through an installed printer; network = raw ESC/POS to a LAN printer. */
export type PrintTransport = "browser" | "driver" | "network";

export interface PrinterSettings {
  transport: PrintTransport;
  printerName: string;
  networkHost: string;
  networkPort: number;
  autoPrint: boolean;
  copies: number;
  cutPaper: boolean;
  openDrawer: boolean;
  /** Characters per line for ESC/POS printers whose font is narrower/wider than 32 (58 mm) / 48 (80 mm). 0 = automatic. */
  columns: number;
  /** Cashiers may reprint old receipts (every reprint is logged and marked DUPLICATE). */
  cashierCanReprint: boolean;
}

export interface Settings {
  shopName: string;
  branch: string;
  tagline: string;
  address: string;
  phones: string[];
  hours: string;
  website: string;
  currency: "PKR";
  dateFormat: "dmy" | "mdy";
  receiptWidth: "58" | "80";
  receiptFooter: string;
  logoImageId: string | null;
  /** Optional: older installs have none; use resolveBranding() to read with defaults. */
  profile?: Partial<RestaurantProfile>;
  receiptLayout?: { sections?: Partial<ReceiptSections>; logoHeightMm?: number };
  printer?: Partial<PrinterSettings>;
  taxEnabled: boolean;
  taxBps: number;
  blockNegativeStock: boolean;
  /** Cashiers may cancel a bill only when this is on (otherwise the owner must approve). */
  cashierCanCancel: boolean;
  /** Largest discount (percent of the subtotal) a cashier can give without the owner approving. */
  cashierMaxDiscountPercent: number;
  /**
   * When true (default for new installs), checkout rejects inventory-tracked
   * products that have no complete recipe / linked stock. Existing tills keep
   * false until the owner enables it after fixing the menu.
   */
  requireCompleteRecipes?: boolean;
  paymentMethods: PayMethodSetting[];
  expenseCategories: string[];
  openingCashPaisa: number;
  openingCashDate: string;
  tagFrequentDays: number;
  tagFrequentMinDays: number;
  tagInactiveDays: number;
  tagVipSpendPaisa: number;
  tagVipVisits: number;
  tagNewDays: number;
}

export interface Category {
  id: string;
  name: string;
  kind: CategoryKind;
  sort: number;
  active: boolean;
}

/** Legacy named price (size / flavour / addon). Kept for backward compatibility. */
export interface NamedPrice {
  id: string;
  name: string;
  pricePaisa: number;
  /** Optional: when this addon is selected, also consume this ingredient */
  ingredientId?: string | null;
  /** Extra quantity of the linked ingredient (in the ingredient's unit) */
  extraQty?: number;
}

/* ------------------------------------------------------------------ */
/*  UNIVERSAL MODIFIER ENGINE                                          */
/* ------------------------------------------------------------------ */

export type ModifierSelectionMode = "single" | "multi";

export interface ModifierOption {
  id: string;
  name: string;
  /** Price adjustment in paisa (can be 0, positive or negative) */
  pricePaisa: number;
  /** Optional linked ingredient consumption when this option is chosen */
  ingredientId?: string | null;
  /** Quantity of the linked ingredient (positive = add, negative = remove) */
  ingredientQty?: number;
  /** Multiplier applied to the base recipe quantity of this ingredient (e.g. 2 = double) */
  qtyMultiplier?: number;
  /** Whether this option is available */
  active: boolean;
  sort: number;
  /** Default selected when the group is first shown */
  isDefault?: boolean;
}

export interface ModifierGroup {
  id: string;
  name: string;
  description: string;
  /** single = radio, multi = checkboxes */
  selectionMode: ModifierSelectionMode;
  required: boolean;
  minSelections: number;
  maxSelections: number;
  options: ModifierOption[];
  active: boolean;
  sort: number;
}

/**
 * Independent sellable variant (size / SKU) of a product.
 * Recipes and prices bind to variant.id — not to the display name — so renaming
 * "Large" cannot orphan or overwrite Small/Medium/XL.
 */
export interface ProductVariant {
  id: string;
  productId: string;
  name: string;
  sku: string;
  pricePaisa: number;
  costPricePaisa: number | null;
  /** recipe = must have recipe; finished = linked/finished stock; none = no inventory */
  trackMode: "recipe" | "finished" | "none";
  linkedStockId?: string | null;
  sort: number;
  active: boolean;
}

export interface Product {
  id: string;
  name: string;
  description: string;
  sku: string;
  categoryId: string;
  type: ProductType;
  imageId: string | null;
  basePricePaisa: number;
  costPricePaisa: number | null;
  /** Legacy size list – still fully supported; mirrored into variants[] on migrate */
  sizes: NamedPrice[];
  /**
   * First-class variants (preferred). When present and non-empty, pricing and
   * recipes prefer variant ids over size names.
   */
  variants?: ProductVariant[];
  /** Legacy flavour list – still fully supported */
  flavours: NamedPrice[];
  halfAndHalf: boolean;
  /** Legacy addon list – still fully supported */
  addons: NamedPrice[];
  /**
   * New universal modifier groups attached to this product.
   * Empty array = product uses only legacy sizes/flavours/addons.
   */
  modifierGroups: ModifierGroup[];
  trackStock: boolean;
  stockQty: number;
  minStock: number;
  active: boolean;
  sort: number;
  /** Free-form preparation notes for kitchen */
  prepNotes?: string;
  /** Whether finished-goods stock is tracked (in addition to recipe ingredients) */
  trackFinishedStock?: boolean;
  /**
   * Default inventory policy when variants do not override:
   * recipe | finished | none. Undefined = legacy auto behaviour.
   */
  trackMode?: "recipe" | "finished" | "none";
  /**
   * Link to a unified stock item (Ingredient / direct-sale variant).
   * When set, a completed sale deducts this exact stock row (e.g. 7UP 1.5L).
   * Size-level links via NamedPrice.ingredientId take priority when a size is chosen.
   */
  linkedStockId?: string | null;
}

export interface DealSlot {
  id: string;
  label: string;
  mode: "pizza" | "fixed" | "choice";
  productId: string | null;
  choiceProductIds: string[];
  sizeName: string | null;
  flavourRequired: boolean;
  qty: number;
}

export interface Deal {
  id: string;
  title: string;
  description: string;
  pricePaisa: number;
  compareAtPaisa: number | null;
  imageId: string | null;
  slots: DealSlot[];
  active: boolean;
  sort: number;
  validFrom: string | null;
  validTo: string | null;
  notes: string;
}

export interface Customer {
  id: string;
  name: string;
  phone: string;
  address: string;
  notes: string;
  manualTags: string[];
  partyId: string | null;
  createdAt: string;
}

export interface Party {
  id: string;
  name: string;
  kind: "sale" | "purchase";
  phone: string;
  address: string;
  notes: string;
  createdAt: string;
  /** false = archived. History and balance are kept; party is hidden from normal lists. */
  active: boolean;
}

export interface LedgerEntry {
  id: string;
  partyId: string;
  at: string;
  type:
    | "opening"
    | "credit_sale"
    | "customer_payment"
    | "purchase"
    | "supplier_payment"
    | "refund"
    | "adjustment";
  direction: "increase" | "decrease";
  amountPaisa: number;
  method: PayMethod | "none";
  description: string;
  orderId: string | null;
  reversalOf: string | null;
  reversed: boolean;
}

export interface LinePick {
  slotId: string;
  label: string;
  productId: string;
  productName: string;
  sizeName: string | null;
  flavour: string | null;
  qty: number;
}

/** Selected modifier options for a cart / order line */
export interface ModifierSelection {
  groupId: string;
  optionIds: string[];
}

export interface LineConfig {
  sizeName?: string;
  /** Preferred stable id of ProductVariant when available */
  variantId?: string;
  flavours?: string[];
  addonIds?: string[];
  picks?: LinePick[];
  /** New universal modifier selections */
  modifierSelections?: ModifierSelection[];
}

export interface CartLine {
  key: string;
  kind: "product" | "deal";
  refId: string;
  qty: number;
  notes: string;
  config: LineConfig;
}

export interface Cart {
  lines: CartLine[];
  channel: Channel;
  tableNo: string;
  customerId: string | null;
  customerName: string;
  phone: string;
  address: string;
  notes: string;
  discountPaisa: number;
  /** Delivery fee in paisa. Only meaningful for delivery channel; still stored for history. */
  deliveryChargePaisa: number;
  partyId: string | null;
  idempotencyKey: string;
}

export interface OrderLine {
  id: string;
  kind: "product" | "deal";
  refId: string;
  name: string;
  qty: number;
  unitPricePaisa: number;
  lineTotalPaisa: number;
  notes: string;
  detail: string;
  config: LineConfig;
  /** Qty already voided/refunded from this line (completed orders). */
  voidedQty?: number;
  /**
   * Stock consumed by THIS line at sale time (signed, stock units, whole line qty).
   * Refunds restore from this snapshot, never from the current recipe.
   */
  consumption?: ConsumptionSnapshot[];
  /** Recipe ids + versions used when the sale was made. */
  recipeRefs?: { recipeId: string; version: number }[];
}

export interface ConsumptionSnapshot {
  ingredientId: string | null;
  productId: string | null;
  /** Negative = stock taken out. */
  qty: number;
  unitCostPaisa: number;
  totalCostPaisa: number;
}

export interface Tender {
  id: string;
  method: PayMethod;
  amountPaisa: number;
  at: string;
  /** Optional note (e.g. partial line void) */
  note?: string;
}

export interface Order {
  id: string;
  number: string;
  createdAt: string;
  /**
   * open = parked table/ticket (no stock deducted, not counted in sales)
   * completed = settled (stock deducted)
   * cancelled = voided (stock restored if it had been completed)
   */
  status: "open" | "completed" | "cancelled";
  channel: Channel;
  tableNo: string;
  customerId: string | null;
  customerName: string;
  phone: string;
  address: string;
  notes: string;
  partyId: string | null;
  onAccountPaisa: number;
  subtotalPaisa: number;
  discountPaisa: number;
  deliveryChargePaisa: number;
  taxPaisa: number;
  totalPaisa: number;
  cogsPaisa: number;
  cogsPartial: boolean;
  items: OrderLine[];
  payments: Tender[];
  refunds: Tender[];
  cashierId: string;
  cashierName: string;
  idempotencyKey: string;
  cancelReason: string;
  cancelledAt: string | null;
  updatedAt?: string | null;
  settledAt?: string | null;
}

export interface Expense {
  id: string;
  at: string;
  category: string;
  amountPaisa: number;
  method: PayMethod | "other";
  description: string;
  partyId: string | null;
  reference: string;
  voided: boolean;
  voidReason: string;
}

/* ------------------------------------------------------------------ */
/*  INGREDIENT & RECIPE ENGINE                                         */
/* ------------------------------------------------------------------ */

export type IngredientCategory =
  | "meat"
  | "chicken"
  | "beef"
  | "mutton"
  | "seafood"
  | "dairy"
  | "cheese"
  | "vegetables"
  | "fruits"
  | "spices"
  | "sauces"
  | "flour"
  | "bakery"
  | "rice"
  | "beverages"
  | "packaging"
  | "cleaning"
  | "prepared"
  | "other";

/**
 * Unified stock item used for both raw ingredients (consumed by recipes)
 * and direct-sale finished goods (e.g. bottled drinks with brand + size variants).
 *
 * Variants: set parentId to the parent item id. Each variant keeps its own
 * independent stockQty, avgCostPaisa, sellingPricePaisa and minQty.
 */
export interface Ingredient {
  id: string;
  name: string;
  /** Stock / recipe unit (g, kg, ml, litre, pcs, dozen, bottle, can, packet, box …) */
  unit: string;
  /** Purchase unit (may differ from stock unit) */
  purchaseUnit?: string;
  /** How many stock-units equal one purchase-unit (e.g. 1000 for kg→g) */
  conversionFactor?: number;
  /**
   * For pack units (packet/box/bag): how many count-base pieces equal one pack.
   * Required before pack↔pcs conversion is allowed. Never assumed.
   */
  packagingFactor?: number | null;
  /**
   * Multi-level packing rules, e.g. 1 carton = 12 bottle and 1 bottle = 1500 ml.
   * Used to convert purchase / recipe units into the stock unit. Validated on save.
   */
  packRules?: { unit: string; contains: number; containsUnit: string }[];
  /** ingredient = raw material; packaging; prepared = made in-house; direct = sold as-is from POS */
  kind: "ingredient" | "packaging" | "prepared" | "direct";
  category?: IngredientCategory | string;
  stockQty: number;
  avgCostPaisa: number;
  minQty: number;
  reorderLevel?: number;
  active: boolean;
  sku?: string;
  notes?: string;
  /** If this is a prepared item, the recipe that produces it */
  productionRecipeId?: string | null;
  /** Parent stock item id when this row is a brand/size variant */
  parentId?: string | null;
  /** Brand name (e.g. 7UP, Pepsi). Free-form. */
  brand?: string;
  /** Size / variant label (e.g. 250ml, 1.5L, Large) */
  sizeLabel?: string;
  /** Optional selling price in paisa (mainly for direct-sale items) */
  sellingPricePaisa?: number | null;
  /** Optional supplier name or party reference */
  supplier?: string;
  /** Optional barcode / SKU alternative */
  barcode?: string;
  /** Optional expiry date (YYYY-MM-DD) */
  expiryDate?: string | null;
}

export interface RecipeLine {
  ingredientId: string;
  /** Quantity in the ingredient's STOCK unit (always normalised on save). */
  qty: number;
  /** What the user typed, kept for display, e.g. 0.25 kg → qty 250 (g). */
  entryQty?: number;
  entryUnit?: string;
  /** Optional note for this line (e.g. "base dough only") */
  note?: string;
}

/**
 * Recipe matching priority (highest → lowest):
 * 1. Exact product + size + flavour + modifier combination
 * 2. Product + size + flavour
 * 3. Product + size
 * 4. Product only
 * 5. Deal-level recipe
 *
 * Half-and-half: two flavour recipes are each applied at 0.5×, shared base is applied once.
 */
export interface Recipe {
  id: string;
  productId: string | null;
  dealId: string | null;
  /** Legacy: matched by size display name. Prefer variantId. */
  sizeName: string | null;
  /** Stable ProductVariant.id — preferred over sizeName */
  variantId?: string | null;
  /** Flavour this recipe belongs to (null = base / any) */
  flavourName?: string | null;
  /** Optional modifier option IDs that must all be selected for this recipe to apply */
  requiredModifierOptionIds?: string[];
  lines: RecipeLine[];
  active: boolean;
  note: string;
  /**
   * When true this recipe is an *adjustment* (additions / removals) rather than a full base recipe.
   * Used for modifier-driven ingredient changes.
   */
  isAdjustment?: boolean;
  /** Incremented on each save; historical COGS still uses order.cogsPaisa snapshot */
  version?: number;
}

export interface StockMovement {
  id: string;
  at: string;
  ingredientId: string | null;
  productId: string | null;
  type:
    | "purchase"
    | "sale"
    | "wastage"
    | "adjustment"
    | "reversal"
    | "out"
    | "production"
    | "opening"
    | "purchase_return";
  /** Signed quantity in the ingredient's stock (base) unit. */
  qty: number;
  /** Id of the original movement this one reverses (sale reversals). */
  reversalOf?: string | null;
  /** Order line this movement belongs to, when it came from a sale / void. */
  lineId?: string | null;
  /** Stock balance of the item immediately after this movement. */
  balanceAfter?: number | null;
  /** Stock balance of the item immediately before this movement. */
  balanceBefore?: number | null;
  /** Operator who caused the movement. */
  actor?: string;
  /** Supplier invoice / purchase reference. */
  reference?: string;
  unitCostPaisa: number;
  totalCostPaisa: number;
  method: PayMethod | "credit" | "none";
  partyId: string | null;
  orderId: string | null;
  reason: string;
  /** Optional reference to a production batch */
  productionBatchId?: string | null;
}

/** Batch production of a prepared ingredient */
export interface ProductionBatch {
  id: string;
  preparedIngredientId: string;
  quantity: number;
  unit: string;
  producedAt: string;
  producedBy: string;
  rawCostPaisa: number;
  notes: string;
  /** Stock movement IDs created by this batch (for reversal) */
  movementIds?: string[];
  reversed?: boolean;
  reversedAt?: string | null;
  reversedBy?: string | null;
}

export interface AuditEvent {
  id: string;
  at: string;
  actor: string;
  /** Human-readable action label, e.g. "Stock Deducted Automatically" */
  action: string;
  detail: string;
  /** Optional structured fields for richer Activity History */
  role?: Role;
  itemName?: string;
  previousValue?: string;
  newValue?: string;
  quantityChanged?: string;
  orderId?: string | null;
  reason?: string;
}

/** One business day that has been formally closed. Does not delete any data. */
export interface ClosedDay {
  id: string;
  /** YYYY-MM-DD local business day */
  date: string;
  closedAt: string;
  closedBy: string;
  closedByName: string;
  actualCashPaisa: number;
  expectedCashPaisa: number;
  differencePaisa: number;
  notes: string;
  /** Snapshot of key numbers at close time for audit */
  summary: {
    orderCount: number;
    salesPaisa: number;
    cashSalesPaisa: number;
    cardWalletPaisa: number;
    creditSalesPaisa: number;
    partyPaymentsPaisa: number;
    expensesPaisa: number;
    refundPaisa: number;
    deliveryChargePaisa: number;
    revenuePaisa: number;
    cogsPaisa: number;
  };
  /** true if owner later reopened this day */
  reopened: boolean;
  reopenedAt: string | null;
  reopenedBy: string | null;
  reopenReason: string;
}

export interface AppState {
  meta: {
    /** 2 = legacy; 3+ = variants mirrored; 4+ = recipes linked to variantId where possible */
    version: number;
    nextOrder: number;
    createdAt: string;
    recoveryHash?: string;
    recoveryAt?: string;
  };
  settings: Settings;
  staff: StaffUser[];
  categories: Category[];
  products: Product[];
  deals: Deal[];
  customers: Customer[];
  parties: Party[];
  ledger: LedgerEntry[];
  orders: Order[];
  expenses: Expense[];
  ingredients: Ingredient[];
  recipes: Recipe[];
  stockMovements: StockMovement[];
  audit: AuditEvent[];
  closedDays: ClosedDay[];
  productionBatches: ProductionBatch[];
  cart: Cart;
  /** Receipt print attempts (kept apart from orders: a print failure never touches a sale). */
  printLog?: PrintLogEntry[];
}

export interface PrintLogEntry {
  id: string;
  orderId: string | null;
  orderNumber: string;
  at: string;
  by: string;
  kind: "auto" | "manual" | "reprint" | "test";
  status: "ok" | "failed" | "dialog";
  via: PrintTransport;
  /** 1 = first print of this receipt, 2+ = duplicate copies. */
  copyNo: number;
  error?: string;
}

export interface Session {
  userId: string;
  username: string;
  displayName: string;
  role: Role;
}

export interface PricedLine {
  line: CartLine;
  name: string;
  detail: string;
  unitPricePaisa: number;
  lineTotalPaisa: number;
}

export interface CartTotals {
  lines: PricedLine[];
  subtotalPaisa: number;
  discountPaisa: number;
  deliveryChargePaisa: number;
  taxPaisa: number;
  totalPaisa: number;
  error: string | null;
}

export type Result<T> = { ok: true; state: AppState; value: T } | { ok: false; error: string };
