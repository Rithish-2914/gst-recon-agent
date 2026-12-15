// MCP server (streamable HTTP) that gives the TrueForge agent its tools:
//   read-only : list_cases, inspect_file, reconcile_case, get_findings, get_source_rows
//   actions   : send_supplier_followups, record_itc_claim   ← TrueForge asks a human to approve these
// The agent decides what to call; all arithmetic happens here, deterministically.
//   node src/server.mjs        (env: MCP_PORT=7466, MCP_TOKEN=..., see .env.example)
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { reconcile, findCaseFiles, loadSide, LIMITS } from "./engine.mjs";
import { parseCsv } from "./csv.mjs";
import { renderMarkdown, renderCsv, detail, totalsTable } from "./report.mjs";
import { toCsv } from "./csv.mjs";
import { loadEnv } from "./env.mjs";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const MCP_SERVER_NAME = "gst-recon";
export const ACTION_TOOLS = ["send_supplier_followups", "record_itc_claim"];
const CASE_DIRS = ["inputs", "samples"];
const WS = path.join(ROOT, "workspace");
const RUNS = path.join(WS, "runs");
const OUTBOX = path.join(WS, "outbox");
const LEDGER = path.join(WS, "ledger", "itc_ledger.csv");

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const text = (obj) => ({ content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj) }] });
const fail = (msg) => ({ isError: true, content: [{ type: "text", text: msg }] });
const rel = (p) => path.relative(ROOT, p).replace(/\\/g, "/");

/** Resolve a user-given path inside the project (never outside it). Bare names are looked up in inputs/ and samples/. */
export function resolveInside(p) {
  const cleaned = String(p ?? "").trim().replace(/\\/g, "/").replace(/^\.\/+/, "");
  if (!cleaned) throw new Error("path is empty");
  const candidates = path.isAbsolute(cleaned) ? [cleaned] : [path.join(ROOT, cleaned), ...CASE_DIRS.map((d) => path.join(ROOT, d, cleaned))];
  for (const c of candidates) {
    const abs = path.resolve(c);
    const r = path.relative(ROOT, abs);
    if (r.startsWith("..") || path.isAbsolute(r)) throw new Error(`${p} is outside the project folder; copy the files into inputs/ first`);
    if (fs.existsSync(abs)) return abs;
  }
  throw new Error(`not found: ${p}. Use list_cases to see what is available.`);
}

function newRunId() {
  const d = new Date();
  const stamp = d.toISOString().replace(/[-:T]/g, "").slice(0, 14);
  return `run-${stamp}-${crypto.randomBytes(2).toString("hex")}`;
}

function loadRun(runId) {
  if (!/^run-[\w-]+$/.test(runId)) throw new Error(`bad run_id ${runId}`);
  const f = path.join(RUNS, runId, "result.json");
  if (!fs.existsSync(f)) throw new Error(`unknown run_id ${runId}; call reconcile_case first`);
  return JSON.parse(fs.readFileSync(f, "utf8"));
}

const compactFinding = (f) => ({ status: f.status, source: f.source, invoice_no: f.invoice_no, supplier_gstin: f.supplier_gstin, supplier_name: f.supplier_name, total_tax: f.total_tax, detail: detail(f) });

function followUps(res) {
  const by = {};
  for (const f of res.findings.filter((f) => f.status === "MISSING_IN_2B" || f.status === "VALUE_MISMATCH")) {
    const s = (by[f.supplier_gstin] ??= { supplier_gstin: f.supplier_gstin, supplier_name: f.supplier_name, invoice_sources: [], itc_at_stake: 0 });
    s.invoice_sources.push(f.source);
    s.itc_at_stake = Math.round((s.itc_at_stake + f.total_tax) * 100) / 100;
  }
  return Object.values(by);
}

