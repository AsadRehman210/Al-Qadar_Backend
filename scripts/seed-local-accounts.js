/**
 * One-shot local bootstrap: login as Super Admin, create Admin + Merchant
 * with the Postman demo credentials. Safe to re-run (skips duplicates).
 */
require("dotenv").config();

const BASE = `http://127.0.0.1:${process.env.PORT || 4001}/api`;

const SUPER = {
  email: process.env.SUPER_ADMIN_EMAIL,
  password: process.env.SUPER_ADMIN_PASSWORD,
  portal: "super_admin",
};

const ADMIN = {
  name: "Priya Sharma",
  email: "priya.admin@alqadar.com",
  password: "AdminPass123!",
  phone: "+91-9876543210",
  companyName: "Priya Retail Group",
  country: "India",
  city: "Mumbai",
  address: "221 MG Road",
  taxNumber: "TAX-ADM-0001",
  website: "https://priyaretail.example.com",
};

const MERCHANT = {
  name: "Green Mart LLC",
  email: "greenmart.merchant@alqadar.com",
  password: "MerchantPass123!",
  phone: "+91-9876500000",
  companyName: "Green Mart LLC",
  businessCategory: "Retail",
  country: "India",
  city: "Mumbai",
  address: "14 Commercial Street",
  taxNumber: "TAX-MER-0001",
  website: "https://greenmart.example.com",
};

async function req(method, path, body, token) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  return json;
}

(async () => {
  const login = await req("POST", "/auth/login", SUPER);
  if (!login?.result?.token && !login?.token) {
    console.error("Super Admin login failed:", login);
    process.exit(1);
  }
  const token = login.result?.token || login.token;
  console.log("Super Admin login OK");

  const adminRes = await req("POST", "/admin", ADMIN, token);
  console.log("Create admin:", adminRes?.message || adminRes?.detail || adminRes);

  const list = await req("GET", "/admin?limit=50", null, token);
  const rows = list?.result || list?.data || [];
  const foundAdmin = (Array.isArray(rows) ? rows : []).find(
    (a) => (a.email || "").toLowerCase() === ADMIN.email.toLowerCase()
  );
  const resolvedAdminId = foundAdmin?._id || foundAdmin?.id || adminRes?.result?.id || null;
  console.log("adminId:", resolvedAdminId);

  const merchantBody = { ...MERCHANT, ...(resolvedAdminId ? { adminId: resolvedAdminId } : {}) };
  const merchantRes = await req("POST", "/merchant", merchantBody, token);
  console.log("Create merchant:", merchantRes?.message || merchantRes?.detail || merchantRes);

  const mList = await req("GET", `/merchant?limit=50&adminId=${resolvedAdminId}`, null, token);
  const mRows = mList?.result || mList?.data || [];
  const foundMerchant = (Array.isArray(mRows) ? mRows : []).find(
    (m) => (m.email || "").toLowerCase() === MERCHANT.email.toLowerCase()
  );
  const merchantId = foundMerchant?._id || foundMerchant?.id || merchantRes?.result?.id || null;
  console.log("merchantId:", merchantId);

  // Portal access requires portalExpiryDate — without payment, login flips to inactive.
  const today = new Date();
  const expiry = new Date(today);
  expiry.setFullYear(expiry.getFullYear() + 1);
  const payment = {
    amount: 1000,
    date: today.toISOString().slice(0, 10),
    expiryDate: expiry.toISOString().slice(0, 10),
    method: "Bank Transfer",
    reference: "LOCAL-SEED",
    notes: "Local bootstrap payment",
  };

  if (resolvedAdminId) {
    const payAdmin = await req("POST", `/admin/${resolvedAdminId}/payment`, payment, token);
    console.log("Admin payment:", payAdmin?.message || payAdmin);
  }
  if (merchantId) {
    const payMerch = await req("POST", `/merchant/${merchantId}/payment`, payment, token);
    console.log("Merchant payment:", payMerch?.message || payMerch);
  }

  for (const [label, creds] of [
    ["admin", { email: ADMIN.email, password: ADMIN.password, portal: "admin" }],
    ["merchant", { email: MERCHANT.email, password: MERCHANT.password, portal: "merchant" }],
  ]) {
    const r = await req("POST", "/auth/login", creds);
    const ok = !!(r?.result?.token || r?.token);
    console.log(`Login ${label}:`, ok ? "OK" : r);
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
