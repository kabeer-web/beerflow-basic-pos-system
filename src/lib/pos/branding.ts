/**
 * Restaurant branding + receipt/printer settings: defaults, resolution and validation.
 * Everything here is pure so it can be tested without a browser or a printer.
 */
import type { PrinterSettings, ReceiptLayout, ReceiptSections, RestaurantProfile, Settings } from "./types.ts";

export const DEFAULT_PROFILE: RestaurantProfile = {
  whatsapp: "",
  email: "",
  facebook: "",
  instagram: "",
  tiktok: "",
  otherSocial: "",
  ntn: "",
  strn: "",
  taxRegistration: "",
  receiptHeading: "",
  thankYou: "",
  extraInfo: "",
};

export const DEFAULT_SECTIONS: ReceiptSections = {
  logo: true,
  name: true,
  branch: true,
  heading: true,
  address: true,
  phones: true,
  whatsapp: false,
  email: false,
  website: false,
  social: false,
  taxIds: true,
  extraInfo: false,
  cashier: true,
  customer: true,
  table: true,
  orderType: true,
  unitPrice: true,
  tax: true,
  footerContact: false,
  thankYou: true,
  footer: true,
};

export const DEFAULT_PRINTER: PrinterSettings = {
  transport: "browser",
  printerName: "",
  networkHost: "",
  networkPort: 9100,
  autoPrint: false,
  copies: 1,
  cutPaper: true,
  openDrawer: false,
  columns: 0,
  cashierCanReprint: true,
};

export interface ResolvedBranding {
  profile: RestaurantProfile;
  layout: ReceiptLayout;
  printer: PrinterSettings;
}

/** Read branding with defaults, so older installs (no new fields) keep working. */
export function resolveBranding(settings: Settings): ResolvedBranding {
  return {
    profile: { ...DEFAULT_PROFILE, ...(settings.profile ?? {}) },
    layout: {
      sections: { ...DEFAULT_SECTIONS, ...(settings.receiptLayout?.sections ?? {}) },
      logoHeightMm: settings.receiptLayout?.logoHeightMm ?? 18,
    },
    printer: { ...DEFAULT_PRINTER, ...(settings.printer ?? {}) },
  };
}

/** Remove control characters (ESC, NUL, …) so stored text can never inject printer commands. */
export function cleanText(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, " ").replace(/[ \t]+/g, " ").trim();
}

const PHONE = /^[0-9+()\-.\s]{5,25}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const HOST = /^(?:\d{1,3}(?:\.\d{1,3}){3}|[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?)$/;

export const LOGO_MAX_BYTES = 1_500_000;
export const LOGO_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;

export function validateLogoFile(file: { type: string; size: number }): string | null {
  if (!(LOGO_TYPES as readonly string[]).includes(file.type)) return "Use a PNG, JPG or WebP logo.";
  if (file.size <= 0) return "That image file is empty.";
  if (file.size > LOGO_MAX_BYTES) return "The logo must be under 1.5 MB. A small, simple image prints best.";
  return null;
}

export function isValidHost(host: string): boolean {
  if (!HOST.test(host)) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return host.split(".").every((part) => Number(part) <= 255);
  return true;
}

/** Returns a plain-language error, or null when everything is acceptable. */
export function validateBranding(settings: Settings): string | null {
  const { profile, layout, printer } = resolveBranding(settings);
  const tooLong = (label: string, value: string, max: number) => (value.length > max ? `${label} is too long (max ${max} characters).` : null);
  const checks = [
    tooLong("Restaurant name", settings.shopName, 80),
    tooLong("Branch", settings.branch, 60),
    tooLong("Address", settings.address, 200),
    tooLong("Website", settings.website, 100),
    tooLong("Tagline", settings.tagline, 80),
    tooLong("Receipt footer", settings.receiptFooter, 160),
    tooLong("Receipt heading", profile.receiptHeading, 60),
    tooLong("Thank-you message", profile.thankYou, 120),
    tooLong("Additional information", profile.extraInfo, 200),
    tooLong("NTN", profile.ntn, 20),
    tooLong("STRN", profile.strn, 30),
    tooLong("Tax registration", profile.taxRegistration, 120),
    tooLong("Facebook", profile.facebook, 80),
    tooLong("Instagram", profile.instagram, 80),
    tooLong("TikTok", profile.tiktok, 80),
    tooLong("Other social", profile.otherSocial, 80),
  ].find(Boolean);
  if (checks) return checks;
  if (settings.phones.length > 5) return "Add at most 5 phone numbers.";
  for (const phone of settings.phones) if (!PHONE.test(phone)) return `“${phone}” doesn't look like a phone number.`;
  if (profile.whatsapp && !PHONE.test(profile.whatsapp)) return "The WhatsApp number doesn't look right.";
  if (profile.email && !EMAIL.test(profile.email)) return "The email address doesn't look right.";
  if (settings.website && /\s/.test(settings.website)) return "The website can't contain spaces.";
  if (profile.ntn && !/^[A-Za-z0-9\-/ ]+$/.test(profile.ntn)) return "NTN can only contain letters, numbers, dashes and slashes.";
  if (profile.strn && !/^[A-Za-z0-9\-/. ]+$/.test(profile.strn)) return "STRN can only contain letters, numbers, dashes, dots and slashes.";
  if (!(layout.logoHeightMm >= 8 && layout.logoHeightMm <= 30)) return "Logo height must be between 8 and 30 mm.";
  if (!["browser", "driver", "network"].includes(printer.transport)) return "Choose how this till prints.";
  if (!Number.isInteger(printer.copies) || printer.copies < 1 || printer.copies > 3) return "Copies must be 1, 2 or 3.";
  if (!(printer.columns === 0 || (Number.isInteger(printer.columns) && printer.columns >= 24 && printer.columns <= 64))) return "Characters per line must be 0 (automatic) or between 24 and 64.";
  if (printer.transport === "driver" && !printer.printerName.trim()) return "Choose a printer, or switch the print method.";
  if (printer.transport === "network") {
    if (!isValidHost(printer.networkHost.trim())) return "Enter the printer's IP address (for example 192.168.1.50).";
    if (!Number.isInteger(printer.networkPort) || printer.networkPort < 1 || printer.networkPort > 65535) return "The printer port must be between 1 and 65535 (usually 9100).";
  }
  return null;
}

/** Normalise free text on save (trim, strip control characters). */
export function cleanBranding(settings: Settings): Settings {
  const profile = resolveBranding(settings).profile;
  const cleanedProfile = Object.fromEntries(Object.entries(profile).map(([key, value]) => [key, cleanText(String(value ?? ""))])) as unknown as RestaurantProfile;
  return {
    ...settings,
    shopName: cleanText(settings.shopName),
    branch: cleanText(settings.branch),
    tagline: cleanText(settings.tagline),
    address: cleanText(settings.address),
    website: cleanText(settings.website),
    receiptFooter: cleanText(settings.receiptFooter),
    phones: settings.phones.map(cleanText).filter(Boolean),
    profile: cleanedProfile,
  };
}
