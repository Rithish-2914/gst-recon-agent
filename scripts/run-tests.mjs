// Scores the reconciliation on every case in samples/ and tests/cases/ against expected.json.
//   npm test                 → engine only (fast, no model calls)
// A case passes when: the stop/ok decision is right, every total is within ₹1, the count of each
// status is exact, and every flagged row is reported with the right status at the right row.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { reconcile, findCaseFiles } from "../src/engine.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dirs = ["samples", path.join("tests", "cases")]
  .flatMap((d) => fs.readdirSync(path.join(root, d)).map((c) => path.join(root, d, c)))
  .filter((d) => fs.existsSync(path.join(d, "expected.json")));

export function checkResult(res, exp) {
  const errs = [];
  if (exp.status === "stopped") {
    if (res.status !== "stopped") errs.push("should have stopped, but it reconciled");
    else if (exp.reason_contains && !res.reasons.join(" ").includes(exp.reason_contains)) errs.push(`stop reason lacks "${exp.reason_contains}": ${res.reasons.join(" ")}`);
    return errs;
  }
  if (res.status !== "ok") return [`stopped unexpectedly: ${res.reasons?.join(" ")}`];
  for (const [k, v] of Object.entries(exp.totals)) if (Math.abs((res.totals[k] ?? NaN) - v) > 1) errs.push(`${k}: got ${res.totals[k]}, expected ${v}`);
  const got = Object.fromEntries(Object.entries(res.counts).filter(([, n]) => n));
  for (const s of new Set([...Object.keys(got), ...Object.keys(exp.counts)]))
    if ((got[s] ?? 0) !== (exp.counts[s] ?? 0)) errs.push(`count ${s}: got ${got[s] ?? 0}, expected ${exp.counts[s] ?? 0}`);
  const flagged = new Map(res.findings.filter((f) => f.status !== "MATCHED").map((f) => [f.source, f.status]));
  for (const r of exp.rows) {
    const key = `${r.file} row ${r.row}`;
    if (flagged.get(key) !== r.status) errs.push(`${key}: got ${flagged.get(key) ?? "MATCHED/none"}, expected ${r.status}`);
    flagged.delete(key);
  }
  for (const [k, s] of flagged) errs.push(`${k}: flagged ${s} but expected MATCHED`);
  for (const n of exp.notes ?? []) {
    const f = res.findings.find((x) => x.source === `${n.file} row ${n.row}`);
    if (!f?.notes?.some((t) => t.includes(n.contains))) errs.push(`${n.file} row ${n.row}: expected a note containing "${n.contains}"`);
  }
  return errs;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let pass = 0;
  const t0 = Date.now();
  for (const d of dirs) {
    const exp = JSON.parse(fs.readFileSync(path.join(d, "expected.json"), "utf8"));
    const files = findCaseFiles(d);
    const res = files.ok ? reconcile(files.register, files.gstr2b) : { status: "stopped", reasons: [files.reason] };
    const errs = checkResult(res, exp);
    if (!errs.length) pass++;
    const label = path.relative(root, d).replace(/\\/g, "/");
    console.log(`${errs.length ? "FAIL" : "PASS"}  ${label.padEnd(40)} ${exp.status === "stopped" ? "(must stop)" : `eligible ₹${exp.totals.eligible_itc}  at risk ₹${exp.totals.itc_at_risk}`}`);
    for (const e of errs.slice(0, 8)) console.log(`        - ${e}`);
    if (errs.length > 8) console.log(`        - ... ${errs.length - 8} more`);
  }
  console.log(`\nScore: ${pass}/${dirs.length} cases correct (${((100 * pass) / dirs.length).toFixed(0)}%) in ${Date.now() - t0} ms`);
  process.exit(pass === dirs.length ? 0 : 1);
}
