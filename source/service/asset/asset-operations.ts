import { tenantToday } from "../../utility/helper/tenant-books";
import { nonNegativeMoney,invalid,notInFuture, checkLengths } from "../../utility/helper/input-guard";
import { AssetModel,AssetStatus } from "../../model/asset/asset-model";
import { EmployeeModel } from "../../model/employee/employee-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { mapDbToDto } from "../../utility/mapper/asset/asset-mapper";
import { toDateOnly } from "../../utility/helper/date-only";
import {
toUtcDateOnly
} from "../../utility/helper/asset-depreciation";
import { createJournalEntry } from "../finance/journal-service";
import {
ensureRepairsMaintenance
} from "../../utility/helper/finance-accounts";
import { BankAccountModel } from "../../model/finance/bank-account-model";
import { AssetResult,inTenant,isClosed,notBeforePurchase,populateAll,round2 } from "./asset-shared";

interface AssignAssetInput {
  employeeId: string;
  assignedDate?: string;
  notes?: string;
}

export const assign = async (
  id: string,
  data: AssignAssetInput,
  filter: Record<string, unknown>,
  actingUserId: string
): Promise<AssetResult> => {
  const asset = await AssetModel.findOne({ _id: id, ...filter });
  if (!asset) {
    return { errorCode: "not_found", result: null };
  }
  if (isClosed(asset)) {
    return { errorCode: "already_disposed", result: null };
  }
  if (asset.assignedToId) {
    return { errorCode: "already_assigned", result: null };
  }
  const employee = await EmployeeModel.findOne({ _id: data.employeeId, adminId: asset.adminId, merchantId: asset.merchantId });
  if (!employee) {
    return { errorCode: "employee_not_found", result: null };
  }
  if (employee.status && !["active", "probation"].includes(String(employee.status))) {
    invalid("Assets can only be assigned to an active employee.");
  }
  if (data.assignedDate) notInFuture(data.assignedDate, "Assigned date");
  notBeforePurchase(asset, data.assignedDate, "Assigned date");

  const assignedDate = data.assignedDate ? toDateOnly(data.assignedDate) : new Date();
  asset.assignmentHistory.unshift({
    employeeId: employee._id,
    assignedDate,
    returnDate: null,
    notes: data.notes || null,
    assignedBy: actingUserId as any,
  });
  asset.assignedToId = employee._id;
  asset.assignedDate = assignedDate;
  asset.status = "In use";
  await asset.save();
  await populateAll(asset);
  return { errorCode: "success", result: mapDbToDto(asset) };
};

interface ReturnAssetInput {
  returnDate?: string;
  notes?: string;
}

export const returnAsset = async (
  id: string,
  data: ReturnAssetInput,
  filter: Record<string, unknown>
): Promise<AssetResult> => {
  const asset = await AssetModel.findOne({ _id: id, ...filter });
  if (!asset) {
    return { errorCode: "not_found", result: null };
  }
  if (isClosed(asset)) {
    return { errorCode: "already_disposed", result: null };
  }
  if (!asset.assignedToId) {
    return { errorCode: "not_assigned", result: null };
  }

  if (data.returnDate) notInFuture(data.returnDate, "Return date");
  const returnDate = data.returnDate ? toDateOnly(data.returnDate) : new Date();
  const openEntry = asset.assignmentHistory.find((h) => !h.returnDate);
  if (openEntry?.assignedDate && toUtcDateOnly(returnDate) < toUtcDateOnly(openEntry.assignedDate)) {
    invalid("Return date can't be before the assigned date.");
  }
  if (openEntry) {
    openEntry.returnDate = returnDate;
    if (data.notes) openEntry.notes = data.notes;
  }
  asset.assignedToId = null;
  asset.assignedDate = null;
  asset.status = "In storage";
  await asset.save();
  await populateAll(asset);
  return { errorCode: "success", result: mapDbToDto(asset) };
};

interface MaintenanceInput {
  bankAccountId?: string;
  date?: string;
  type?: string;
  description?: string;
  cost?: number;
  vendor?: string;
  status?: string;
  nextMaintenanceDate?: string;
}

