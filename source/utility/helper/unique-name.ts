import { invalid } from "./input-guard";

/** Same name ignoring case and surrounding spaces. */
const sameName = (name: string): RegExp => new RegExp(`^\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "i");

/**
 * Refuses a name another record of the same business already uses. Renaming is
 * checked only when the name really changes, so older duplicates stay editable.
 */
export const assertUniqueName = async (
  model: { exists: (query: any) => any; findById: (id: any) => any },
  field: string,
  value: unknown,
  scope: { adminId?: unknown; merchantId?: unknown },
  label: string,
  excludeId?: string
): Promise<void> => {
  const name = String(value ?? "").trim();
  if (!name) return;
  if (excludeId) {
    const current = await model.findById(excludeId).select(field).lean();
    if (String(current?.[field] ?? "").trim().toLowerCase() === name.toLowerCase()) return;
  }
  const taken = await model.exists({
    adminId: scope.adminId ?? null,
    merchantId: scope.merchantId ?? null,
    [field]: sameName(name),
    ...(excludeId ? { _id: { $ne: excludeId } } : {}),
  });
  if (taken) invalid(`A ${label} named "${name}" already exists. Use a different name.`);
};
