import { VatConfigModel } from "../../model/finance/vat-config-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { mapAudit } from "../../utility/helper/audit";
import { invalid } from "../../utility/helper/input-guard";

export interface vatConfigDto {
  id: string | null;
  vatRegistered: boolean;
  rate: number;
  registrationNumber: string | null;
  createdBy?: string | null;
  createdByName?: string | null;
  updatedBy?: string | null;
  updatedByName?: string | null;
}

const mapDbToDto = (
  dbModel: { _id?: unknown; vatRegistered?: boolean | null; rate?: number | null; registrationNumber?: string | null } | null
): vatConfigDto => {
  if (!dbModel) return { id: null, vatRegistered: false, rate: 0, registrationNumber: null };
  return {
    id: dbModel._id ? String(dbModel._id) : null,
    // Rows saved before the flag existed: a non-zero rate means registered.
    vatRegistered: dbModel.vatRegistered ?? (dbModel.rate || 0) > 0,
    rate: dbModel.rate || 0,
    registrationNumber: dbModel.registrationNumber || null,
    ...mapAudit(dbModel),
  };
};

// No config yet just means a 0% rate — every invoice/bill still posts
// correctly, VAT amounts are simply zero until the tenant sets a real rate.
const get = async (filter: Record<string, unknown>): Promise<vatConfigDto> => {
  const data = await VatConfigModel.findOne(filter).lean();
  return mapDbToDto(data);
};

// Not registered = 0% and no VAT number. Registered = a rate above 0 (max
// 100) and a VAT number are both required.
const upsert = async (
  data: { vatRegistered?: boolean; rate?: number | string | null; registrationNumber?: string | null },
  scope: TenantScope,
  createdBy: string
): Promise<vatConfigDto> => {
  // An empty body used to mean "not registered" and wipe the saved VAT setup.
  if (data.vatRegistered === undefined && (data.rate === undefined || data.rate === null || data.rate === "")) {
    invalid("Say whether the business is VAT registered.");
  }
  if (data.vatRegistered !== undefined && typeof data.vatRegistered !== "boolean") invalid("VAT registered must be yes or no.");
  if (data.vatRegistered === undefined && !Number.isFinite(Number(data.rate))) invalid("VAT rate must be a number.");
  if (data.registrationNumber && typeof data.registrationNumber !== "string") invalid("VAT number must be text.");
  const registered = data.vatRegistered === undefined ? Number(data.rate) > 0 : Boolean(data.vatRegistered);
  const rate = registered ? Number(data.rate) : 0;
  const registrationNumber = registered ? String(data.registrationNumber || "").trim() : "";
  if (registered) {
    if (!Number.isFinite(rate) || rate <= 0 || rate > 100) invalid("VAT rate must be more than 0 and at most 100.");
    if (Math.abs(Math.round(rate * 100) - rate * 100) > 1e-6) invalid("VAT rate can have at most 2 decimal places.");
    if (!registrationNumber) invalid("VAT number is required when the business is VAT registered.");
    if (registrationNumber.length > 50) invalid("VAT number is too long.");
  }
  const updated = await VatConfigModel.findOneAndUpdate(
    { adminId: scope.adminId, merchantId: scope.merchantId },
    {
      $set: { vatRegistered: registered, rate, registrationNumber: registrationNumber || null },
      $setOnInsert: { adminId: scope.adminId, merchantId: scope.merchantId, createdBy },
    },
    { returnDocument: "after", upsert: true }
  ).lean();
  return mapDbToDto(updated);
};

/**
 * True only when the tenant has saved a VAT setup that says "not
 * registered". No setup at all stays permissive, as before, so tenants who
 * never opened the VAT screen keep working.
 */
const isExplicitlyNotVatRegistered = async (scope: { adminId?: unknown; merchantId?: unknown }): Promise<boolean> => {
  const data = await VatConfigModel.findOne({ adminId: scope.adminId, merchantId: scope.merchantId } as any).lean();
  return Boolean(data) && !mapDbToDto(data).vatRegistered;
};

export { get, upsert, isExplicitlyNotVatRegistered };
