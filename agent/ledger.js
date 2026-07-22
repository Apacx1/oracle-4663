// Append-only revenue ledger. Every job outcome is recorded as one JSON line,
// so buy-and-burn can later be driven from real settled numbers rather than
// estimates -- and the ledger can be published without exposing anything private.
// No wallet, key or balance is ever written here.
import { appendFileSync, existsSync, readFileSync } from "node:fs";

const FILE = process.env.ACP_LEDGER || new URL("./jobs.ndjson", import.meta.url).pathname;

export function appendJob(record) {
  try {
    appendFileSync(FILE, JSON.stringify({ ts: new Date().toISOString(), ...record }) + "\n");
  } catch (e) {
    console.warn("ledger write failed:", e && e.message);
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
    note: "Revenue counts only jobs that reached job.completed. Settlement is USDC on Base; " +
          "the 'revenue' figure is gross of any protocol fee taken at settlement.",
  };
}

if (import.meta.url === `file://${process.argv[1]}`) console.log(JSON.stringify(summary(), null, 2));
