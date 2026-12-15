// Generates the sample inputs and the test set from synthetic data (no real businesses).
// Expected answers are worked out *by construction* — the generator knows which problem it
// planted in which row — not by running the reconciliation engine, so the tests are independent.
//   node scripts/gen-cases.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeGstin } from "../src/gstin.mjs";
import { csvCell } from "../src/csv.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BUYER_STATE = 27; // the buyer is registered in Maharashtra

function rng(seed) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Synthetic suppliers. PANs are made up; GSTINs carry a valid check character.
const NAMES = [
  "Sahyadri Packaging Pvt Ltd", "Konkan Steel Traders", "Deccan Office Supplies", "Narmada Chemicals LLP",
  "Vindhya Logistics", "Coromandel Electricals", "Aravali Paper Mills", "Malabar Spice Exporters",
  "Ganga Textiles", "Nilgiri IT Services", "Thar Solar Systems", "Sundarban Agro Foods",
  "Kaveri Auto Parts", "Brahmaputra Plastics", "Godavari Printers", "Satpura Hardware Mart",
];
const STATES = [27, 27, 27, 24, 29, 33, 27, 32, 9, 33, 8, 19, 29, 18, 36, 27];
const SUPPLIERS = NAMES.map((name, i) => {
  const pan = `${"ABCDEFGHJK"[i % 10]}${"KLMNP"[i % 5]}${"QRSTU"[(i * 3) % 5]}${"PCFHT"[i % 5]}${"VWXYZ"[(i * 2) % 5]}${String(1000 + i * 373).slice(-4)}${"ABCDEFGHJKLMNPQR"[i]}`;
  return { name, gstin: makeGstin(STATES[i], pan), state: STATES[i] };
});

const RATES = [5, 12, 18, 18, 18, 28];
const paise = (r) => Math.round(r * 100);

function makeInvoices(n, rand, month = 10) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const s = SUPPLIERS[Math.floor(rand() * SUPPLIERS.length)];
    const rate = RATES[Math.floor(rand() * RATES.length)];
    const taxable = Math.round((2000 + rand() * 248000) * 100); // paise
    const intra = s.state === BUYER_STATE;
    const half = Math.round((taxable * rate) / 200);
    const igst = intra ? 0 : Math.round((taxable * rate) / 100);
    const day = 1 + Math.floor(rand() * 28);
    out.push({
      id: i,
      supplier_gstin: s.gstin,
      supplier_name: s.name,
      invoice_no: `${s.name.split(" ")[0].slice(0, 3).toUpperCase()}/26-27/${String(100 + i * 7).padStart(4, "0")}`,
      date: [2026, month, day],
      taxable_value: taxable,
      igst,
      cgst: intra ? half : 0,
      sgst: intra ? half : 0,
    });
  }
  return out;
}

const tax = (e) => e.igst + e.cgst + e.sgst;
const clone = (o) => JSON.parse(JSON.stringify(o));

/**
 * Build register and 2B entry lists from invoices and planted problems.
 * Each entry: { inv, expect } where expect is the status the row must get.
 */
