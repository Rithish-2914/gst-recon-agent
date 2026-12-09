// GSTIN checks: 15 characters = state code (2 digits) + PAN (10) + entity number (1) + 'Z' + check
// character. The check character uses the published base-36 weighted checksum.
const CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const PATTERN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

export function gstinCheckChar(first14) {
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const v = CHARS.indexOf(first14[i]);
    if (v < 0) return null;
    const p = v * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(p / 36) + (p % 36);
  }
  return CHARS[(36 - (sum % 36)) % 36];
}

/** Returns null when valid, otherwise a short reason a person can act on. */
export function gstinProblem(raw) {
  const g = String(raw ?? "").trim().toUpperCase();
  if (!g) return "GSTIN is blank";
  if (g.length !== 15) return `GSTIN has ${g.length} characters, expected 15`;
  if (!PATTERN.test(g)) return "GSTIN does not follow the format 2 digits + PAN + entity + Z + check";
  const state = Number(g.slice(0, 2));
  if (!((state >= 1 && state <= 38) || state === 97 || state === 99)) return `GSTIN state code ${g.slice(0, 2)} does not exist`;
  const expected = gstinCheckChar(g.slice(0, 14));
  if (expected !== g[14]) return `GSTIN check character is ${g[14]}, expected ${expected} (likely a typo)`;
  return null;
}

/** Build a valid GSTIN from state code + PAN + entity number (used to make synthetic data). */
export function makeGstin(state, pan, entity = "1") {
  const first14 = `${String(state).padStart(2, "0")}${pan}${entity}Z`;
  return first14 + gstinCheckChar(first14);
}
