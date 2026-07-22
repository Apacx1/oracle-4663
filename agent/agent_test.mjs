// ORACLE-4663 ACP agent tests. No chain, no wallet, no keys.
// Exercises requirement validation, offering resolution, fulfilment, deliverable
// shape, failure handling and the revenue ledger against real API response shapes.
import { OFFERINGS, validateRequirement, normaliseRequirement } from "./offerings.js";
import { fulfil, FulfilError, DELIVERABLE_KEY } from "./fulfil.js";
import { readFileSync } from "fs";

// The deliverable is wrapped in the key registered on ACP. Unwrap to inspect,
// and assert the wrapper itself is correct -- that mismatch shipped 10 bad jobs.
function unwrap(name, d) {
  const key = DELIVERABLE_KEY[name];
  if (typeof d[key] !== "string") throw new Error(`deliverable missing string key "${key}"`);
  return JSON.parse(d[key]);
}

let pass = 0, fail = 0;
const check = (n, c, e) => {
  if (c) { pass++; console.log("  ok   " + n); }
  else { fail++; console.log("  FAIL " + n + (e !== undefined ? "  -> " + JSON.stringify(e) : "")); }
};
const section = n => console.log("\n" + n);

const TOKEN = "0x020bfC650A365f8BB26819deAAbF3E21291018b4";
const WALLET = "0x2dBAf98620aC5Bbe3441f756fEfF82702D095b1a";

// ---- real-shaped API fixtures (trimmed from live responses) ----
const tokenRes = {
  chain: { name: "Robinhood Chain", id: 4663 },
  token: { address: TOKEN, symbol: "CASHCAT", name: "Cash Cat", decimals: 18,
    category: "meme", category_detail: { confidence: 0.3 }, price_usd: 0.0605,
    market_cap_usd: 59880684, volume_24h_usd: 12861287, holder_count: 33405,
    launchpad_attribution: { attribution_status: "UNKNOWN", confidence: 0 } },
  holder_analysis: {
    supply: { total_raw: "1000000000000000000000000000", total_formatted: "1000000000",
      circulating_formatted: "990388190.18", circulating_method: "TOTAL_SUPPLY_MINUS_BURN_ADDRESS_BALANCES" },
    coverage: { holders_examined: 50, examined_supply_coverage_pct: 38.08, classification_coverage_pct: 98 },
    concentration: { denominator: "CIRCULATING_SUPPLY", liquidity_pool_pct: 6.96,
      individual_wallet_pct: 29.02, largest_individual_wallet_pct: 2.6944, burned_pct: 0.96 },
    holders: [{ address: "0xpool", class: "LIQUIDITY_POOL", confidence: 0.85, verified: true,
      evidence: ["matched AMM pair/pool"] }],
    flags: { has_liquidity: true, has_unknown_contract: true },
    liquidity_lock_status: { status: "UNKNOWN", reason: "no lock registry" },
    ownership_status: { status: "UNKNOWN", reason: "no bytecode read" },
  },
  risk: { score: 18, max_score: 100, level: "LOW", higher_is_worse: true, confidence: 0.4638,
    scale: { thresholds: [{ level: "LOW", min: 0, max: 24 }] },
    data_completeness: { complete: false, missing: ["minority of supply"] },
    factors: [{ factor: "individual_wallet_concentration", points: 13, max_points: 30,
      reason: "...", evidence: ["29.02%"], confidence: 0.8 }],
    methodology_version: "market-structure-risk/2026.07.1",
    methodology_url: "https://api.oracle4663.com/methodology#risk",
    assessment_type: "MARKET_STRUCTURE", security_note: "not a security audit" },
  assessment: "Largest individual wallet holds 2.7%...",
  data_as_of: "2026-07-22T13:58:12.000Z",
};
const walletRes = {
  chain: { name: "Robinhood Chain", id: 4663 },
  wallet: { address: WALLET, known_value_usd: 1921823.41, net_worth_usd: 1921823.41,
    valuation_scope: "ERC20_ONLY", valuation_scope_note: "ERC-20 only",
    native_asset_included: false, total_positions: 98, priced_positions: 7,
    unpriced_positions: 91, valuation_coverage_positions_pct: 7.1429,
    valuation_complete: false, valuation_warning: "Incomplete valuation: 91 of 98...",
    price_as_of: "2026-07-22T13:55:52.070Z", price_source: "blockscout_token_registry" },
  positions: [{ token: TOKEN, symbol: "CASHCAT", amount: 26684875, value_usd: 1715170 }],
  pagination: { limit: 100, returned: 98, total: 98, has_more: false },
  meta: { data_as_of: "2026-07-22T13:55:52.070Z" },
};
const tapeRes = {
  chain: { name: "Robinhood Chain", id: 4663 },
  filter: { min_value_usd: 10000 },
  window: { window_seconds: 32, matched: 7, scan_limit_reached: true, transfers_scanned: 8000 },
  pricing: { as_of: "2026-07-22T13:59:36Z", source: "blockscout_token_registry" },
  collapsing: { strategy: "ONE_ROW_PER_TRANSACTION_LARGEST_LEG" },
  kind_semantics: { not_detected: ["SWAP", "ROUTING", "BRIDGE"] },
  transfers: [{ value_usd: 21641, kind: "TRANSFER", legs: 1 }],
  data_as_of: "2026-07-22T13:59:34Z",
};
const overviewRes = {
  chain: { name: "Robinhood Chain", id: 4663 },
  composition: { tokens_indexed: 50, tokenized_stocks: 12, stablecoins: 2, crypto: 1, meme: 35,
    stablecoin_float_usd: 7281910165 },
  coverage: { scope: "REGISTRY_PAGE_NOT_WHOLE_CHAIN", price_coverage_pct: 100 },
  methodology: { category_version: "token-category/2026.07.1" },
  turnover_leaders: [{ symbol: "WETH", turnover_ratio: 3.36 }],
  top_by_market_cap: [{ symbol: "USDE" }],
  note: "Volume figures are Blockscout-reported 24h values and may include router activity.",
};

