/**
 * "As of" support for the receivable / payable lists: the end of the chosen
 * calendar day, and a way to look at a history list as it stood on that day.
 */
export const asOfEnd = (asOf?: string | null): Date | null => {
  if (!asOf) return null;
  const d = new Date(`${String(asOf).slice(0, 10)}T23:59:59.999Z`);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** Entries dated on or before the cut-off (an entry without a date counts as old). */
export const upTo = <T>(list: T[] | null | undefined, end: Date | null): T[] =>
  (list || []).filter((p) => {
    const date = (p as { date?: unknown } | null)?.date;
    return !end || !date || new Date(date as string).getTime() <= end.getTime();
  });
