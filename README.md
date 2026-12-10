# GST ITC reconciliation agent (TrueForge)

Every month, an Indian small business has to check its **purchase register** against
**GSTR-2B**, the statement of what its suppliers reported on the GST portal. It can claim input
tax credit (ITC) only for invoices that appear in both and agree. Most accountants still do this
by hand in Excel: hundreds of rows, typos in GSTINs, invoices written three different ways.
Missing one means paying tax twice. Claiming one that doesn't match means a notice from the
department.

This agent does that job from start to finish on **TrueForge**:

1. reads both files through the `gst-recon` MCP server;
2. matches every invoice and classifies it as MATCHED, VALUE_MISMATCH, MISSING_IN_2B,
   MISSING_IN_REGISTER, DUPLICATE_IN_REGISTER, DUPLICATE_IN_2B, INVALID_GSTIN or INCOMPLETE_ROW;
3. reports eligible ITC and ITC at risk. **Every figure carries its source file and row.**
4. asks a person, through TrueForge tool approval, before it **records the ITC in the ledger**
   and before it **emails the suppliers** whose invoices are missing or wrong. Both go to mock
   systems (`workspace/ledger`, `workspace/outbox`);
5. **stops and says why** if the inputs are not safe to use, such as a missing column, the wrong
   file or an empty export.

All matching and arithmetic is done by plain code in the MCP server. The model only decides what
to call, explains the result and asks for approval. It never types a number itself. The action
tools re-check the model's arguments against the stored run: `record_itc_claim` refuses an
amount that differs from the reconciled one, and `send_supplier_followups` refuses invoices that
are not follow-up items.

```
TrueForge session (agent "gst-recon", model via TrueForge)
   │  MCP over HTTP (bearer token)
   ▼
gst-recon MCP server (src/server.mjs)
   list_cases · inspect_file · reconcile_case · get_findings · get_source_rows      read-only
   record_itc_claim · send_supplier_followups                     ← needs a person's approval
   │
   ▼
engine (src/engine.mjs): CSV → match → findings with "file row N" → totals
```

## Setup (Windows, macOS or Linux; Node 20+)

```sh
git clone https://github.com/Rithish-2914/gst-recon-agent.git && cd gst-recon-agent
npm install
cp .env.example .env            # then put at least one model API key in .env
npx -y @truefoundry/trueforge@0.185.1     # terminal 1: TrueForge on http://localhost:8790
npm start                       # terminal 2: the gst-recon MCP server on :7466
npm run setup                   # registers the providers, the MCP server and the agent in TrueForge
npm test                        # scores the test set
```

Then open http://localhost:8790, choose the **gst-recon** agent and type:

```
Reconcile samples/01-small-trader
```

On Windows with Smart App Control, TrueForge's native SQLite module is blocked. Run TrueForge in
WSL Ubuntu instead: `bash scripts/wsl-setup.sh` once, then `bash scripts/start-trueforge.sh`.
Set `networkingMode=mirrored` in `%USERPROFILE%\.wslconfig` so that both sides share `localhost`.

## Input card

The agent takes **one month's purchase register and GSTR-2B, as two CSV files in one folder**.
The register file's name contains `register` and the GSTR-2B file's name contains `2b`. Each file
has one row per invoice with the supplier GSTIN, invoice number, taxable value and IGST/CGST/SGST.
Invoice date and supplier name are optional. Headers can use the GST portal's names
("GSTIN of supplier", "Integrated Tax (₹)") or Tally's names ("Bill No.", "Party GSTIN").
Amounts can include `₹` and Indian commas, and each file can have up to 1,000 rows. The full
format is in [RUBRIC.md](RUBRIC.md).

Three samples, each with its expected answer in `expected.json`:

