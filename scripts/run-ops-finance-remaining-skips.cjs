/**
 * Third pass: remaining SKIPPED cases only.
 * Run: node scripts/run-ops-finance-remaining-skips.cjs
 */
const axios = require("axios");
const fs = require("fs");
const path = require("path");
const { MongoClient } = require("mongodb");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });

const BASE = (process.env.OPS_BASE_URL || "http://localhost:4001/api").replace(/\/$/, "");
const EMAIL = process.env.OPS_EMAIL || "priya.admin@alqadar.com";
const PASSWORD = process.env.OPS_PASSWORD || "AdminPass123!";
const PORTAL = process.env.OPS_PORTAL || "admin";

const today = () => new Date().toISOString().slice(0, 10);
const uniq = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const idOf = (x) => (x && (x._id || x.id)) || null;

const results = [];
const record = (id, status, detail = "") => {
  const i = results.findIndex((r) => r.id === id);
  const row = { id, status, detail: String(detail).slice(0, 500) };
  if (i >= 0) results[i] = row;
  else results.push(row);
};
const pass = (id, d = "") => record(id, "PASS", d);
const fail = (id, d) => record(id, "FAIL", d);
const skip = (id, d) => record(id, "SKIP", d);

let client;
let limitedClient;

const apiWith = async (c, method, url, data) => {
  try {
    const res = await c.request({ method, url, data, validateStatus: () => true, timeout: 60000 });
    return { ok: !!res.data?.success, body: res.data || {}, status: res.status };
  } catch (e) {
    return { ok: false, body: { message: e.message, code: e.code }, status: 0 };
  }
};
const api = (m, u, d) => apiWith(client, m, u, d);
const assertOk = (r, label) => {
  if (!r.ok) throw new Error(`${label}: ${r.body.message || r.body.error_message || JSON.stringify(r.body).slice(0, 160)}`);
  return r.body.result;
};

async function loginAs(email, password, portal) {
  const res = await axios.post(`${BASE}/auth/login`, { email, password, portal }, { validateStatus: () => true });
  if (!res.data?.success || !res.data?.result?.token) {
    throw new Error(`Login failed (${email}): ${res.data?.message}`);
  }
  return axios.create({
    baseURL: BASE,
    headers: { Authorization: `Bearer ${res.data.result.token}`, "Content-Type": "application/json" },
    validateStatus: () => true,
  });
}

async function progressPI(id) {
  await api("patch", `/purchase/purchase-invoice/${id}/status`, { status: "Ordered" });
  await api("patch", `/purchase/purchase-invoice/${id}/status`, { status: "Transit" });
  return assertOk(await api("patch", `/purchase/purchase-invoice/${id}/status`, { status: "Received" }), "recv");
}

async function getBatches(warehouseId, variantId) {
  const r = await api(
    "get",
    `/inventory/stock-batch?warehouseId=${warehouseId}&variantId=${variantId}&onlyAvailable=true&limit=50`
  );
  return Array.isArray(r.body.result) ? r.body.result : [];
}