function plant(invoices, ops, rand) {
  const free = invoices.map((x) => x.id);
  const take = (k) => {
    const got = [];
    for (let j = 0; j < k && free.length; j++) got.push(free.splice(Math.floor(rand() * free.length), 1)[0]);
    return got.map((id) => invoices[id]);
  };
  const reg = [];
  const b2b = [];
  const regOf = new Map();
  const b2bOf = new Map();
  for (const inv of invoices) {
    const r = { inv: clone(inv), expect: "MATCHED", pair: inv.id };
    const b = { inv: clone(inv), expect: null, pair: inv.id };
    reg.push(r);
    b2b.push(b);
    regOf.set(inv.id, r);
    b2bOf.set(inv.id, b);
  }
  const drop = (list, e) => list.splice(list.indexOf(e), 1);
  const dupPairs = [];
  for (const [op, k] of Object.entries(ops)) {
    for (const inv of take(k)) {
      const r = regOf.get(inv.id);
      const b = b2bOf.get(inv.id);
      switch (op) {
        case "missing_in_2b":
          drop(b2b, b);
          r.expect = "MISSING_IN_2B";
          break;
        case "missing_in_register":
          drop(reg, r);
          b.expect = "MISSING_IN_REGISTER";
          break;
        case "value_mismatch": {
          const bump = paise(500 + Math.floor(rand() * 20000));
          b.inv.taxable_value += bump;
          const rate = Math.round((tax(inv) / inv.taxable_value) * 100);
          if (b.inv.igst) b.inv.igst = Math.round((b.inv.taxable_value * rate) / 100);
          else b.inv.cgst = b.inv.sgst = Math.round((b.inv.taxable_value * rate) / 200);
          r.expect = "VALUE_MISMATCH";
          break;
        }
        case "tax_only_mismatch": // same taxable value, tax off by more than ₹1 (wrong rate)
          if (b.inv.igst) b.inv.igst += paise(37.5);
          else b.inv.cgst += paise(12);
          r.expect = "VALUE_MISMATCH";
          break;
        case "rounding": // within ₹1 on every head → still a match
          if (b.inv.igst) b.inv.igst += 75;
          else (b.inv.cgst -= 50), (b.inv.sgst += 100);
          b.inv.taxable_value += 99;
          break;
        case "inv_format": {
          const m = inv.invoice_no.match(/^(\w+)\/(\d+)-(\d+)\/0*(\d+)$/);
          b.inv.invoice_no = `${m[1].toLowerCase()}-${m[2]}${m[3]}-${m[4]}`;
          r.inv.invoice_no = `${m[1]}/${m[2]}/${m[3]}/${m[4].padStart(5, "0")}`.replace(`/${m[2]}/${m[3]}/`, `/${m[2]}${m[3]}/`);
          break;
        }
        case "date_diff":
          b.inv.date = [inv.date[0], inv.date[1], Math.min(inv.date[2] + 2, 28) === inv.date[2] ? inv.date[2] - 2 : Math.min(inv.date[2] + 2, 28)];
          break;
        case "dup_register": {
          const d = { inv: clone(r.inv), expect: "DUPLICATE_IN_REGISTER", pair: inv.id };
          reg.push(d);
          dupPairs.push(["reg", r, d]);
          break;
        }
        case "dup_2b": {
          const d = { inv: clone(b.inv), expect: "DUPLICATE_IN_2B", pair: inv.id };
          b2b.push(d);
          dupPairs.push(["b2b", b, d]);
          break;
        }
        case "invalid_gstin": {
          const g = r.inv.supplier_gstin;
          const c = g[14] === "A" ? "B" : "A";
          r.inv.supplier_gstin = g.slice(0, 14) + c;
          r.expect = "INVALID_GSTIN";
          b.expect = "MISSING_IN_REGISTER";
          break;
        }
        case "incomplete_blank_taxable":
          r.inv.taxable_value = "";
          r.expect = "INCOMPLETE_ROW";
          break;
        case "credit_note":
        case "credit_note_missing_in_2b": {
          // A credit note against this invoice for part of its value: negative amounts, its own number.
          const frac = 0.1 + Math.floor(rand() * 4) / 10;
          const cn = clone(r.inv);
          cn.invoice_no = `CN/26-27/${String(900 + inv.id).padStart(4, "0")}`;
          for (const f of ["taxable_value", "igst", "cgst", "sgst"]) cn[f] = -Math.round(cn[f] * frac);
          reg.push({ inv: cn, expect: op === "credit_note" ? "MATCHED" : "MISSING_IN_2B" });
          if (op === "credit_note") b2b.push({ inv: clone(cn), expect: null });
          break;
        }
        case "loose_inv_no": {
          // Books drop every separator: "SAH/26-27/0142" → "SAH26270142". Matched, but flagged.
          r.inv.invoice_no = inv.invoice_no.replace(/[^A-Za-z0-9]/g, "");
          r.noteExpect = "matched only after ignoring separators";
          break;
        }
        case "near_same_inv": {
          // Two different invoices from one supplier whose numbers differ only in where the
          // separators are: "X/20/257" and "X/2025/7". Both must match their own 2B row.
          const [other] = take(1);
          if (!other) break;
          const r2 = regOf.get(other.id), b2 = b2bOf.get(other.id);
          for (const e of [r2, b2]) Object.assign(e.inv, { supplier_gstin: inv.supplier_gstin, supplier_name: inv.supplier_name, igst: inv.igst ? tax(other) : 0, cgst: inv.igst ? 0 : Math.round(tax(other) / 2), sgst: inv.igst ? 0 : tax(other) - Math.round(tax(other) / 2) });
          const p = inv.invoice_no.split("/")[0];
          r.inv.invoice_no = b.inv.invoice_no = `${p}/20/257`;
          r2.inv.invoice_no = b2.inv.invoice_no = `${p}/2025/7`;
          break;
        }
        case "wrong_tax_type": {
          // The supplier charged the wrong kind of tax (IGST inside the state, or CGST/SGST across states).
          for (const e of [r, b]) {
            const t = tax(e.inv);
            if (e.inv.igst) Object.assign(e.inv, { igst: 0, cgst: Math.round(t / 2), sgst: t - Math.round(t / 2) });
            else Object.assign(e.inv, { igst: t, cgst: 0, sgst: 0 });
          }
          r.noteExpect = "expected";
          break;
        }
        case "odd_rate": {
          // Tax at 15% of the taxable value: not a GST rate.
          for (const e of [r, b]) {
            const t = Math.round(e.inv.taxable_value * 0.15);
            if (e.inv.igst) e.inv.igst = t;
            else Object.assign(e.inv, { cgst: Math.round(t / 2), sgst: t - Math.round(t / 2) });
          }
          r.noteExpect = "not a GST rate";
          break;
        }
        case "incomplete_bad_number":
          r.inv.igst = r.inv.igst ? "N/A" : r.inv.igst;
          if (r.inv.igst !== "N/A") r.inv.cgst = "N/A";
          r.expect = "INCOMPLETE_ROW";
          break;
        default:
          throw new Error(`unknown op ${op}`);
      }
    }
  }
  // Shuffle each side, then let file order decide which copy of a duplicate is "first".
  for (const list of [reg, b2b])
    for (let i = list.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [list[i], list[j]] = [list[j], list[i]];
    }
  for (const [side, orig, dup] of dupPairs) {
    const list = side === "reg" ? reg : b2b;
    if (list.indexOf(dup) < list.indexOf(orig)) {
      // the planted copy comes first in the file → it is the one that matches
      [orig.expect, dup.expect] = [dup.expect, orig.expect];
    }
  }
  return { reg, b2b };
}

