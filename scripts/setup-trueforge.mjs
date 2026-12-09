// Registers everything the agent needs in a running TrueForge. Safe to re-run.
//   npm run setup
// 1. Creates MCP_TOKEN in .env if missing (the MCP server only answers requests carrying it).
// 2. Registers model providers from providers.json whose API key is set in .env.
// 3. Registers the gst-recon MCP server (http://localhost:MCP_PORT/mcp).
// 4. Creates or updates the gst-recon agent, on AGENT_MODEL or the first configured model in providers.json.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { loadEnv, setEnvValue } from "../src/env.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
loadEnv();
const TF = (process.env.TRUEFORGE_URL ?? "http://localhost:8790").replace(/\/$/, "");
const PORT = Number(process.env.MCP_PORT ?? 7466);

async function api(method, p, body) {
  const r = await fetch(TF + p, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const t = await r.text();
  if (!r.ok) throw new Error(`${method} ${p} -> ${r.status}: ${t.slice(0, 400)}`);
  return t ? JSON.parse(t) : null;
}

async function main() {
try {
  await api("GET", "/api/v1/agents?limit=1");
} catch (e) {
  console.error(`TrueForge is not reachable at ${TF}. Start it first (see README, step 3).\n${e.message}`);
  return 1;
}

let token = process.env.MCP_TOKEN;
if (!token || token.length < 32) {
  token = crypto.randomBytes(24).toString("hex");
  setEnvValue("MCP_TOKEN", token);
  console.log("MCP_TOKEN: created and saved to .env (restart `npm start` if it is running)");
}

const providersFile = path.join(root, "providers.json");
const prov = JSON.parse(fs.readFileSync(providersFile, "utf8"));
// The team's TrueFoundry LLM gateway (OpenAI-compatible). Base URL and model IDs are copied from the
// gateway playground's code snippet into .env; its models go first in the preference list.
const tfyModels = (process.env.TFY_MODELS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
if (process.env.TFY_BASE_URL && tfyModels.length) {
  const slug = (id) => id.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  prov.providers.unshift({
    type: "custom",
    name: "truefoundry",
    base_url: process.env.TFY_BASE_URL.replace(/\/$/, ""),
    api_key_env: "TFY_API_KEY",
    models: tfyModels.map((id) => ({ model_id: id, name: slug(id), properties: { context_length: 128000, max_output_tokens: 8192 } })),
  });
  // MODEL_MODE=free (default): free Gemini/Groq first, credits only as fallback. MODEL_MODE=credits: credits first.
  const tfy = tfyModels.map((id) => `truefoundry/${slug(id)}`);
  if ((process.env.MODEL_MODE ?? "free").toLowerCase() === "credits") prov.preferred_models.unshift(...tfy);
  else prov.preferred_models.push(...tfy);
}
for (const p of prov.providers) {
  const key = p.api_key ?? process.env[p.api_key_env];
  const label = p.type === "custom" ? p.name : p.type;
  if (!key) {
    console.log(`provider ${label}: skipped (set ${p.api_key_env} in .env to register it)`);
    continue;
  }
  const { api_key_env, api_key, name, ...rest } = p;
  const manifest = { ...rest, auth: { api_key: key } };
  if (p.type === "custom") manifest.name = name; // well-known types reject a name
  try {
    await api("PUT", "/api/v1/settings/model-providers", { manifest });
  } catch (e) {
    console.log(`provider ${label}: FAILED (${e.message.replace(/(AIza|gsk_|tfy)[\w.-]{6,}/g, "<key>")})`);
    continue;
  }
  console.log(`provider ${label}: ok (${p.models.map((m) => m.name).join(", ")})`);
}

await api("PUT", "/api/v1/settings/mcp-servers", {
  manifest: {
    type: "remote",
    name: "gst-recon",
    url: `http://localhost:${PORT}/mcp`,
    description: "GST ITC reconciliation tools: list and inspect input CSVs, reconcile purchase register vs GSTR-2B with row-level sources, email suppliers (mock outbox) and record eligible ITC (mock ledger).",
    auth: { type: "header", headers: { Authorization: `Bearer ${token}` } },
  },
});
console.log(`MCP server gst-recon: ok (http://localhost:${PORT}/mcp)`);

const models = await api("GET", "/api/v1/models").then((j) => (j?.data ?? j?.models ?? []).map((m) => m.name ?? m.fqn ?? m.id).filter(Boolean)).catch(() => []);
const wanted = [process.env.AGENT_MODEL, ...prov.preferred_models].filter(Boolean);
const model = wanted.find((m) => models.includes(m)) ?? models[0];
if (!model) {
  console.error(`TrueForge has no models. Add an API key to .env (see .env.example) and re-run, or add a model at ${TF} -> Settings -> Models.`);
  return 1;
}
const agent = JSON.parse(fs.readFileSync(path.join(root, "agent", "gst-recon.json"), "utf8"));
agent.manifest.model.name = model;
const list = await api("GET", "/api/v1/agents?limit=100");
const existing = (list?.data ?? []).find((a) => a.name === agent.name);
if (existing) await api("PUT", `/api/v1/agents/${existing.id}`, { description: agent.description, manifest: agent.manifest });
else await api("POST", "/api/v1/agents", agent);
console.log(`agent ${agent.name}: ${existing ? "updated" : "created"} on model ${model}`);
console.log(`\nReady. Start the tools with \`npm start\`, then open ${TF}, pick the "${agent.name}" agent and type:\n  Reconcile samples/01-small-trader`);
  return 0;
}

process.exitCode = await main();
