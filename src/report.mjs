// Human-readable outputs of a reconciliation run: a Markdown report and a findings CSV.
// Both are rendered from the engine's result, so the numbers in them are never typed by a model.
import { toCsv } from "./csv.mjs";

const inr = (r) => "₹" + Number(r).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const ORDER = ["VALUE_MISMATCH", "MISSING_IN_2B", "INVALID_GSTIN", "DUPLICATE_IN_REGISTER", "INCOMPLETE_ROW", "MISSING_IN_REGISTER", "DUPLICATE_IN_2B"];
const WHAT_TO_DO = {
  VALUE_MISMATCH: "Ask the supplier to amend GSTR-1, or correct the booking. ITC is held until it agrees.",
  MISSING_IN_2B: "Supplier has not filed this invoice or credit note. Follow up; an unfiled credit note still reduces the claim.",
  INVALID_GSTIN: "Fix the GSTIN in the books (check the possible match).",
  DUPLICATE_IN_REGISTER: "Booked twice. Reverse the duplicate entry; it is not counted.",
  INCOMPLETE_ROW: "Fill the blank or unreadable cell, then re-run. Not counted.",
  MISSING_IN_REGISTER: "On the portal but not in the books. Book it if the purchase is genuine.",
  DUPLICATE_IN_2B: "Reported twice by the supplier. Only the first is used.",
};

/** The totals table alone, rendered from the result, for the agent to paste unchanged. */
export function totalsTable(res) {
  const t = res.totals, r = res.totals_rule;
  return [
    "| Figure | Amount | Rule |",
    "|---|---:|---|",
    `| **Eligible ITC** | **${inr(t.eligible_itc)}** | ${r.eligible_itc} |`,
    `| ITC at risk | ${inr(t.itc_at_risk)} | ${r.itc_at_risk} |`,
    `| ITC in books | ${inr(t.itc_in_books)} | ${r.itc_in_books} |`,
    `| ITC on the portal, not in books | ${inr(t.itc_not_in_books)} | ${r.itc_not_in_books} |`,
  ].join("\n");
}

export function renderMarkdown(runId, res) {
  if (res.status === "stopped")
    return `# GST ITC reconciliation ${runId}: STOPPED\n\nThe inputs could not be reconciled safely:\n\n${res.reasons.map((r) => `- ${r}`).join("\n")}\n`;
  const t = res.totals;
  const out = [
    `# GST ITC reconciliation ${runId}`,
    "",
    `Inputs: \`${res.files.register}\` (${res.rows.register} rows) vs \`${res.files.gstr2b}\` (${res.rows.gstr2b} rows). Tolerance ₹1 per field.`,
    "",
    "| Figure | Amount | Rule |",
    "|---|---:|---|",
    `| ITC in books | ${inr(t.itc_in_books)} | ${res.totals_rule.itc_in_books} |`,
    `| **Eligible ITC** | **${inr(t.eligible_itc)}** | ${res.totals_rule.eligible_itc} |`,
    `| ITC at risk | ${inr(t.itc_at_risk)} | ${res.totals_rule.itc_at_risk} |`,
    `| ITC on portal, not in books | ${inr(t.itc_not_in_books)} | ${res.totals_rule.itc_not_in_books} |`,
    "",
    "| Status | Rows |",
    "|---|---:|",
    ...Object.entries(res.counts).filter(([, n]) => n).map(([s, n]) => `| ${s} | ${n} |`),
    "",
  ];
  for (const s of ORDER) {
    const fs = res.findings.filter((f) => f.status === s);
    if (!fs.length) continue;
    out.push(`## ${s} (${fs.length})`, "", WHAT_TO_DO[s], "", "| Source | Invoice | Supplier GSTIN | Tax | Detail |", "|---|---|---|---:|---|");
    for (const f of fs) out.push(`| ${f.source} | ${f.invoice_no} | ${f.supplier_gstin} | ${inr(f.total_tax)} | ${detail(f).replace(/\|/g, "/")} |`);
    out.push("");
  }
  const noted = res.findings.filter((f) => f.status === "MATCHED" && f.notes?.length);
  if (noted.length) {
    out.push(`## Matched with notes (${noted.length})`, "", "| Source | Matched with | Note |", "|---|---|---|");
    for (const f of noted) out.push(`| ${f.source} | ${f.matched_with} | ${f.notes.join("; ")} |`);
    out.push("");
  }
  return out.join("\n");
}

export function detail(f) {
  const parts = [];
  if (f.differences) parts.push(f.differences.map((d) => `${d.field}: books ${d.register} vs 2B ${d.gstr2b} (diff ${d.difference})`).join("; "));
  if (f.reason) parts.push(f.reason);
  if (f.possible_match) parts.push(`possible match: ${f.possible_match}`);
  if (f.matched_with && f.status !== "MATCHED") parts.push(`2B: ${f.matched_with}`);
  if (f.notes?.length) parts.push(f.notes.join("; "));
  return parts.join(" | ");
}

export function renderCsv(res) {
  if (res.status !== "ok") return "";
  return toCsv(
    ["status", "source", "invoice_no", "invoice_date", "supplier_gstin", "supplier_name", "taxable_value", "igst", "cgst", "sgst", "total_tax", "detail"],
    res.findings.map((f) => [f.status, f.source, f.invoice_no, f.invoice_date, f.supplier_gstin, f.supplier_name, f.taxable_value, f.igst, f.cgst, f.sgst, f.total_tax, detail(f)]),
  );
}
