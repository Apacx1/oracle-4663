// ============================================================================
// ORACLE-4663 -- sandbox BUYER
//
// Places real jobs against your own seller agent so you can reach the 10
// completed transactions Virtuals requires for graduation.
//
// ACP requires buyer != seller, so this runs as a SECOND agent with its own
// wallet and signer. Fill the BUYER_* values in .env.
//
// Money DOES move here. It moves from your buyer wallet to your seller wallet,
// minus protocol fees, so the true cost is just the fees.
//
//   npm run buy          -- run the full sandbox set
//   npm run buy -- 1     -- run a single job (do this first)
// ============================================================================

import "dotenv/config";
import { AcpAgent, PrivyAlchemyEvmProviderAdapter } from "@virtuals-protocol/acp-node-v2";

const CHAIN_ID = Number(process.env.ACP_CHAIN_ID || 4663);   // Robinhood Chain
const SELLER = process.env.ACP_WALLET_ADDRESS;

const REQUIRED = ["BUYER_WALLET_ADDRESS", "BUYER_WALLET_ID", "BUYER_SIGNER_PRIVATE_KEY"];
const missing = REQUIRED.filter(k => !process.env[k]);
if (missing.length) {
  console.error("\nMissing in .env:\n  " + missing.join("\n  ") +
    "\n\nThe buyer must be a DIFFERENT agent from the seller. Create a second\n" +
    "agent on https://app.virtuals.io/acp/, add a signer, and put its wallet\n" +
    "address, wallet id and signer key in .env under the BUYER_ names.\n");
  process.exit(1);
}
if (!SELLER) { console.error("ACP_WALLET_ADDRESS (the seller) is not set in .env"); process.exit(1); }
if (process.env.BUYER_WALLET_ADDRESS.toLowerCase() === SELLER.toLowerCase()) {
  console.error("\nBuyer and seller are the same wallet. ACP rejects that.\n" +
                "The buyer must be a separate agent.\n");
  process.exit(1);
}

// The 10 jobs, spread across all three offerings so graduation exercises
// every code path rather than the same one ten times.
const TOKEN = "0x020bfC650A365f8BB26819deAAbF3E21291018b4";  // CASHCAT
const TOKEN2 = "0x39dBED3a2bd333467115dE45665cC57F813C4571"; // PONS
const WALLET = "0x2dBAf98620aC5Bbe3441f756fEfF82702D095b1a";

const PLAN = [
  ["token_dossier", { token_address: TOKEN }],
  ["chain_pulse",   { min_usd: 10000 }],
  ["wallet_xray",   { wallet_address: WALLET }],
  ["token_dossier", { token_address: TOKEN2 }],
  ["chain_pulse",   { min_usd: 25000 }],
  ["wallet_xray",   { wallet_address: WALLET, limit: 50 }],
  ["token_dossier", { token_address: TOKEN }],
  ["chain_pulse",   { min_usd: 50000 }],
  ["wallet_xray",   { wallet_address: WALLET }],
  ["token_dossier", { token_address: TOKEN2 }],
];

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function main() {
  // Optional second arg filters to one offering, e.g.  npm run buy -- 1 chain_pulse
  const only = process.argv[3];
  const source = only ? PLAN.filter(([n]) => n === only) : PLAN;
  if (only && source.length === 0) {
    console.error(`No offering named "${only}". Use one of: ${[...new Set(PLAN.map(p => p[0]))].join(", ")}`);
    process.exit(1);
  }
  const limit = Number(process.argv[2] || source.length);
  const plan = source.slice(0, Math.max(1, Math.min(limit, source.length)));

  log(`buyer starting -- ${plan.length} job(s) against seller ${SELLER} on chain ${CHAIN_ID}`);

  const agent = await AcpAgent.create({
    evmProvider: await PrivyAlchemyEvmProviderAdapter.create({
      walletAddress: process.env.BUYER_WALLET_ADDRESS,
      walletId: process.env.BUYER_WALLET_ID,
      signerPrivateKey: process.env.BUYER_SIGNER_PRIVATE_KEY,
    }),
  });

  let done = 0, failed = 0;
  let resolveCurrent = null;

  agent.on("entry", async (session, entry) => {
    try {
      if (entry.kind !== "system") return;
      const t = entry.event.type;

      // Seller proposed a price -> pay it.
      if (t === "budget.set") {
        log(`  job ${session.jobId}: seller asked ${entry.event.amount} -- funding`);
        await session.fund();
        return;
      }

      if (t === "job.completed") {
        done++;
        log(`  job ${session.jobId}: COMPLETED  (${done} done)`);
        resolveCurrent && resolveCurrent();
      } else if (t === "job.rejected") {
        failed++;
        log(`  job ${session.jobId}: REJECTED -- ${entry.event.reason || "no reason given"}`);
        resolveCurrent && resolveCurrent();
      } else if (t === "job.expired") {
        failed++;
        log(`  job ${session.jobId}: EXPIRED (seller offline?)`);
        resolveCurrent && resolveCurrent();
      }
    } catch (e) {
      log("  handler error:", e?.message || e);
      resolveCurrent && resolveCurrent();
    }
  });

  await agent.start(() => log("connected"));

  for (const [i, [name, requirement]] of plan.entries()) {
    log(`[${i + 1}/${plan.length}] ordering ${name} ${JSON.stringify(requirement)}`);
    try {
      // Omitting evaluatorAddress = skip-evaluation mode: the seller's submit
      // auto-completes the job and releases funds. Fewest moving parts.
      const jobId = await agent.createJobByOfferingName(
        CHAIN_ID, name, SELLER, requirement);
      log(`  created job ${jobId}, waiting for it to settle...`);

      await Promise.race([
        new Promise(r => { resolveCurrent = r; }),
        new Promise(r => setTimeout(() => { log("  timed out after 3 min"); failed++; r(); }, 180000)),
      ]);
      resolveCurrent = null;
    } catch (e) {
      failed++;
      log(`  could not create job: ${e?.shortMessage || e?.message || e}`);
    }
    await new Promise(r => setTimeout(r, 3000));
  }

  log(`\nfinished -- ${done} completed, ${failed} failed`);
  log(done >= 10 ? "You have the 10 needed for graduation."
                 : `${10 - done} more completed job(s) needed for graduation.`);
  try { await agent.stop(); } catch {}
  process.exit(0);
}

main().catch(e => { console.error("fatal:", e?.message || e); process.exit(1); });
