/**
 * Cloud-ready restaurant configuration (prepared for Supabase, no network code here).
 *
 * Only branding + receipt layout travel to the cloud. Device-specific printer settings
 * (printer name, IP address) and everything financial stay on the till.
 * The Supabase service-role key must never be used in client code; the browser only ever
 * talks to Supabase with the public anon key and the signed-in user's session (see
 * supabase/migrations for the Row Level Security rules).
 */
import { cleanBranding, resolveBranding, validateBranding } from "./branding.ts";
import type { PrinterSettings, ReceiptLayout, RestaurantProfile, Settings } from "./types.ts";

export interface CloudRestaurantProfile {
  restaurant_id: string;
  shop_name: string;
  profile: RestaurantProfile & { branch: string; address: string; phones: string[]; website: string; hours: string; receipt_footer: string };
  receipt_layout: ReceiptLayout;
  receipt_width: "58" | "80";
  logo_path: string | null;
  version: number;
  updated_at: string;
}

/** Build the row to upsert. `logoPath` is the storage path ("<restaurant_id>/logo.png"), never a local id. */
export function toCloudProfile(settings: Settings, restaurantId: string, logoPath: string | null, version = 1): CloudRestaurantProfile {
  const { profile, layout } = resolveBranding(cleanBranding(settings));
  return {
    restaurant_id: restaurantId,
    shop_name: settings.shopName.trim(),
    profile: {
      ...profile,
      branch: settings.branch,
      address: settings.address,
      phones: settings.phones,
      website: settings.website,
      hours: settings.hours,
      receipt_footer: settings.receiptFooter,
    },
    receipt_layout: layout,
    receipt_width: settings.receiptWidth,
    logo_path: logoPath,
    version,
    updated_at: new Date().toISOString(),
  };
}

/**
 * Apply a cloud row onto local settings. Local printer settings, tax rate and every other
 * setting are kept untouched, and an invalid cloud row is rejected rather than half-applied.
 */
export function applyCloudProfile(local: Settings, cloud: CloudRestaurantProfile): { ok: true; settings: Settings } | { ok: false; error: string } {
  const { branch, address, phones, website, hours, receipt_footer, ...profile } = cloud.profile;
  const next: Settings = {
    ...local,
    shopName: cloud.shop_name,
    branch,
    address,
    phones,
    website,
    hours,
    receiptFooter: receipt_footer,
    receiptWidth: cloud.receipt_width,
    profile,
    receiptLayout: { sections: cloud.receipt_layout.sections, logoHeightMm: cloud.receipt_layout.logoHeightMm },
    printer: local.printer as Partial<PrinterSettings> | undefined,
  };
  const problem = validateBranding(next);
  if (problem) return { ok: false, error: `The cloud profile was not applied: ${problem}` };
  return { ok: true, settings: next };
}
