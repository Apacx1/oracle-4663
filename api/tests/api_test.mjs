// ORACLE-4663 Analytics API -- full test suite.
// Loads the real Worker module and drives its fetch() handler with stubbed
// upstreams, so routing, validation, errors, headers, CORS, pagination and the
// analytics maths are all exercised as deployed.
import { readFileSync, writeFileSync } from "node:fs";

const SRC_PATH = new URL("../oracle-api-worker.js", import.meta.url);

// ---- stub the two upstreams by intercepting global fetch --------------------
let UPSTREAM = {};          // path-substring -> handler({url}) => object | throw
let FETCH_LOG = [];
let FAIL_MODE = null;       // null | "timeout" | "429" | "500" | "html"

globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input.url;
  FETCH_LOG.push(url);

  if (FAIL_MODE === "timeout") { const e = new Error("aborted"); e.name = "AbortError"; throw e; }
  if (FAIL_MODE === "429") return new Response("rate limited", { status: 429 });
  if (FAIL_MODE === "500") return new Response("boom", { status: 500 });
  if (FAIL_MODE === "html") return new Response("<html>rate limit</html>", { status: 200 });

  // RPC provider (POST)
  if (init && init.method === "POST") {
    const body = JSON.parse(init.body);
    const h = UPSTREAM["rpc:" + body.method];
    if (!h) return new Response(JSON.stringify({ id: 1, result: null }), { status: 200 });
    return new Response(JSON.stringify({ id: 1, result: h(body.params) }), { status: 200 });
  }
  for (const key of Object.keys(UPSTREAM)) {
    if (key.startsWith("rpc:")) continue;
    if (url.includes(key)) {
      const v = UPSTREAM[key];
      const out = typeof v === "function" ? v(url) : v;
      if (out === 404) return new Response("nope", { status: 404 });
      return new Response(JSON.stringify(out), { status: 200 });
    }
  }
  return new Response("nope", { status: 404 });
};

// ---- minimal Cache API so the Worker's cache-first path runs ----------------
const _store = new Map();
globalThis.caches = { default: {
  async match(req) { const v = _store.get(req.url); return v ? v.clone() : undefined; },
  async put(req, res) { _store.set(req.url, res.clone()); },
}};
const clearCache = () => _store.clear();

const mod = await import(SRC_PATH.href);
const worker = mod.default;
const ctxStub = { waitUntil() {} };
const ENV = { BLOCKSCOUT_KEY: "test-key", ALCHEMY_RPC: "https://rpc.test/v2/key" };

async function call(path, { method = "GET", headers = {}, env = ENV } = {}) {
  const res = await worker.fetch(
    new Request("https://api.oracle4663.com" + path, { method, headers }), env, ctxStub);
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: res.status, headers: res.headers, body, text };
}

let pass = 0, fail = 0;
const check = (n, c, e) => {
  if (c) { pass++; console.log("  ok   " + n); }
  else { fail++; console.log("  FAIL " + n + (e !== undefined ? "  -> " + JSON.stringify(e) : "")); }
};
const section = n => console.log("\n" + n);

// ---- fixtures ---------------------------------------------------------------
const TOKEN = "0x020bfc650a365f8bb26819deaabf3e21291018b4";   // regression target
const WALLET = "0x1111111111111111111111111111111111111111";  // pagination target
const A = (over) => Object.assign({
  hash: "0x1111111111111111111111111111111111111111",
  is_contract: true, implementations: [], public_tags: [], name: null, proxy_type: null,
}, over);
const H = (addr, value) => ({ address: addr, value: String(value) });