function mockFetch(routes) {
  return async (url) => {
    for (const [frag, val] of Object.entries(routes)) {
      if (url.includes(frag)) {
        if (typeof val === "number")
          return { ok: false, status: val, text: async () =>
            JSON.stringify({ error: "nope", code: val === 404 ? "NOT_FOUND" : "UPSTREAM_UNAVAILABLE" }) };
        if (val === "timeout") { const e = new Error("aborted"); e.name = "AbortError"; throw e; }
        if (val === "html") return { ok: true, status: 200, text: async () => "<html>rate limited</html>" };
        return { ok: true, status: 200, text: async () => JSON.stringify(val) };
      }
    }
    return { ok: false, status: 404, text: async () => JSON.stringify({ error: "no route", code: "NOT_FOUND" }) };
  };
}

/* ───────────────── offerings ───────────────── */
section("offering definitions");
{
  const names = Object.keys(OFFERINGS);
  check("three offerings defined", names.length === 3, names);
  for (const [name, o] of Object.entries(OFFERINGS)) {
    check(`${name}: has price`, typeof o.price_usdc === "number" && o.price_usdc > 0);
    check(`${name}: has SLA`, typeof o.sla_minutes === "number");
    check(`${name}: has schema`, !!o.requirementSchema.properties);
    check(`${name}: has example`, !!o.example);
    check(`${name}: example validates`, validateRequirement(name, o.example).ok,
      validateRequirement(name, o.example).errors);
    check(`${name}: description warns it is not an audit or discloses limits`,
      /not a smart-contract security audit|not a claimed net worth|FLOOR|scan limit|not a full census/i
        .test(o.description));
    check(`${name}: description carries the advice disclaimer`,
      /not financial advice/i.test(o.description));
  }
  check("prices are the agreed tiers",
    OFFERINGS["token_dossier"].price_usdc === 0.50 &&
    OFFERINGS["wallet_xray"].price_usdc === 0.30 &&
    OFFERINGS["chain_pulse"].price_usdc === 0.20);
}