function followupEmail(runId, fu, items) {
  const lines = items.map((f) =>
    f.status === "MISSING_IN_2B"
      ? `- Invoice ${f.invoice_no} dated ${f.invoice_date ?? "-"}: taxable Rs ${f.taxable_value}, tax Rs ${f.total_tax}. Not found in our GSTR-2B. Please report it in your GSTR-1.`
      : `- Invoice ${f.invoice_no} dated ${f.invoice_date ?? "-"}: our books and GSTR-2B differ (${f.differences.map((d) => `${d.field}: ours Rs ${d.register}, GSTR-2B Rs ${d.gstr2b}`).join("; ")}). Please confirm the correct figures or amend GSTR-1.`,
  );
  const to = `accounts+${fu.supplier_gstin.toLowerCase()}@supplier.example`;
  const total = Math.round(items.reduce((s, f) => s + f.total_tax * 100, 0)) / 100;
  const body = [
    `To: ${to}`,
    `Subject: GSTR-2B mismatch for ${items.length} invoice(s) - ITC of Rs ${total} on hold`,
    `X-Run-Id: ${runId}`,
    "",
    `Dear ${fu.supplier_name || "Supplier"} (GSTIN ${fu.supplier_gstin}),`,
    "",
    "While reconciling our purchase register with GSTR-2B we found:",
    ...lines,
    "",
    `Input tax credit of Rs ${total} is on hold until this is resolved. Please reply with the filing reference once done.`,
    "",
    "Regards,",
    "Accounts team",
    "",
    `(Sources: ${items.map((f) => f.source).join("; ")})`,
  ].join("\n");
  return { to, total, body };
}

