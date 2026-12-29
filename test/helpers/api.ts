import assert from "node:assert/strict";
import { randomBytes } from "crypto";
import { baseUrl, SUPER_ADMIN } from "./server";

export interface Reply {
  success?: boolean;
  message?: string;
  error_message?: string;
  result?: any;
}

export const today = (): string => new Date().toISOString().slice(0, 10);

export const request = async (method: string, path: string, token?: string, body?: unknown, extra: Record<string, string> = {}): Promise<Reply> => {
  const res = await fetch(`${baseUrl}/api${path}`, {
    method,
    headers: {
      ...extra,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return (await res.json()) as Reply;
};

export const idOf = (result: any): string => result?.id || result?._id;
export const rowsOf = (result: any): any[] => (Array.isArray(result) ? result : result?.result || result?.rows || []);

export const login = async (email: string, password: string): Promise<string> => {
  const reply = await request("POST", "/auth/login", undefined, { email, password });
  const token = reply.result?.token;
  assert.ok(token, `login failed for ${email}: ${reply.message}`);
  return token;
};

// A signed-in caller whose helpers fail the test with the server's own reason.
export const client = (token: string) => {
  const send = (method: string, path: string, body?: unknown, headers?: Record<string, string>) => request(method, path, token, body, headers);
  const ok = async (method: string, path: string, body?: unknown): Promise<any> => {
    const reply = await send(method, path, body);
    assert.equal(reply.success, true, `${method} ${path}: ${reply.message} ${reply.error_message || ""}`);
    return reply.result;
  };
  const refused = async (method: string, path: string, body: unknown, reason: RegExp): Promise<void> => {
    const reply = await send(method, path, body);
    assert.equal(reply.success, false, `${method} ${path} should have been refused`);
    assert.match(`${reply.message} ${reply.error_message || ""}`, reason);
  };
  return { token, send, ok, refused };
};

export type Client = ReturnType<typeof client>;

let tenants = 0;

// A new Admin company that has finished first-login setup, so every test file
// starts from its own empty books.
export const newTenant = async (opening = { cash: 10000, bank: 50000 }): Promise<Client> => {
  const superAdmin = client(await login(SUPER_ADMIN.email, SUPER_ADMIN.password));
  const n = ++tenants;
  const email = `owner${n}@autotest.local`;
  const password = `Aa1!${randomBytes(9).toString("hex")}`;
  await superAdmin.ok("POST", "/admin", {
    name: `Owner ${n}`,
    companyName: `Autotest Company ${n}`,
    email,
    password,
    currency: "SAR",
    country: "Saudi Arabia",
    portalExpiryDate: `${new Date().getFullYear() + 1}-12-31`,
  });
  const owner = client(await login(email, password));
  await owner.ok("POST", "/setup/complete", {
    openingDate: today(),
    cashOpeningBalance: opening.cash,
    bankOpeningBalance: opening.bank,
    vat: { vatRegistered: true, rate: 15, registrationNumber: "300000000000003" },
  });
  return owner;
};