/* ───────────────── validation ───────────────── */
section("requirement validation");
{
  check("valid token address accepted", validateRequirement("token_dossier", { token_address: TOKEN }).ok);
  check("missing address rejected", !validateRequirement("token_dossier", {}).ok);
  check("missing address explains", /missing required field/.test(
    validateRequirement("token_dossier", {}).errors[0]));
  check("junk address rejected", !validateRequirement("token_dossier", { token_address: "0xnope" }).ok);
  check("wrong-length address rejected",
    !validateRequirement("token_dossier", { token_address: "0x123" }).ok);
  check("unexpected field rejected",
    !validateRequirement("token_dossier", { token_address: TOKEN, evil: 1 }).ok);
  check("unknown offering rejected", !validateRequirement("Nope", {}).ok);
  check("Chain Pulse needs nothing", validateRequirement("chain_pulse", {}).ok);
  check("limit above max rejected",
    !validateRequirement("wallet_xray", { wallet_address: WALLET, limit: 9999 }).ok);
  check("negative min_usd rejected", !validateRequirement("chain_pulse", { min_usd: -5 }).ok);
  check("non-integer limit rejected",
    !validateRequirement("wallet_xray", { wallet_address: WALLET, limit: 1.5 }).ok);

  const n = normaliseRequirement("wallet_xray", { wallet_address: WALLET.toUpperCase().replace("0X","0x") });
  check("address normalised to lowercase", n.wallet_address === WALLET.toLowerCase(), n.wallet_address);
  check("default limit applied", n.limit === 100, n.limit);
  check("Chain Pulse default min_usd", normaliseRequirement("chain_pulse", {}).min_usd === 10000);
}

/* ───────────────── fulfilment ───────────────── */
section("Token Dossier fulfilment");
{
  const env = await fulfil("token_dossier", { token_address: TOKEN },
    { fetchImpl: mockFetch({ "/v1/token/": tokenRes }) });
  check("wrapper key 'dossier' present as string", typeof env.dossier === "string");
  check("headline readable without parsing", typeof env.headline === "string");
  const d = unwrap("token_dossier", env);
  check("type set", d.type === "token_dossier");
  check("carries risk score + level", d.risk.score === 18 && d.risk.level === "LOW");
  check("carries max_score", d.risk.max_score === 100);
  check("carries per-factor evidence", Array.isArray(d.risk.factors[0].evidence));
  check("carries supply method", /TOTAL_SUPPLY_MINUS_BURN/.test(d.supply.circulating_method));
  check("carries coverage", d.coverage.examined_supply_coverage_pct === 38.08);
  check("carries lock status tri-state", d.liquidity_lock_status.status === "UNKNOWN");
  check("headline is human-readable", /risk 18\/100 \(LOW\)/.test(d.headline), d.headline);
  check("headline states liquidity", /Liquidity detected/.test(d.headline));
  check("security note preserved", /not a security audit/i.test(d.risk.security_note));
  check("disclaimer attached", /NOT a smart-contract security audit/.test(d.disclaimer));
  check("disclaimer also on envelope", /NOT a smart-contract security audit/.test(env.disclaimer));
  check("provider attribution", d.provider.agent === "ORACLE-4663");
  check("links methodology", /methodology/.test(d.provider.methodology));
  check("delivered_at ISO", !isNaN(Date.parse(d.delivered_at)));
  check("timing recorded", typeof d.generated_in_ms === "number");
}

section("Wallet X-Ray fulfilment");
{
  const env = await fulfil("wallet_xray", { wallet_address: WALLET, limit: 100 },
    { fetchImpl: mockFetch({ "/v1/wallet/": walletRes }) });
  check("wrapper key 'xray' present as string", typeof env.xray === "string");
  const d = unwrap("wallet_xray", env);
  check("type set", d.type === "wallet_xray");
  check("known_value_usd carried", d.wallet.known_value_usd === 1921823.41);
  check("scope explicit", d.wallet.valuation_scope === "ERC20_ONLY");
  check("native excluded flag", d.wallet.native_asset_included === false);
  check("unpriced count carried", d.wallet.unpriced_positions === 91);
  check("warning carried", /Incomplete valuation/.test(d.wallet.valuation_warning));
  check("headline says FLOOR not net worth", /floor, not a net worth/i.test(d.headline), d.headline);
  check("headline states coverage", /7\.1429% coverage/.test(d.headline));
}

