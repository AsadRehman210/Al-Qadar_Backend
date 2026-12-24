// The message of whatever was thrown. A caught value is `unknown`: it need not
// be an Error at all.
export const errorText = (thrown: unknown): string => {
  const message = (thrown as { message?: unknown } | null | undefined)?.message;
  return typeof message === "string" ? message : "";
};
