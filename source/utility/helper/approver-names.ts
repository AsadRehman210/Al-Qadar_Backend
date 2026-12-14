import { lookupActorName } from "./audit";

// Approval fields store the approver's id. Screens need a person, so read
// endpoints add `<field>Name` (approvedByName, issuedByName, …) next to each id.
const nameOf = async (id: unknown): Promise<string | null> => {
  if (!id) return null;
  try {
    return (await lookupActorName(String(id))) || null;
  } catch {
    return null;
  }
};

const ACTOR_FIELDS = ["approvedBy", "issuedBy", "reversedBy"] as const;
const APPROVAL_STEPS = ["managerApproval", "hrApproval"] as const;

const attachApproverNames = async <T>(input: T): Promise<T> => {
  const list = (Array.isArray(input) ? input : input ? [input] : []) as Array<Record<string, any>>;
  await Promise.all(
    list.map(async (dto) => {
      if (!dto) return;
      for (const field of ACTOR_FIELDS) {
        if (dto[field]) dto[`${field}Name`] = await nameOf(dto[field]);
      }
      for (const step of APPROVAL_STEPS) {
        if (dto[step]?.approvedBy) dto[step] = { ...dto[step], approvedByName: await nameOf(dto[step].approvedBy) };
      }
    })
  );
  return input;
};

export { attachApproverNames };
