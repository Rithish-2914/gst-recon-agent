// Runs the gst-recon agent in a TrueForge session from the command line (the same session the UI
// shows), printing tool calls and approvals as they happen.
//   node scripts/run-agent.mjs "Reconcile samples/01-small-trader"            # asks y/n per approval
//   node scripts/run-agent.mjs "Reconcile samples/01-small-trader" --approve=all
//   node scripts/run-agent.mjs "..." --approve=none                           # reject every action
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { loadEnv } from "../src/env.mjs";

loadEnv();
const TF = (process.env.TRUEFORGE_URL ?? "http://localhost:8790").replace(/\/$/, "");

async function* readSse(res) {
  const dec = new TextDecoder();
  let buf = "";
  for await (const chunk of res.body) {
    buf += dec.decode(chunk, { stream: true });
    let sep;
    while ((sep = buf.search(/\r?\n\r?\n/)) >= 0) {
      const block = buf.slice(0, sep);
      buf = buf.slice(sep).replace(/^\r?\n\r?\n/, "");
      const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
      if (!data || data === "[DONE]") continue;
      try {
        yield JSON.parse(data);
      } catch {}
    }
  }
}

async function post(p, body, sse = false) {
  const r = await fetch(TF + p, { method: "POST", headers: { "content-type": "application/json", ...(sse ? { accept: "text/event-stream" } : {}) }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`POST ${p} -> ${r.status}: ${(await r.text()).slice(0, 400)}`);
  return r;
}

const textOf = (c) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p.text ?? "").join("") : "");

/** The session's events in order, with tool calls unwrapped from TrueForge's call_tool. */
export async function sessionHistory(sessionId) {
  const evs = [];
  let after = "";
  for (let page = 0; page < 20; page++) {
    const r = await fetch(`${TF}/api/v1/sessions/${sessionId}/events?limit=100${after}`);
    const j = await r.json();
    const batch = (j.data ?? []).map((e) => e.event);
    evs.push(...batch);
    const next = j.pagination?.next_cursor ?? j.pagination?.cursor;
    if (!next || batch.length < 100) break;
    after = `&cursor=${encodeURIComponent(next)}`;
  }
  evs.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)) || String(a.id).localeCompare(String(b.id)));
  const calls = new Map();
  const usage = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, model_calls: 0 };
  let finalText = "";
  const steps = [];
  for (const e of evs) {
    if (e.type === "model.message") {
      usage.model_calls++;
      usage.input_tokens += e.usage?.input_tokens ?? 0;
      usage.output_tokens += e.usage?.output_tokens ?? 0;
      usage.cache_read_tokens += e.usage?.cache_read_tokens ?? 0;
      usage.model = e.model?.name ?? usage.model;
      const t = textOf(e.content);
      if (e.thread_id === "main" && t) finalText = t;
      for (const tc of e.tool_calls ?? []) {
        let a = {};
        try {
          a = JSON.parse(tc.function?.arguments || "{}");
        } catch {}
        const fn = tc.function?.name;
        const c = fn === "call_tool" ? { id: tc.id, name: a.tool_name, args: a.input ?? {}, meta: false } : { id: tc.id, name: fn, args: a, meta: ["list_tools", "get_tool_info"].includes(fn) };
        calls.set(tc.id, c);
        steps.push({ kind: "call", ...c, event: e.id });
      }
    } else if (e.type === "tool.response") steps.push({ kind: "result", name: calls.get(e.tool_call_id)?.name, content: String(e.content ?? ""), event: e.id });
    else if (e.type === "user.tool_approval") steps.push({ kind: "approval", name: calls.get(e.tool_call_id)?.name, status: e.approval?.status, event: e.id });
  }
  return { events: evs, calls, steps, usage, finalText };
}

/**
 * Run one instruction. decide(call) → true/false for each approval. Returns a transcript summary.
 * log(line) receives progress lines.
 */
