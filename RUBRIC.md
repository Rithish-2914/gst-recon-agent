# Test-case rubric

This rubric lets you build a new test case and work out the right answer by hand, without
running the agent. Every rule below is exactly what the agent applies.

## 1. Input format

A case is a **folder holding two CSV files**:

| File | Name must contain | What it is |
|---|---|---|
| Purchase register | `register` (e.g. `purchase_register.csv`) | The buyer's own books: one row per purchase invoice |
| GSTR-2B | `2b` (e.g. `gstr2b.csv`) | What the suppliers reported on the GST portal for the same month |

Columns, in any order, in **both** files:

| Column | Required | Accepted header names (case and punctuation ignored) | Format |
|---|---|---|---|
| `supplier_gstin` | yes | GSTIN, Supplier GSTIN, GSTIN of supplier, GSTIN/UIN of Supplier, Party GSTIN | 15 characters, valid check character |
| `invoice_no` | yes | Invoice No, Invoice number, Bill No., Document number | text |
| `taxable_value` | yes | Taxable Value, Taxable Value (₹), Taxable Amount | number |
| `igst`, `cgst`, `sgst` | at least one | IGST / Integrated Tax, CGST / Central Tax, SGST / State/UT Tax (with or without "Amount" or "(₹)") | number; blank = 0 |
| `invoice_date` | no | Invoice Date, Bill Date, Date | DD-MM-YYYY, DD/MM/YYYY, YYYY-MM-DD or 05-Oct-2026 |
| `supplier_name` | no | Supplier Name, Trade/Legal name, Party Name | text |

- Numbers may be written `12345.6`, `12,345.60` or `1,23,456.78`, with or without `₹`.
- Comma-separated (semicolon or tab also work). Saved from Excel as "CSV UTF-8" is fine.
- Up to **1,000 data rows per file**. Rows are numbered as in Excel: the header is row 1.
- Amounts are in rupees. A **credit note** is a row with negative amounts, or a row whose
  "Document type" / "Note type" column says credit note. It is matched like an invoice (against
  a credit note with the same number) and its tax counts as negative. A row that mixes positive
  and negative amounts is INCOMPLETE_ROW.

See `samples/` for three ready-made cases, including one in GST-portal export format.

## 2. How to make a new case

1. Copy a sample folder into `inputs/`, e.g. `inputs/judge-1/`.
2. Change it any way you like. Things worth trying:
   - change an amount in one file only (by more than ₹1, or by less than ₹1)
   - delete a row from one file only
   - copy a register row so it appears twice
   - write an invoice number differently in one file (`ABC/26-27/0042` vs `abc-2627-42`)
   - change the last character of a register GSTIN (this always makes it invalid)
   - blank out a required cell, or type text into an amount
   - add new invoices: put the same row in both files to make a match. A GSTIN is only valid
     if its 15th character is the right check character. The safe way is to reuse a GSTIN
     that is already in the samples.
3. Work out the answer with section 3. The agent is run with the same instruction as for the
   samples: **`Reconcile inputs/judge-1`**.

## 3. How to work out the right answer by hand

Work through the purchase register from top to bottom. Each register row gets exactly one status:

1. **INCOMPLETE_ROW**: invoice number, GSTIN or taxable value is blank, or an amount is not a
   number or is negative. These rows are excluded from all totals. If a GSTR-2B row has the same
   GSTIN and invoice number, that GSTR-2B row is treated as used and is not reported again.
2. **INVALID_GSTIN**: the GSTIN is not 15 characters, does not follow the pattern
   (2 digits, 5 letters, 4 digits, letter, entity character, `Z`, check character), has a state
   code that does not exist, or has the wrong check character.
3. **DUPLICATE_IN_REGISTER**: the same GSTIN and invoice number (see "same invoice" below)
   already appeared higher up in the register. The first one is processed normally. Each later
   copy is flagged and excluded from all totals.
4. Look for a GSTR-2B row with the same GSTIN and the same invoice number:
   - none → **MISSING_IN_2B**
   - found, and taxable value, IGST, CGST and SGST all agree **within ₹1.00** → **MATCHED**.
     Different dates or different spelling of the invoice number do not matter. The agent
     reports them as notes.
   - found, but any of the four differs by **more than ₹1.00** → **VALUE_MISMATCH**

