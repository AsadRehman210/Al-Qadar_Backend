import { VariantModel } from "../../model/inventory/variant-model";
// Registers the Product schema so populate() below always resolves.
import "../../model/inventory/product-model";

/**
 * A line sent without a product name takes it from its variant, written the
 * way the forms write it: "Product — Variant (SKU)". A name that was sent is
 * kept. Without this, invoices created straight through the API show a blank
 * Product column.
 */
export const fillProductNames = async (lines: { variantId?: unknown; productName?: string }[]): Promise<void> => {
  const missing = lines.filter((l) => !String(l.productName || "").trim());
  if (!missing.length) return;
  const variants = await VariantModel.find({ _id: { $in: missing.map((l) => l.variantId) } } as any)
    .select("productId variantName sku")
    .populate("productId", "productName")
    .lean();
  const nameOf = new Map<string, string>(
    variants.map((v: any) => {
      const base = [v.productId?.productName, v.variantName].filter(Boolean).join(" — ");
      return [String(v._id), v.sku ? `${base} (${v.sku})`.trim() : base] as [string, string];
    })
  );
  for (const l of missing) l.productName = nameOf.get(String(l.variantId)) || undefined;
};
