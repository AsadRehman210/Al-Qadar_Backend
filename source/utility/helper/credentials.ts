// Same rules the portals' FormInput enforces, so a direct API call can't save
// what the UI would reject. Only checks fields that are actually sent, so it
// is safe for partial updates.
const EMAIL_RE = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
const PASSWORD_RE = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[\W_])[A-Za-z\d\W_]{8,}$/;

export const credentialsError = (body: { email?: unknown; password?: unknown } | undefined): string | null => {
  const email = body?.email;
  if (email !== undefined && email !== null && email !== "") {
    if (typeof email !== "string" || !EMAIL_RE.test(email.trim())) return "Enter a valid email address.";
  }
  const password = body?.password;
  if (password !== undefined && password !== null && password !== "") {
    if (typeof password !== "string" || !PASSWORD_RE.test(password)) {
      return "Password must be at least 8 characters and include an uppercase letter, a lowercase letter, a number and a special character.";
    }
  }
  return null;
};