function baseUpstream() {
  return {
    ["/tokens/" + TOKEN + "/holders"]: { items: [
      H(A({ hash: "0x000000000000000000000000000000000000dEaD", is_contract: false }), "200000000000000000000000000"),
      H(A({ hash: "0xpool", name: "UniswapV3Pool" }), "50000000000000000000000000"),
      H(A({ hash: "0xpm", name: "PoolManager" }), "10000000000000000000000000"),
      H(A({ hash: "0xrouter", name: "UniversalRouter" }), "5000000000000000000000000"),
      H(A({ hash: "0xwhale", is_contract: false }), "40000000000000000000000000"),
      H(A({ hash: "0xmystery" }), "20000000000000000000000000"),
    ]},
    ["/tokens/" + TOKEN + "/counters"]: { transfers_count: "1000" },
    ["/tokens/" + TOKEN + "/transfers"]: { items: Array.from({ length: 50 }, (_, i) => ({
      timestamp: new Date(Date.now() - i * 60000).toISOString(),
      from: { hash: "0xa" }, to: { hash: "0xb" }, total: { value: "1000000000000000000000" },
    })) },
    ["/tokens/" + TOKEN]: {
      address_hash: TOKEN, symbol: "CASHCAT", name: "Cash Cat", decimals: 18,
      total_supply: "1000000000000000000000000000", holders_count: 33445,
      exchange_rate: "0.0646", circulating_market_cap: "64000000", volume_24h: "1000000",
    },
    "/tokens?type=ERC-20": { items: [
      { address_hash: "0xs1", symbol: "USDG", name: "Global Dollar", exchange_rate: "1",
        circulating_market_cap: "3000000000", volume_24h: "1000", holders_count: 30000, decimals: 6 },
      { address_hash: "0xk1", symbol: "NVDA", name: "NVDA • Robinhood Token", exchange_rate: "180",
        circulating_market_cap: "3000000", volume_24h: "5000000", holders_count: 500, decimals: 18 },
      { address_hash: TOKEN, symbol: "CASHCAT", name: "Cash Cat", exchange_rate: "0.0646",
        circulating_market_cap: "64000000", volume_24h: "1000000", holders_count: 33445, decimals: 18 },
      { address_hash: "0xm2", symbol: "NOPRICE", name: "No Price", exchange_rate: null,
        circulating_market_cap: "0", volume_24h: "0", holders_count: 5, decimals: 18 },
    ]},
    ["/addresses/" + TOKEN]: {
      hash: TOKEN, name: "LaunchToken", is_verified: true, proxy_type: null,
      implementations: [], creator_address_hash: "0xd9ec", creation_transaction_hash: "0xtx",
    },
    "rpc:alchemy_getTokenBalances": () => ({ tokenBalances:
      Array.from({ length: 98 }, (_, i) => ({
        contractAddress: i < 3 ? [TOKEN, "0xs1", "0xk1"][i] : "0xunpriced" + i,
        tokenBalance: "0x" + (BigInt(1000 + i) * 10n ** 18n).toString(16),
      })) }),
    "rpc:alchemy_getAssetTransfers": (params) => {
      const pk = params[0].pageKey;
      const n = pk ? Number(pk) : 0;
      if (n >= 2) return { transfers: [], pageKey: null };
      const base = Date.parse("2026-07-22T12:00:00Z") - n * 200000;
      return { transfers: [
        // routed swap: 3 legs, same tx
        ...[5, 30, 2].map(v => ({ hash: "0xroute" + n, from: "0xaa", to: "0xbb", value: v * 1000,
          asset: "CASHCAT", rawContract: { address: TOKEN },
          metadata: { blockTimestamp: new Date(base).toISOString() } })),
        { hash: "0xmint" + n, from: "0x0000000000000000000000000000000000000000", to: "0xcc",
          value: 100, asset: "CASHCAT", rawContract: { address: TOKEN },
          metadata: { blockTimestamp: new Date(base).toISOString() } },
        { hash: "0xburn" + n, from: "0xdd", to: "0x0000000000000000000000000000000000000000",
          value: 50, asset: "CASHCAT", rawContract: { address: TOKEN },
          metadata: { blockTimestamp: new Date(base).toISOString() } },
        { hash: "0xnoprice" + n, from: "0xee", to: "0xff", value: 1e9, asset: "NOPRICE",
          rawContract: { address: "0xm2" },
          metadata: { blockTimestamp: new Date(base).toISOString() } },
      ], pageKey: String(n + 1) };
    },
  };
}
const reset = () => { UPSTREAM = baseUpstream(); FAIL_MODE = null; FETCH_LOG = []; clearCache(); };

/* ═════════════════════════ 1. risk ═════════════════════════ */
section("risk: explainability and thresholds");
{
  reset();
  const { body } = await call("/v1/token/" + TOKEN);
  const r = body.risk;
  check("score present", typeof r.score === "number", r.score);
  check("max_score = 100", r.max_score === 100);
  check("min_score = 0", r.min_score === 0);
  check("higher_is_worse = true", r.higher_is_worse === true);
  check("named level", ["LOW","MODERATE","HIGH","CRITICAL"].includes(r.level), r.level);
  check("legacy band retained", typeof r.band === "string", r.band);
  check("thresholds listed", r.scale.thresholds.length === 4);
  check("thresholds cover 0-100",
    r.scale.thresholds[0].min === 0 && r.scale.thresholds[3].max === 100);
  check("methodology_version", !!r.methodology_version, r.methodology_version);
  check("methodology_url", /methodology/.test(r.methodology_url));
  check("calculated_at is ISO", !isNaN(Date.parse(r.calculated_at)));
  check("confidence 0-1", r.confidence > 0 && r.confidence <= 1, r.confidence);
  check("data_completeness present", typeof r.data_completeness.complete === "boolean");
  check("assessment_type", r.assessment_type === "MARKET_STRUCTURE");
  check("is_security_audit false", r.is_security_audit === false);
  check("security note distinguishes from audit", /NOT analyse contract bytecode/.test(r.security_note));
  const f = r.factors[0];
  check("factor has points", typeof f.points === "number");
  check("factor has max_points", typeof f.max_points === "number");
  check("factor has plain-English reason", typeof f.reason === "string" && f.reason.length > 20);
  check("factor has evidence array", Array.isArray(f.evidence) && f.evidence.length > 0);
  check("factor has confidence", typeof f.confidence === "number");
  check("no factor exceeds its max", r.factors.every(x => x.points <= x.max_points));
}