export function createServer() {
  const server = new McpServer({ name: MCP_SERVER_NAME, version: "0.1.0" });
  const RO = { readOnlyHint: true, openWorldHint: false };

  server.registerTool(
    "list_cases",
    {
      title: "List input cases",
      description: "List the case folders available to reconcile (inputs/ for new files, samples/ for the samples). Each case folder holds one purchase register CSV and one GSTR-2B CSV.",
      inputSchema: {},
      annotations: RO,
    },
    async () => {
      const out = [];
      for (const d of CASE_DIRS) {
        const dir = path.join(ROOT, d);
        if (!fs.existsSync(dir)) continue;
        for (const c of fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory())) {
          const files = fs.readdirSync(path.join(dir, c.name)).filter((f) => /\.(csv|txt|xlsx?)$/i.test(f));
          out.push({ case_folder: `${d}/${c.name}`, files });
        }
      }
      return text({ cases: out });
    },
  );

  server.registerTool(
    "inspect_file",
    {
      title: "Inspect an input file",
      description: "Check one input CSV before reconciling: which columns were recognised, row count, and any rows that are blank or unreadable. Use when a file looks unusual or reconcile_case stopped.",
      inputSchema: { file: z.string().describe("Path inside the project, e.g. inputs/oct/purchase_register.csv") },
      annotations: RO,
    },
    async ({ file }) => {
      try {
        const abs = resolveInside(file);
        const side = loadSide(abs, "Input");
        if (!side.ok) return text({ file: rel(abs), usable: false, problem: side.reason });
        const bad = side.rows.filter((r) => r.problems.length).map((r) => ({ source: `${side.name} row ${r.row}`, problems: r.problems }));
        return text({ file: rel(abs), usable: true, rows: side.rows.length, columns_recognised: side.columns, incomplete_rows: bad.slice(0, 30), limits: LIMITS });
      } catch (e) {
        return fail(String(e.message ?? e));
      }
    },
  );

  server.registerTool(
    "reconcile_case",
    {
      title: "Reconcile purchase register vs GSTR-2B",
      description:
        "Reconcile a case: match every purchase-register invoice to GSTR-2B by supplier GSTIN + invoice number, compare taxable value and IGST/CGST/SGST (₹1 tolerance), and flag mismatches, missing invoices, duplicates, bad GSTINs and incomplete rows. Returns run_id, totals (with the rule for each), counts, every flagged row with its source file and row, and suppliers to follow up. Pass case_folder, or both register_file and gstr2b_file. If status is 'stopped', the inputs are unsafe to use: report the reasons and do nothing else.",
      inputSchema: {
        case_folder: z.string().optional().describe("e.g. inputs/judge-1 or samples/01-small-trader"),
        register_file: z.string().optional(),
        gstr2b_file: z.string().optional(),
      },
      annotations: RO,
    },
    async ({ case_folder, register_file, gstr2b_file }) => {
      try {
        let regPath, b2bPath;
        if (register_file && gstr2b_file) [regPath, b2bPath] = [resolveInside(register_file), resolveInside(gstr2b_file)];
        else if (case_folder) {
          const dir = resolveInside(case_folder);
          const found = findCaseFiles(dir);
          if (!found.ok) return text({ status: "stopped", reasons: [found.reason] });
          [regPath, b2bPath] = [found.register, found.gstr2b];
        } else return fail("pass case_folder, or both register_file and gstr2b_file");

        const res = reconcile(regPath, b2bPath);
        const runId = newRunId();
        const dir = path.join(RUNS, runId);
        fs.mkdirSync(dir, { recursive: true });
        res.inputs = { register: rel(regPath), gstr2b: rel(b2bPath) };
        fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify(res, null, 1));
        fs.writeFileSync(path.join(dir, "report.md"), renderMarkdown(runId, res));
        if (res.status === "ok") fs.writeFileSync(path.join(dir, "findings.csv"), renderCsv(res));
        log(`reconcile ${rel(regPath)} vs ${rel(b2bPath)} -> ${res.status} ${runId}`);

        if (res.status !== "ok") return text({ run_id: runId, status: "stopped", reasons: res.reasons, instruction: "Do not reconcile, send or record anything. Tell the user exactly what is wrong with the input and what to fix." });
        const flagged = res.findings.filter((f) => f.status !== "MATCHED");
        const noted = res.findings.filter((f) => f.status === "MATCHED" && f.notes?.length);
        const MAX = 60;
        return text({
          run_id: runId,
          status: "ok",
          inputs: res.inputs,
          rows: res.rows,
          counts: Object.fromEntries(Object.entries(res.counts).filter(([, n]) => n)),
          totals_inr: res.totals,
          totals_rule: res.totals_rule,
          totals_table: totalsTable(res),
          flagged_rows: flagged.slice(0, MAX).map(compactFinding),
          ...(flagged.length > MAX ? { more_flagged_rows: `${flagged.length - MAX} more; call get_findings with offset ${MAX}` } : {}),
          matched_with_notes: noted.slice(0, 20).map((f) => ({ source: f.source, matched_with: f.matched_with, note: f.notes.join("; ") })),
          ...(noted.length > 20 ? { more_matched_with_notes: noted.length - 20 } : {}),
          suppliers_to_follow_up: followUps(res),
          report_file: rel(path.join(dir, "report.md")),
          findings_csv: rel(path.join(dir, "findings.csv")),
        });
      } catch (e) {
        return fail(String(e.message ?? e));
      }
    },
  );

  server.registerTool(
    "get_findings",
    {
      title: "Page through findings",
      description: "Read the findings of a run, optionally only one status (e.g. MISSING_IN_2B, MATCHED). Use for large runs or to quote matched rows.",
      inputSchema: { run_id: z.string(), status: z.string().optional(), offset: z.number().int().optional(), limit: z.number().int().optional() },
      annotations: RO,
    },
    async ({ run_id, status, offset = 0, limit = 50 }) => {
      try {
        const res = loadRun(run_id);
        if (res.status !== "ok") return text({ status: res.status, reasons: res.reasons });
        const all = res.findings.filter((f) => !status || f.status === status.toUpperCase());
        return text({ total: all.length, offset, findings: all.slice(offset, offset + Math.min(limit, 100)).map(compactFinding) });
      } catch (e) {
        return fail(String(e.message ?? e));
      }
    },
  );

  server.registerTool(
    "get_source_rows",
    {
      title: "Show source rows",
      description: "Show the raw rows of an input CSV exactly as written (header + the requested spreadsheet row numbers; the header is row 1). Use to show the user where a figure came from.",
      inputSchema: { file: z.string(), rows: z.array(z.number().int()).max(25) },
      annotations: RO,
    },
    async ({ file, rows }) => {
      try {
        const abs = resolveInside(file);
        const { records } = parseCsv(fs.readFileSync(abs, "utf8"));
        const header = records[0]?.cells ?? [];
        const out = rows.map((n) => {
          const r = records.find((x) => x.row === n);
          return r ? { row: n, values: Object.fromEntries(header.map((h, i) => [h.trim() || `col${i + 1}`, r.cells[i] ?? ""])) } : { row: n, values: null };
        });
        return text({ file: rel(abs), rows: out });
      } catch (e) {
        return fail(String(e.message ?? e));
      }
    },
  );

  server.registerTool(
    "send_supplier_followups",
    {
      title: "Email suppliers about missing or mismatched invoices (needs approval)",
      description:
        "Send each listed supplier one email about their invoices that are missing from GSTR-2B or differ in value, asking them to file or amend GSTR-1. Goes to the mock outbox (workspace/outbox), never to a real address. Pass only the run_id to email every supplier in suppliers_to_follow_up (the usual call: nothing to copy, so nothing can be mistyped). Pass suppliers only when the user asks to email some of them. A person approves this in TrueForge before it runs.",
      inputSchema: {
        run_id: z.string(),
        suppliers: z.array(z.object({ supplier_gstin: z.string(), invoice_sources: z.array(z.string()).min(1) })).min(1).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ run_id, suppliers }) => {
      try {
        const res = loadRun(run_id);
        if (res.status !== "ok") return fail("this run stopped on bad input; nothing can be sent");
        const all = followUps(res);
        if (!all.length) return fail(`nothing to follow up in ${run_id}; nothing sent`);
        // No list given: every follow-up supplier, with exactly the invoices the run found.
        suppliers ??= all.map((s) => ({ supplier_gstin: s.supplier_gstin, invoice_sources: s.invoice_sources }));
        // Validate everything first: either every email goes out or none does.
        const plan = [];
        for (const { supplier_gstin, invoice_sources } of suppliers) {
          const fu = all.find((s) => s.supplier_gstin === supplier_gstin.trim().toUpperCase());
          if (!fu) return fail(`supplier ${supplier_gstin} has nothing to follow up in ${run_id}; nothing sent`);
          const unknown = invoice_sources.filter((s) => !fu.invoice_sources.includes(s));
          if (unknown.length) return fail(`not follow-up items for ${supplier_gstin} in ${run_id}: ${unknown.join(", ")}. Valid: ${fu.invoice_sources.join(", ")}. Nothing sent.`);
          plan.push({ fu, items: res.findings.filter((f) => invoice_sources.includes(f.source)) });
        }
        fs.mkdirSync(OUTBOX, { recursive: true });
        const sent = plan.map(({ fu, items }) => {
          const file = path.join(OUTBOX, `${run_id}-${fu.supplier_gstin}.eml`);
          const { to, total, body } = followupEmail(run_id, fu, items);
          fs.writeFileSync(file, body);
          log(`SENT (mock) follow-up to ${fu.supplier_gstin} for ${items.length} invoice(s) -> ${rel(file)}`);
          return { supplier_gstin: fu.supplier_gstin, to, invoices: items.length, itc_on_hold: total, outbox_file: rel(file) };
        });
        const missed = all.filter((s) => !plan.some((p) => p.fu.supplier_gstin === s.supplier_gstin)).map((s) => s.supplier_gstin);
        return text({ sent: true, mock: true, emails: sent, ...(missed.length ? { suppliers_not_emailed: missed } : {}) });
      } catch (e) {
        return fail(String(e.message ?? e));
      }
    },
  );

  server.registerTool(
    "record_itc_claim",
    {
      title: "Record eligible ITC in the ledger (needs approval)",
      description:
        "Record the eligible ITC of a run (MATCHED rows only) in the ITC ledger (workspace/ledger/itc_ledger.csv, a mock of the books). Pass the run_id and eligible_itc exactly as reconcile_case reported it; the tool refuses if the amount differs or the run was already recorded. A person approves this in TrueForge before it runs.",
      inputSchema: { run_id: z.string(), eligible_itc: z.number() },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async ({ run_id, eligible_itc }) => {
      try {
        const res = loadRun(run_id);
        if (res.status !== "ok") return fail("this run stopped on bad input; nothing can be recorded");
        if (Math.abs(eligible_itc - res.totals.eligible_itc) > 0.005)
          return fail(`eligible_itc ${eligible_itc} does not match the reconciled figure ${res.totals.eligible_itc} for ${run_id}; nothing recorded`);
        const existing = fs.existsSync(LEDGER) ? fs.readFileSync(LEDGER, "utf8") : "";
        if (existing.includes(`,${run_id},`) || existing.split("\n").some((l) => l.startsWith(`${run_id},`))) return fail(`${run_id} is already recorded in the ledger`);
        const matched = res.findings.filter((f) => f.status === "MATCHED");
        const at = new Date().toISOString();
        const rows = matched.map((f) => [run_id, at, f.source, f.matched_with, f.supplier_gstin, f.invoice_no, f.igst, f.cgst, f.sgst, f.total_tax]);
        fs.mkdirSync(path.dirname(LEDGER), { recursive: true });
        const csv = toCsv(["run_id", "recorded_at", "register_source", "gstr2b_source", "supplier_gstin", "invoice_no", "igst", "cgst", "sgst", "itc"], rows);
        fs.appendFileSync(LEDGER, existing ? csv.split("\n").slice(1).join("\n") : csv);
        log(`RECORDED ITC ₹${res.totals.eligible_itc} (${matched.length} invoices) for ${run_id}`);
        return text({ recorded: true, run_id, invoices: matched.length, eligible_itc: res.totals.eligible_itc, ledger_file: rel(LEDGER) });
      } catch (e) {
        return fail(String(e.message ?? e));
      }
    },
  );

  return server;
}

