// ============================================================================
// Fulfilment: turn a validated ACP requirement into a deliverable by calling
// the live ORACLE-4663 API.
//
// Design rule: NEVER fabricate a deliverable. If the API is unreachable, times
// out, or returns an error, this throws and the caller declines the job. A
// buyer who paid USDC gets real analysis or nothing -- never a plausible-
// looking guess.
// ============================================================================

import { OFFERINGS } from "./offerings.js";

export const API_BASE = process.env.ORACLE_API_BASE || "https://api.oracle4663.com";
const TIMEOUT_MS = Number(process.env.ORACLE_API_TIMEOUT_MS || 20000);
const RETRIES = 2;

export class FulfilError extends Error {
  constructor(message, { retryable = false, status = null, code = null } = {}) {
    super(message);
    this.name = "FulfilError";
    this.retryable = retryable;
    this.status = status;
    this.code = code;
  }
}

async function getJson(path, fetchImpl = fetch) {
  let lastErr = null;
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
    try {
      const res = await fetchImpl(API_BASE + path, {
        signal: ac.signal,
        headers: { accept: "application/json", "user-agent": "oracle4663-acp-agent" },
      });
      const text = await res.text();
      let body = null;
      try { body = JSON.parse(text); } catch {
        throw new FulfilError("Analytics API returned a non-JSON response.", { retryable: true });
      }
      if (res.ok) return body;

      // The API returns structured errors; surface the code without leaking internals.
      const code = body && body.code;
      if (res.status === 400 || res.status === 404)
        throw new FulfilError(
          (body && body.error) || "The requested address could not be analysed.",
          { retryable: false, status: res.status, code });
      lastErr = new FulfilError(
        "Analytics API is temporarily unavailable.", { retryable: true, status: res.status, code });
    } catch (e) {
      if (e instanceof FulfilError && !e.retryable) throw e;
      lastErr = e && e.name === "AbortError"
        ? new FulfilError("Analytics API timed out.", { retryable: true })
        : (e instanceof FulfilError ? e : new FulfilError("Analytics API is unreachable.", { retryable: true }));
    } finally { clearTimeout(timer); }
    if (attempt < RETRIES) await new Promise(r => setTimeout(r, 600 * (attempt + 1)));
  }
  throw lastErr || new FulfilError("Analytics API failed.", { retryable: true });
}

// ---------------------------------------------------------------- deliverables

function tokenDeliverable(d) {
  const t = d.token, A = d.holder_analysis, r = d.risk;
  return {
    type: "token_dossier",
    chain: d.chain,
    token: {
      address: t.address, symbol: t.symbol, name: t.name, decimals: t.decimals,
      category: t.category, category_confidence: t.category_detail?.confidence,
      price_usd: t.price_usd, market_cap_usd: t.market_cap_usd,
      volume_24h_usd: t.volume_24h_usd, holder_count: t.holder_count,
    },
    supply: A.supply,
    coverage: A.coverage,
    concentration: A.concentration,
    top_holders: A.holders,
    liquidity_lock_status: A.liquidity_lock_status,
    ownership_status: A.ownership_status,
    launchpad_attribution: t.launchpad_attribution,
    risk: {
      score: r.score, max_score: r.max_score, level: r.level,
      higher_is_worse: r.higher_is_worse, thresholds: r.scale.thresholds,
      confidence: r.confidence, data_completeness: r.data_completeness,
      factors: r.factors, methodology_version: r.methodology_version,
      methodology_url: r.methodology_url,
      assessment_type: r.assessment_type, security_note: r.security_note,
    },
    assessment: d.assessment,
    headline: `${t.symbol}: risk ${r.score}/100 (${r.level}). ` +
      `Largest individual wallet ${(A.concentration.largest_individual_wallet_pct || 0).toFixed(2)}% ` +
      `of circulating. Liquidity ${A.flags.has_liquidity ? "detected" : "NOT found in examined holders"}.`,
    data_as_of: d.data_as_of,
    source: "https://api.oracle4663.com" + `/v1/token/${t.address}`,
  };
}

function walletDeliverable(d) {
  const w = d.wallet;
  return {
    type: "wallet_xray",
    chain: d.chain,
    wallet: {
      address: w.address,
      known_value_usd: w.known_value_usd,
      valuation_scope: w.valuation_scope,
      valuation_scope_note: w.valuation_scope_note,
      native_asset_included: w.native_asset_included,
      total_positions: w.total_positions,
      priced_positions: w.priced_positions,
      unpriced_positions: w.unpriced_positions,
      valuation_coverage_positions_pct: w.valuation_coverage_positions_pct,
      valuation_complete: w.valuation_complete,
      valuation_warning: w.valuation_warning,
      price_as_of: w.price_as_of, price_source: w.price_source,
    },
    positions: d.positions,
    pagination: d.pagination,
    headline: `${w.total_positions} ERC-20 positions, ${w.priced_positions} priced ` +
      `(${w.valuation_coverage_positions_pct}% coverage). Known value $${w.known_value_usd} ` +
      `-- a floor, not a net worth.`,
    data_as_of: d.meta?.data_as_of,
    source: "https://api.oracle4663.com" + `/v1/wallet/${w.address}`,
  };
}