section("risk: band boundaries");
{
  const { computeRisk } = mod;
  const mk = (eoaPct, holders, ageDays, hasLP) => computeRisk("meme", {
    concentration: { individual_wallet_pct: eoaPct, unknown_contract_pct: 0,
      largest_individual_wallet_pct: eoaPct },
    flags: { has_liquidity: hasLP, has_unknown_contract: false },
    coverage: { classification_coverage_pct: 100, examined_supply_coverage_pct: 90, holders_examined: 50 },
  }, { holders, lastAgeDays: ageDays, pad: "VIRTUALS" });

  const low = mk(1, 5000, 0, true);
  check("clean token -> LOW", low.level === "LOW", low);
  const bad = mk(70, 10, 30, false);
  check("hostile token -> HIGH or CRITICAL", ["HIGH","CRITICAL"].includes(bad.level),
    { score: bad.score, level: bad.level });
  check("score never below 2", low.score >= 2, low.score);
  check("score never above 98", bad.score <= 98, bad.score);
  const stock = computeRisk("tokenized_stock", {
    concentration: { individual_wallet_pct: 90, unknown_contract_pct: 0, largest_individual_wallet_pct: 90 },
    flags: { has_liquidity: false, has_unknown_contract: false },
    coverage: { classification_coverage_pct: 100, examined_supply_coverage_pct: 90 },
  }, { holders: 5, lastAgeDays: 30, pad: null });
  check("non-meme capped at 35", stock.score <= 35, stock.score);
}

/* ═════════════════════════ 2. supply + concentration ═════════════════════════ */
section("supply and denominators");
{
  reset();
  const { body } = await call("/v1/token/" + TOKEN);
  const A2 = body.holder_analysis;
  const s = A2.supply;
  check("total_raw is a string", typeof s.total_raw === "string", s.total_raw);
  check("total_formatted human-readable", s.total_formatted === "1000000000", s.total_formatted);
  check("burned_raw captured", s.burned_raw === "200000000000000000000000000", s.burned_raw);
  check("circulating = total - burned", s.circulating_raw === "800000000000000000000000000", s.circulating_raw);
  check("circulating_method stated", s.circulating_method === "TOTAL_SUPPLY_MINUS_BURN_ADDRESS_BALANCES");
  check("method has a caveat note", /NOT subtracted/.test(s.circulating_method_note));
  check("calculated_at ISO", !isNaN(Date.parse(s.calculated_at)));
  check("decimals echoed", s.decimals === 18);

  const c = A2.concentration;
  check("concentration denominator named", c.denominator === "CIRCULATING_SUPPLY");
  check("denominator_raw matches circulating", c.denominator_raw === s.circulating_raw);
  check("burned_pct denominator named separately", c.burned_pct_denominator === "TOTAL_SUPPLY");
  check("burned_pct uses total supply", Math.abs(c.burned_pct - 20) < 0.01, c.burned_pct);
  // pool 50M + poolmanager 10M of 800M circulating = 7.5%
  check("LP pct over circulating", Math.abs(c.liquidity_pool_pct - 7.5) < 0.01, c.liquidity_pool_pct);
  // whale 40M of 800M = 5%
  check("EOA pct over circulating", Math.abs(c.individual_wallet_pct - 5) < 0.01, c.individual_wallet_pct);
  // router 5M of 800M = 0.625%
  check("infrastructure pct", Math.abs(c.infrastructure_pct - 0.625) < 0.01, c.infrastructure_pct);
  // mystery 20M of 800M = 2.5%
  check("unknown-contract pct", Math.abs(c.unknown_contract_pct - 2.5) < 0.01, c.unknown_contract_pct);
  const burnRow = A2.holders.find(h => /dead$/i.test(h.address));
  check("burn row has null pct_of_circulating", burnRow.pct_of_circulating === null);
  check("burn row still has pct_of_total", burnRow.pct_of_total === 20, burnRow.pct_of_total);
}

section("coverage reporting");
{
  reset();
  const { body } = await call("/v1/token/" + TOKEN);
  const cov = body.holder_analysis.coverage;
  check("holders_examined", cov.holders_examined === 6, cov.holders_examined);
  check("holders_returned <= 10", cov.holders_returned <= 10);
  check("total_holder_count from explorer", cov.total_holder_count === 33445);
  check("examined_supply_coverage_pct present", typeof cov.examined_supply_coverage_pct === "number",
    cov.examined_supply_coverage_pct);
  check("supply coverage = 32.5% of total", Math.abs(cov.examined_supply_coverage_pct - 32.5) < 0.01,
    cov.examined_supply_coverage_pct);
  // 5 of 6 classified (mystery is UNKNOWN_CONTRACT)
  check("classification_coverage_pct", Math.abs(cov.classification_coverage_pct - 83.3333) < 0.01,
    cov.classification_coverage_pct);
  check("legacy holders_examined preserved", body.holder_analysis.holders_examined === 6);
}

