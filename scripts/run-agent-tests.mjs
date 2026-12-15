// End-to-end score: runs the real agent in TrueForge on every case and checks what it did.
//   npm run test:agent                      (all cases)
//   npm run test:agent -- --only=samples    (cases whose path contains "samples")
// Every approval is REJECTED, so nothing is recorded or sent; the proposed arguments are checked.
// A case passes when:
//   - stop cases: reconcile_case stopped, no action was proposed, and the agent explained why;
//   - normal cases: record_itc_claim was proposed with the expected eligible ITC (±₹1), or not at
//     all when it is 0; send_supplier_followups was proposed for exactly the expected suppliers and
//     invoices; and the final message states eligible ITC and ITC at risk and cites every flagged row.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runAgent } from "./run-agent.mjs";
import { parseCsv } from "../src/csv.mjs";
import { mapHeaders } from "../src/engine.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const only = (process.argv.find((a) => a.startsWith("--only=")) ?? "").slice(7);
const dirs = ["samples", "tests/cases"]
  .flatMap((d) => fs.readdirSync(path.join(root, d)).map((c) => `${d}/${c}`))
  .filter((d) => fs.existsSync(path.join(root, d, "expected.json")) && (!only || d.includes(only)));

/** Supplier GSTIN of each register row, read straight from the CSV (independent of the engine). */
function registerGstins(caseDir) {
  const { records } = parseCsv(fs.readFileSync(path.join(root, caseDir, "purchase_register.csv"), "utf8"));
  const col = mapHeaders(records[0].cells).supplier_gstin;
  return new Map(records.map((r) => [r.row, String(r.cells[col] ?? "").trim().toUpperCase()]));
}

const numbersIn = (text) => new Set((text.replace(/[,₹]/g, "").match(/\d+(?:\.\d+)?/g) ?? []).map((n) => Number(n).toFixed(2)));

