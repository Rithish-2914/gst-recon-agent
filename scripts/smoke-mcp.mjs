// Calls every MCP tool over HTTP the way TrueForge does, without a model. Uses a throwaway port.
//   node scripts/smoke-mcp.mjs
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startHttp, ROOT } from "../src/server.mjs";

const port = 7499;
const token = "smoke-test-token";
const srv = await startHttp({ port, token });
const client = new Client({ name: "smoke", version: "0" });
await client.connect(new StreamableHTTPClientTransport(new URL(`http://localhost:${port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));

const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  const t = r.content[0].text;
  let j;
  try {
    j = JSON.parse(t);
  } catch {
    j = t;
  }
  return { error: !!r.isError, body: j };
};
const ok = (cond, msg) => {
  console.log(`${cond ? "ok  " : "FAIL"} ${msg}`);
  if (!cond) process.exitCode = 1;
};

const tools = (await client.listTools()).tools.map((t) => t.name);
ok(tools.length === 7, `7 tools listed: ${tools.join(", ")}`);
const cases = await call("list_cases");
ok(cases.body.cases.some((c) => c.case_folder === "samples/01-small-trader"), "list_cases sees the samples");

const r = await call("reconcile_case", { case_folder: "samples/01-small-trader" });
const exp = JSON.parse(fs.readFileSync(path.join(ROOT, "samples/01-small-trader/expected.json"), "utf8"));
ok(r.body.status === "ok" && r.body.totals_inr.eligible_itc === exp.totals.eligible_itc, `reconcile_case eligible ITC ₹${r.body.totals_inr?.eligible_itc}`);
const runId = r.body.run_id;

const ins = await call("inspect_file", { file: "samples/03-messy-export/gstr2b.csv" });
ok(ins.body.usable && ins.body.columns_recognised.supplier_gstin === "GSTIN of supplier", "inspect_file maps portal headers");

const src = await call("get_source_rows", { file: "samples/01-small-trader/purchase_register.csv", rows: [exp.rows[0].row] });
ok(src.body.rows[0].values && src.body.rows[0].values.invoice_no, `get_source_rows returns row ${exp.rows[0].row}`);

const fu = r.body.suppliers_to_follow_up[0];
const bad = await call("send_supplier_followups", { run_id: runId, suppliers: [{ supplier_gstin: fu.supplier_gstin, invoice_sources: ["purchase_register.csv row 999"] }] });
ok(bad.error, "send_supplier_followups refuses invoices that are not follow-up items");
const all = r.body.suppliers_to_follow_up.map((s) => ({ supplier_gstin: s.supplier_gstin, invoice_sources: s.invoice_sources }));
const sent = await call("send_supplier_followups", { run_id: runId, suppliers: all });
ok(sent.body.sent && sent.body.emails.length === all.length && sent.body.emails.every((e) => fs.existsSync(path.join(ROOT, e.outbox_file))), `send_supplier_followups wrote ${sent.body.emails?.length} email(s)`);

const wrong = await call("record_itc_claim", { run_id: runId, eligible_itc: r.body.totals_inr.eligible_itc + 10 });
ok(wrong.error, "record_itc_claim refuses an amount that differs from the reconciled figure");
const rec = await call("record_itc_claim", { run_id: runId, eligible_itc: r.body.totals_inr.eligible_itc });
ok(rec.body.recorded, `record_itc_claim recorded ${rec.body.invoices} invoices`);
const again = await call("record_itc_claim", { run_id: runId, eligible_itc: r.body.totals_inr.eligible_itc });
ok(again.error, "record_itc_claim refuses to record the same run twice");

const stop = await call("reconcile_case", { case_folder: "tests/cases/15-stop-wrong-file" });
ok(stop.body.status === "stopped", `wrong file stops: ${stop.body.reasons?.[0]?.slice(0, 80)}`);
const outside = await call("inspect_file", { file: "../../README.txt" });
ok(outside.error, "paths outside the project are refused");

const unauth = await fetch(`http://localhost:${port}/mcp`, { method: "POST", body: "{}" });
ok(unauth.status === 401, "requests without the token get 401");

await client.close();
srv.close();
// leave no smoke-test traces in the workspace
fs.rmSync(path.join(ROOT, "workspace", "runs", runId), { recursive: true, force: true });
for (const e of sent.body.emails) fs.rmSync(path.join(ROOT, e.outbox_file), { force: true });
const ledger = path.join(ROOT, "workspace", "ledger", "itc_ledger.csv");
if (fs.existsSync(ledger)) {
  const keep = fs.readFileSync(ledger, "utf8").split("\n").filter((l) => !l.startsWith(runId + ","));
  keep.length > 2 ? fs.writeFileSync(ledger, keep.join("\n")) : fs.rmSync(ledger);
}
fs.rmSync(path.join(ROOT, "workspace", "runs", stop.body.run_id ?? "none"), { recursive: true, force: true });