export const addMaintenance = async (
  id: string,
  data: MaintenanceInput,
  filter: Record<string, unknown>,
  actor?: string
): Promise<AssetResult> => {
  const asset = await AssetModel.findOne({ _id: id, ...filter });
  if (!asset) {
    return { errorCode: "not_found", result: null };
  }
  if (isClosed(asset)) {
    return { errorCode: "already_disposed", result: null };
  }

  nonNegativeMoney(data.cost, "Maintenance cost");
  notBeforePurchase(asset, data.date, "Maintenance date");
  if (data.nextMaintenanceDate && toDateOnly(data.nextMaintenanceDate) < toDateOnly(data.date || (await tenantToday({ adminId: asset.adminId ? String(asset.adminId) : null, merchantId: asset.merchantId ? String(asset.merchantId) : null })))) {
    invalid("Next maintenance date can't be before the maintenance date.");
  }
  const cost = round2(Number(data.cost) || 0);
  const maintDate = data.date ? toDateOnly(data.date) : toDateOnly(new Date());
  // A maintenance cost is a real expense: it is booked as Repairs &
  // Maintenance and paid from the chosen bank/cash account (it used to be
  // written on the record only, never reaching the P&L or the bank).
  let maintJournalId: unknown = null;
  let maintBankId: unknown = null;
  if (cost > 0) {
    if (data.date) notInFuture(data.date, "Maintenance date");
    if (!data.bankAccountId) invalid("Choose the bank/cash account the maintenance cost was paid from.");
    const scope: TenantScope = {
      adminId: asset.adminId ? String(asset.adminId) : null,
      merchantId: asset.merchantId ? String(asset.merchantId) : null,
    };
    const bank = await BankAccountModel.findOne({ _id: data.bankAccountId, ...inTenant(scope), status: "Active" }).lean();
    if (!bank?.chartAccountId) return { errorCode: "bank_account_required", result: null };
    const actorId = actor || String(asset.createdBy || scope.merchantId || scope.adminId);
    const expense = await ensureRepairsMaintenance(scope, actorId);
    const journal = await createJournalEntry({
      tenant: scope,
      createdBy: actorId,
      date: maintDate,
      memo: `Asset maintenance ${asset.assetTag} — ${data.type || data.description || "maintenance"}${data.vendor ? ` (${data.vendor})` : ""}`,
      lines: [
        { accountId: String(expense._id), debit: cost, credit: 0 },
        { accountId: String(bank.chartAccountId), debit: 0, credit: cost },
      ],
    });
    maintJournalId = journal._id;
    maintBankId = bank._id;
  }
  asset.maintenanceHistory.unshift({
    date: maintDate,
    type: data.type || null,
    description: data.description || null,
    cost,
    bankAccountId: maintBankId as any,
    journalEntryId: maintJournalId as any,
    vendor: data.vendor || null,
    status: data.status || "Completed",
    nextMaintenanceDate: data.nextMaintenanceDate ? toDateOnly(data.nextMaintenanceDate) : null,
  });
  if (data.type === "Breakdown" || data.status === "In Progress") {
    asset.status = "Maintenance";
  }
  restoreStatusAfterMaintenance(asset);
  await asset.save();
  await populateAll(asset);
  return { errorCode: "success", result: mapDbToDto(asset) };
};

const restoreStatusAfterMaintenance = (asset: { status?: AssetStatus | null; assignedToId?: unknown; maintenanceHistory: { status?: string | null }[] }) => {
  if (isClosed(asset)) return;
  const stillOpen = (asset.maintenanceHistory || []).some((r) => r.status === "In Progress");
  if (stillOpen) {
    asset.status = "Maintenance";
    return;
  }
  asset.status = asset.assignedToId ? "In use" : "In storage";
};

export const updateMaintenance = async (
  id: string,
  recordId: string,
  data: MaintenanceInput,
  filter: Record<string, unknown>
): Promise<AssetResult> => {
  const asset = await AssetModel.findOne({ _id: id, ...filter });
  if (!asset) {
    return { errorCode: "not_found", result: null };
  }
  const record = (asset.maintenanceHistory).find((r: any) => String(r._id) === recordId);
  if (!record) {
    return { errorCode: "maintenance_record_not_found", result: null };
  }
  notBeforePurchase(asset, data.date, "Maintenance date");
  const newDate = data.date ? toDateOnly(data.date) : record.date;
  if (data.nextMaintenanceDate && newDate && toDateOnly(data.nextMaintenanceDate) < newDate) {
    invalid("Next maintenance date can't be before the maintenance date.");
  }
  if (data.date !== undefined) record.date = data.date ? toDateOnly(data.date) : null;
  if (data.type !== undefined) record.type = data.type;
  if (data.description !== undefined) record.description = data.description;
  if (data.cost !== undefined && round2(Number(data.cost) || 0) !== round2(record.cost || 0)) {
    // A booked cost is final; a record with no cost yet can't get one here
    // either (it would never reach the books) — add a new record instead.
    invalid("The cost of a maintenance record can't be changed. Add a new maintenance record for an extra cost.");
  }
  if (data.vendor !== undefined) record.vendor = data.vendor;
  if (data.status !== undefined) record.status = data.status;
  if (data.nextMaintenanceDate !== undefined) {
    record.nextMaintenanceDate = data.nextMaintenanceDate ? toDateOnly(data.nextMaintenanceDate) : null;
  }
  restoreStatusAfterMaintenance(asset);
  await asset.save();
  await populateAll(asset);
  return { errorCode: "success", result: mapDbToDto(asset) };
};

