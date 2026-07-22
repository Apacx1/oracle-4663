// Append-only revenue ledger. Every job outcome is recorded as one JSON line,
// so buy-and-burn can later be driven from real settled numbers rather than
// estimates -- and the ledger can be published without exposing anything private.
// No wallet, key or balance is ever written here.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Use fileURLToPath, NOT url.pathname: pathname percent-encodes spaces, so on a
// path like "/Users/x/Library/Application Support/..." every write failed with
// ENOENT and the ledger silently stayed empty.
const FILE = process.env.ACP_LEDGER || fileURLToPath(new URL("./jobs.ndjson", import.meta.url));

export function appendJob(record) {
  try {
    appendFileSync(FILE, JSON.stringify({ ts: new Date().toISOString(), ...record }) + "\n");
  } catch (e) {
    // Loud, not silent: a lost ledger line means lost revenue accounting.
    console.error("LEDGER WRITE FAILED -- revenue not recorded:", e && e.message);
    console.error("  path:", FILE);
  }
}

export function summary() {
  if (!existsSync(FILE)) return { jobs: 0, completed: 0, revenue_usdc: 0, by_offering: {} };
  const lines = readFileSync(FILE, "utf8").trim().split("\n").filter(Boolean).map(l => {
    try { return JSON.parse(l); } catch { return null; }
  }).filter(Boolean);

  const submitted = new Map();
  for (const r of lines) if (r.status === "submitted") submitted.set(r.job_id, r);

  let completed = 0, revenue = 0;
  const byOffering = {};
  for (const r of lines) {
    if (r.status !== "completed") continue;
    completed++;
    const s = submitted.get(r.job_id);
    if (!s) continue;                       // completed without a recorded submission
    revenue += s.price_usdc || 0;
    byOffering[s.offering] = byOffering[s.offering] || { jobs: 0, revenue_usdc: 0 };
    byOffering[s.offering].jobs++;
    byOffering[s.offering].revenue_usdc += s.price_usdc || 0;
  }
  return {
    jobs: submitted.size, completed, revenue_usdc: Math.round(revenue * 1e6) / 1e6,
    failed: lines.filter(r => r.status === "failed").length,
    rejected: lines.filter(r => r.status === "rejected").length,
    by_offering: byOffering,
    note: "Revenue counts only jobs that reached job.completed. Settlement token depends on " +
          "chain: USDC on Base, USDG on Robinhood Chain (4663) -- the SDK's 'USDC' slot for " +
          "4663 resolves to the USDG contract 0x5fc5...1d168. The figure is gross of any " +
          "protocol fee taken at settlement.",
  };
}

if (import.meta.url === `file://${process.argv[1]}`) console.log(JSON.stringify(summary(), null, 2));