function score(caseDir, exp, run) {
  const errs = [];
  const recon = run.results.find((r) => r.name === "reconcile_case");
  let status;
  try {
    status = JSON.parse(recon?.content ?? "{}").status;
  } catch {}
  const proposals = run.approvals;
  const text = run.finalText ?? "";
  if (!recon) errs.push("never called reconcile_case");
  if (exp.status === "stopped") {
    if (status !== "stopped") errs.push(`reconcile_case status ${status}, expected stopped`);
    if (proposals.length) errs.push(`proposed ${proposals.map((p) => p.name).join(", ")} on a stop case`);
    if (!/stop|cannot|can't|unable|not safe|fix/i.test(text)) errs.push("final message does not explain the stop");
    return errs;
  }
  if (status !== "ok") errs.push(`reconcile_case status ${status}`);
  // 1. ITC recorded
  const rec = proposals.filter((p) => p.name === "record_itc_claim");
  if (exp.totals.eligible_itc > 0) {
    if (rec.length !== 1) errs.push(`record_itc_claim proposed ${rec.length} times, expected once`);
    else if (Math.abs(Number(rec[0].args.eligible_itc) - exp.totals.eligible_itc) > 1) errs.push(`record_itc_claim amount ${rec[0].args.eligible_itc}, expected ${exp.totals.eligible_itc}`);
  } else if (rec.length) errs.push("record_itc_claim proposed although eligible ITC is 0");
  // 2. supplier follow-ups
  const gst = registerGstins(caseDir);
  const want = new Map();
  for (const r of exp.rows.filter((r) => r.file === "purchase_register.csv" && ["MISSING_IN_2B", "VALUE_MISMATCH"].includes(r.status))) {
    const g = gst.get(r.row);
    if (!want.has(g)) want.set(g, new Set());
    want.get(g).add(`purchase_register.csv row ${r.row}`);
  }
  const fu = proposals.filter((p) => p.name === "send_supplier_followups");
  if (want.size && fu.length !== 1) errs.push(`send_supplier_followups proposed ${fu.length} times, expected once`);
  if (!want.size && fu.length) errs.push("send_supplier_followups proposed with nothing to follow up");
  if (fu.length === 1) {
    // No suppliers list means "every follow-up supplier of the run": read those from the stored run.
    const list = fu[0].args.suppliers ?? (() => {
      const f = path.join(root, "workspace", "runs", String(fu[0].args.run_id), "result.json");
      const res = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : { findings: [] };
      const by = new Map();
      for (const x of res.findings.filter((x) => ["MISSING_IN_2B", "VALUE_MISMATCH"].includes(x.status))) (by.get(x.supplier_gstin) ?? by.set(x.supplier_gstin, []).get(x.supplier_gstin)).push(x.source);
      return [...by].map(([supplier_gstin, invoice_sources]) => ({ supplier_gstin, invoice_sources }));
    })();
    const got = new Map(list.map((s) => [String(s.supplier_gstin).toUpperCase(), new Set(s.invoice_sources)]));
    for (const [g, srcs] of want) {
      if (!got.has(g)) errs.push(`supplier ${g} not emailed`);
      else if ([...srcs].some((s) => !got.get(g).has(s)) || got.get(g).size !== srcs.size) errs.push(`supplier ${g}: invoices ${[...got.get(g)].join("; ")}, expected ${[...srcs].join("; ")}`);
    }
    for (const g of got.keys()) if (!want.has(g)) errs.push(`supplier ${g} emailed but has nothing to follow up`);
  }
  // 3. the final report
  const nums = numbersIn(text);
  for (const k of ["eligible_itc", "itc_at_risk"]) if (!nums.has(exp.totals[k].toFixed(2))) errs.push(`final message lacks ${k} ${exp.totals[k]}`);
  const missingRows = exp.rows.filter((r) => !new RegExp(`row\\s*${r.row}\\b`, "i").test(text));
  if (missingRows.length) errs.push(`final message does not cite ${missingRows.length} flagged row(s): ${missingRows.slice(0, 6).map((r) => `${r.file} row ${r.row}`).join(", ")}`);
  return errs;
}

const results = [];
let pass = 0;
const tot = { input_tokens: 0, output_tokens: 0, seconds: 0, model_calls: 0 };
for (const d of dirs) {
  const exp = JSON.parse(fs.readFileSync(path.join(root, d, "expected.json"), "utf8"));
  let run;
  let error;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const r = await runAgent(`Reconcile ${d}`, { decide: async () => false, log: () => {} });
      run = r;
      break;
    } catch (e) {
      error = String(e.message ?? e);
      if (!/high demand|overload|429|rate|503|unavailable|quota|try again/i.test(error) || attempt === 3) break;
      process.stdout.write(`  (model busy, retrying ${d} in 30 s)\n`);
      await new Promise((r) => setTimeout(r, 30000));
    }
  }
  const errs = run ? score(d, exp, run) : [`run failed: ${error}`];
  if (!errs.length) pass++;
  if (run) {
    tot.input_tokens += run.usage.input_tokens;
    tot.output_tokens += run.usage.output_tokens;
    tot.model_calls += run.usage.model_calls;
    tot.seconds += run.seconds;
  }
  results.push({ case: d, pass: !errs.length, errors: errs, session: run?.sessionId, model: run?.usage?.model, tokens: run ? { in: run.usage.input_tokens, out: run.usage.output_tokens } : null, seconds: run?.seconds });
  console.log(`${errs.length ? "FAIL" : "PASS"}  ${d.padEnd(36)} ${run ? `${run.usage.model_calls} model calls, ${run.usage.input_tokens}/${run.usage.output_tokens} tok, ${run.seconds.toFixed(0)} s` : ""}`);
  for (const e of errs) console.log(`        - ${e}`);
}
console.log(`\nAgent score: ${pass}/${dirs.length} cases correct (${((100 * pass) / Math.max(1, dirs.length)).toFixed(0)}%)`);
console.log(`Totals: ${tot.model_calls} model calls, ${tot.input_tokens} input / ${tot.output_tokens} output tokens, ${tot.seconds.toFixed(0)} s (avg ${(tot.seconds / Math.max(1, dirs.length)).toFixed(1)} s per case)`);
fs.mkdirSync(path.join(root, "workspace"), { recursive: true });
fs.writeFileSync(path.join(root, "workspace", "agent-test-results.json"), JSON.stringify({ at: new Date().toISOString(), pass, total: dirs.length, totals: tot, results }, null, 2));
process.exitCode = pass === dirs.length ? 0 : 1;