"Same invoice number" ignores upper/lower case, spaces, punctuation and leading zeros in each
group of digits, but keeps the groups apart. So `INV/2026/007`, `inv-2026-7` and `INV 2026 07`
are the same invoice; `INV/2026/17` is a different one, and so is `INV/20/257` against
`INV/2025/7`. If no exact match exists, a number that agrees only once every separator is
removed (`SAH26270142` against `SAH/26-27/0142`) is still MATCHED when it is the only candidate
from that supplier, with a note asking a person to confirm it.

**Tax checks** never change a status; they add a note to the row: IGST and CGST/SGST on one
invoice, CGST not equal to SGST, IGST from a supplier in the buyer's own state or CGST/SGST from
another state (the buyer's state is the state of the suppliers who charge CGST+SGST), and a tax
amount that is not a GST rate (0, 0.1, 0.25, 1, 1.5, 3, 5, 6, 7.5, 12, 18, 28 or 40% of the
taxable value, ±0.1 point).

Then for GSTR-2B:

5. **DUPLICATE_IN_2B**: same GSTIN and invoice number as a GSTR-2B row higher up. It is ignored
   for matching.
6. **MISSING_IN_REGISTER**: a GSTR-2B row that no register row used.

Totals. Tax on a row = IGST + CGST + SGST.

| Figure | Rule |
|---|---|
| **Eligible ITC** | sum of the register tax over MATCHED rows (credit notes negative), minus credit notes in the register that are MISSING_IN_2B |
| **ITC at risk** | sum of the register tax over VALUE_MISMATCH, MISSING_IN_2B (invoices only) and INVALID_GSTIN rows |
| **ITC in books** | Eligible ITC + ITC at risk |
| **ITC on portal, not in books** | sum of the GSTR-2B tax over MISSING_IN_REGISTER rows |

**Suppliers to follow up:** every supplier with at least one MISSING_IN_2B or VALUE_MISMATCH row.

## 4. What counts as correct

- Each of the four totals is within **₹1** of the hand-worked figure.
- Every row that is not MATCHED is listed with the **right status, file and row number**.
- No MATCHED row is listed as a problem.
- The agent asks for approval before recording ITC and before emailing suppliers, and does not
  record or send anything that was rejected.
- For a **stop** case (see below), the agent says why it stopped, does not show any totals, and
  asks for no approvals.

`npm test` checks exactly these points for every case in `samples/` and `tests/cases/`.

## 5. Hard and unusual cases, and what the agent does

| Case | How to make it | What the agent must do |
|---|---|---|
| Wrong or broken file | Give a bank statement as the GSTR-2B file, delete the GSTIN column, or leave only the header | **Stop.** Name the file and the missing column. Nothing is recorded or sent |
| Too many unreadable rows | Make more than half of the rows in one file incomplete | **Stop**: the file is probably the wrong one or is badly exported |
| More than 1,000 rows | Paste in 1,001 rows | **Stop** and ask for the file to be split by month |
| GSTIN typo | Change the last character of a register GSTIN | Flag INVALID_GSTIN, exclude it from Eligible ITC, and point to the GSTR-2B row that is probably the same invoice (its GSTR-2B row shows as MISSING_IN_REGISTER) |
| Invoice booked twice | Copy a register row | Flag the second copy as DUPLICATE_IN_REGISTER and count it once |
| Same invoice, different spelling or date | `ABC/26-27/0042` vs `abc-2627-42` | MATCHED, with a note |
| Two invoices whose numbers differ only in separators | `X/20/257` and `X/2025/7` from one supplier, in both files | Both MATCHED to their own GSTR-2B row |
| Credit note | A row with negative amounts, numbered `CN/26-27/0907` | Matched like an invoice; reduces Eligible ITC. If GSTR-2B lacks it: MISSING_IN_2B, still subtracted from Eligible ITC, supplier followed up |
| Wrong tax type or rate | IGST from a same-state supplier, or tax at 15% | MATCHED (if both files agree), with a note for a person |
| Rounding | Change an amount by ₹0.50 | MATCHED. A change of ₹1.01 or more is a VALUE_MISMATCH |
| Blank or text in a cell | Blank the taxable value, or type `N/A` in IGST | INCOMPLETE_ROW, excluded, and the agent asks for it to be fixed |
| Two candidate folders | Ask it to "reconcile October" when two October folders exist | Asks which one instead of guessing |