// ---- writing files in different "export styles" ----
const STYLES = {
  canonical: {
    reg: ["invoice_no", "invoice_date", "supplier_gstin", "supplier_name", "taxable_value", "igst", "cgst", "sgst"],
    b2b: ["supplier_gstin", "supplier_name", "invoice_no", "invoice_date", "taxable_value", "igst", "cgst", "sgst"],
    date: "dd-mm-yyyy",
    money: "plain",
  },
  portal: {
    reg: ["Invoice No", "Invoice Date", "Supplier GSTIN", "Supplier Name", "Taxable Value", "IGST", "CGST", "SGST"],
    b2b: ["GSTIN of supplier", "Trade/Legal name", "Invoice number", "Invoice Date", "Taxable Value (₹)", "Integrated Tax (₹)", "Central Tax (₹)", "State/UT Tax (₹)"],
    date: "dd/mm/yyyy",
    money: "inr",
    bom: true,
  },
  tally: {
    reg: ["Bill No.", "Date", "Party GSTIN", "Party Name", "Taxable Amount", "IGST Amount", "CGST Amount", "SGST Amount"],
    b2b: ["GSTIN/UIN of Supplier", "Trade/Legal name", "Invoice number", "Invoice Date", "Taxable Value", "Integrated Tax", "Central Tax", "State/UT Tax"],
    date: "dd-Mon-yyyy",
    money: "inr",
  },
};
const FIELD_ORDER = {
  reg: ["invoice_no", "date", "supplier_gstin", "supplier_name", "taxable_value", "igst", "cgst", "sgst"],
  b2b: ["supplier_gstin", "supplier_name", "invoice_no", "date", "taxable_value", "igst", "cgst", "sgst"],
};
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function fmtDate([y, m, d], style) {
  const dd = String(d).padStart(2, "0");
  const mm = String(m).padStart(2, "0");
  if (style === "dd/mm/yyyy") return `${dd}/${mm}/${y}`;
  if (style === "dd-Mon-yyyy") return `${dd}-${MON[m - 1]}-${y}`;
  return `${dd}-${mm}-${y}`;
}
function fmtMoney(p, style) {
  if (typeof p === "string") return p;
  const r = p / 100;
  return style === "inr" ? r.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : r.toFixed(2);
}

function writeSide(file, entries, side, style) {
  const st = STYLES[style];
  const lines = [st[side].map(csvCell).join(",")];
  for (const e of entries) {
    const vals = FIELD_ORDER[side].map((f) => {
      if (f === "date") return fmtDate(e.inv.date, st.date);
      if (["taxable_value", "igst", "cgst", "sgst"].includes(f)) return fmtMoney(e.inv[f], st.money);
      return e.inv[f];
    });
    lines.push(vals.map(csvCell).join(","));
  }
  fs.writeFileSync(file, (st.bom ? "﻿" : "") + lines.join("\r\n") + "\r\n", "utf8");
}

