import poweredBy58 from "@/assets/receipt/receipt-powered-by-58mm.png";
import poweredBy80 from "@/assets/receipt/receipt-powered-by-80mm.png";
import { buildReceipt } from "@/lib/pos/receipt-model";
import { receiptFragmentHtml } from "@/lib/pos/receipt-html";
import type { Order, Settings } from "@/lib/pos/types";

/**
 * The receipt shown on screen, in the settings preview and when printing.
 * Rendered from the same line model as the thermal printer output, so the preview matches the paper.
 */
export function ReceiptView({
  order,
  settings,
  logoUrl,
  layout,
  copyNo = 1,
  test = false,
  brandUrl,
}: {
  order: Order;
  settings: Settings;
  logoUrl?: string | null;
  layout: "58" | "80" | "a4";
  copyNo?: number;
  test?: boolean;
  brandUrl?: string | null;
}) {
  const doc = buildReceipt(order, settings, { paper: layout, hasLogo: Boolean(logoUrl), copyNo, test });
  const html = receiptFragmentHtml(doc, { logoUrl, brandUrl: brandUrl ?? (layout === "58" ? poweredBy58 : poweredBy80) });
  return (
    <div>
      {doc.warnings.length > 0 ? <p className="no-print mb-2 rounded-lg bg-yellow-100 p-2 text-xs text-black">{doc.warnings.join(" ")}</p> : null}
      <div dangerouslySetInnerHTML={{ __html: html }} />
    </div>
  );
}