/* ═════════════════════════ 3. classification ═════════════════════════ */
section("holder classification with evidence");
{
  reset();
  const { body } = await call("/v1/token/" + TOKEN);
  const rows = body.holder_analysis.holders;
  const pm = rows.find(r => r.label === "PoolManager");
  check("V4 PoolManager is LIQUIDITY_POOL", pm.class === "LIQUIDITY_POOL", pm.class);
  check("classification alias matches class", pm.classification === pm.class);
  check("has confidence", typeof pm.confidence === "number" && pm.confidence > 0);
  check("has evidence", Array.isArray(pm.evidence) && pm.evidence.length > 0);
  check("has method", typeof pm.classification_method === "string");
  check("verified flag present", typeof pm.verified === "boolean");
  const mystery = rows.find(r => r.class === "UNKNOWN_CONTRACT");
  check("unknown contract is not marked verified", mystery.verified === false);
  check("unknown contract has low confidence", mystery.confidence <= 0.4, mystery.confidence);
  check("unknown contract explains itself", /nothing to classify|matches no known class/.test(mystery.evidence[0]));
  const router = rows.find(r => r.label === "UniversalRouter");
  check("router stays PROTOCOL_CONTRACT", router.class === "PROTOCOL_CONTRACT");
  check("holder rows carry raw balance", typeof pm.balance_raw === "string");
  check("holder rows carry formatted balance", pm.balance_formatted === "10000000", pm.balance_formatted);
}

section("classifier direct fixtures");
{
  const { classifyHolderDetailed } = mod;
  const cases = [
    ["PoolManager", { name: "PoolManager" }, "LIQUIDITY_POOL"],
    ["Balancer Vault", { name: "Balancer Vault" }, "LIQUIDITY_POOL"],
    ["UniswapV2Pair", { name: "UniswapV2Pair" }, "LIQUIDITY_POOL"],
    ["UniswapV3Pool", { name: "UniswapV3Pool" }, "LIQUIDITY_POOL"],
    ["UniswapV2Factory", { name: "UniswapV2Factory" }, "PROTOCOL_CONTRACT"],
    ["PositionManager", { name: "NonfungiblePositionManager" }, "PROTOCOL_CONTRACT"],
    ["locker", { name: "TeamFinance Locker" }, "LOCKER"],
    ["bridge", { name: "LayerZero Endpoint" }, "BRIDGE"],
  ];
  for (const [label, over, want] of cases) {
    const d = classifyHolderDetailed(A(over));
    check(label + " -> " + want, d.classification === want, d.classification);
  }
  const eoa = classifyHolderDetailed(A({ is_contract: false }));
  check("EOA verified by explorer flag", eoa.classification === "EOA" && eoa.verified === true);
  const d7702 = classifyHolderDetailed(A({ proxy_type: "eip7702" }));
  check("EIP-7702 is EOA", d7702.classification === "EOA");
  const nul = classifyHolderDetailed(null);
  check("null address -> UNKNOWN, confidence 0", nul.classification === "UNKNOWN" && nul.confidence === 0);
}

/* ═════════════════════════ 4. lock / ownership tri-state ═════════════════════════ */
section("ambiguous booleans replaced");
{
  reset();
  const { body } = await call("/v1/token/" + TOKEN);
  const A2 = body.holder_analysis;
  check("liquidity_lock_status is UNKNOWN not false", A2.liquidity_lock_status.status === "UNKNOWN");
  check("lock status explains why", /not evidence of absence/.test(A2.liquidity_lock_status.reason));
  check("lock status has evidence array", Array.isArray(A2.liquidity_lock_status.evidence));
  check("lock status has source field", "source" in A2.liquidity_lock_status);
  check("ownership_status is UNKNOWN", A2.ownership_status.status === "UNKNOWN");
  check("legacy boolean retained", A2.flags.liquidity_lock_verified === false);
  check("deprecation documented",
    body.deprecations.some(d => /liquidity_lock_verified/.test(d.field)));
}

/* ═════════════════════════ 5. time windows ═════════════════════════ */
section("time windows are defined");
{
  reset();
  const { body } = await call("/v1/token/" + TOKEN);
  const w = body.activity.observation_window;
  check("window_seconds", typeof w.window_seconds === "number", w.window_seconds);
  check("window_start ISO", !isNaN(Date.parse(w.window_start)));
  check("window_end ISO", !isNaN(Date.parse(w.window_end)));
  check("transactions_scanned", w.transactions_scanned === 50);
  check("scan_complete flagged false at page limit", w.scan_complete === false);
  check("data_as_of present", !isNaN(Date.parse(body.activity.data_as_of)));

  const t = body.activity.transfers_24h_detail;
  check("transfers_24h_detail.count numeric", typeof t.count === "number");
  check("is_lower_bound boolean", typeof t.is_lower_bound === "boolean");
  check("window_seconds = 86400", t.window_seconds === 86400);
  check("legacy string preserved", body.activity.transfers_24h === "50+");
  check("lower bound detected", t.is_lower_bound === true);
}