async function setup() {
  const tag = uniq();
  const whs = assertOk(await api("get", "/warehouse/warehouse?page=1&limit=20"), "wh");
  const whA = whs[0];
  const whB = whs[1] || whs[0];
  const cat = assertOk(await api("post", "/inventory/category", { name: `RemCat-${tag}`, status: "Active" }), "cat");
  const prod = assertOk(
    await api("post", "/inventory/product", {
      productName: `RemProd-${tag}`,
      categoryId: idOf(cat),
      productType: "Finished Product",
      status: "Active",
    }),
    "prod"
  );
  const rawProd = assertOk(
    await api("post", "/inventory/product", {
      productName: `RemRaw-${tag}`,
      categoryId: idOf(cat),
      productType: "Raw Material",
      status: "Active",
    }),
    "raw"
  );
  const variant = assertOk(
    await api("post", "/inventory/variant", {
      productId: idOf(prod),
      sku: `REM-${tag}`,
      variantName: "Std",
      costPrice: 10,
      salePrice: 40,
      unit: "pcs",
      lowStockQty: 0,
      attributes: {},
    }),
    "var"
  );
  const rawVariant = assertOk(
    await api("post", "/inventory/variant", {
      productId: idOf(rawProd),
      sku: `REMRAW-${tag}`,
      variantName: "Raw",
      costPrice: 5,
      salePrice: 5,
      unit: "pcs",
      lowStockQty: 0,
      attributes: {},
    }),
    "rawv"
  );
  const customer = assertOk(
    await api("post", "/sales/customer", {
      name: `RemCust-${tag}`,
      phone: `05${String(Date.now()).slice(-8)}`,
      address: "X",
      status: "Active",
    }),
    "cust"
  );
  const supplier = assertOk(
    await api("post", "/purchase/supplier", {
      name: `RemSupp-${tag}`,
      phone: `05${String(Date.now() + 1).slice(-8)}`,
      address: "X",
      status: "Active",
    }),
    "supp"
  );

  // normal stock
  const pi = assertOk(
    await api("post", "/purchase/purchase-invoice", {
      supplierId: idOf(supplier),
      date: today(),
      warehouseId: idOf(whA),
      taxPercent: 0,
      taxRecoverable: false,
      status: "Draft",
      products: [{ variantId: idOf(variant), qty: 20, price: 10, expiryDate: "2027-12-31" }],
    }),
    "pi"
  );
  await progressPI(idOf(pi));

  // expired-only batch for N12
  const piExp = assertOk(
    await api("post", "/purchase/purchase-invoice", {
      supplierId: idOf(supplier),
      date: today(),
      warehouseId: idOf(whA),
      taxPercent: 0,
      taxRecoverable: false,
      status: "Draft",
      products: [{ variantId: idOf(variant), qty: 5, price: 10, expiryDate: "2020-01-01" }],
    }),
    "piExp"
  );
  await progressPI(idOf(piExp));

  const rawPi = assertOk(
    await api("post", "/purchase/purchase-invoice", {
      supplierId: idOf(supplier),
      date: today(),
      warehouseId: idOf(whA),
      taxPercent: 0,
      status: "Draft",
      products: [{ variantId: idOf(rawVariant), qty: 30, price: 5, expiryDate: "2027-12-31" }],
    }),
    "rawPi"
  );
  await progressPI(idOf(rawPi));

  return {
    tag,
    whA: idOf(whA),
    whB: idOf(whB),
    sameWh: idOf(whA) === idOf(whB),
    variantId: idOf(variant),
    rawVariantId: idOf(rawVariant),
    customerId: idOf(customer),
    supplierId: idOf(supplier),
    piId: idOf(pi),
  };
}

async function withMongo(fn) {
  const c = await MongoClient.connect(process.env.DB_ADDRESS);
  try {
    return await fn(c.db());
  } finally {
    await c.close();
  }
}