function pulseDeliverable(tape, overview) {
  const c = overview.composition;

  // The API has a fallback tape path (used when the primary transfer scan
  // fails) that returns real transfers but sets window_seconds to null and
  // omits `matched`. Reading those with `?? 0` and `?? "?"` produced the
  // headline "0 moves over $10000 in ?s" for a tape that had moves in it.
  // Never state a count we did not measure.
  const w = tape.window || {};
  const windowKnown = typeof w.window_seconds === "number" && w.window_seconds > 0;

  // Prefer the measured count; fall back to the paginated total, which is the
  // true number of matches even when only one page was returned.
  const matched = typeof w.matched === "number" ? w.matched
                : typeof tape.pagination?.total === "number" ? tape.pagination.total
                : Array.isArray(tape.transfers) ? tape.transfers.length
                : null;

  const complete = windowKnown && matched !== null;
  const movesPhrase = matched === null
    ? "match count unavailable on this scan"
    : `${matched} move${matched === 1 ? "" : "s"} over $${tape.filter?.min_value_usd}`;
  const windowPhrase = windowKnown
    ? `in ${w.window_seconds}s of chain${w.scan_limit_reached ? " (scan limit reached -- older activity not examined)" : ""}`
    : "over an UNDETERMINED window (degraded scan -- treat an empty tape as 'not measured', not 'nothing happened')";

  return {
    data_completeness: {
      complete,
      window_seconds_known: windowKnown,
      matched_count_measured: typeof w.matched === "number",
      reason: complete ? null
        : (w.incomplete_reason || "The tape ran on a degraded path; window metadata is unavailable."),
    },
    type: "chain_pulse",
    chain: overview.chain,
    composition: c,
    coverage: overview.coverage,
    methodology: overview.methodology,
    turnover_leaders: overview.turnover_leaders,
    top_by_market_cap: overview.top_by_market_cap,
    whale_tape: {
      filter: tape.filter,
      window: tape.window,
      pricing: tape.pricing,
      collapsing: tape.collapsing,
      kind_semantics: tape.kind_semantics,
      transfers: tape.transfers,
    },
    headline: `${c.tokens_indexed} tokens examined, $${(c.stablecoin_float_usd / 1e9).toFixed(2)}B ` +
      `stablecoin float. Whale tape: ${movesPhrase} ${windowPhrase}.`,
    note: overview.note,
    data_as_of: tape.data_as_of,
    source: "https://api.oracle4663.com/v1/chain/overview + /v1/tape",
  };
}

// Must match the `deliverable.required` key registered for each offering on ACP.
// If these drift, buyers validating the deliverable against the published
// schema will reject jobs that actually succeeded.
export const DELIVERABLE_KEY = {
  token_dossier: "dossier",
  wallet_xray: "xray",
  chain_pulse: "pulse",
};

const DISCLAIMER =
  "Analytics only -- not financial advice. Derived from public Blockscout data for " +
  "Robinhood Chain (id 4663). Unofficial; not affiliated with Robinhood Markets. " +
  "MARKET-STRUCTURE assessment, NOT a smart-contract security audit.";

// ---------------------------------------------------------------- entry point

export async function fulfil(offeringName, requirement, { fetchImpl = fetch } = {}) {
  const offering = OFFERINGS[offeringName];
  if (!offering) throw new FulfilError(`Unknown offering "${offeringName}".`);

  const started = Date.now();
  let payload;

  if (offeringName === "token_dossier") {
    payload = tokenDeliverable(await getJson(offering.endpoint(requirement), fetchImpl));
  } else if (offeringName === "wallet_xray") {
    payload = walletDeliverable(await getJson(offering.endpoint(requirement), fetchImpl));
  } else if (offeringName === "chain_pulse") {
    const [tape, overview] = await Promise.all([
      getJson(offering.endpoint(requirement), fetchImpl),
      getJson(offering.extraEndpoint(), fetchImpl),
    ]);
    payload = pulseDeliverable(tape, overview);
  } else {
    throw new FulfilError(`No fulfilment handler for "${offeringName}".`);
  }

  const body = {
    ...payload,
    delivered_at: new Date().toISOString(),
    generated_in_ms: Date.now() - started,
    provider: {
      agent: "ORACLE-4663",
      terminal: "https://oracle4663.com",
      api: API_BASE,
      docs: API_BASE + "/docs",
      methodology: API_BASE + "/methodology",
    },
    disclaimer: DISCLAIMER,
  };

  // The deliverable must match the schema registered on ACP, which requires a
  // single named string field per offering. Submitting the flat object instead
  // means a buyer validating against the published schema rejects the job.
  // Headline and disclaimer are repeated at the top level so the delivery is
  // readable without parsing the inner JSON; the schema allows extra keys.
  return {
    [DELIVERABLE_KEY[offeringName]]: JSON.stringify(body),
    type: body.type,
    headline: body.headline,
    delivered_at: body.delivered_at,
    disclaimer: DISCLAIMER,
  };
}
