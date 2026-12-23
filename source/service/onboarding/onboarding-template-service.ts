import { OnboardingTemplateModel } from "../../model/onboarding/onboarding-template-model";
import { onboardingTemplateDto } from "../../utility/dtos/onboarding/onboarding-template-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/onboarding/onboarding-template-mapper";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { pickAllowed } from "../../utility/helper/pick";
import { invalid } from "../../utility/helper/input-guard";

const CATEGORIES = ["documentation", "it_access", "workplace", "payroll", "orientation"];

const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Updates skip schema validators, so every field is checked here — a stray
// category would otherwise break the checklist snapshot of every new hire.
const validateTemplate = async (
  data: Partial<CreateTemplateInput> & { active?: boolean },
  filter: Record<string, unknown>,
  selfId?: string
): Promise<void> => {
  if (data.label !== undefined) {
    const label = String(data.label ?? "").trim();
    if (label.length < 2 || label.length > 100) invalid("Task name must be 2 to 100 characters.");
    const dup = await OnboardingTemplateModel.exists({
      ...filter,
      isDeleted: { $ne: true },
      label: { $regex: `^${escapeRegex(label)}$`, $options: "i" },
      ...(selfId ? { _id: { $ne: selfId } } : {}),
    });
    if (dup) invalid("A checklist task with this name already exists.");
    data.label = label;
  }
  if (data.category !== undefined && data.category !== null && !CATEGORIES.includes(String(data.category))) {
    invalid(`Category must be one of: ${CATEGORIES.join(", ")}.`);
  }
  for (const [name, v] of [["Required", data.required], ["Active", data.active]] as const) {
    if (v !== undefined && typeof v !== "boolean") invalid(`${name} must be true or false.`);
  }
};

interface CreateTemplateInput {
  label: string;
  category?: string;
  required?: boolean;
}

const create = async (
  data: CreateTemplateInput,
  scope: TenantScope,
  createdBy: string
): Promise<onboardingTemplateDto> => {
  const tenant = { adminId: scope.adminId, merchantId: scope.merchantId };
  await validateTemplate(data, tenant);
  // Next after the highest order (a count would collide once one is deleted).
  const last = await OnboardingTemplateModel.findOne({ ...tenant, isDeleted: { $ne: true } }).sort({ order: -1 }).select("order").lean();
  const count = last?.order || 0;

  const template = await OnboardingTemplateModel.create({
    label: data.label,
    category: data.category || "documentation",
    required: data.required ?? false,
    active: true,
    order: count + 1,
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  } as any);

  return mapDbToDto(template);
};

const getAll = async (filter: Record<string, unknown>): Promise<onboardingTemplateDto[]> => {
  const query = { ...filter, isDeleted: { $ne: true } };
  const data = await OnboardingTemplateModel.find(query).sort({ order: 1 }).lean();
  return mapDbListToDtoList(data);
};

interface TemplateResult {
  errorCode: "success" | "not_found";
  result: onboardingTemplateDto | null;
}

const update = async (
  id: string,
  data: Partial<CreateTemplateInput> & { active?: boolean },
  filter: Record<string, unknown>
): Promise<TemplateResult> => {
  await validateTemplate(data, filter, id);
  const updated = await OnboardingTemplateModel.findOneAndUpdate(
    { _id: id, ...filter, isDeleted: { $ne: true } },
    { $set: pickAllowed(data, ["label", "category", "required", "active"] as const) },
    { returnDocument: "after" }
  ).lean();
  if (!updated) return { errorCode: "not_found", result: null };
  return { errorCode: "success", result: mapDbToDto(updated) };
};

const deleteByID = async (id: string, filter: Record<string, unknown>): Promise<boolean> => {
  const result = await OnboardingTemplateModel.findOneAndUpdate(
    { _id: id, ...filter, isDeleted: { $ne: true } },
    { $set: { isDeleted: true } },
    { returnDocument: "after" }
  ).select("_id").lean();
  return Boolean(result);
};

/** Persists a full reorder — `orderedIds` is the template id list in its new display order. */
const reorder = async (orderedIds: string[], filter: Record<string, unknown>): Promise<onboardingTemplateDto[]> => {
  const owned = await OnboardingTemplateModel.countDocuments({ ...filter, isDeleted: { $ne: true }, _id: { $in: orderedIds } });
  if (owned !== new Set(orderedIds.map(String)).size) invalid("The list contains tasks that don't exist.");
  await Promise.all(
    orderedIds.map((id, index) =>
      OnboardingTemplateModel.updateOne({ _id: id, ...filter }, { $set: { order: index + 1 } })
    )
  );
  return getAll(filter);
};

export { create, getAll, update, deleteByID, reorder };