| Sample | What is in it |
|---|---|
| `samples/01-small-trader` | 12 invoices: one not filed by the supplier, one with a different amount |
| `samples/02-monthly-mixed` | 45 invoices: missing on both sides, mismatches, rounding, invoice numbers written differently, a double booking |
| `samples/03-messy-export` | GST-portal format (₹, Indian commas, BOM): a GSTIN typo, a blank cell, a duplicate on the portal |

To run a new case, put its folder in `inputs/` and type `Reconcile inputs/<folder>`.

## Test set

```sh
npm test
```

This runs 19 cases (the 3 samples and the 16 in `tests/cases/`) and prints the score. The
cases include a 400-invoice month, every problem type, GST-portal and Tally exports, and three
inputs where the agent must stop. The expected answers are produced **by construction**:
`scripts/gen-cases.mjs` records which problem it planted in which row. They are not produced
by running the engine, so the test is independent of the engine. A case passes only if all four
totals are within ₹1, every status count is exact, and every flagged row has the right status at
the right file and row.

**End to end, through TrueForge:**

```sh
npm run test:agent
```

This runs the real agent in a TrueForge session on all 19 cases and **rejects every approval**,
so nothing is recorded or sent. It then checks what the agent did:
- it proposed to record exactly the expected eligible ITC (within ₹1);
- it proposed to email exactly the expected suppliers about exactly the expected invoices;
- it stopped without proposing anything on the stop cases;
- its final message states eligible ITC and ITC at risk, and cites every flagged row.

Latest results (9 Dec 2026):

| Model | Score | Model calls | Tokens per case (in / out) | Time per case |
|---|---|---|---|---|
| Claude Haiku 4.5 (credits) | **19/19** | 54 | 15.5k / 1.4k | 14 s |
| Gemini Flash-Lite (free) | **19/19** | 56 | 13.4k / 1.3k | 9 s |

The full run on Haiku cost about US$0.43 by our estimate at list price. Run a single case by hand with
`npm run agent -- "Reconcile samples/01-small-trader"`.

`node scripts/smoke-mcp.mjs` calls every MCP tool over HTTP, the way TrueForge does. It checks the
safety refusals too: a wrong amount, invoices that are not follow-up items, recording the same run
twice, a path outside the project, and a missing token.

The rubric judges can use to make new cases is in [RUBRIC.md](RUBRIC.md).

The one-page brief is [docs/brief.pdf](docs/brief.pdf) and the slides are [docs/slides.pdf](docs/slides.pdf) (sources: `docs/*.html`).

## Models

Every model call goes through TrueForge. `MODEL_MODE` in `.env` picks the order:
- `free`: Gemini Flash-Lite first, then Gemini 3.8 Flash and Groq gpt-oss-120b. Used for development and test runs.
- `credits`: Claude Haiku 4.5 through the team TrueFoundry gateway (`tfy-managed/claude-haiku-4-5-20251001`) first. Used for the finale.

`AGENT_MODEL` in `.env` overrides both. Because the tools do the arithmetic, a small, cheap model is enough.

## Known limitations

- One month per run, CSV only (save an `.xlsx` as CSV first), at most 1,000 rows per file.
- Credit and debit notes (negative amounts) are not supported. They are flagged as INCOMPLETE_ROW.
- Does not check the tax rate, the place of supply or blocked credits under section 17(5). It
  only checks whether the books agree with GSTR-2B.
- Invoice-number matching ignores punctuation and leading zeros, so `INV/20/257` and
  `INV/2025/7` would be treated as the same invoice from the same supplier.
- Emails and ledger entries go to local mock files, not to a real mail server or accounting
  system.

## Declared reuse

- TrueForge setup patterns (provider, MCP server and agent registration; WSL scripts) are taken
  from our Round 1 project, [forge-agent](https://github.com/Rithish-2914/forge-agent).
- Libraries: `@modelcontextprotocol/sdk`, `zod`.
- An AI coding assistant was used while building this.
- All data is synthetic. Supplier names and GSTINs are made up and carry valid check characters.