/* ═════════════════════════ 6. wallet ═════════════════════════ */
section("wallet valuation semantics");
{
  reset();
  const { body } = await call("/v1/wallet/" + WALLET);
  const w = body.wallet;
  check("total_positions = 98", w.total_positions === 98, w.total_positions);
  check("priced_positions = 3", w.priced_positions === 3, w.priced_positions);
  check("unpriced_positions = 95", w.unpriced_positions === 95, w.unpriced_positions);
  check("priced + unpriced = total", w.priced_positions + w.unpriced_positions === w.total_positions);
  check("coverage pct correct", Math.abs(w.valuation_coverage_positions_pct - 3.0612) < 0.01,
    w.valuation_coverage_positions_pct);
  check("valuation_scope explicit", w.valuation_scope === "ERC20_ONLY");
  check("native_asset_included false", w.native_asset_included === false);
  check("known_value_usd present", typeof w.known_value_usd === "number");
  check("legacy net_worth_usd equals known_value_usd", w.net_worth_usd === w.known_value_usd);
  check("valuation_complete false", w.valuation_complete === false);
  check("warning says FLOOR", /FLOOR/.test(w.valuation_warning), w.valuation_warning);
  check("warning counts the gap", /95 of 98/.test(w.valuation_warning));
  check("price_as_of ISO", !isNaN(Date.parse(w.price_as_of)));
  check("price_source named", typeof w.price_source === "string", w.price_source);
  check("deprecation documented", body.deprecations.some(d => d.field === "wallet.net_worth_usd"));
}

section("wallet pagination");
{
  reset();
  const p1 = (await call("/v1/wallet/" + WALLET)).body;
  check("default limit 50", p1.pagination.limit === 50);
  check("returned 50", p1.pagination.returned === 50);
  check("total 98 -- no longer silent", p1.pagination.total === 98);
  check("has_more true", p1.pagination.has_more === true);
  check("next_cursor 50", p1.pagination.next_cursor === "50");
  check("next_url provided", /cursor=50/.test(p1.pagination.next_url));
  check("positions length matches returned", p1.positions.length === 50);

  clearCache();
  const p2 = (await call("/v1/wallet/" + WALLET + "?cursor=50")).body;
  check("page 2 returns remaining 48", p2.pagination.returned === 48, p2.pagination.returned);
  check("page 2 has_more false", p2.pagination.has_more === false);
  check("page 2 next_cursor null", p2.pagination.next_cursor === null);

  clearCache();
  const p3 = (await call("/v1/wallet/" + WALLET + "?limit=10")).body;
  check("custom limit honoured", p3.pagination.returned === 10);
  clearCache();
  const p4 = (await call("/v1/wallet/" + WALLET + "?limit=99999")).body;
  check("limit clamped to 500", p4.pagination.limit === 500, p4.pagination.limit);
  clearCache();
  const p5 = (await call("/v1/wallet/" + WALLET + "?include_unpriced=false")).body;
  check("include_unpriced=false filters", p5.pagination.total === 3, p5.pagination.total);
  check("counts still report the full picture", p5.wallet.total_positions === 98);
}

/* ═════════════════════════ 7. tape ═════════════════════════ */
section("tape: window, collapsing, kinds, pagination");
{
  reset();
  const { body } = await call("/v1/tape?min_usd=0");
  check("window_seconds present", typeof body.window.window_seconds === "number");
  check("window_start ISO", !isNaN(Date.parse(body.window.window_start)));
  check("transfers_scanned reported", body.window.transfers_scanned > 0);
  check("transactions_scanned reported", body.window.transactions_scanned > 0);
  check("scan_complete boolean", typeof body.window.scan_complete === "boolean");
  check("scan_limit stated", body.window.scan_limit_transfers === 8000);
  const route = body.transfers.find(t => /^0xroute/.test(t.tx));
  check("routed swap collapsed", route.legs === 3, route.legs);
  check("largest leg kept", route.amount === 30000, route.amount);
  check("collapsing explained", /one Transfer per hop/.test(body.collapsing.explanation));
  check("dedup explained", /transaction hash/.test(body.collapsing.deduplication));
  const mint = body.transfers.find(t => /^0xmint/.test(t.tx));
  check("mint detected from zero address", mint.kind === "MINT");
  check("mint has evidence", /zero address/.test(mint.kind_evidence[0]));
  check("mint high confidence", mint.kind_confidence > 0.9);
  const burn = body.transfers.find(t => /^0xburn/.test(t.tx));
  check("burn detected", burn.kind === "BURN");
  check("swap/routing/bridge NOT guessed",
    body.kind_semantics.not_detected.includes("SWAP") &&
    body.kind_semantics.not_detected.includes("BRIDGE"));
  check("reason given for not guessing", /rather than guess|Rather than guess/.test(body.kind_semantics.not_detected_reason));
  check("pricing.as_of present", !isNaN(Date.parse(body.pricing.as_of)));
  check("pricing.source named", !!body.pricing.source);
  check("unpriced transfer marked", body.transfers.some(t => t.priced === false));
  check("pagination present", typeof body.pagination.total === "number");

  clearCache();
  const filtered = (await call("/v1/tape?min_usd=1000000")).body;
  check("high threshold excludes unpriced", filtered.transfers.every(t => t.priced));
}