section("Chain Pulse fulfilment");
{
  const env = await fulfil("chain_pulse", { min_usd: 10000 },
    { fetchImpl: mockFetch({ "/v1/tape": tapeRes, "/v1/chain/overview": overviewRes }) });
  check("wrapper key 'pulse' present as string", typeof env.pulse === "string");
  const d = unwrap("chain_pulse", env);
  check("type set", d.type === "chain_pulse");
  check("composition carried", d.composition.tokens_indexed === 50);
  check("coverage scope carried", d.coverage.scope === "REGISTRY_PAGE_NOT_WHOLE_CHAIN");
  check("turnover leaders carried", d.turnover_leaders[0].symbol === "WETH");
  check("whale tape carried", d.whale_tape.transfers.length === 1);
  check("window carried", d.whale_tape.window.window_seconds === 32);
  check("collapsing explained", !!d.whale_tape.collapsing.strategy);
  check("headline discloses scan limit", /scan limit reached/.test(d.headline), d.headline);
  check("router-inflation note preserved", /router activity/.test(d.note));
}

/* ───────────────── registered-schema conformance ───────────────── */
section("deliverables match the schema registered on ACP");
{
  const schemas = {};
  for (const f of ["../agent-offerings.json", "../acp-import-remaining.json"]) {
    try {
      for (const j of JSON.parse(readFileSync(new URL(f, import.meta.url))).jobs)
        schemas[j.name] = j.deliverable;
    } catch { /* registry export not present in this checkout */ }
  }
  const cases = [
    ["token_dossier", { token_address: TOKEN }, { "/v1/token/": tokenRes }],
    ["wallet_xray", { wallet_address: WALLET }, { "/v1/wallet/": walletRes }],
    ["chain_pulse", { min_usd: 10000 }, { "/v1/tape": tapeRes, "/v1/chain/overview": overviewRes }],
  ];
  for (const [name, req, routes] of cases) {
    const env = await fulfil(name, req, { fetchImpl: mockFetch(routes) });
    check(`${name}: wrapper key matches DELIVERABLE_KEY`,
      typeof env[DELIVERABLE_KEY[name]] === "string");
    check(`${name}: inner payload is valid JSON`, (() => {
      try { JSON.parse(env[DELIVERABLE_KEY[name]]); return true; } catch { return false; }
    })());
    const s = schemas[name];
    if (s) {
      for (const key of s.required) {
        check(`${name}: registered key "${key}" present`, env[key] !== undefined);
        check(`${name}: "${key}" is ${s.properties[key].type}`,
          typeof env[key] === s.properties[key].type);
      }
    }
    check(`${name}: disclaimer on envelope`, /not financial advice/i.test(env.disclaimer));
  }
}