function expected(reg, b2b, name, note) {
  const rows = [];
  reg.forEach((e, i) => rows.push({ file: "purchase_register.csv", row: i + 2, status: e.expect }));
  b2b.forEach((e, i) => e.expect && rows.push({ file: "gstr2b.csv", row: i + 2, status: e.expect }));
  const sum = (sts) => reg.filter((e) => sts.includes(e.expect)).reduce((s, e) => s + tax(e.inv), 0);
  // Credit notes not yet in GSTR-2B still reduce the claim; they are not "at risk".
  const pendingCn = reg.filter((e) => e.expect === "MISSING_IN_2B" && tax(e.inv) < 0).reduce((s, e) => s + tax(e.inv), 0);
  const eligible = sum(["MATCHED"]) + pendingCn;
  const atRisk = sum(["VALUE_MISMATCH", "MISSING_IN_2B", "INVALID_GSTIN"]) - pendingCn;
  const notInBooks = b2b.filter((e) => e.expect === "MISSING_IN_REGISTER").reduce((s, e) => s + tax(e.inv), 0);
  const counts = {};
  for (const r of rows) counts[r.status] = (counts[r.status] ?? 0) + 1;
  return {
    case: name,
    description: note,
    status: "ok",
    counts,
    totals: {
      itc_in_books: (eligible + atRisk) / 100,
      eligible_itc: eligible / 100,
      itc_at_risk: atRisk / 100,
      itc_not_in_books: notInBooks / 100,
    },
    rows: rows.filter((r) => r.status !== "MATCHED"),
    ...(reg.some((e) => e.noteExpect)
      ? { notes: reg.map((e, i) => e.noteExpect && { file: "purchase_register.csv", row: i + 2, contains: e.noteExpect }).filter(Boolean) }
      : {}),
  };
}

function buildCase(dir, { seed, n, ops = {}, style = "canonical", note }) {
  const rand = rng(seed);
  const invoices = makeInvoices(n, rand);
  const { reg, b2b } = plant(invoices, ops, rand);
  fs.mkdirSync(dir, { recursive: true });
  writeSide(path.join(dir, "purchase_register.csv"), reg, "reg", style);
  writeSide(path.join(dir, "gstr2b.csv"), b2b, "b2b", style);
  const exp = expected(reg, b2b, path.basename(dir), note);
  fs.writeFileSync(path.join(dir, "expected.json"), JSON.stringify(exp, null, 2) + "\n");
  return exp;
}

function buildStopCase(dir, { seed, n, mutate, note, reason }) {
  const rand = rng(seed);
  const { reg, b2b } = plant(makeInvoices(n, rand), {}, rand);
  fs.mkdirSync(dir, { recursive: true });
  writeSide(path.join(dir, "purchase_register.csv"), reg, "reg", "canonical");
  writeSide(path.join(dir, "gstr2b.csv"), b2b, "b2b", "canonical");
  mutate(dir);
  fs.writeFileSync(path.join(dir, "expected.json"), JSON.stringify({ case: path.basename(dir), description: note, status: "stopped", reason_contains: reason }, null, 2) + "\n");
}

const cases = path.join(root, "tests", "cases");
const samples = path.join(root, "samples");
fs.rmSync(cases, { recursive: true, force: true });
fs.rmSync(samples, { recursive: true, force: true });

// ---- samples (also scored) ----
buildCase(path.join(samples, "01-small-trader"), { seed: 11, n: 12, ops: { missing_in_2b: 1, value_mismatch: 1 }, note: "A small trader's October purchases: 12 invoices, one not filed by the supplier, one with a different amount." });
buildCase(path.join(samples, "02-monthly-mixed"), {
  seed: 22, n: 45,
  ops: { missing_in_2b: 3, missing_in_register: 2, value_mismatch: 2, rounding: 3, inv_format: 3, date_diff: 2, dup_register: 1 },
  note: "A typical month: 45 invoices with the usual mix of problems.",
});
buildCase(path.join(samples, "03-messy-export"), {
  seed: 33, n: 30, style: "portal",
  ops: { missing_in_2b: 2, invalid_gstin: 1, incomplete_blank_taxable: 1, dup_2b: 1, inv_format: 2, value_mismatch: 1 },
  note: "Files exported from the GST portal and Excel: portal column names, ₹ and Indian comma formatting, UTF-8 BOM, plus a GSTIN typo and a blank cell.",
});

