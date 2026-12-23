import { Messages } from "./constants/message";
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

// Tenant profile text rules (Admin / Merchant create + update). Same limits the
// portals' forms enforce, so a direct API call can't save a blank name or a
// multi-thousand-character one. Trims the sent strings in place; only checks
// fields that are actually sent, so it is safe for partial updates.
const PROFILE_TEXT_LIMITS: Record<string, { label: string; max: number }> = {
  name: { label: "Name", max: 100 },
  companyName: { label: "Company", max: 150 },
  address: { label: "Address", max: 250 },
  businessCategory: { label: "Business category", max: 100 },
  taxNumber: { label: "Tax number", max: 50 },
  website: { label: "Website", max: 200 },
  country: { label: "Country", max: 100 },
  city: { label: "City", max: 100 },
  legalName: { label: "Legal name", max: 150 },
};

export const profileTextError = (body: Record<string, unknown> | undefined): string | null => {
  if (!body) return null;
  // Phone and theme color are optional; "" clears them.
  if (body.phone) {
    const phone = typeof body.phone === "string" ? body.phone.trim() : "";
    if (!/^[0-9+\-() ]{7,20}$/.test(phone) || phone.replace(/\D/g, "").length < 7) return "Enter a valid phone number.";
    body.phone = phone;
  }
  // Applied as a CSS variable in the tenant's portal, so only a plain hex color.
  if (body.themeColor && (typeof body.themeColor !== "string" || !/^#[0-9a-fA-F]{6}$/.test(body.themeColor))) {
    return Messages.MSG_INVALID_THEME_COLOR;
  }
  for (const [key, { label, max }] of Object.entries(PROFILE_TEXT_LIMITS)) {
    const v = body[key];
    if (v === undefined || v === null) continue;
    if (typeof v !== "string") return `Invalid value for ${label}.`;
    const trimmed = v.trim();
    body[key] = trimmed;
    if (key === "name" && trimmed.length < 1) return "Name cannot be blank.";
    if (trimmed.length > max) return `${label} must be at most ${max} characters.`;
  }
  return null;
};
