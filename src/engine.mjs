// GST input-tax-credit (ITC) reconciliation: the purchase register (the company's books) against
// GSTR-2B (what suppliers reported on the GST portal). Deterministic: the model never does the
// arithmetic. Every finding carries the file name and spreadsheet row it came from.
import fs from "node:fs";
import path from "node:path";
import { parseCsv, isBlankRecord } from "./csv.mjs";
import { gstinProblem } from "./gstin.mjs";

export const LIMITS = { maxRows: 1000, toleranceRupees: 1, maxIncompleteShare: 0.5 };

export const STATUS = {
  MATCHED: "MATCHED",
  VALUE_MISMATCH: "VALUE_MISMATCH",
  MISSING_IN_2B: "MISSING_IN_2B",
  MISSING_IN_REGISTER: "MISSING_IN_REGISTER",
  DUPLICATE_IN_REGISTER: "DUPLICATE_IN_REGISTER",
  DUPLICATE_IN_2B: "DUPLICATE_IN_2B",
  INVALID_GSTIN: "INVALID_GSTIN",
  INCOMPLETE_ROW: "INCOMPLETE_ROW",
};

// Header names people actually use, normalised (lower case, non-alphanumerics → single space).
const ALIASES = {
  invoice_no: ["invoice no", "invoice number", "invoice num", "inv no", "bill no", "bill number", "document number", "doc no", "invoice"],
  invoice_date: ["invoice date", "inv date", "bill date", "document date", "doc date", "date"],
  supplier_gstin: ["supplier gstin", "gstin of supplier", "gstin", "vendor gstin", "party gstin", "gstin uin of supplier", "gstin uin"],
  supplier_name: ["supplier name", "supplier", "vendor", "vendor name", "trade name", "trade legal name", "party name", "party"],
  taxable_value: ["taxable value", "taxable amount", "taxable", "taxable value rs", "taxable value inr"],
  igst: ["igst", "integrated tax", "igst amount", "integrated tax rs"],
  cgst: ["cgst", "central tax", "cgst amount", "central tax rs"],
  sgst: ["sgst", "state tax", "sgst amount", "sgst utgst", "state ut tax", "utgst", "state tax rs"],
  doc_type: ["document type", "doc type", "note type", "type of note", "note supply type", "voucher type", "type"],
};
const REQUIRED = ["invoice_no", "supplier_gstin", "taxable_value"];
const TAX_HEADS = ["igst", "cgst", "sgst"];
const AMOUNT_FIELDS = ["taxable_value", "igst", "cgst", "sgst"];

const normHeader = (h) => String(h).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

export function mapHeaders(headerCells) {
  const map = {};
  const used = new Set();
  const normed = headerCells.map(normHeader);
  for (const [field, names] of Object.entries(ALIASES)) {
    const wanted = [field.replace(/_/g, " "), ...names];
    for (const w of wanted) {
      const idx = normed.findIndex((h, i) => h === w && !used.has(i));
      if (idx >= 0) {
        map[field] = idx;
        used.add(idx);
        break;
      }
    }
  }
  return map;
}

/** Money string → integer paise, or null if it is not a number. Blank → 0. */
export function parseMoney(raw) {
  let s = String(raw ?? "").trim();
  if (s === "" || s === "-") return 0;
  let neg = false;
  if (/^\(.*\)$/.test(s)) {
    neg = true;
    s = s.slice(1, -1);
  }
  s = s.replace(/₹|rs\.?|inr/gi, "").replace(/[,\s]/g, "");
  if (s.startsWith("-")) {
    neg = !neg;
    s = s.slice(1);
  }
  if (!/^\d+(\.\d+)?$/.test(s) && !/^\.\d+$/.test(s)) return null;
  const [whole, frac = ""] = s.split(".");
  const f = (frac + "000").slice(0, 3);
  let paise = Number(whole || "0") * 100 + Number(f.slice(0, 2));
  if (Number(f[2]) >= 5) paise += 1; // round half up at the third decimal
  return neg ? -paise : paise;
}

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