/* ───────────────── degraded tape must not lie ───────────────── */
section("degraded tape reports honestly instead of claiming zero");
{
  // The API's fallback tape path returns real transfers but no window_seconds
  // and no `matched`. Reading those with `?? 0` / `?? "?"` once produced
  // "0 moves over $10000 in ?s" for a tape that had moves in it. Job 38 shipped
  // that to a paying buyer.
  const degraded = {
    filter: { min_value_usd: 10000 },
    window: { scan_complete: false, window_seconds: null,
              incomplete_reason: "Fallback path: a single upstream transfer page only." },
    pagination: { total: 7 },
    transfers: [{ value_usd: 20000 }, { value_usd: 15000 }, { value_usd: 11000 }],
  };
  const env = await fulfil("chain_pulse", { min_usd: 10000 },
    { fetchImpl: mockFetch({ "/v1/tape": degraded, "/v1/chain/overview": overviewRes }) });
  const d = JSON.parse(env.pulse);

  check("does not print a literal '?' for the window", !/\?s of chain/.test(d.headline), d.headline);
  check("does not claim 0 moves when transfers exist", !/\b0 moves\b/.test(d.headline), d.headline);
  check("uses pagination total as the count", /\b7 moves\b/.test(d.headline), d.headline);
  check("names the window as undetermined", /UNDETERMINED window/.test(d.headline));
  check("warns an empty tape is 'not measured'", /not measured/.test(d.headline));
  check("flags incompleteness structurally", d.data_completeness.complete === false);
  check("window_seconds_known is false", d.data_completeness.window_seconds_known === false);
  check("matched_count_measured is false", d.data_completeness.matched_count_measured === false);
  check("carries the upstream reason", /Fallback path/.test(d.data_completeness.reason));

  // A genuinely measured empty window must still be allowed to say zero.
  const measuredEmpty = {
    filter: { min_value_usd: 10000 },
    window: { window_seconds: 42, matched: 0, scan_limit_reached: false },
    pagination: { total: 0 }, transfers: [],
  };
  const env2 = await fulfil("chain_pulse", { min_usd: 10000 },
    { fetchImpl: mockFetch({ "/v1/tape": measuredEmpty, "/v1/chain/overview": overviewRes }) });
  const d2 = JSON.parse(env2.pulse);
  check("measured-empty still reports 0 moves", /\b0 moves\b/.test(d2.headline), d2.headline);
  check("measured-empty states its window", /in 42s of chain/.test(d2.headline));
  check("measured-empty is marked complete", d2.data_completeness.complete === true);
}

/* ───────────────── failure handling ───────────────── */
section("failures never produce a fabricated deliverable");
{
  let threw = null;
  try { await fulfil("token_dossier", { token_address: TOKEN },
    { fetchImpl: mockFetch({ "/v1/token/": 404 }) }); } catch (e) { threw = e; }
  check("404 throws", threw instanceof FulfilError);
  check("404 not retryable", threw && threw.retryable === false);

  threw = null;
  try { await fulfil("token_dossier", { token_address: TOKEN },
    { fetchImpl: mockFetch({ "/v1/token/": 503 }) }); } catch (e) { threw = e; }
  check("503 throws", threw instanceof FulfilError);
  check("503 marked retryable", threw && threw.retryable === true);
  check("503 message is generic", threw && /temporarily unavailable/.test(threw.message));

  threw = null;
  try { await fulfil("token_dossier", { token_address: TOKEN },
    { fetchImpl: mockFetch({ "/v1/token/": "timeout" }) }); } catch (e) { threw = e; }
  check("timeout throws", threw instanceof FulfilError && /timed out/.test(threw.message));

  threw = null;
  try { await fulfil("token_dossier", { token_address: TOKEN },
    { fetchImpl: mockFetch({ "/v1/token/": "html" }) }); } catch (e) { threw = e; }
  check("HTML page not accepted as data", threw instanceof FulfilError, threw && threw.message);

  threw = null;
  try { await fulfil("Nope", {}, { fetchImpl: mockFetch({}) }); } catch (e) { threw = e; }
  check("unknown offering throws", threw instanceof FulfilError);

  // Chain Pulse needs BOTH endpoints; a partial failure must not half-deliver
  threw = null;
  try { await fulfil("chain_pulse", { min_usd: 10000 },
    { fetchImpl: mockFetch({ "/v1/tape": tapeRes, "/v1/chain/overview": 503 }) }); } catch (e) { threw = e; }
  check("partial Chain Pulse failure throws", threw instanceof FulfilError);
}

/* ───────────────── no secrets leak ───────────────── */
section("no secrets in deliverables");
{
  const d = await fulfil("token_dossier", { token_address: TOKEN },
    { fetchImpl: mockFetch({ "/v1/token/": tokenRes }) });
  const s = JSON.stringify(d);
  check("no private key field", !/privateKey|private_key|signer/i.test(s));
  check("no wallet id", !/walletId|wallet_id/i.test(s));
  check("no api keys", !/apikey|api_key|secret/i.test(s));
}

console.log("\n" + "=".repeat(50));
console.log(pass + " passed, " + fail + " failed");
console.log("=".repeat(50) + "\n");
process.exit(fail ? 1 : 0);
