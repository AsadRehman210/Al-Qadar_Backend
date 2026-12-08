/**
 * Build Excel: Module | ID | Flow | Expected | Actual | Status
 * Run from Backend: node scripts/gen-ops-finance-results-excel.mjs
 * Or from admin with xlsx available.
 */
import XLSX from "xlsx";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const adminRoot = path.join(__dirname, "..");
const backendRoot = path.join(adminRoot, "..", "Backend");

const casesPath = path.join(adminRoot, "operations-finance-test-cases.xlsx");
const resultFiles = [
  path.join(backendRoot, "operations-finance-test-results.json"),
  path.join(backendRoot, "operations-finance-skipped-results.json"),
  path.join(backendRoot, "operations-finance-remaining-skips-results.json"),
];

const outPath = path.join(adminRoot, "operations-finance-test-run-report.xlsx");

// Merge actual results (later files overwrite earlier for same ID)
const actualById = {};
for (const f of resultFiles) {
  if (!fs.existsSync(f)) continue;
  const j = JSON.parse(fs.readFileSync(f, "utf8"));
  for (const r of j.results || []) {
    actualById[r.id] = {
      status: r.status,
      detail: (r.detail || "").toString().slice(0, 800),
      source: path.basename(f),
      at: j.at || "",
    };
  }
}

if (!fs.existsSync(casesPath)) {
  console.error("Missing cases workbook:", casesPath);
  process.exit(1);
}

const wbIn = XLSX.readFile(casesPath);
const cases = [];
for (const name of wbIn.SheetNames) {
  const rows = XLSX.utils.sheet_to_json(wbIn.Sheets[name], { defval: "" });
  for (const row of rows) {
    cases.push({ sheet: name, ...row });
  }
}

const statusLabel = (s) => {
  if (s === "PASS") return "PASS";
  if (s === "FAIL") return "FAIL";
  if (s === "SKIP") return "SKIP";
  return "NOT RUN";
};

const formatActual = (act) => {
  if (!act) return "Not executed in automated runs";
  if (act.status === "PASS") {
    return act.detail
      ? `PASS — ${act.detail}`
      : "PASS — matched expected behaviour in API run";
  }
  if (act.status === "FAIL") {
    return act.detail
      ? `FAIL — ${act.detail}`
      : "FAIL — did not match expected behaviour";
  }
  if (act.status === "SKIP") {
    return act.detail
      ? `SKIP — ${act.detail}`
      : "SKIP — not covered in automated run";
  }
  return String(act.detail || act.status);
};

const reportRows = cases.map((c) => {
  const id = c.ID || c.Id || c.id;
  const moduleName = c.Module || "";
  const given = c.Given || "";
  const when = c.When || "";
  const thenFe = c["Then (Frontend)"] || "";
  const thenBe = c["Then (Backend / Finance)"] || "";
  const flow = [
    given ? `GIVEN: ${given}` : "",
    when ? `WHEN: ${when}` : "",
    thenFe ? `THEN (UI): ${thenFe}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const expected = [thenFe, thenBe].filter(Boolean).join(" | ");
  const act = actualById[id];

  return {
    Module: moduleName,
    ID: id,
    Priority: c.Priority || "",
    Type: c.Type || "",
    "Test Flow (Given → When → Then UI)": flow,
    "Expected Result": expected,
    "Actual Result": formatActual(act),
    Status: statusLabel(act?.status),
    "Run Source": act?.source || "",
    Notes: c.Notes || "",
  };
});

// Also append any result IDs not in the original workbook
const caseIds = new Set(reportRows.map((r) => r.ID));
for (const [id, act] of Object.entries(actualById)) {
  if (caseIds.has(id)) continue;
  reportRows.push({
    Module: "Extra / Runner",
    ID: id,
    Priority: "",
    Type: "",
    "Test Flow (Given → When → Then UI)": "Executed only in API runner (not in original checklist sheet)",
    "Expected Result": "See runner assertion for this ID",
    "Actual Result": formatActual(act),
    Status: statusLabel(act.status),
    "Run Source": act.source || "",
    Notes: "",
  });
}

// Sort: FAIL first, then SKIP, NOT RUN, PASS; within by Module+ID
const rank = { FAIL: 0, SKIP: 1, "NOT RUN": 2, PASS: 3 };
reportRows.sort((a, b) => {
  const ra = rank[a.Status] ?? 9;
  const rb = rank[b.Status] ?? 9;
  if (ra !== rb) return ra - rb;
  const m = String(a.Module).localeCompare(String(b.Module));
  if (m !== 0) return m;
  return String(a.ID).localeCompare(String(b.ID));
});

const headers = [
  "Module",
  "ID",
  "Priority",
  "Type",
  "Test Flow (Given → When → Then UI)",
  "Expected Result",
  "Actual Result",
  "Status",
  "Run Source",
  "Notes",
];

const wb = XLSX.utils.book_new();

// All results sheet
const wsAll = XLSX.utils.json_to_sheet(reportRows, { header: headers });
wsAll["!cols"] = [
  { wch: 14 },
  { wch: 8 },
  { wch: 8 },
  { wch: 10 },
  { wch: 55 },
  { wch: 50 },
  { wch: 55 },
  { wch: 10 },
  { wch: 28 },
  { wch: 22 },
];
XLSX.utils.book_append_sheet(wb, wsAll, "All_Results");

// FAIL only
const fails = reportRows.filter((r) => r.Status === "FAIL");
const wsFail = XLSX.utils.json_to_sheet(fails, { header: headers });
wsFail["!cols"] = wsAll["!cols"];
XLSX.utils.book_append_sheet(wb, wsFail, "FAIL_Only");

// PASS only
const passes = reportRows.filter((r) => r.Status === "PASS");
const wsPass = XLSX.utils.json_to_sheet(passes, { header: headers });
wsPass["!cols"] = wsAll["!cols"];
XLSX.utils.book_append_sheet(wb, wsPass, "PASS_Only");

// Summary
const summary = [
  { Metric: "Total cases in report", Value: reportRows.length },
  { Metric: "PASS", Value: reportRows.filter((r) => r.Status === "PASS").length },
  { Metric: "FAIL", Value: reportRows.filter((r) => r.Status === "FAIL").length },
  { Metric: "SKIP", Value: reportRows.filter((r) => r.Status === "SKIP").length },
  { Metric: "NOT RUN", Value: reportRows.filter((r) => r.Status === "NOT RUN").length },
  { Metric: "Generated at", Value: new Date().toISOString() },
  {
    Metric: "Sources",
    Value: resultFiles.map((f) => path.basename(f)).join(" + "),
  },
];
const wsSum = XLSX.utils.json_to_sheet(summary);
wsSum["!cols"] = [{ wch: 28 }, { wch: 80 }];
XLSX.utils.book_append_sheet(wb, wsSum, "Summary");

XLSX.writeFile(wb, outPath);

// Also copy next to Backend for convenience
const outBackend = path.join(backendRoot, "operations-finance-test-run-report.xlsx");
XLSX.writeFile(wb, outBackend);

console.log(
  JSON.stringify(
    {
      outPath,
      outBackend,
      total: reportRows.length,
      pass: passes.length,
      fail: fails.length,
      skip: reportRows.filter((r) => r.Status === "SKIP").length,
      notRun: reportRows.filter((r) => r.Status === "NOT RUN").length,
    },
    null,
    2
  )
);