/** Date string → YYYY-MM-DD, or null. Accepts DD-MM-YYYY, DD/MM/YYYY, DD.MM.YYYY, YYYY-MM-DD, DD-Mon-YYYY. */
export function parseDate(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  let d, m, y;
  let r;
  if ((r = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/))) [y, m, d] = [r[1], r[2], r[3]].map(Number);
  else if ((r = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/))) [d, m, y] = [r[1], r[2], r[3]].map(Number);
  else if ((r = s.match(/^(\d{1,2})[-\s/]([A-Za-z]{3})[A-Za-z]*[-\s/,]+(\d{2,4})$/))) {
    d = Number(r[1]);
    m = MONTHS[r[2].toLowerCase()];
    y = Number(r[3]);
  } else return null;
  if (y < 100) y += 2000;
  if (!m || m < 1 || m > 12 || d < 1 || d > 31) return null;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/**
 * Invoice-number key: ignores case, punctuation and leading zeros, but keeps the boundaries between
 * runs of digits and letters. "INV/2026/007" and "inv-2026-7" → "INV 2026 7"; "INV/20/257" → "INV 20 257"
 * stays different from "INV/2025/7" → "INV 2025 7".
 */
export function normInvoice(raw) {
  return (String(raw ?? "").toUpperCase().match(/[A-Z]+|\d+/g) ?? []).map((t) => (/^\d/.test(t) ? t.replace(/^0+(?=\d)/, "") : t)).join(" ");
}

/** Looser key that also ignores those boundaries ("SAH2627142" = "SAH/26-27/142"). Used only as a
 *  fallback when it picks out exactly one candidate, and the match is then flagged for a person. */
