import { WarehouseModel } from "../../model/warehouse/warehouse-model";
import { VariantModel } from "../../model/inventory/variant-model";
import { ProductModel } from "../../model/inventory/product-model";
import { invalid } from "../../utility/helper/input-guard";
import { TenantScope } from "../../utility/helper/tenant-scope";

const uniq = (ids: unknown[]): string[] =>
  [...new Set((ids || []).filter(Boolean).map((id) => String((id as any)?._id ?? id)))];

/**
 * New stock movements (sale, purchase, transfer, issue, production) may only
 * use Active warehouses. Stock already sitting in an Inactive warehouse can
 * still be counted or written off, which is why reversals don't call this.
 */
export const assertActiveWarehouses = async (scope: TenantScope, ids: unknown[]): Promise<void> => {
  const list = uniq(ids);
  if (!list.length) return;
  const inactive = await WarehouseModel.find({
    _id: { $in: list },
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    status: { $nin: ["Active", null] },
  })
    .select("name")
    .lean();
  if (inactive.length) {
    invalid(`Warehouse "${inactive.map((w: any) => w.name).join(", ")}" is inactive. Activate it first or pick another warehouse.`);
  }
};

/** Same rule for products: an Inactive product can't be bought, sold or produced. */
export const assertActiveVariants = async (scope: TenantScope, variantIds: unknown[]): Promise<void> => {
  const list = uniq(variantIds);
  if (!list.length) return;
  const variants = await VariantModel.find({ _id: { $in: list } }).select("productId variantName").lean();
  const productIds = uniq(variants.map((v: any) => v.productId));
  if (!productIds.length) return;
  const inactive = await ProductModel.find({
    _id: { $in: productIds },
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    status: { $nin: ["Active", null] },
  })
    .select("name productName")
    .lean();
  if (inactive.length) {
    const names = inactive.map((p: any) => p.productName || p.name).filter(Boolean).join(", ");
    invalid(`Product "${names}" is inactive. Activate it first to use it in a stock movement.`);
  }
};

/** No new sales or purchases with an Inactive customer or supplier. */
export const assertActiveParty = async (
  Model: { findOne: (q: any) => any },
  id: unknown,
  scope: TenantScope,
  label: "Customer" | "Supplier"
): Promise<void> => {
  if (!id) return;
  const party = await Model.findOne({ _id: id, adminId: scope.adminId, merchantId: scope.merchantId, status: { $nin: ["Active", null] } })
    .select("name")
    .lean();
  if (party) invalid(`${label} "${party.name}" is inactive. Activate it first or pick another ${label.toLowerCase()}.`);
};