interface InsuranceInput {
  policyNo?: string;
  provider?: string;
  startDate?: string;
  expiryDate?: string;
  premiumAmount?: number;
  coverageAmount?: number;
  notes?: string;
}

export const updateInsurance = async (
  id: string,
  data: InsuranceInput | null,
  filter: Record<string, unknown>
): Promise<AssetResult> => {
  const asset = await AssetModel.findOne({ _id: id, ...filter });
  if (!asset) {
    return { errorCode: "not_found", result: null };
  }
  if (isClosed(asset)) {
    return { errorCode: "already_disposed", result: null };
  }
  if (data) {
    nonNegativeMoney(data.premiumAmount, "Premium amount");
    nonNegativeMoney(data.coverageAmount, "Coverage amount");
    if (data.startDate && data.expiryDate && toDateOnly(data.expiryDate) < toDateOnly(data.startDate)) {
      invalid("Insurance expiry date can't be before the start date.");
    }
  }
  asset.insurance = data
    ? {
        policyNo: data.policyNo || null,
        provider: data.provider || null,
        startDate: data.startDate ? toDateOnly(data.startDate) : null,
        expiryDate: data.expiryDate ? toDateOnly(data.expiryDate) : null,
        premiumAmount: data.premiumAmount || 0,
        coverageAmount: data.coverageAmount || 0,
        notes: data.notes || null,
      }
    : null;
  await asset.save();
  await populateAll(asset);
  return { errorCode: "success", result: mapDbToDto(asset) };
};

interface TransferLocationInput {
  location: string;
  date?: string;
  notes?: string;
}

export const transferLocation = async (
  id: string,
  data: TransferLocationInput,
  filter: Record<string, unknown>,
  actingUserId: string
): Promise<AssetResult> => {
  checkLengths(data, { name: ["Asset name", 100], serialNumber: ["Serial number", 100], location: ["Location", 100], notes: ["Notes", 500] });
  const asset = await AssetModel.findOne({ _id: id, ...filter });
  if (!asset) {
    return { errorCode: "not_found", result: null };
  }
  if (isClosed(asset)) {
    return { errorCode: "already_disposed", result: null };
  }
  if (data.date) notInFuture(data.date, "Transfer date");
  notBeforePurchase(asset, data.date, "Transfer date");
  asset.locationHistory.unshift({
    location: data.location,
    date: data.date ? toDateOnly(data.date) : new Date(),
    notes: data.notes || null,
    movedBy: actingUserId as any,
  });
  asset.location = data.location;
  await asset.save();
  await populateAll(asset);
  return { errorCode: "success", result: mapDbToDto(asset) };
};

interface DocumentInput {
  name: string;
  docType?: string;
  url?: string;
}

export const addDocument = async (
  id: string,
  data: DocumentInput,
  filter: Record<string, unknown>,
  actingUserId: string
): Promise<AssetResult> => {
  const asset = await AssetModel.findOne({ _id: id, ...filter });
  if (!asset) {
    return { errorCode: "not_found", result: null };
  }
  // The link is opened from the asset page, so only a web address is allowed.
  if (data.url && !/^https?:\/\//i.test(String(data.url).trim())) invalid("Document link must start with http:// or https://.");
  asset.documents.unshift({
    name: data.name,
    docType: data.docType || null,
    uploadedAt: new Date(),
    uploadedBy: actingUserId as any,
    url: data.url || null,
  });
  await asset.save();
  await populateAll(asset);
  return { errorCode: "success", result: mapDbToDto(asset) };
};

export const removeDocument = async (
  id: string,
  docId: string,
  filter: Record<string, unknown>
): Promise<AssetResult> => {
  const asset = await AssetModel.findOne({ _id: id, ...filter });
  if (!asset) {
    return { errorCode: "not_found", result: null };
  }
  asset.documents = asset.documents.filter((d: any) => String(d._id) !== docId);
  await asset.save();
  await populateAll(asset);
  return { errorCode: "success", result: mapDbToDto(asset) };
};