async function run() {
  console.log(`Base: ${BASE}`);
  client = await loginAs(EMAIL, PASSWORD, PORTAL);
  console.log("Login OK");
  const ctx = await setup();
  console.log("Setup OK");

  // ---------- limited role for AS07 ----------
  try {
    const role = assertOk(
      await api("post", "/role", {
        role_name: `RemView-${ctx.tag}`,
        permissions: ["dashboard.view", "asset.view"],
        status: "active",
      }),
      "role"
    );
    const email = `remview.${ctx.tag}@test.local`;
    const pass = "ViewOnly123!";
    assertOk(
      await api("post", "/user", {
        first_name: "Rem",
        last_name: "View",
        email,
        password: pass,
        roleId: idOf(role),
        phone: `05${String(Date.now()).slice(-8)}`,
      }),
      "user"
    );
    limitedClient = await loginAs(email, pass, "admin");
  } catch (e) {
    console.warn("limited user setup:", e.message);
  }

  // ---------- AS07 asset request decide without permission ----------
  try {
    const emps = await api("get", "/employee?page=1&limit=5");
    const emp = (emps.body.result || [])[0];
    if (!emp) throw new Error("no employee");
    let cats = (await api("get", "/asset-category?page=1&limit=5")).body.result || [];
    if (!cats.length) {
      const c = assertOk(await api("post", "/asset-category", { name: `RemAC-${ctx.tag}`, status: "Active" }), "ac");
      cats = [c];
    }
    const req = assertOk(
      await api("post", "/asset-request", {
        employeeId: idOf(emp),
        categoryId: idOf(cats[0]),
        justification: "need laptop",
        priority: "Normal",
        requestedDate: today(),
      }),
      "asset-request"
    );
    if (!limitedClient) throw new Error("no limited client");
    const decide = await apiWith(limitedClient, "post", `/asset-request/${idOf(req)}/decide`, {
      status: "Approved",
    });
    if (!decide.ok) pass("AS07", decide.body.message);
    else fail("AS07", "limited role approved asset request");
  } catch (e) {
    fail("AS07", e.message);
  }

  // ---------- PR09 / PR10 quarantine via production ----------
  let lotId = null;
  let lotWh = null;
  let lotRem = 0;
  try {
    // Make a delivered sale + damaged CN to create quarantine lot for THIS variant
    const sale = assertOk(
      await api("post", "/sales/sale-invoice", {
        customerId: ctx.customerId,
        warehouseId: ctx.whA,
        deliveryDate: today(),
        taxPercent: 0,
        products: [{ variantId: ctx.variantId, qty: 2, price: 40 }],
      }),
      "sale for CN"
    );
    assertOk(
      await api("patch", `/sales/sale-invoice/${idOf(sale)}/delivery-status`, { status: "Delivered" }),
      "deliver"
    );
    const cn = assertOk(
      await api("post", "/sales/credit-note", {
        customerId: ctx.customerId,
        date: today(),
        originalInvoiceId: idOf(sale),
        warehouseId: ctx.whA,
        reason: "Damaged goods",
        returnType: "Partial return",
        taxPercent: 0,
        products: [{ variantId: ctx.variantId, qty: 2, price: 40 }],
      }),
      "CN damaged"
    );
    assertOk(await api("patch", `/sales/credit-note/${idOf(cn)}/status`, { status: "Approved" }), "cn appr");
    assertOk(await api("patch", `/sales/credit-note/${idOf(cn)}/status`, { status: "Applied" }), "cn apply");

    const lots = await api("get", `/inventory/quarantine-lot?page=1&limit=20&warehouseId=${ctx.whA}`);
    const rows = lots.body.result || [];
    // prefer newest
    const lot = rows[0] ? assertOk(await api("get", `/inventory/quarantine-lot/${idOf(rows[0])}`), "lot detail") : null;
    if (!lot) throw new Error("no quarantine lot after CN");
    lotId = idOf(lot);
    lotWh = lot.warehouseId?._id || lot.warehouseId || ctx.whA;
    lotRem = Number(lot.remainingQty || 0);
    console.log("Quarantine lot", lotId, "rem", lotRem, "wh", lotWh);

    // PR09 consume via production
    const prod = assertOk(
      await api("post", "/inventory/production", {
        completedDate: today(),
        outputVariantId: ctx.variantId,
        quarantineLotId: lotId,
        quarantineQty: Math.min(1, lotRem) || 1,
        rawLines: [{ variantId: ctx.rawVariantId, warehouseId: ctx.whA, quantity: 1 }],
        outputLines: [{ warehouseId: String(lotWh), quantity: Math.min(1, lotRem) || 1, expiryDate: "2027-12-31" }],
      }),
      "prod+quarantine"
    );
    const done = await api("post", `/inventory/production/${idOf(prod)}/complete`);
    if (done.ok) pass("PR09", "quarantine consumed via production complete");
    else fail("PR09", done.body.message);

    // refresh lot
    const lot2 = await api("get", `/inventory/quarantine-lot/${lotId}`);
    const rem2 = Number(lot2.body.result?.remainingQty || 0);

    // PR10 over-consume
    const over = await api("post", "/inventory/production", {
      completedDate: today(),
      outputVariantId: ctx.variantId,
      quarantineLotId: lotId,
      quarantineQty: rem2 + 100,
      rawLines: [{ variantId: ctx.rawVariantId, warehouseId: ctx.whA, quantity: 1 }],
      outputLines: [{ warehouseId: String(lotWh), quantity: 1, expiryDate: "2027-12-31" }],
    });
    if (!over.ok) pass("PR10", over.body.message);
    else {
      const c = await api("post", `/inventory/production/${idOf(over.body.result)}/complete`);
      if (!c.ok) pass("PR10", c.body.message);
      else fail("PR10", "over-consume quarantine completed");
    }
  } catch (e) {
    fail("PR09", e.message);
    if (!results.find((r) => r.id === "PR10")) fail("PR10", e.message);
  }

  // ---------- N13 / N43 quarantine not sellable as available ----------
  try {
    // Drain available (non-quarantine) stock for variant at WH, then try sale for large qty
    // Quarantine qty should NOT count as sellable
    const batches = await getBatches(ctx.whA, ctx.variantId);
    let avail = batches.reduce((s, b) => s + (Number(b.remainingQty) || 0), 0);
    // Issue away available stock (leave quarantine only)
    for (const b of batches) {
      const q = Number(b.remainingQty) || 0;
      if (q > 0) {
        await api("post", "/warehouse/stock-issue", {
          warehouseId: ctx.whA,
          date: today(),
          issueType: "Damage",
          items: [{ variantId: ctx.variantId, batchId: idOf(b), qty: q }],
        });
      }
    }
    const after = await getBatches(ctx.whA, ctx.variantId);
    avail = after.reduce((s, b) => s + (Number(b.remainingQty) || 0), 0);
    const sale = await api("post", "/sales/sale-invoice", {
      customerId: ctx.customerId,
      warehouseId: ctx.whA,
      deliveryDate: today(),
      taxPercent: 0,
      products: [{ variantId: ctx.variantId, qty: Math.max(1, avail + 1), price: 40 }],
    });
    if (!sale.ok) {
      pass("N13", sale.body.message);
      pass("N43", "quarantine not treated as available for sale create");
    } else {
      const d = await api("patch", `/sales/sale-invoice/${idOf(sale.body.result)}/delivery-status`, {
        status: "Delivered",
      });
      if (!d.ok) {
        pass("N13", d.body.message);
        pass("N43", d.body.message);
      } else fail("N13", "sold qty beyond available (quarantine counted?)");
    }
  } catch (e) {
    fail("N13", e.message);
  }

  // ---------- N12 expired batch policy ----------
  try {
    // Restock only expired batch: buy with past expiry on a fresh variant? Use existing expired batch.
    // Create sale picking expired batch explicitly if API supports batchId on line
    const allBatches = await api(
      "get",
      `/inventory/stock-batch?warehouseId=${ctx.whA}&variantId=${ctx.variantId}&limit=50`
    );
    const expired = (allBatches.body.result || []).find((b) => {
      const ex = b.expiryDate ? String(b.expiryDate).slice(0, 10) : null;
      return ex && ex < today() && Number(b.remainingQty) > 0;
    });
    if (!expired) {
      // receive expired again
      const pi = assertOk(
        await api("post", "/purchase/purchase-invoice", {
          supplierId: ctx.supplierId,
          date: today(),
          warehouseId: ctx.whA,
          taxPercent: 0,
          status: "Draft",
          products: [{ variantId: ctx.variantId, qty: 3, price: 10, expiryDate: "2019-06-01" }],
        }),
        "exp pi"
      );
      await progressPI(idOf(pi));
    }
    const batches2 = await api(
      "get",
      `/inventory/stock-batch?warehouseId=${ctx.whA}&variantId=${ctx.variantId}&limit=50`
    );
    const exp = (batches2.body.result || []).find((b) => {
      const ex = b.expiryDate ? String(b.expiryDate).slice(0, 10) : null;
      return ex && ex < today() && Number(b.remainingQty) > 0;
    });
    if (!exp) throw new Error("no expired batch with qty");

    const issue = await api("post", "/warehouse/stock-issue", {
      warehouseId: ctx.whA,
      date: today(),
      issueType: "Damage",
      items: [{ variantId: ctx.variantId, batchId: idOf(exp), qty: 1 }],
    });
    const sale = await api("post", "/sales/sale-invoice", {
      customerId: ctx.customerId,
      warehouseId: ctx.whA,
      deliveryDate: today(),
      taxPercent: 0,
      products: [{ variantId: ctx.variantId, qty: 1, price: 40, batchId: idOf(exp) }],
    });
    // Excel expects forbid OR skip-expired. If both succeed without warning → FAIL
    if (!issue.ok && !sale.ok) pass("N12", `blocked issue+sale: ${issue.body.message}|${sale.body.message}`);
    else if (!sale.ok) pass("N12", `sale blocked expired: ${sale.body.message}`);
    else if (sale.ok) {
      const d = await api("patch", `/sales/sale-invoice/${idOf(sale.body.result)}/delivery-status`, {
        status: "Delivered",
      });
      if (!d.ok) pass("N12", `deliver blocked: ${d.body.message}`);
      else fail("N12", "expired batch sell/issue allowed with no policy block");
    } else fail("N12", "expired issue allowed");
  } catch (e) {
    fail("N12", e.message);
  }

  // ---------- N11 / N22 period lock ----------
  try {
    // Restock a unit then pay with ancient date — if period lock existed it should block
    const pi = assertOk(
      await api("post", "/purchase/purchase-invoice", {
        supplierId: ctx.supplierId,
        date: today(),
        warehouseId: ctx.whA,
        taxPercent: 0,
        status: "Draft",
        products: [{ variantId: ctx.variantId, qty: 1, price: 10, expiryDate: "2027-12-31" }],
      }),
      "pi period"
    );
    await progressPI(idOf(pi));
    const pay = await api("post", `/purchase/purchase-invoice/${idOf(pi)}/payments`, {
      date: "2015-01-01",
      amount: 5,
      method: "Cash",
    });
    const issue = await api("post", "/warehouse/stock-issue", {
      warehouseId: ctx.whA,
      date: "2015-01-01",
      issueType: "Damage",
      items: [{ variantId: ctx.variantId, batchId: idOf((await getBatches(ctx.whA, ctx.variantId))[0]), qty: 1 }],
    });
    if (!pay.ok) pass("N11", pay.body.message);
    else fail("N11", "payment in closed/ancient period allowed (no period lock)");
    if (!issue.ok) pass("N22", issue.body.message);
    else fail("N22", "issue reverse/create in ancient period allowed (no period lock)");
  } catch (e) {
    fail("N11", e.message);
  }

  // ---------- N20 / N23 / N24 missing COA (temp hide + restore; purge ensure-dupes) ----------
  const { ObjectId } = require("mongodb");
  const oid = (id) => {
    try {
      return ObjectId.createFromHexString(String(id));
    } catch {
      return id;
    }
  };
  const hideCode = async (db, accountId, realCode) => {
    const _id = oid(accountId);
    const original = await db.collection("chart_of_account").findOne({ _id });
    if (!original) throw new Error(`COA ${accountId} not found`);
    await db.collection("chart_of_account").updateOne({ _id }, { $set: { code: `${realCode}_HIDDEN_TEST` } });
    return async () => {
      // ensure*() may have inserted a fresh row with realCode for THIS tenant only
      await db.collection("chart_of_account").deleteMany({
        code: realCode,
        adminId: original.adminId,
        merchantId: original.merchantId ?? null,
        _id: { $ne: _id },
      });
      await db.collection("chart_of_account").updateOne({ _id }, { $set: { code: realCode } });
    };
  };

  try {
    await withMongo(async (db) => {
      const coa = await api("get", "/finance/chart-of-account?page=1&limit=100");
      const accounts = coa.body.result || [];
      const ap = accounts.find((a) => a.code === "2000");
      const inv = accounts.find((a) => a.code === "1300");

      if (ap) {
        const restoreAp = await hideCode(db, idOf(ap), "2000");
        try {
          const p = await api("post", "/inventory/production", {
            completedDate: today(),
            outputVariantId: ctx.variantId,
            rawLines: [{ variantId: ctx.rawVariantId, warehouseId: ctx.whA, quantity: 1 }],
            outputLines: [{ warehouseId: ctx.whA, quantity: 1, expiryDate: "2027-12-31" }],
            otherCostLines: [{ label: "Labor", amount: 25 }],
          });
          if (!p.ok) pass("N20", p.body.message);
          else {
            const c = await api("post", `/inventory/production/${idOf(p.body.result)}/complete`);
            if (!c.ok) pass("N20", c.body.message);
            else fail("N20", "otherCost completed while AP COA hidden (ensure self-heal)");
          }
        } finally {
          await restoreAp();
        }
      } else skip("N20", "AP 2000 not found");

      if (inv) {
        const restoreInv = await hideCode(db, idOf(inv), "1300");
        try {
          const pi2 = await api("post", "/purchase/purchase-invoice", {
            supplierId: ctx.supplierId,
            date: today(),
            warehouseId: ctx.whA,
            taxPercent: 0,
            status: "Draft",
            products: [{ variantId: ctx.variantId, qty: 1, price: 10, expiryDate: "2027-12-31" }],
          });
          if (pi2.ok) {
            await api("patch", `/purchase/purchase-invoice/${idOf(pi2.body.result)}/status`, { status: "Ordered" });
            await api("patch", `/purchase/purchase-invoice/${idOf(pi2.body.result)}/status`, { status: "Transit" });
            const recv = await api("patch", `/purchase/purchase-invoice/${idOf(pi2.body.result)}/status`, {
              status: "Received",
            });
            if (!recv.ok) pass("N24", recv.body.message);
            else fail("N24", "receive succeeded while Inventory COA hidden (self-heal?)");
          } else fail("N24", pi2.body.message);

          const sale = await api("post", "/sales/sale-invoice", {
            customerId: ctx.customerId,
            warehouseId: ctx.whA,
            deliveryDate: today(),
            taxPercent: 0,
            products: [{ variantId: ctx.variantId, qty: 1, price: 40 }],
          });
          if (sale.ok) {
            const d = await api("patch", `/sales/sale-invoice/${idOf(sale.body.result)}/delivery-status`, {
              status: "Delivered",
            });
            if (!d.ok) pass("N23", d.body.message);
            else fail("N23", "deliver succeeded while Inventory COA hidden (self-heal?)");
          } else pass("N23", sale.body.message);
        } finally {
          await restoreInv();
        }
      } else {
        skip("N23", "Inv 1300 not found");
        skip("N24", "Inv 1300 not found");
      }
    });
  } catch (e) {
    fail("N20", e.message);
    if (!results.find((r) => r.id === "N23")) fail("N23", e.message);
    if (!results.find((r) => r.id === "N24")) fail("N24", e.message);
  }

  // ---------- N25 timeout + retry idempotency ----------
  try {
    const pi = assertOk(
      await api("post", "/purchase/purchase-invoice", {
        supplierId: ctx.supplierId,
        date: today(),
        warehouseId: ctx.whA,
        taxPercent: 0,
        status: "Draft",
        products: [{ variantId: ctx.variantId, qty: 1, price: 12, expiryDate: "2027-12-31" }],
      }),
      "pi25"
    );
    await progressPI(idOf(pi));
    const body = { date: today(), amount: 12, method: "Cash", reference: `IDEMP-${ctx.tag}` };
    // simulate client retry: two parallel identical payments
    const [a, b] = await Promise.all([
      api("post", `/purchase/purchase-invoice/${idOf(pi)}/payments`, body),
      api("post", `/purchase/purchase-invoice/${idOf(pi)}/payments`, body),
    ]);
    const oks = [a, b].filter((x) => x.ok).length;
    // also fire a request with absurdly short timeout then retry
    let timedOut = false;
    try {
      await client.request({
        method: "get",
        url: "/finance/ledger?page=1&limit=50",
        timeout: 1,
        validateStatus: () => true,
      });
    } catch (e) {
      timedOut = e.code === "ECONNABORTED" || /timeout/i.test(e.message);
    }
    const retry = await api("get", "/finance/ledger?page=1&limit=5");
    if (oks <= 1 && retry.ok !== undefined) {
      pass("N25", `parallel pay oks=${oks}; timeoutSim=${timedOut}; retryOk=${retry.ok}`);
    } else if (oks === 2) fail("N25", "duplicate payment both succeeded after simulated retry");
    else pass("N25", `oks=${oks} timeoutSim=${timedOut}`);
  } catch (e) {
    fail("N25", e.message);
  }

  // ---------- N26 i18n ----------
  try {
    const arCust = path.join(__dirname, "../../admin/src/global/i18n/locales/ar/customers.json");
    const enCust = path.join(__dirname, "../../admin/src/global/i18n/locales/en/customers.json");
    const ar = JSON.parse(fs.readFileSync(arCust, "utf8"));
    const en = JSON.parse(fs.readFileSync(enCust, "utf8"));
    const keys = ["name_required", "address_required"];
    const missing = keys.filter((k) => !ar[k] || !en[k]);
    const bad = await api("post", "/sales/customer", { name: "", phone: "", address: "" });
    if (!missing.length && !bad.ok) pass("N26", "AR/EN keys present; API still validates");
    else if (missing.length) fail("N26", `missing locale keys: ${missing.join(",")}`);
    else fail("N26", "API accepted empty customer");
  } catch (e) {
    fail("N26", e.message);
  }

  // ---------- N27 multi-tenant ----------
  try {
    const tag = ctx.tag;
    const merEmail = `tenantb.${tag}@test.local`;
    const merPass = "MerchantPass123!";
    // create merchant under this admin
    const mer = await api("post", "/merchant", {
      name: `TenantB-${tag}`,
      email: merEmail,
      password: merPass,
      phone: `05${String(Date.now() + 9).slice(-8)}`,
      companyName: `TenantB-${tag}`,
      country: "SA",
      city: "Riyadh",
      address: "X",
    });
    let merClient;
    if (mer.ok) {
      merClient = await loginAs(merEmail, merPass, "merchant");
    } else {
      // try existing merchants list + skip if can't login
      const list = await api("get", "/merchant?page=1&limit=5");
      const row = (list.body.result || [])[0];
      if (!row) throw new Error(`create merchant failed: ${mer.body.message}`);
      // can't login without password — create is required
      throw new Error(`create merchant failed: ${mer.body.message}`);
    }
    // Admin sale id — merchant should not see
    const adminSale = assertOk(
      await api("post", "/sales/sale-invoice", {
        customerId: ctx.customerId,
        warehouseId: ctx.whA,
        deliveryDate: today(),
        taxPercent: 0,
        products: [{ variantId: ctx.variantId, qty: 1, price: 10 }],
      }),
      "admin sale"
    );
    const cross = await apiWith(merClient, "get", `/sales/sale-invoice/${idOf(adminSale)}`);
    if (!cross.ok) pass("N27", cross.body.message || "cross-tenant blocked");
    else fail("N27", "merchant read admin sale");
  } catch (e) {
    fail("N27", e.message);
  }

  // ---------- N39 pending transfer then drain ----------
  try {
    if (ctx.sameWh) throw new Error("need 2 warehouses");
    // ensure stock
    const pi = assertOk(
      await api("post", "/purchase/purchase-invoice", {
        supplierId: ctx.supplierId,
        date: today(),
        warehouseId: ctx.whA,
        taxPercent: 0,
        status: "Draft",
        products: [{ variantId: ctx.variantId, qty: 4, price: 10, expiryDate: "2027-12-31" }],
      }),
      "pi39"
    );
    await progressPI(idOf(pi));
    const batches = await getBatches(ctx.whA, ctx.variantId);
    const b = batches.find((x) => Number(x.remainingQty) >= 2) || batches[0];
    if (!b) throw new Error("no batch");
    const qty = Math.min(2, Number(b.remainingQty) || 0);
    const tr = assertOk(
      await api("post", "/warehouse/stock-transfer", {
        fromWarehouseId: ctx.whA,
        toWarehouseId: ctx.whB,
        date: today(),
        items: [{ variantId: ctx.variantId, batchId: idOf(b), qty }],
      }),
      "pending transfer"
    );
    // drain source
    const iss = await api("post", "/warehouse/stock-issue", {
      warehouseId: ctx.whA,
      date: today(),
      issueType: "Damage",
      items: [{ variantId: ctx.variantId, batchId: idOf(b), qty }],
    });
    const ap = await api("post", `/warehouse/stock-transfer/${idOf(tr)}/approve`);
    if (!ap.ok) pass("N39", ap.body.message);
    else fail("N39", `approve after drain succeeded (issueOk=${iss.ok})`);
  } catch (e) {
    fail("N39", e.message);
  }

  // ---------- N40 reservation ----------
  try {
    // Quotations do not reserve — Excel expects conflict if reservation exists.
    // Restock
    const pi = assertOk(
      await api("post", "/purchase/purchase-invoice", {
        supplierId: ctx.supplierId,
        date: today(),
        warehouseId: ctx.whA,
        taxPercent: 0,
        status: "Draft",
        products: [{ variantId: ctx.variantId, qty: 2, price: 10, expiryDate: "2027-12-31" }],
      }),
      "pi40"
    );
    await progressPI(idOf(pi));
    const q = await api("post", "/sales/quotation", {
      customerId: ctx.customerId,
      warehouseId: ctx.whA,
      taxPercent: 0,
      lines: [{ variantId: ctx.variantId, qty: 2, price: 40 }],
    });
    // sell all stock while quote open
    const sale = await api("post", "/sales/sale-invoice", {
      customerId: ctx.customerId,
      warehouseId: ctx.whA,
      deliveryDate: today(),
      taxPercent: 0,
      products: [{ variantId: ctx.variantId, qty: 2, price: 40 }],
    });
    if (sale.ok) {
      await api("patch", `/sales/sale-invoice/${idOf(sale.body.result)}/delivery-status`, { status: "Delivered" });
    }
    // try another sale for same qty — should fail (no stock). Reservation would have blocked first sale.
    if (q.ok && sale.ok) {
      fail("N40", "quotation did not reserve stock (second consumer took stock while quote open)");
    } else if (q.ok && !sale.ok) {
      pass("N40", "stock blocked while quote open (reservation-like)");
    } else fail("N40", `quote=${q.body.message} sale=${sale.body.message}`);
  } catch (e) {
    fail("N40", e.message);
  }

  const summary = {
    pass: results.filter((r) => r.status === "PASS").length,
    fail: results.filter((r) => r.status === "FAIL").length,
    skip: results.filter((r) => r.status === "SKIP").length,
    total: results.length,
  };
  const out = path.join(__dirname, "..", "operations-finance-remaining-skips-results.json");
  fs.writeFileSync(out, JSON.stringify({ summary, results, at: new Date().toISOString() }, null, 2));
  console.log("\n=== REMAINING-SKIPS SUMMARY ===");
  console.log(summary);
  console.log("\n=== FAILURES ===");
  for (const f of results.filter((r) => r.status === "FAIL")) console.log(`${f.id}: ${f.detail}`);
  console.log("\n=== PASS ===");
  for (const p of results.filter((r) => r.status === "PASS")) console.log(`${p.id}: ${p.detail}`);
  console.log("\n=== STILL SKIP ===");
  for (const s of results.filter((r) => r.status === "SKIP")) console.log(`${s.id}: ${s.detail}`);
  console.log(`\nReport: ${out}`);
}

run().catch((e) => {
  console.error("RUNNER_FATAL", e.message);
  process.exit(1);
});
