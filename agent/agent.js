// ============================================================================
// ORACLE-4663 -- ACP seller agent
//
// A thin adapter: ACP delivers jobs, we call the live analytics API, we submit
// the result. The API is the product; this process is the commerce shell.
//
// SDK: @virtuals-protocol/acp-node-v2   (v1 is archived -- do not use it)
// Settlement: USDC on Base, USDG on Robinhood Chain (4663) -- the SDK's USDC
// slot for 4663 resolves to the USDG contract.
//
// SECRETS: read from the environment only. This file never logs a private key
// and never asks for one. Put them in .env; keep .env out of version control.
//
//   npm install
//   npm start
// ============================================================================

import "dotenv/config";
import { AcpAgent, PrivyAlchemyEvmProviderAdapter, AssetToken }
  from "@virtuals-protocol/acp-node-v2";
import { OFFERINGS, validateRequirement, normaliseRequirement } from "./offerings.js";
import { fulfil, FulfilError, API_BASE, DELIVERABLE_KEY } from "./fulfil.js";
import { appendJob } from "./ledger.js";

// ---------------------------------------------------------------- config

const REQUIRED_ENV = ["ACP_WALLET_ADDRESS", "ACP_WALLET_ID", "ACP_SIGNER_PRIVATE_KEY"];
const missing = REQUIRED_ENV.filter(k => !process.env[k]);
if (missing.length) {
  console.error("\nMissing required environment variables:\n  " + missing.join("\n  ") +
    "\n\nCopy .env.example to .env and fill them in from your agent's page on\n" +
    "https://app.virtuals.io/acp/agents/ (Signers tab -> + Add Signer -> Copy Key).\n");
  process.exit(1);
}

// Bumped when deliverable shape changes, so the ledger says which build served a job.
const BUILD = "2026.07.22-wrapped-deliverable";

const DRY_RUN = /^(1|true|yes)$/i.test(process.env.ACP_DRY_RUN || "");
const log = (...a) => console.log(new Date().toISOString(), ...a);
const warn = (...a) => console.warn(new Date().toISOString(), "WARN", ...a);

// ---------------------------------------------------------------- helpers

// The offering name is carried on the job description by createJobFromOffering.
// Fall back to inferring it from the requirement shape so a hand-built job that
// omits the description still gets served rather than silently stalling.
function resolveOffering(session, requirement) {
  const desc = session.job?.description;
  if (desc && OFFERINGS[desc]) return desc;
  if (desc) {
    const hit = Object.keys(OFFERINGS).find(n => n.toLowerCase() === String(desc).toLowerCase());
    if (hit) return hit;
  }
  if (requirement && typeof requirement === "object") {
    if (requirement.token_address) return "token_dossier";
    if (requirement.wallet_address) return "wallet_xray";
    if ("min_usd" in requirement) return "chain_pulse";
  }
  return null;
}

function parseRequirement(content) {
  if (content == null) return {};
  if (typeof content === "object") return content;
  try { return JSON.parse(content); } catch { return { _raw: String(content) }; }
}

// Track what each job is for, so job.funded knows what to build.
const jobs = new Map();   // jobId -> { offeringName, requirement }

// ---------------------------------------------------------------- main