export const looseInvoice = (raw) => normInvoice(raw).replace(/ /g, "");
const bareInvoice = (raw) => String(raw ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
/** True when two invoice numbers agree once separators (and, per digit group, leading zeros) are ignored. */
export const looseSame = (a, b) => looseInvoice(a) === looseInvoice(b) || bareInvoice(a) === bareInvoice(b);

// GST rates in use (per cent of taxable value), including the 2025 slabs and special rates.
const GST_RATES = [0, 0.1, 0.25, 1, 1.5, 3, 5, 6, 7.5, 12, 18, 28, 40];

export const rupees = (paise) => Math.round(paise) / 100;
export const fmtINR = (paise) =>
  (paise < 0 ? "-" : "") + "₹" + (Math.abs(paise) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Read one side (register or 2B). Returns { ok:false, reason } for problems that must stop the run. */
export function loadSide(filePath, label) {
  const name = path.basename(filePath);
  if (!fs.existsSync(filePath)) return { ok: false, reason: `${label} file not found: ${filePath}` };
  if (!/\.(csv|txt)$/i.test(name)) return { ok: false, reason: `${label} file ${name} is not a CSV. Save it from Excel as CSV (UTF-8) first.` };
  const text = fs.readFileSync(filePath, "utf8");
  const { records } = parseCsv(text);
  const headerIdx = records.findIndex((r) => !isBlankRecord(r));
  if (headerIdx < 0) return { ok: false, reason: `${label} file ${name} is empty.` };
  const header = records[headerIdx];
  const map = mapHeaders(header.cells);
  const missing = REQUIRED.filter((f) => map[f] === undefined);
  if (missing.length)
    return {
      ok: false,
      reason: `${label} file ${name} has no column for: ${missing.join(", ")}. Found columns: ${header.cells.map((c) => c.trim()).join(" | ")}`,
    };
  if (!TAX_HEADS.some((t) => map[t] !== undefined))
    return { ok: false, reason: `${label} file ${name} has no tax column (need at least one of IGST, CGST, SGST).` };

  const rows = [];
  for (const rec of records.slice(headerIdx + 1)) {
    if (isBlankRecord(rec)) continue;
    const get = (f) => (map[f] === undefined ? "" : String(rec.cells[map[f]] ?? "").trim());
    const row = {
      file: name,
      row: rec.row,
      invoice_no: get("invoice_no"),
      invoice_date_raw: get("invoice_date"),
      invoice_date: parseDate(get("invoice_date")),
      supplier_gstin: get("supplier_gstin").toUpperCase().replace(/\s/g, ""),
      supplier_name: get("supplier_name"),
      problems: [],
    };
    for (const f of AMOUNT_FIELDS) {
      const raw = get(f);
      const v = parseMoney(raw);
      if (f === "taxable_value" && raw === "") row.problems.push("taxable value is blank");
      else if (v === null) row.problems.push(`${f} "${raw}" is not a number`);
      row[f] = v ?? 0;
    }
    // Credit notes: negative amounts, or a document-type column that says "credit". They reduce ITC.
    const amounts = AMOUNT_FIELDS.map((f) => row[f]).filter((v) => v !== 0);
    const saysCredit = /credit|\bcn\b|\bcdn\b/i.test(get("doc_type"));
    if (amounts.some((v) => v < 0) && amounts.some((v) => v > 0)) row.problems.push("mixes positive and negative amounts");
    else if (amounts.some((v) => v < 0) || saysCredit) {
      row.credit_note = true;
      for (const f of AMOUNT_FIELDS) row[f] = -Math.abs(row[f]);
    }
    if (!row.invoice_no) row.problems.push("invoice number is blank");
    if (!row.supplier_gstin) row.problems.push("supplier GSTIN is blank");
    row.tax = row.igst + row.cgst + row.sgst;
    rows.push(row);
  }
  if (!rows.length) return { ok: false, reason: `${label} file ${name} has a header but no data rows.` };
  if (rows.length > LIMITS.maxRows)
    return { ok: false, reason: `${label} file ${name} has ${rows.length} rows; the limit is ${LIMITS.maxRows}. Split it by month.` };
  const incomplete = rows.filter((r) => r.problems.length).length;
  if (incomplete / rows.length > LIMITS.maxIncompleteShare)
    return {
      ok: false,
      reason: `${label} file ${name}: ${incomplete} of ${rows.length} rows are incomplete or unreadable. The file looks malformed (wrong columns or wrong file?).`,
    };
  return { ok: true, name, rows, columns: Object.fromEntries(Object.entries(map).map(([f, i]) => [f, header.cells[i].trim()])) };
}

const src = (r) => `${r.file} row ${r.row}`;
const diffFields = (a, b) =>
  AMOUNT_FIELDS.filter((f) => Math.abs(a[f] - b[f]) > LIMITS.toleranceRupees * 100).map((f) => ({
    field: f,
    register: rupees(a[f]),
    gstr2b: rupees(b[f]),
    difference: rupees(a[f] - b[f]),
  }));

function publicRow(r) {
  return {
    source: src(r),
    document: r.credit_note ? "credit note" : "invoice",
    invoice_no: r.invoice_no,
    invoice_date: r.invoice_date ?? (r.invoice_date_raw || null),
    supplier_gstin: r.supplier_gstin,
    supplier_name: r.supplier_name,
    taxable_value: rupees(r.taxable_value),
    igst: rupees(r.igst),
    cgst: rupees(r.cgst),
    sgst: rupees(r.sgst),
    total_tax: rupees(r.tax),
  };
}

/** Reconcile two CSV files. Returns { status: "ok" | "stopped", ... }. */
export function reconcile(registerPath, gstr2bPath) {
  const reg = loadSide(registerPath, "Purchase register");
  const b2b = loadSide(gstr2bPath, "GSTR-2B");
  const stops = [reg, b2b].filter((s) => !s.ok).map((s) => s.reason);
  if (stops.length) return { status: "stopped", reasons: stops, files: { register: registerPath, gstr2b: gstr2bPath } };

  const findings = [];
  const add = (status, side, row, extra = {}) => findings.push({ status, side, ...publicRow(row), ...extra });
  const docKey = (r) => `${r.supplier_gstin}|${r.credit_note ? "CN" : "INV"}|${normInvoice(r.invoice_no)}`;
  const buyerState = inferBuyerState(reg.rows);
  const pair = (r, m, extraNotes = []) => {
    m.done = true;
    const notes = [...extraNotes];
    if (!extraNotes.length && m.invoice_no.trim().toUpperCase() !== r.invoice_no.trim().toUpperCase())
      notes.push(`invoice number written as "${r.invoice_no}" in the register and "${m.invoice_no}" in GSTR-2B`);
    if (r.invoice_date && m.invoice_date && r.invoice_date !== m.invoice_date) notes.push(`invoice date differs: ${r.invoice_date} vs ${m.invoice_date}`);
    notes.push(...taxChecks(r, buyerState));
    const diffs = diffFields(r, m);
    if (diffs.length) add(STATUS.VALUE_MISMATCH, "register", r, { matched_with: src(m), differences: diffs, notes });
    else add(STATUS.MATCHED, "register", r, { matched_with: src(m), notes });
  };

  // GSTR-2B side: index by supplier GSTIN + normalised invoice number; later repeats are duplicates.
  const index = new Map();
  for (const r of b2b.rows) {
    if (r.problems.length) {
      add(STATUS.INCOMPLETE_ROW, "gstr2b", r, { reason: r.problems.join("; ") });
      r.done = true;
      continue;
    }
    const key = docKey(r);
    const first = index.get(key);
    if (first) {
      add(STATUS.DUPLICATE_IN_2B, "gstr2b", r, { reason: `same supplier and invoice as ${src(first)}`, duplicate_of: src(first) });
      r.done = true;
      continue;
    }
    index.set(key, r);
  }

  const seen = new Map();
  const unmatchedReg = [];
  for (const r of reg.rows) {
    if (r.problems.length) {
      // Still claim its GSTR-2B counterpart (same GSTIN + invoice), so one problem is reported once.
      const m = r.supplier_gstin && r.invoice_no ? index.get(docKey(r)) : null;
      if (m && !m.done) m.done = true;
      add(STATUS.INCOMPLETE_ROW, "register", r, { reason: r.problems.join("; "), ...(m ? { matched_with: src(m) } : {}) });
      continue;
    }
    const gp = gstinProblem(r.supplier_gstin);
    if (gp) {
      const hint = b2b.rows.find((b) => !b.done && looseSame(b.invoice_no, r.invoice_no) && Math.abs(b.tax - r.tax) <= 100);
      add(STATUS.INVALID_GSTIN, "register", r, {
        reason: gp,
        ...(hint ? { possible_match: `${src(hint)} has the same invoice number and tax with GSTIN ${hint.supplier_gstin}` } : {}),
      });
      continue;
    }
    const key = docKey(r);
    if (seen.has(key)) {
      const first = seen.get(key);
      add(STATUS.DUPLICATE_IN_REGISTER, "register", r, { reason: `same supplier and invoice as ${src(first)}; booked twice`, duplicate_of: src(first) });
      continue;
    }
    seen.set(key, r);
    const m = index.get(key);
    if (!m || m.done) {
      unmatchedReg.push(r);
      continue;
    }
    pair(r, m);
  }

  // Fallback: an invoice number written without its separators ("SAH2627142" for "SAH/26-27/142").
  // Accept it only when exactly one unmatched GSTR-2B row of that supplier fits, and flag it.
  const stillUnmatched = [];
  for (const r of unmatchedReg) {
    const cands = b2b.rows.filter((b) => !b.done && b.supplier_gstin === r.supplier_gstin && !!b.credit_note === !!r.credit_note && looseSame(b.invoice_no, r.invoice_no));
    if (cands.length === 1) pair(r, cands[0], [`invoice number matched only after ignoring separators ("${r.invoice_no}" vs "${cands[0].invoice_no}"); confirm it is the same document`]);
    else stillUnmatched.push(r);
  }

  const leftover2b = b2b.rows.filter((b) => !b.done);
  for (const r of stillUnmatched) {
    const hint = leftover2b.find((b) => looseSame(b.invoice_no, r.invoice_no));
    add(STATUS.MISSING_IN_2B, "register", r, {
      reason: r.credit_note
        ? "credit note in the books that the supplier has not reported in GSTR-2B"
        : "supplier has not reported this invoice in GSTR-2B",
      notes: taxChecks(r, buyerState),
      ...(hint ? { possible_match: `${src(hint)} has the same invoice number under GSTIN ${hint.supplier_gstin}` } : {}),
    });
  }
  for (const b of leftover2b) add(STATUS.MISSING_IN_REGISTER, "gstr2b", b, { reason: "reported by the supplier but not booked in the purchase register" });

  findings.sort((a, b) => (a.side === b.side ? a.source.localeCompare(b.source, undefined, { numeric: true }) : a.side === "register" ? -1 : 1));
  return { status: "ok", files: { register: reg.name, gstr2b: b2b.name }, columns: { register: reg.columns, gstr2b: b2b.columns }, ...summarise(findings, reg, b2b), findings };
}

/** The buyer's state: the state of the suppliers who charge CGST+SGST (an intra-state supply). */
function inferBuyerState(rows) {
  const n = {};
  for (const r of rows) if (!r.problems.length && r.igst === 0 && r.cgst !== 0 && r.sgst !== 0) n[r.supplier_gstin.slice(0, 2)] = (n[r.supplier_gstin.slice(0, 2)] ?? 0) + 1;
  const best = Object.entries(n).sort((a, b) => b[1] - a[1])[0];
  return best && best[1] >= 2 ? best[0] : null;
}

/** Sanity checks on how the tax was charged. They never change a status: they add a note for a person. */
export function taxChecks(r, buyerState) {
  const out = [];
  const igst = Math.abs(r.igst), cgst = Math.abs(r.cgst), sgst = Math.abs(r.sgst), taxable = Math.abs(r.taxable_value);
  if (igst > 0 && (cgst > 0 || sgst > 0)) out.push("charges both IGST and CGST/SGST on one invoice");
  else if (Math.abs(cgst - sgst) > 100) out.push(`CGST ${fmtINR(cgst)} and SGST ${fmtINR(sgst)} should be equal`);
  const st = r.supplier_gstin.slice(0, 2);
  if (buyerState && igst > 0 && cgst === 0 && st === buyerState) out.push(`IGST charged by a supplier in the buyer's own state (${st}); expected CGST+SGST`);
  if (buyerState && igst === 0 && cgst > 0 && st !== buyerState) out.push(`CGST/SGST charged by a supplier in state ${st}, outside the buyer's state ${buyerState}; expected IGST`);
  if (taxable > 0 && igst + cgst + sgst > 0) {
    const rate = ((igst + cgst + sgst) / taxable) * 100;
    if (!GST_RATES.some((g) => Math.abs(rate - g) <= 0.1)) out.push(`tax is ${rate.toFixed(2)}% of the taxable value, which is not a GST rate`);
  }
  return out;
}

function summarise(findings, reg, b2b) {
  const sumTax = (st, keep = () => true) => findings.filter((f) => st.includes(f.status) && keep(f)).reduce((s, f) => s + Math.round(f.total_tax * 100), 0);
  const counts = Object.fromEntries(Object.values(STATUS).map((s) => [s, findings.filter((f) => f.status === s).length]));
  // A credit note in the books that the supplier has not reported yet still reduces the claim (the safe side).
  const pendingCredit = (f) => f.status === STATUS.MISSING_IN_2B && f.document === "credit note";
  const eligible = sumTax([STATUS.MATCHED]) + sumTax([STATUS.MISSING_IN_2B], pendingCredit);
  const atRisk = sumTax([STATUS.VALUE_MISMATCH, STATUS.MISSING_IN_2B, STATUS.INVALID_GSTIN], (f) => !pendingCredit(f));
  const notInBooks = sumTax([STATUS.MISSING_IN_REGISTER]);
  const needsHuman = findings.filter((f) => f.status !== STATUS.MATCHED || f.notes?.length).length;
  const followUp = {};
  for (const f of findings.filter((f) => [STATUS.MISSING_IN_2B, STATUS.VALUE_MISMATCH].includes(f.status))) {
    (followUp[f.supplier_gstin] ??= { supplier_gstin: f.supplier_gstin, supplier_name: f.supplier_name, invoices: [] }).invoices.push(f.source);
  }
  return {
    rows: { register: reg.rows.length, gstr2b: b2b.rows.length },
    counts,
    totals: {
      itc_in_books: rupees(eligible + atRisk),
      eligible_itc: rupees(eligible),
      itc_at_risk: rupees(atRisk),
      itc_not_in_books: rupees(notInBooks),
    },
    totals_rule: {
      itc_in_books: "eligible_itc + itc_at_risk",
      eligible_itc: "sum of register IGST+CGST+SGST over MATCHED rows (credit notes count as negative), less credit notes in the books that are MISSING_IN_2B",
      itc_at_risk: "sum of register IGST+CGST+SGST over VALUE_MISMATCH, MISSING_IN_2B (invoices only) and INVALID_GSTIN rows",
      itc_not_in_books: "sum of GSTR-2B IGST+CGST+SGST over MISSING_IN_REGISTER rows",
    },
    rows_needing_review: needsHuman,
    suppliers_to_follow_up: Object.values(followUp),
  };
}

/** Find the two input files in a case folder by name. */
export function findCaseFiles(dir) {
  const files = fs.readdirSync(dir).filter((f) => /\.(csv|txt|xlsx?)$/i.test(f));
  const pick = (re) => files.filter((f) => re.test(f));
  const b2b = pick(/2b|gstr|portal/i);
  const reg = pick(/regist|books|purchase|\bpr\b|ledger/i).filter((f) => !b2b.includes(f));
  if (b2b.length === 1 && reg.length === 1) return { ok: true, register: path.join(dir, reg[0]), gstr2b: path.join(dir, b2b[0]) };
  return {
    ok: false,
    reason: `Expected one purchase-register file (name contains "register") and one GSTR-2B file (name contains "2b") in ${dir}; found: ${files.join(", ") || "no CSV files"}.`,
  };
}