/* ═════════════════════════ 8. overview ═════════════════════════ */
section("overview coverage and methodology");
{
  reset();
  const { body } = await call("/v1/chain/overview");
  check("scope stated as registry not chain", body.coverage.scope === "REGISTRY_PAGE_NOT_WHOLE_CHAIN");
  check("scope note says NOT a census", /NOT the number of tokens on chain/.test(body.coverage.scope_note));
  check("total_tokens_on_chain honestly null", body.coverage.total_tokens_on_chain === null);
  check("price coverage pct", typeof body.coverage.price_coverage_pct === "number",
    body.coverage.price_coverage_pct);
  check("price_as_of ISO", !isNaN(Date.parse(body.coverage.price_as_of)));
  check("category rules documented", !!body.methodology.category_rules.meme);
  check("meme admitted as catch-all", /CATCH-ALL/.test(body.methodology.category_rules.meme));
  check("stablecoin_float defined", /not a chain-wide stablecoin total/.test(
    body.methodology.stablecoin_float_definition));
  check("turnover defined", /volume_24h_usd \/ market_cap_usd/.test(body.methodology.turnover_definition));
  check("router-inflation warning preserved", /router activity/.test(body.note));
  check("category confidence exposed", typeof body.top_by_market_cap[0].category_confidence === "number");
  check("tokenized stock detected via marker",
    body.composition.tokenized_stocks === 1, body.composition.tokenized_stocks);
  check("stablecoin float summed", body.composition.stablecoin_float_usd === 3000000000,
    body.composition.stablecoin_float_usd);
}

/* ═════════════════════════ 9. launchpad ═════════════════════════ */
section("launchpad attribution honesty");
{
  reset();
  const { body } = await call("/v1/launchpad/" + TOKEN);
  const a = body.attribution;
  check("attribution_status explicit",
    ["INFERRED","INSUFFICIENT_EVIDENCE","UNKNOWN"].includes(a.attribution_status), a.attribution_status);
  check("unknown launchpad reported as null", a.launchpad === null);
  check("confidence 0 when unattributed", a.confidence === 0);
  check("evidence explains the gap", a.evidence.length > 0);
  check("fingerprints listed", Array.isArray(a.fingerprints_matched));
  check("deployer relationship stated", a.deployer_relationship.relationship === "CONTRACT_CREATOR");
  check("note says INFERRED is not confirmation", /INFERRED is not confirmation/.test(body.note));
  check("classification detail included", !!body.deployment.classification_detail.evidence);
}