async function main() {
  log(`ORACLE-4663 ACP seller starting. API: ${API_BASE}${DRY_RUN ? "  [DRY RUN]" : ""}`);
  log("Offerings:", Object.entries(OFFERINGS)
    .map(([n, o]) => `${n} $${o.price_usdc}`).join("  |  "));

  // NOTE: the SDK key is `evmProvider`, not `provider`. Getting this wrong
  // fails at connect time with an unhelpful message.
  const agent = await AcpAgent.create({
    evmProvider: await PrivyAlchemyEvmProviderAdapter.create({
      walletAddress: process.env.ACP_WALLET_ADDRESS,
      walletId: process.env.ACP_WALLET_ID,
      signerPrivateKey: process.env.ACP_SIGNER_PRIVATE_KEY,
      // Omitting `chains` gets the SDK default: [base, robinhood].
      // Do NOT pin this to [base] -- Robinhood Chain (4663) jobs would then be
      // rejected with "ACP not configured for chainId 4663". On 4663 the SDK's
      // USDC slot resolves to the USDG contract 0x5fc5...1d168, so
      // AssetToken.usdc(price, 4663) correctly settles in USDG.
      ...(process.env.ACP_BUILDER_CODE ? { builderCode: process.env.ACP_BUILDER_CODE } : {}),
    }),
  });

  agent.on("entry", async (session, entry) => {
    const jobId = session.jobId;
    try {
      // ---- buyer's requirement arrives as the first message on an open job ----
      if (entry.kind === "message" && entry.contentType === "requirement" && session.status === "open") {
        const requirement = parseRequirement(entry.content);
        const offeringName = resolveOffering(session, requirement);

        if (!offeringName) {
          warn(`job ${jobId}: cannot determine offering; declining`);
          await session.sendMessage(
            "I could not determine which service this job is for. Please order one of: " +
            Object.keys(OFFERINGS).join(", ") + ".");
          return;
        }

        const check = validateRequirement(offeringName, requirement);
        if (!check.ok) {
          warn(`job ${jobId}: invalid requirement -- ${check.errors.join("; ")}`);
          await session.sendMessage(
            `I cannot run "${offeringName}" with those inputs: ${check.errors.join("; ")}. ` +
            `Example: ${JSON.stringify(OFFERINGS[offeringName].example)}`);
          return;
        }

        const norm = normaliseRequirement(offeringName, requirement);
        jobs.set(jobId, { offeringName, requirement: norm, started: Date.now() });

        const price = OFFERINGS[offeringName].price_usdc;
        log(`job ${jobId}: "${offeringName}" ${JSON.stringify(norm)} -> budget $${price}`);
        if (!DRY_RUN) await session.setBudget(AssetToken.usdc(price, session.chainId));
        return;
      }

      if (entry.kind !== "system") return;

      switch (entry.event.type) {
        case "job.created":
          log(`job ${jobId}: created`);
          break;

        // ---- paid: do the work, then submit ----
        case "job.funded": {
          const rec = jobs.get(jobId);
          if (!rec) {
            warn(`job ${jobId}: funded but no requirement on record; asking buyer to resend`);
            await session.sendMessage(
              "I did not receive a readable requirement for this job. Please resend it and I " +
              "will deliver immediately, or reject the job for a refund.");
            return;
          }
          log(`job ${jobId}: funded -- fulfilling "${rec.offeringName}"`);
          try {
            const deliverable = await fulfil(rec.offeringName, rec.requirement);
            if (DRY_RUN) { log(`job ${jobId}: [DRY RUN] would submit`, deliverable.headline); return; }
            await session.submit(JSON.stringify(deliverable));
            const conformant = typeof deliverable[DELIVERABLE_KEY[rec.offeringName]] === "string";
            log(`job ${jobId}: submitted [${conformant ? "schema ok" : "SCHEMA MISMATCH"}] -- ${deliverable.headline}`);
            if (!conformant) warn(`job ${jobId}: deliverable is MISSING the registered key "${DELIVERABLE_KEY[rec.offeringName]}" -- buyers validating the schema will reject this`);
            appendJob({
              job_id: String(jobId), offering: rec.offeringName,
              price_usdc: OFFERINGS[rec.offeringName].price_usdc,
              requirement: rec.requirement, status: "submitted",
              submitted_at: new Date().toISOString(),
              took_ms: Date.now() - rec.started,
              // Record the envelope shape so schema conformance is auditable
              // after the fact. Without this, a repeat of the missing-wrapper
              // bug is invisible in the ledger.
              deliverable_key: DELIVERABLE_KEY[rec.offeringName],
              deliverable_conformant:
                typeof deliverable[DELIVERABLE_KEY[rec.offeringName]] === "string",
              deliverable_bytes: JSON.stringify(deliverable).length,
              agent_build: BUILD,
            });
          } catch (e) {
            // Never submit a fabricated deliverable. Tell the buyer the truth
            // and let them reject for a refund.
            const msg = e instanceof FulfilError ? e.message : "An unexpected error occurred.";
            warn(`job ${jobId}: fulfilment failed -- ${msg}`);
            await session.sendMessage(
              `I could not complete this job: ${msg} I have NOT submitted a result. ` +
              `Please reject this job to be refunded, and try again later.`);
            appendJob({
              job_id: String(jobId), offering: rec.offeringName,
              price_usdc: OFFERINGS[rec.offeringName].price_usdc,
              status: "failed", error: msg, failed_at: new Date().toISOString(),
            });
          }
          break;
        }

        case "job.completed":
          log(`job ${jobId}: COMPLETED -- paid`);
          appendJob({ job_id: String(jobId), status: "completed",
                      completed_at: new Date().toISOString() });
          jobs.delete(jobId);
          break;

        case "job.rejected":
          warn(`job ${jobId}: rejected by buyer`);
          appendJob({ job_id: String(jobId), status: "rejected",
                      rejected_at: new Date().toISOString() });
          jobs.delete(jobId);
          break;

        case "job.expired":
          warn(`job ${jobId}: expired`);
          jobs.delete(jobId);
          break;
      }
    } catch (e) {
      // A thrown handler must not kill the listener.
      warn(`job ${jobId}: handler error --`, e && e.message ? e.message : e);
    }
  });

  await agent.start(() => log("connected -- listening for jobs"));

  const shutdown = async (sig) => {
    log(`${sig} received, stopping`);
    try { await agent.stop(); } catch {}
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch(e => {
  console.error("fatal:", e && e.message ? e.message : e);
  process.exit(1);
});