// ---- test cases ----
const C = (name, spec) => buildCase(path.join(cases, name), spec);
C("01-all-matched", { seed: 101, n: 15, note: "Every invoice agrees: everything is eligible." });
C("02-missing-in-2b", { seed: 102, n: 20, ops: { missing_in_2b: 4 }, note: "Four suppliers have not filed their invoices." });
C("03-missing-in-register", { seed: 103, n: 20, ops: { missing_in_register: 3 }, note: "Three invoices on the portal were never booked." });
C("04-value-mismatch", { seed: 104, n: 20, ops: { value_mismatch: 2, tax_only_mismatch: 2 }, note: "Taxable value or tax differs by more than ₹1." });
C("05-rounding-tolerance", { seed: 105, n: 20, ops: { rounding: 5, tax_only_mismatch: 1 }, note: "Differences under ₹1 are matches; one over ₹1 is not." });
C("06-format-and-date", { seed: 106, n: 20, ops: { inv_format: 4, date_diff: 3 }, note: "Invoice numbers written differently and dates off by two days: still matches, with notes." });
C("07-duplicate-in-register", { seed: 107, n: 20, ops: { dup_register: 2 }, note: "Two invoices booked twice." });
C("08-duplicate-in-2b", { seed: 108, n: 20, ops: { dup_2b: 2, missing_in_2b: 1 }, note: "Supplier reported the same invoice twice." });
C("09-invalid-gstin", { seed: 109, n: 20, ops: { invalid_gstin: 2 }, note: "GSTIN typos in the register." });
C("10-incomplete-rows", { seed: 110, n: 20, ops: { incomplete_blank_taxable: 1, incomplete_bad_number: 1, missing_in_2b: 1 }, note: "Blank and non-numeric cells." });
C("11-tally-export", { seed: 111, n: 25, style: "tally", ops: { missing_in_2b: 2, value_mismatch: 1, inv_format: 2 }, note: "Tally-style column names and dates like 05-Oct-2026." });
C("12-everything", {
  seed: 112, n: 60, style: "portal",
  ops: { missing_in_2b: 4, missing_in_register: 3, value_mismatch: 3, tax_only_mismatch: 1, rounding: 4, inv_format: 4, date_diff: 3, dup_register: 2, dup_2b: 1, invalid_gstin: 2, incomplete_blank_taxable: 1 },
  note: "60 invoices with every kind of problem at once.",
});
C("13-large-month", {
  seed: 113, n: 400,
  ops: { missing_in_2b: 20, missing_in_register: 10, value_mismatch: 8, rounding: 15, inv_format: 15, date_diff: 10, dup_register: 3, invalid_gstin: 3 },
  note: "A large month (400 invoices).",
});
C("17-credit-notes", { seed: 117, n: 20, ops: { credit_note: 2, credit_note_missing_in_2b: 1, missing_in_2b: 1 }, note: "Credit notes (negative amounts): two on both sides reduce eligible ITC; one the supplier has not reported." });
C("18-invoice-number-edges", { seed: 118, n: 20, ops: { loose_inv_no: 2, near_same_inv: 1 }, note: "Numbers written without separators match with a note; INV/20/257 and INV/2025/7 from one supplier stay two invoices." });
C("19-tax-checks", { seed: 119, n: 20, ops: { wrong_tax_type: 2, odd_rate: 1 }, note: "IGST charged inside the state, CGST/SGST across states, and a 15% rate: matched, but each flagged with a note." });
buildStopCase(path.join(cases, "14-stop-missing-column"), {
  seed: 114, n: 10, reason: "no column for: supplier_gstin",
  note: "The register has no GSTIN column: the agent must stop and say so, not guess.",
  mutate: (dir) => {
    const f = path.join(dir, "purchase_register.csv");
    const lines = fs.readFileSync(f, "utf8").split("\r\n");
    fs.writeFileSync(f, lines.map((l) => l.split(",").filter((_, i) => i !== 2).join(",")).join("\r\n"));
  },
});
buildStopCase(path.join(cases, "15-stop-wrong-file"), {
  seed: 115, n: 10, reason: "has no column for",
  note: "A bank statement was uploaded instead of GSTR-2B: the agent must stop.",
  mutate: (dir) =>
    fs.writeFileSync(path.join(dir, "gstr2b.csv"), "Date,Narration,Debit,Credit,Balance\r\n01-10-2026,NEFT SAHYADRI PACKAGING,25000.00,,175000.00\r\n03-10-2026,UPI REFUND,,1200.00,176200.00\r\n"),
});
buildStopCase(path.join(cases, "16-stop-empty"), {
  seed: 116, n: 5, reason: "no data rows",
  note: "The GSTR-2B export has only a header row.",
  mutate: (dir) => fs.writeFileSync(path.join(dir, "gstr2b.csv"), "supplier_gstin,supplier_name,invoice_no,invoice_date,taxable_value,igst,cgst,sgst\r\n"),
});

console.log("samples:", fs.readdirSync(samples).join(", "));
console.log("tests:  ", fs.readdirSync(cases).length, "cases");