/* ═════════════════════════ 10. errors ═════════════════════════ */
section("structured errors and status codes");
{
  reset();
  const bad = await call("/v1/token/0xnothex");
  check("invalid address -> 400", bad.status === 400, bad.status);
  check("stable code", bad.body.code === "INVALID_ADDRESS", bad.body.code);
  check("human message", typeof bad.body.error === "string" && bad.body.error.length > 10);
  check("status echoed in body", bad.body.status === 400);
  check("details included", !!bad.body.details.expected_pattern);
  check("request_id present", /^req_/.test(bad.body.request_id));
  check("docs link", /docs/.test(bad.body.docs));

  const short = await call("/v1/wallet/0x123");
  check("short address -> 400", short.status === 400);

  UPSTREAM["/tokens/0x0000000000000000000000000000000000000009"] = 404;
  const nf = await call("/v1/token/0x0000000000000000000000000000000000000009");
  check("missing contract -> 404", nf.status === 404, nf.status);
  check("404 code", ["NOT_FOUND"].includes(nf.body.code), nf.body.code);

  const unknown = await call("/v1/nope");
  check("unknown endpoint -> 404", unknown.status === 404);
  check("unknown endpoint code", unknown.body.code === "UNKNOWN_ENDPOINT");

  const post = await call("/v1/health", { method: "POST" });
  check("POST -> 405", post.status === 405);
  check("405 code", post.body.code === "METHOD_NOT_ALLOWED");

  reset();
  const badParam = await call("/v1/tape?min_usd=abc");
  check("bad param -> 400", badParam.status === 400, badParam.status);
  check("param code", badParam.body.code === "INVALID_PARAMETER");
  check("param name echoed", badParam.body.details.parameter === "min_usd");

  // no stack traces or secrets ever
  const all = [bad, nf, unknown, post, badParam].map(r => r.text).join(" ");
  check("no stack traces leaked", !/at \w+ \(|\.js:\d+/.test(all));
  check("no secret leaked", !/test-key|rpc\.test|apikey=/.test(all));
  check("no provider plan disclosed", !/blockscout_pro|alchemy/i.test(all));
}

section("upstream failure handling");
{
  reset(); FAIL_MODE = "timeout";
  const t = await call("/v1/chain/overview");
  check("upstream timeout -> 504", t.status === 504, t.status);
  check("timeout code", t.body.code === "UPSTREAM_TIMEOUT", t.body.code);
  check("timeout message is generic", !/alchemy|blockscout/i.test(t.body.error), t.body.error);

  reset(); FAIL_MODE = "429";
  const r = await call("/v1/chain/overview");
  check("upstream 429 -> 503", r.status === 503, r.status);
  check("rate-limit code", r.body.code === "UPSTREAM_RATE_LIMITED");

  reset(); FAIL_MODE = "500";
  const e = await call("/v1/chain/overview");
  check("upstream 500 -> 503", e.status === 503, e.status);

  reset(); FAIL_MODE = "html";
  const h = await call("/v1/chain/overview");
  check("HTML rate-limit page not parsed as data", h.status >= 500, h.status);

  // wallet degrades to explorer when the RPC provider is unconfigured
  reset();
  UPSTREAM["/addresses/" + WALLET + "/token-balances"] = [
    { value: "5000000000000000000", token: { address_hash: TOKEN, symbol: "CASHCAT",
      type: "ERC-20", decimals: 18, exchange_rate: "0.0646" } },
    { value: "1", token: { address_hash: "0xnft", symbol: "NFT", type: "ERC-721", decimals: 0 } },
  ];
  const degraded = await call("/v1/wallet/" + WALLET, { env: { BLOCKSCOUT_KEY: "k" } });
  check("wallet degrades to explorer without RPC provider", degraded.status === 200, degraded.status);
  check("degraded path still reports scope", degraded.body.wallet.valuation_scope === "ERC20_ONLY");
  check("degraded path counts ERC-20 only", degraded.body.wallet.total_positions === 1,
    degraded.body.wallet.total_positions);
  check("degraded path notes NFTs seen", degraded.body.nft_positions_detected === 1);
}

/* ═════════════════════════ 11. CORS / headers / caching ═════════════════════════ */
section("CORS, headers, ETag");
{
  reset();
  const opt = await call("/v1/health", { method: "OPTIONS" });
  check("OPTIONS -> 204", opt.status === 204, opt.status);
  check("CORS origin *", opt.headers.get("access-control-allow-origin") === "*");
  check("methods advertised", /GET/.test(opt.headers.get("access-control-allow-methods")));
  check("max-age set", !!opt.headers.get("access-control-max-age"));

  const r = await call("/v1/health");
  check("CORS on GET", r.headers.get("access-control-allow-origin") === "*");
  check("x-request-id header", /^req_/.test(r.headers.get("x-request-id")));
  check("x-api-version header", !!r.headers.get("x-api-version"));
  check("ratelimit-policy header", /soft/.test(r.headers.get("ratelimit-policy")));
  check("expose-headers includes ETag", /ETag/.test(r.headers.get("access-control-expose-headers")));

  reset();
  const first = await call("/v1/chain/overview");
  const tag = first.headers.get("etag");
  check("ETag present on 200", !!tag, tag);
  const second = await call("/v1/chain/overview", { headers: { "if-none-match": tag } });
  check("If-None-Match -> 304", second.status === 304, second.status);
  check("304 has empty body", second.text === "");
  check("cache-control set", /s-maxage/.test(first.headers.get("cache-control")));
  check("x-cache status exposed", ["hit","miss","stale","revalidating"].includes(first.headers.get("x-cache")));
}

/* ═════════════════════════ 12. health + metadata ═════════════════════════ */
section("health and response metadata");
{
  reset();
  const { body, status } = await call("/v1/health");
  check("health 200", status === 200);
  check("ISO timestamp", !isNaN(Date.parse(body.timestamp)), body.timestamp);
  check("legacy epoch ts retained", typeof body.ts === "number");
  check("status word", ["healthy","degraded"].includes(body.status), body.status);
  check("dependencies reported", !!body.dependencies.chain_index);
  check("dependency has status", !!body.dependencies.balances_and_transfers.status);
  const raw = JSON.stringify(body);
  check("no plan tier disclosed", !/blockscout_pro/.test(raw));
  check("no provider brand disclosed", !/alchemy/i.test(raw));
  check("api_version present", body.api_version === mod.default && true || !!body.api_version);

  reset();
  const tok = (await call("/v1/token/" + TOKEN)).body;
  check("meta.api_version", !!tok.meta.api_version);
  check("meta.methodology_version", !!tok.meta.methodology_version);
  check("meta.request_id", /^req_/.test(tok.meta.request_id));
  check("meta.generated_at ISO", !isNaN(Date.parse(tok.meta.generated_at)));
  check("meta.data_as_of ISO", !isNaN(Date.parse(tok.meta.data_as_of)));
  check("meta.cache_status", !!tok.meta.cache_status);
  check("meta.docs link", /docs/.test(tok.meta.docs));
  check("disclaimer retained", /not financial advice/.test(tok.disclaimer));
}

/* ═════════════════════════ 13. docs + openapi ═════════════════════════ */
section("documentation endpoints");
{
  reset();
  const root = (await call("/")).body;
  check("root links docs", /docs/.test(root.documentation.docs));
  check("root links openapi", /openapi\.json/.test(root.documentation.openapi));
  check("root links methodology", /methodology/.test(root.documentation.methodology));
  check("root states assessment type", root.assessment_type === "MARKET_STRUCTURE");
  check("root lists methodology versions", !!root.methodology_versions.risk);

  const spec = (await call("/openapi.json")).body;
  check("openapi 3.1.0", spec.openapi === "3.1.0", spec.openapi);
  check("info.title", !!spec.info.title);
  check("info.version", spec.info.version === root.api_version);
  check("servers listed", spec.servers[0].url === "https://api.oracle4663.com");
  const paths = Object.keys(spec.paths);
  for (const need of ["/v1/health","/v1/chain/overview","/v1/token/{address}",
                      "/v1/wallet/{address}","/v1/tape","/v1/launchpad/{address}"]) {
    check("spec documents " + need, paths.includes(need));
  }
  const wallet = spec.paths["/v1/wallet/{address}"].get;
  check("wallet params documented", wallet.parameters.length === 4, wallet.parameters.length);
  const lim = wallet.parameters.find(p => p.name === "limit");
  check("limit default documented", lim.schema.default === 50);
  check("limit max documented", lim.schema.maximum === 500);
  check("error responses documented", !!wallet.responses[400] && !!wallet.responses[404]);
  check("error example present", !!wallet.responses[404].content["application/json"].example);
  check("500-class documented", !!wallet.responses[503]);
  check("security note in description", /not a security audit/i.test(spec.info.description));
  check("rate limits documented", /Rate limits/.test(spec.info.description));
  check("every path has operationId",
    Object.values(spec.paths).every(p => p.get && p.get.operationId));
  check("error schema in components", !!spec.components.schemas.Error);

  const docs = await call("/docs");
  check("/docs serves html", /text\/html/.test(docs.headers.get("content-type")));
  check("/docs mentions deprecations", /Deprecated fields/.test(docs.text));
  check("/docs documents pagination", /next_cursor/.test(docs.text));
  check("/docs documents rate limits", /rate-limits|Rate limits/.test(docs.text));
  const meth = await call("/methodology");
  check("/methodology serves html", /text\/html/.test(meth.headers.get("content-type")));
  check("methodology explains denominators", /denominator/i.test(meth.text));
  check("methodology explains risk factors", /individual_wallet_concentration/.test(meth.text));
}

/* ═════════════════════════ 14. backward compatibility ═════════════════════════ */
section("v1 backward compatibility");
{
  reset();
  const t = (await call("/v1/token/" + TOKEN)).body;
  const legacyToken = ["chain","generated_at","source","token","holder_analysis","activity",
                       "risk","assessment","disclaimer"];
  for (const k of legacyToken) check("token keeps ." + k, k in t);
  for (const k of ["address","symbol","name","decimals","category","launchpad_hint",
                   "price_usd","market_cap_usd","volume_24h_usd","holder_count","total_supply"])
    check("token.token keeps ." + k, k in t.token);
  for (const k of ["holders","concentration","flags"]) check("holder_analysis keeps ." + k, k in t.holder_analysis);
  for (const k of ["liquidity_pool_pct","bonding_curve_pct","burned_pct","infrastructure_pct",
                   "unknown_contract_pct","individual_wallet_pct","largest_individual_wallet_pct"])
    check("concentration keeps ." + k, k in t.holder_analysis.concentration);
  for (const k of ["score","band","factors","basis","is_security_audit"]) check("risk keeps ." + k, k in t.risk);
  check("holder rows keep .class", "class" in t.holder_analysis.holders[0]);
  check("holder rows keep .pct_of_circulating", "pct_of_circulating" in t.holder_analysis.holders[0]);
  check("holder rows keep .label", "label" in t.holder_analysis.holders[0]);

  reset();
  const w = (await call("/v1/wallet/" + WALLET)).body;
  for (const k of ["net_worth_usd","erc20_positions","priced_positions"])
    check("wallet keeps ." + k, k in w.wallet);
  check("positions array retained", Array.isArray(w.positions));
  for (const k of ["token","symbol","amount","price_usd","value_usd"])
    check("position keeps ." + k, k in w.positions[0]);

  reset();
  const o = (await call("/v1/chain/overview")).body;
  for (const k of ["composition","turnover_leaders","top_by_market_cap","note"])
    check("overview keeps ." + k, k in o);
  for (const k of ["tokens_indexed","tokenized_stocks","stablecoins","crypto","meme","stablecoin_float_usd"])
    check("composition keeps ." + k, k in o.composition);

  reset();
  const tp = (await call("/v1/tape?min_usd=0")).body;
  for (const k of ["filter","transfers","window"]) check("tape keeps ." + k, k in tp);
  for (const k of ["seconds_covered","oldest_transfer_at","newest_transfer_at","transactions_seen","matched"])
    check("tape window keeps ." + k, k in tp.window);

  reset();
  const l = (await call("/v1/launchpad/" + TOKEN)).body;
  for (const k of ["contract","deployment","note"]) check("launchpad keeps ." + k, k in l);
  check("deployment keeps .classification", "classification" in l.deployment);
}

/* ═════════════════════════ 15. address normalisation ═════════════════════════ */
section("address handling");
{
  reset();
  const upper = await call("/v1/token/" + TOKEN.toUpperCase().replace("0X", "0x"));
  check("uppercase address accepted", upper.status === 200, upper.status);
  check("normalised to lowercase in echo",
    upper.body.token.address.toLowerCase() === TOKEN);
  const { validAddr } = mod;
  check("validAddr lowercases", validAddr("0xABCDEF0123456789ABCDEF0123456789ABCDEF01")
    === "0xabcdef0123456789abcdef0123456789abcdef01");
  let threw = null;
  try { validAddr("0xzz"); } catch (e) { threw = e; }
  check("validAddr rejects junk", threw && threw.code === "INVALID_ADDRESS");
}

console.log("\n" + "=".repeat(56));
console.log(pass + " passed, " + fail + " failed");
console.log("=".repeat(56) + "\n");
process.exit(fail ? 1 : 0);