export function startHttp({ port, token, bind = "127.0.0.1" }) {
  const srv = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://x");
      if (url.pathname === "/health") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, server: MCP_SERVER_NAME }));
      if (url.pathname !== "/mcp") return res.writeHead(404).end();
      if (token && req.headers["authorization"] !== `Bearer ${token}`) return res.writeHead(401).end("unauthorized");
      if (req.method !== "POST") return res.writeHead(405, { allow: "POST" }).end();
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
      const server = createServer();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => {
        transport.close().catch(() => {});
        server.close().catch(() => {});
      });
      await server.connect(transport);
      if (body?.method === "tools/call") log(`tool ${body.params?.name} ${JSON.stringify(body.params?.arguments ?? {}).slice(0, 160)}`);
      await transport.handleRequest(req, res, body);
    } catch (e) {
      log(`error: ${e?.stack ?? e}`);
      if (!res.headersSent) res.writeHead(500).end(String(e?.message ?? e));
    }
  });
  return new Promise((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(port, bind, () => resolve(srv));
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  loadEnv();
  const port = Number(process.env.MCP_PORT ?? 7466);
  const token = process.env.MCP_TOKEN ?? "";
  if (!token) console.warn("MCP_TOKEN is not set: the server accepts unauthenticated requests on localhost. Run `npm run setup` to create one.");
  await startHttp({ port, token, bind: process.env.MCP_BIND ?? "127.0.0.1" });
  log(`gst-recon MCP server on http://localhost:${port}/mcp (project ${ROOT})`);
}