export async function runAgent(instruction, { agent = "gst-recon", decide = async () => false, log = console.log, maxRounds = 12 } = {}) {
  const t0 = Date.now();
  const session = await (await post("/api/v1/sessions", { agent: { name: agent }, metadata: { client: "gst-recon-cli" } })).json();
  const sessionId = session.data?.id ?? session.id;
  log(`session ${sessionId}  (${TF}/sessions/${sessionId})`);
  const toolCalls = [];
  const approvals = [];
  let input = [{ type: "user.message", content: instruction }];
  let turnId = null;
  let lastEventId = null;
  const printed = new Set();
  const printNew = async () => {
    const h = await sessionHistory(sessionId);
    for (const st of h.steps) {
      if (printed.has(st.event + st.kind + (st.id ?? ""))) continue;
      printed.add(st.event + st.kind + (st.id ?? ""));
      if (st.kind === "call") {
        toolCalls.push({ name: st.name, args: st.args, meta: st.meta });
        log(`  → ${st.name} ${JSON.stringify(st.args).slice(0, 150)}`);
      } else if (st.kind === "result") log(`  ← ${st.name}: ${st.content.replace(/\s+/g, " ").slice(0, 140)}`);
    }
    return h;
  };

  for (let round = 0; round < maxRounds; round++) {
    let res;
    if (input[0].type === "user.message") res = await post(`/api/v1/sessions/${sessionId}/turns`, { input, stream: true }, true);
    else {
      await post(`/api/v1/sessions/${sessionId}/turns/${turnId}/events`, { events: input });
      const q = lastEventId ? `?after_event_id=${encodeURIComponent(lastEventId)}` : "";
      res = await fetch(`${TF}/api/v1/sessions/${sessionId}/turns/${turnId}/subscribe${q}`, { headers: { accept: "text/event-stream" } });
      if (!res.ok) throw new Error(`subscribe -> ${res.status}`);
    }
    const pending = [];
    let done = null;
    let paused = false;
    for await (const ev of readSse(res)) {
      if (ev.type === "turn.created" && ev.turn_id) turnId = ev.turn_id;
      if (ev.id) lastEventId = ev.id;
      switch (ev.type) {
        case "turn.update":
          if (ev.state?.status === "paused") paused = true;
          break;
        case "tool.approval_required":
          for (const ref of ev.tool_calls ?? []) pending.push({ id: ref.id, thread_id: ev.thread_id });
          break;
        case "turn.done":
          done = ev.state;
          break;
      }
      if (done || (paused && pending.length)) break;
    }
    if (done && !pending.length)
      for (const ra of done.required_actions ?? [])
        for (const ref of ra.tool_calls ?? []) pending.push({ id: ref.id, thread_id: ra.thread_id ?? "main" });
    const h = await printNew();
    if (!pending.length) {
      if (done && done.status !== "done") throw new Error(`turn ended: ${done.status} ${done.message ?? ""}`);
      return { sessionId, finalText: h.finalText, toolCalls, approvals, results: h.steps.filter((x) => x.kind === "result").map((x) => ({ name: x.name, content: x.content })), seconds: (Date.now() - t0) / 1000, usage: h.usage };
    }
    input = [];
    for (const p0 of pending) {
      const p = { ...p0, ...(h.calls.get(p0.id) ?? { name: "unknown", args: {} }) };
      const allow = await decide(p);
      approvals.push({ name: p.name, args: p.args, allow });
      log(`  ? approval: ${p.name} → ${allow ? "APPROVED" : "REJECTED"}`);
      input.push({ type: "user.tool_approval", thread_id: p.thread_id, tool_call_id: p.id, approval: allow ? { status: "allow" } : { status: "deny", reason: "rejected by the user" } });
    }
  }
  throw new Error("too many approval rounds");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const mode = (args.find((a) => a.startsWith("--approve=")) ?? "--approve=ask").split("=")[1];
  const instruction = args.filter((a) => !a.startsWith("--")).join(" ") || "Reconcile samples/01-small-trader";
  const rl = mode === "ask" ? readline.createInterface({ input: process.stdin, output: process.stdout }) : null;
  const decide = async (p) => {
    if (mode === "all") return true;
    if (mode === "none") return false;
    const a = await rl.question(`\nApprove ${p.name} ${JSON.stringify(p.args)}? [y/N] `);
    return /^y/i.test(a.trim());
  };
  try {
    const r = await runAgent(instruction, { decide });
    console.log("\n" + "=".repeat(70) + "\n" + r.finalText + "\n" + "=".repeat(70));
    const u = r.usage;
    console.log(`${r.toolCalls.filter((c) => !c.meta).length} tool calls (+${r.toolCalls.filter((c) => c.meta).length} tool lookups), ${r.approvals.length} approvals, ${u.model_calls} model calls, ${u.input_tokens} in / ${u.output_tokens} out tokens on ${u.model}, ${r.seconds.toFixed(1)} s`);
    console.log(`session ${TF}/sessions/${r.sessionId}`);
  } catch (e) {
    console.error(`run failed: ${e.message}`);
    process.exitCode = 1;
  } finally {
    rl?.close();
  }
}
