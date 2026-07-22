// ============================================================================
// ORACLE-4663 ANALYTICS API  --  v1.3.0
// Machine-readable on-chain intelligence for Robinhood Chain (id 4663).
// Same engine that powers oracle4663.com: holder classification, market-
// structure risk, launchpad tracing, USD-valued whale tape.
//
// Deploy as a Cloudflare Worker named `oracle-api`. Route: api.oracle4663.com/*
//   npx wrangler deploy oracle-api-worker.js --name oracle-api \
//       --compatibility-date 2026-01-01
//
// BACKWARD COMPATIBILITY CONTRACT
//   Every field that existed in v1.0 still exists and still means the same
//   thing. All improvements in 1.3.0 are ADDITIVE. Ambiguous legacy fields are
//   retained but marked deprecated in /docs and in a `deprecations` block on
//   the responses that carry them. Because nothing needed breaking semantics,
//   there is deliberately no /v2 -- adding one would imply a break that did
//   not happen.
// ============================================================================

const API_VERSION = "1.3.0";
const RISK_METHODOLOGY_VERSION = "market-structure-risk/2026.07.1";
const CLASSIFIER_VERSION = "holder-classifier/2026.07.2";
const ATTRIBUTION_VERSION = "launchpad-attribution/2026.07.1";
const CATEGORY_VERSION = "token-category/2026.07.1";

const PRO = "https://api.blockscout.com/4663/api/v2";
const PUBLIC = "https://robinhoodchain.blockscout.com/api/v2";
let API_KEY = null;              // per-request from env.BLOCKSCOUT_KEY
function withKey(base, path, key) {
  const url = base + path;
  if (!key) return url;
  return url + (url.includes("?") ? "&" : "?") + "apikey=" + key;
}

const CACHE = { token: 300, wallet: 180, tape: 60, overview: 300, launchpad: 604800, docs: 3600 };
const UP_TTL = 300;
const UP_STALE = 21600;
const UPSTREAM_TIMEOUT_MS = 8000;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const inflight = new Map();

const DISCLAIMER =
  "Analytics only -- not financial advice. Derived from public Blockscout data for " +
  "Robinhood Chain (id 4663). Unofficial; not affiliated with Robinhood Markets. " +
  "Market-structure assessment, NOT a smart-contract security audit.";

const SECURITY_NOTE =
  "This score measures MARKET STRUCTURE (who holds the supply, where liquidity sits, " +
  "how the token trades). It does NOT analyse contract bytecode and cannot detect " +
  "honeypots, mint functions, proxy upgrade rights, blacklists or any other code-level " +
  "risk. A LOW score here is not a statement that the contract is safe.";

const DOCS_URL = "https://api.oracle4663.com/docs";
const METHODOLOGY_URL = "https://api.oracle4663.com/methodology";

/* ================== HOLDER CLASSIFICATION (pure, fixture-tested) ================== */

const BURN_SET = new Set([
  "0x0000000000000000000000000000000000000000",
  "0x000000000000000000000000000000000000dead",
  "0xdead000000000000000000000000000000000000",
]);
const CURVE_IMPLS = new Set(["0x6b7583cade12e36a44d1dbf161cb3285958d0b5c"]);
const CURVE_ADDRS = new Set(["0xe8bb0c94125f7b18f8ae033995a2179f57118dfa"]);
const SMART_ACCOUNT = /7702account|semimodularaccount|caliburentry|smartaccount|simpleaccount/i;

// Returns the class string. Kept as-is so existing callers and fixtures are stable.
export function classifyHolder(a) {
  return classifyHolderDetailed(a).classification;
}

// Full classification with the evidence behind it. Never presents an inference
// as a confirmed fact: `verified` is only true when the chain/explorer told us
// directly (verified contract name, explicit proxy type, canonical burn address).
export function classifyHolderDetailed(a) {
  const out = (classification, confidence, method, verified, evidence) => ({
    classification, confidence, confidence_basis: method, verified,
    evidence: evidence.filter(Boolean), classifier_version: CLASSIFIER_VERSION,
  });
  if (!a) return out("UNKNOWN", 0, "NO_DATA", false, ["no address record returned by upstream"]);

  const hash = (a.hash || "").toLowerCase();
  if (BURN_SET.has(hash) || /^0x0{38}/.test(hash))
    return out("BURN_ADDRESS", 1, "CANONICAL_ADDRESS", true,
      ["address is a canonical burn sink (" + hash.slice(0, 10) + "...)"]);

  if (a.is_contract !== true)
    return out("EOA", 0.95, "EXPLORER_FLAG", true, ["explorer reports is_contract=false"]);

  if (a.proxy_type === "eip7702")
    return out("EOA", 0.9, "PROXY_TYPE", true,
      ["proxy_type=eip7702 -- a wallet that opted into smart-account code, not a protocol contract"]);

  const impls = (a.implementations || []).map(i => (i && i.address_hash || "").toLowerCase());
  if (CURVE_ADDRS.has(hash))
    return out("BONDING_CURVE", 0.95, "KNOWN_ADDRESS", true, ["address matches a known chain-4663 bonding curve"]);
  if (impls.some(x => CURVE_IMPLS.has(x)))
    return out("BONDING_CURVE", 0.9, "IMPLEMENTATION_FINGERPRINT", true,
      ["EIP-1167 clone of a known bonding-curve implementation"]);

  const implNames = (a.implementations || []).map(i => (i && i.name) || "").filter(Boolean);
  if (implNames.some(n => SMART_ACCOUNT.test(n)))
    return out("EOA", 0.85, "IMPLEMENTATION_NAME", true,
      ["implementation is a smart-account (" + implNames.join(", ") + ")"]);

  const tags = Array.isArray(a.public_tags) ? a.public_tags : [];
  const label = ((a.name || "") + " " + implNames.join(" ") + " " + tags.join(" ")).toLowerCase();
  const named = !!(a.name || implNames.length || tags.length);
  const ev = n => ["matched \"" + n + "\" in contract name/implementation/tags"];

  // PoolManager (Uniswap V4) and Vault (Balancer) are singletons that CUSTODY the
  // liquidity of every pool -- a balance there is tradable liquidity, not plumbing.
  // Must be tested before the router/factory patterns below.
  if (/poolmanager|pool ?manager|balancer ?vault/.test(label))
    return out("LIQUIDITY_POOL", 0.85, "CONTRACT_NAME", true,
      ev("PoolManager/Vault").concat(["singleton AMM contract that custodies pool liquidity"]));
  if (/universal ?router|router|factory|position|posm|permit2|multicall|quoter|paymaster|entrypoint|deployer|proxyadmin|gnosis ?safe|multisig/.test(label))
    return out("PROTOCOL_CONTRACT", 0.8, "CONTRACT_NAME", true, ev("router/factory/infrastructure"));
  if (/bonding ?curve|fun ?pool|launchpad|virtuals/.test(label))
    return out("BONDING_CURVE", 0.75, "CONTRACT_NAME", true, ev("bonding curve / launchpad"));
  if (/timelock|vesting|locker|token ?lock|team ?finance|unicrypt|pinklock|escrow/.test(label))
    return out("LOCKER", 0.75, "CONTRACT_NAME", true, ev("locker/vesting"));
  if (/uniswapv2pair|uniswapv3pool|uniswapv4|univ[234]|clpool|v[234]pool|pancake|sushiswap|aerodrome|velodrome|(^|[^a-z])pair([^a-z]|$)|(^|[^a-z])pool([^a-z]|$)|liquidity|lp ?token/.test(label))
    return out("LIQUIDITY_POOL", 0.85, "CONTRACT_NAME", true, ev("AMM pair/pool"));
  if (/bridge|gateway|portal|wormhole|layerzero|hop protocol|across/.test(label))
    return out("BRIDGE", 0.75, "CONTRACT_NAME", true, ev("bridge"));

  return out("UNKNOWN_CONTRACT", named ? 0.4 : 0.25, "NO_MATCHING_SIGNAL", false,
    named ? ["contract is named but matches no known class: \"" + (a.name || implNames[0]) + "\""]
          : ["contract is unverified and unlabelled -- nothing to classify on"]);
}

/* ================== SUPPLY + CONCENTRATION (auditable) ================== */

const round = n => (n == null || isNaN(n)) ? null : Math.round(n * 1e4) / 1e4;

// Format a raw integer-string balance using decimals, without float precision loss
// in the integer part. Returns a decimal string, or null if inputs are unusable.
export function formatUnits(raw, decimals) {
  if (raw == null) return null;
  const d = Number.isFinite(+decimals) ? +decimals : 18;
  let s = String(raw).replace(/[^0-9]/g, "");
  if (!s) return null;
  s = s.padStart(d + 1, "0");
  const whole = s.slice(0, s.length - d).replace(/^0+(?=\d)/, "");
  const frac = d ? s.slice(s.length - d).replace(/0+$/, "") : "";
  return frac ? whole + "." + frac : whole;
}

export function analyzeHolders(hItems, totalSupply, opts = {}) {
  const decimals = opts.decimals != null ? +opts.decimals : 18;
  const totalHolderCount = opts.total_holder_count != null ? +opts.total_holder_count : null;
  const calculatedAt = new Date().toISOString();

  const rows = (hItems || []).map(h => {
    const det = classifyHolderDetailed(h.address);
    return {
      address: h.address.hash,
      label: h.address.name || null,
      class: det.classification,                 // legacy field name, unchanged
      classification: det.classification,        // clearer alias
      confidence: det.confidence,
      verified: det.verified,
      classification_method: det.confidence_basis,
      evidence: det.evidence,
      raw: (() => { try { return BigInt(String(h.value).replace(/[^0-9]/g, "") || "0"); } catch { return 0n; } })(),
      rawNum: +h.value || 0,
    };
  });

  const burnedRaw = rows.filter(r => r.class === "BURN_ADDRESS").reduce((s, r) => s + r.raw, 0n);
  const totalRaw = (() => {
    try { return BigInt(String(totalSupply ?? "").replace(/[^0-9]/g, "") || "0"); } catch { return 0n; }
  })();
  const circulatingRaw = totalRaw > 0n ? (totalRaw > burnedRaw ? totalRaw - burnedRaw : 0n) : 0n;

  const total = (totalSupply && +totalSupply > 0) ? +totalSupply : null;
  const burnedNum = rows.filter(r => r.class === "BURN_ADDRESS").reduce((s, r) => s + r.rawNum, 0);
  const denom = total ? Math.max(1, total - burnedNum) : null;
  const pctOfCirc = v => denom ? (v / denom) * 100 : null;

  rows.forEach(r => {
    // Burn addresses are excluded from circulating percentages by definition --
    // they are the denominator's subtrahend, so a share of it is meaningless.
    r.pct_of_circulating = r.class === "BURN_ADDRESS" ? null : round(pctOfCirc(r.rawNum));
    r.pct_of_total = total ? round(r.rawNum / total * 100) : null;
    r.balance_raw = r.raw.toString();
    r.balance_formatted = formatUnits(r.raw.toString(), decimals);
    delete r.raw; delete r.rawNum;
  });

  const sum = c => rows.filter(r => r.class === c)
    .reduce((s, r) => s + (r.pct_of_circulating || 0), 0);
  const eoas = rows.filter(r => r.class === "EOA");
  const examinedRaw = rows.reduce((s, r) => { try { return s + BigInt(r.balance_raw); } catch { return s; } }, 0n);
  const classified = rows.filter(r => r.class !== "UNKNOWN" && r.class !== "UNKNOWN_CONTRACT").length;

  const pctBig = (a, b) => (b > 0n ? Number((a * 10000n) / b) / 100 : null);

  const hasLP = rows.some(r => r.class === "LIQUIDITY_POOL" || r.class === "BONDING_CURVE");

  return {
    holders: rows,
    pctOfCirc,

    // ---- auditable supply, with the method stated ----
    supply: {
      total_raw: totalRaw > 0n ? totalRaw.toString() : null,
      total_formatted: totalRaw > 0n ? formatUnits(totalRaw.toString(), decimals) : null,
      burned_raw: burnedRaw.toString(),
      burned_formatted: formatUnits(burnedRaw.toString(), decimals),
      circulating_raw: circulatingRaw > 0n ? circulatingRaw.toString() : null,
      circulating_formatted: circulatingRaw > 0n ? formatUnits(circulatingRaw.toString(), decimals) : null,
      decimals,
      circulating_method: "TOTAL_SUPPLY_MINUS_BURN_ADDRESS_BALANCES",
      circulating_method_note:
        "Circulating = total supply minus balances held at canonical burn sinks " +
        "(0x00..00, 0x00..dead, 0xdead..00) that appear in the examined holder set. " +
        "Tokens burned to addresses outside the examined set are NOT subtracted.",
      calculated_at: calculatedAt,
    },

    // ---- coverage: how much of the token we actually looked at ----
    coverage: {
      holders_examined: rows.length,
      holders_returned: Math.min(rows.length, 10),
      total_holder_count: totalHolderCount,
      examined_holder_pct: totalHolderCount ? round(rows.length / totalHolderCount * 100) : null,
      examined_supply_coverage_pct: totalRaw > 0n ? round(pctBig(examinedRaw, totalRaw)) : null,
      classification_coverage_pct: rows.length ? round(classified / rows.length * 100) : null,
      note: "Percentages below are computed over the EXAMINED holders only. Holders " +
            "beyond the examined set are not represented in concentration figures.",
    },

    concentration: {
      denominator: "CIRCULATING_SUPPLY",
      denominator_raw: circulatingRaw > 0n ? circulatingRaw.toString() : null,
      liquidity_pool_pct: round(sum("LIQUIDITY_POOL")),
      bonding_curve_pct: round(sum("BONDING_CURVE")),
      burned_pct: round(total ? burnedNum / total * 100 : 0),
      burned_pct_denominator: "TOTAL_SUPPLY",
      infrastructure_pct: round(sum("PROTOCOL_CONTRACT") + sum("BRIDGE") + sum("LOCKER")),
      unknown_contract_pct: round(sum("UNKNOWN_CONTRACT")),
      individual_wallet_pct: round(eoas.reduce((s, r) => s + (r.pct_of_circulating || 0), 0)),
      largest_individual_wallet_pct: round(eoas.length ? Math.max(...eoas.map(r => r.pct_of_circulating || 0)) : 0),
    },

    flags: {
      has_liquidity: hasLP,
      has_bonding_curve: rows.some(r => r.class === "BONDING_CURVE"),
      has_unknown_contract: rows.some(r => r.class === "UNKNOWN_CONTRACT"),
      // DEPRECATED: false here never meant "unlocked", only "not checked".
      liquidity_lock_verified: false,
    },

    // ---- tri-state replacements for the misleading booleans ----
    liquidity_lock_status: {
      status: "UNKNOWN",
      reason: "Blockscout exposes no lock registry for chain 4663 and we do not " +
              "read locker contract state. Absence of evidence is not evidence of absence.",
      evidence: [],
      source: null,
      checked_at: calculatedAt,
    },
    ownership_status: {
      status: "UNKNOWN",
      reason: "Contract ownership requires reading owner()/renounced state from " +
              "bytecode, which this API does not do.",
      evidence: [],
      source: null,
      checked_at: calculatedAt,
    },
  };
}

/* ================== RISK (explainable) ================== */

const RISK_BANDS = [
  { level: "LOW",      band: "SAFE-ISH",    min: 0,  max: 24 },
  { level: "MODERATE", band: "SPICY",       min: 25, max: 49 },
  { level: "HIGH",     band: "HIGH RISK",   min: 50, max: 74 },
  { level: "CRITICAL", band: "RADIOACTIVE", min: 75, max: 100 },
];
const bandFor = s => RISK_BANDS.find(b => s >= b.min && s <= b.max) || RISK_BANDS[0];

export function computeRisk(cat, A, act) {
  const factors = [];
  const C = A.concentration;
  const cov = A.coverage || {};
  const add = (key, points, max, reason, evidence, confidence) => {
    points = Math.round(points);
    if (points > 0) factors.push({
      factor: key, points, max_points: max,
      reason, evidence: [].concat(evidence).filter(Boolean),
      confidence: confidence == null ? 0.7 : confidence,
    });
    return points;
  };

  let s = 0;
  const eoa = C.individual_wallet_pct || 0;
  s += add("individual_wallet_concentration", Math.min(30, eoa * 0.45), 30,
    "Individually-held supply concentration. Higher means more of the float sits in " +
    "wallets that can sell without warning.",
    [eoa.toFixed(2) + "% of circulating supply held by classified EOAs",
     "largest single wallet: " + (C.largest_individual_wallet_pct || 0).toFixed(2) + "%"], 0.8);

  const unk = C.unknown_contract_pct || 0;
  s += add("unknown_contract_concentration", Math.min(15, unk * 0.3), 15,
    "Supply held by contracts we could not classify. Could be a pool, a locker, or a " +
    "team multisig -- we do not know, and that uncertainty is itself a risk.",
    [unk.toFixed(2) + "% of circulating supply in unclassified contracts"], 0.5);

  s += add("liquidity_structure", A.flags.has_liquidity ? 0 : (A.flags.has_unknown_contract ? 8 : 15), 15,
    A.flags.has_liquidity
      ? "A liquidity pool or bonding curve was found among examined holders."
      : "No liquidity pool or bonding curve found among the examined holders. Either " +
        "liquidity sits outside the examined set, or there is no on-chain venue.",
    ["has_liquidity=" + A.flags.has_liquidity,
     "examined " + (cov.holders_examined || 0) + " holders"], 0.6);

  const h = act.holders || 0;
  s += add("holder_count", h < 50 ? 15 : h < 200 ? 10 : h < 500 ? 5 : 0, 15,
    "Total holder count. Few holders means a thin, easily-moved market.",
    [h + " holders reported by the explorer"], 0.9);

  s += add("recent_activity", act.lastAgeDays > 7 ? 15 : act.lastAgeDays > 1 ? 5 : 0, 15,
    "Time since the last observed transfer. Stale tokens can be abandoned.",
    [act.lastAgeDays > 900 ? "no transfer timestamp available"
      : "last transfer ~" + act.lastAgeDays.toFixed(1) + " days ago"],
    act.lastAgeDays > 900 ? 0.2 : 0.85);

  const pad = act.pad || "";
  s += add("deployment_signal", !pad ? 5 : pad === "UNNAMED_FACTORY" ? 8 : 2, 10,
    "Where the token came from. A named launchpad is a known venue with known " +
    "mechanics; an unattributed deployer is not.",
    [pad ? "launchpad attribution: " + pad : "no launchpad attribution"], pad ? 0.6 : 0.3);

  if (cat !== "meme") s = Math.min(s, 35);
  s = Math.max(2, Math.min(98, Math.round(s)));
  const b = bandFor(s);

  // Confidence in the score itself, driven by how much we could actually see.
  const classCov = cov.classification_coverage_pct;
  const supplyCov = cov.examined_supply_coverage_pct;
  const avgFactor = factors.length ? factors.reduce((x, f) => x + f.confidence, 0) / factors.length : 0.5;
  let confidence = avgFactor;
  if (classCov != null) confidence = confidence * (0.6 + 0.4 * (classCov / 100));
  if (supplyCov != null && supplyCov < 50) confidence *= 0.85;
  confidence = round(Math.max(0.1, Math.min(0.95, confidence)));

  const missing = [];
  if (supplyCov == null || supplyCov < 60) missing.push("examined holders cover a minority of supply");
  if (classCov != null && classCov < 80) missing.push("some examined holders are unclassified");
  if (!act.holders) missing.push("holder count unavailable");
  if (act.lastAgeDays > 900) missing.push("no transfer timestamp");

  return {
    // legacy fields, unchanged meaning
    score: s,
    band: b.band,
    factors,
    basis: "market-structure",
    is_security_audit: false,
    // explainability
    max_score: 100,
    min_score: 0,
    higher_is_worse: true,
    level: b.level,
    scale: {
      description: "0 = least concerning market structure, 100 = most concerning.",
      thresholds: RISK_BANDS.map(x => ({ level: x.level, band: x.band, min: x.min, max: x.max })),
    },
    methodology_version: RISK_METHODOLOGY_VERSION,
    methodology_url: METHODOLOGY_URL + "#risk",
    calculated_at: new Date().toISOString(),
    confidence,
    confidence_note: "Confidence reflects how much of the token we could observe and " +
                     "how reliable each signal was -- not the probability of any outcome.",
    data_completeness: {
      complete: missing.length === 0,
      missing: missing,
      classification_coverage_pct: classCov,
      examined_supply_coverage_pct: supplyCov,
    },
    assessment_type: "MARKET_STRUCTURE",
    security_note: SECURITY_NOTE,
  };
}

export function holderVerdict(cat, A, ctx) {
  const bits = [];
  const C = A.concentration;
  if (A.flags.has_bonding_curve && C.bonding_curve_pct > 20)
    bits.push(`${C.bonding_curve_pct.toFixed(1)}% of supply sits in the launch bonding curve -- the venue everyone trades against. This is liquidity concentration, not an individual whale position.`);
  if (C.largest_individual_wallet_pct > 0)
    bits.push(`Largest individual wallet holds ${C.largest_individual_wallet_pct.toFixed(1)}% of circulating supply.`);
  if (A.flags.has_liquidity) bits.push("Liquidity detected. Lock and ownership status not verified.");
  else bits.push("No liquidity venue found among examined holders.");
  if (C.burned_pct > 1) bits.push(`${C.burned_pct.toFixed(1)}% of total supply is burned.`);
  return bits.join(" ");
}

/* ================== helpers ================== */

const RAW_ADDR = /^0x[0-9a-fA-F]{40}$/;
const isAddr = s => RAW_ADDR.test(s || "");
const normAddr = s => String(s || "").trim().toLowerCase();
const iso = ms => new Date(ms == null ? Date.now() : ms).toISOString();
const STABLES = new Set(["USDG","USDE","USDC","USDT","DAI","USDS","PYUSD","RLUSD","FDUSD","GHO"]);
const CRYPTO = new Set(["WETH","WBTC","ETH","ARB","LINK"]);

function reqId() {
  try { return "req_" + crypto.randomUUID().replace(/-/g, "").slice(0, 20); }
  catch { return "req_" + Math.random().toString(16).slice(2, 14) + Date.now().toString(16); }
}
// FNV-1a, enough to detect body changes for ETag purposes.
function etagOf(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return 'W/"' + (h >>> 0).toString(16) + "-" + str.length.toString(16) + '"';
}
function clampInt(v, def, min, max) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, n));
}

async function alchemy(env, method, params) {
  if (!env || !env.ALCHEMY_RPC)
    throw apiErr("DEPENDENCY_NOT_CONFIGURED", "Transfer/balance provider is not configured.", 503);
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const r = await fetch(env.ALCHEMY_RPC, {
      method: "POST", signal: ac.signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }),
    });
    if (!r.ok) throw apiErr("UPSTREAM_ERROR", "Balance/transfer provider returned an error.", 502);
    const j = await r.json();
    if (j.error) throw apiErr("UPSTREAM_ERROR", "Balance/transfer provider returned an error.", 502);
    return j.result;
  } catch (e) {
    if (e && e.code) throw e;
    if (e && e.name === "AbortError")
      throw apiErr("UPSTREAM_TIMEOUT", "Balance/transfer provider timed out.", 504);
    throw apiErr("UPSTREAM_UNAVAILABLE", "Balance/transfer provider is unreachable.", 503);
  } finally { clearTimeout(t); }
}

// Price map from the cached chain token registry. Returns provenance with it so
// every valuation can state where its prices came from and how old they are.
async function priceMap(ctx) {
  const m = new Map();
  let path = "/tokens?type=ERC-20";
  let pages = 0, complete = false;
  try {
    for (let page = 0; page < 4 && path; page++) {
      const d = await up(path, ctx);
      pages++;
      for (const t of (d.items || [])) {
        m.set((t.address_hash || "").toLowerCase(), {
          symbol: t.symbol || null,
          decimals: t.decimals != null ? +t.decimals : 18,
          price: t.exchange_rate != null ? +t.exchange_rate : null,
        });
      }
      const np = d.next_page_params;
      if (np) {
        const q = new URLSearchParams();
        for (const [k, v] of Object.entries(np)) if (v != null) q.set(k, v);
        q.set("type", "ERC-20");
        path = "/tokens?" + q.toString();
      } else { path = null; complete = true; }
    }
  } catch { /* partial map is still useful */ }
  m.__meta = {
    source: "blockscout_token_registry",
    source_detail: "Blockscout /tokens?type=ERC-20 exchange_rate field",
    as_of: iso(),
    as_of_note: "Registry responses are edge-cached up to " + UP_TTL + "s, so prices may be up to that stale.",
    tokens_with_price: [...m.values()].filter(v => v && v.price != null).length,
    tokens_in_registry: m.size,
    registry_pages_read: pages,
    registry_complete: complete,
  };
  return m;
}

function categorize(t) {
  const name = t.name || "";
  if (name.includes("\u2022 Robinhood Token"))
    return { category: "tokenized_stock", confidence: 0.95, method: "NAME_MARKER",
             evidence: ["token name contains the Robinhood Token marker"] };
  const sym = (t.symbol || "").toUpperCase();
  if (STABLES.has(sym))
    return { category: "stablecoin", confidence: 0.8, method: "SYMBOL_ALLOWLIST",
             evidence: ["symbol " + sym + " is on the known-stablecoin list"] };
  if (CRYPTO.has(sym))
    return { category: "crypto", confidence: 0.8, method: "SYMBOL_ALLOWLIST",
             evidence: ["symbol " + sym + " is on the known-major list"] };
  return { category: "meme", confidence: 0.3, method: "DEFAULT_FALLBACK",
           evidence: ["no stock marker, not on the stablecoin or majors list -- " +
                      "'meme' is this API's catch-all, not a positive identification"] };
}

function launchpadAttribution(t) {
  const blob = ((t.name || "") + " " + (t.symbol || "")).toLowerCase();
  if (blob.includes("virtuals"))
    return { launchpad: "VIRTUALS", attribution_status: "INFERRED", confidence: 0.7,
             evidence: ["token name/symbol contains 'virtuals'"],
             fingerprints_matched: ["NAME_CONTAINS_VIRTUALS"], deployer_relationship: null };
  return { launchpad: null, attribution_status: "UNKNOWN", confidence: 0,
           evidence: ["no launchpad fingerprint matched on token metadata alone"],
           fingerprints_matched: [], deployer_relationship: null };
}

/* ================== upstream ================== */

async function safeJson(resp) {
  if (!resp) return null;
  try { return await resp.json(); } catch { return null; }
}

let LAST_CACHE_STATUS = "miss";

async function up(path, ctx) {
  const cache = caches.default;
  const freshKey = new Request("https://cache.oracle4663.com" + path);
  const staleKey = new Request("https://stale.oracle4663.com" + path);

  const hit = await safeJson(await cache.match(freshKey));
  if (hit) { LAST_CACHE_STATUS = "hit"; return hit; }

  const stale = await safeJson(await cache.match(staleKey));
  if (stale) {
    if (ctx) ctx.waitUntil(fetchUpstream(path, cache, freshKey, staleKey).catch(() => {}));
    LAST_CACHE_STATUS = "revalidating";
    stale.__cache = "revalidating";
    return stale;
  }

  if (inflight.has(path)) return inflight.get(path);
  const p = fetchUpstream(path, cache, freshKey, staleKey).finally(() => inflight.delete(path));
  inflight.set(path, p);
  return p;
}

async function fetchUpstream(path, cache, freshKey, staleKey) {
  let lastErr = null;
  const bases = API_KEY ? [[PRO, API_KEY], [PUBLIC, null]] : [[PUBLIC, null]];
  for (const [base, key] of bases) {
    for (let attempt = 0; attempt < 3; attempt++) {
      let r;
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), UPSTREAM_TIMEOUT_MS);
      try {
        r = await fetch(withKey(base, path, key), {
          headers: { accept: "application/json" }, signal: ac.signal, cf: { cacheTtl: UP_TTL },
        });
      } catch (e) {
        lastErr = (e && e.name === "AbortError") ? new Error("timeout") : e;
        break;
      } finally { clearTimeout(timer); }

      if (r.ok) {
        const text = await r.text();
        let parsed;
        try { parsed = JSON.parse(text); }
        catch {
          lastErr = new Error("non-JSON upstream");
          await sleep(400 * (attempt + 1)); continue;
        }
        const body = new TextEncoder().encode(text);
        const mk = ttl => new Response(body, {
          headers: { "content-type": "application/json", "Cache-Control": "s-maxage=" + ttl },
        });
        await cache.put(freshKey, mk(UP_TTL));
        await cache.put(staleKey, mk(UP_STALE));
        LAST_CACHE_STATUS = "miss";
        return parsed;
      }
      if (r.status === 429) { lastErr = new Error("rate limited"); await sleep(400 * (attempt + 1)); continue; }
      if (r.status === 404) throw apiErr("NOT_FOUND", "No such address or token on chain 4663.", 404);
      lastErr = new Error("upstream " + r.status);
      break;
    }
  }
  const backup = await safeJson(await cache.match(staleKey));
  if (backup) { LAST_CACHE_STATUS = "stale"; backup.__cache = "stale"; return backup; }
  const msg = (lastErr && lastErr.message) || "";
  if (msg === "timeout") throw apiErr("UPSTREAM_TIMEOUT", "Chain data provider timed out.", 504);
  if (msg === "rate limited") throw apiErr("UPSTREAM_RATE_LIMITED", "Chain data provider is rate limiting; try again shortly.", 503);
  throw apiErr("UPSTREAM_UNAVAILABLE", "Chain data provider is unavailable.", 503);
}

/* ================== responses + errors ================== */

// Stable, machine-readable error codes. Messages never leak upstream identity,
// credentials, plan tier or stack traces.
const ERROR_CODES = {
  INVALID_ADDRESS:           400,
  INVALID_PARAMETER:         400,
  NOT_FOUND:                 404,
  UNKNOWN_ENDPOINT:          404,
  METHOD_NOT_ALLOWED:        405,
  UPSTREAM_RATE_LIMITED:     503,
  UPSTREAM_TIMEOUT:          504,
  UPSTREAM_ERROR:            502,
  UPSTREAM_UNAVAILABLE:      503,
  DEPENDENCY_NOT_CONFIGURED: 503,
  INTERNAL:                  500,
};
// Upstream problems we can degrade around instead of failing the whole request.
const RECOVERABLE = new Set([
  "DEPENDENCY_NOT_CONFIGURED", "UPSTREAM_TIMEOUT", "UPSTREAM_ERROR",
  "UPSTREAM_UNAVAILABLE", "UPSTREAM_RATE_LIMITED",
]);
export function apiErr(code, message, status, details) {
  const e = new Error(message);
  e.code = code;
  e.status = status || ERROR_CODES[code] || 500;
  e.details = details || null;
  return e;
}

function baseHeaders(ttl, rid) {
  return {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, OPTIONS",
    "access-control-expose-headers": "ETag, X-Request-Id, X-Cache, X-Api-Version, RateLimit-Policy",
    "cache-control": ttl > 0 ? `public, max-age=${Math.min(ttl, 15)}, s-maxage=${ttl}` : "no-store",
    "x-api-version": API_VERSION,
    "x-oracle-api": "v1",
    "x-request-id": rid,
    "x-cache": LAST_CACHE_STATUS,
    "ratelimit-policy": "soft; no per-client quota; upstream-derived; see " + DOCS_URL + "#rate-limits",
  };
}

// Every response embeds a fresh timestamp and request id, so hashing the raw body
// would produce a new ETag on every call and never revalidate. The validator is
// computed over the body with those volatile fields neutralised, so the ETag
// means what a cache validator should mean: "the underlying data is unchanged".
// cache_status describes HOW we served the response, not WHAT the data is, so it
// is neutralised too -- otherwise a miss followed by a hit would never revalidate.
const VOLATILE = /"(generated_at|calculated_at|checked_at|as_of|price_as_of|timestamp|data_as_of|request_id|ts|cache_status)"\s*:\s*("[^"]*"|\d+)/g;
function stableForEtag(body) { return body.replace(VOLATILE, '"$1":"~"'); }

function json(data, ttl = 30, status = 200, rid = "-", req = null) {
  const body = JSON.stringify(data, null, 1);
  const headers = baseHeaders(ttl, rid);
  if (status === 200) {
    const tag = etagOf(stableForEtag(body));
    headers.etag = tag;
    const inm = req && req.headers.get("if-none-match");
    if (inm && inm === tag) return new Response(null, { status: 304, headers });
  }
  return new Response(body, { status, headers });
}

function failResponse(e, rid) {
  const code = (e && e.code) || "INTERNAL";
  const status = (e && e.status) || ERROR_CODES[code] || 500;
  const message = (e && e.message) || "Unexpected error.";
  return json({
    // `error` stays a human-readable string for v1 compatibility.
    error: message,
    code, status,
    details: (e && e.details) || null,
    request_id: rid,
    api_version: API_VERSION,
    docs: DOCS_URL,
    generated_at: iso(),
    disclaimer: DISCLAIMER,
  }, 0, status, rid);
}

function envelope(payload, extra = {}) {
  // Internal-only keys are consumed here and never emitted.
  const { __rid, __meta, ...rest } = payload;
  return {
    chain: { name: "Robinhood Chain", id: 4663 },
    generated_at: iso(),
    source: "blockscout:robinhoodchain",
    ...extra, ...rest,
    meta: {
      api_version: API_VERSION,
      methodology_version: RISK_METHODOLOGY_VERSION,
      classifier_version: CLASSIFIER_VERSION,
      request_id: __rid || extra.__rid || null,
      generated_at: iso(),
      data_as_of: rest.data_as_of || iso(),
      cache_status: LAST_CACHE_STATUS,
      upstream_freshness_seconds: UP_TTL,
      docs: DOCS_URL,
      ...(__meta || {}),
    },
    disclaimer: DISCLAIMER,
  };
}

/* ================== endpoints ================== */

async function tokenDossier(addr, ctx, rid) {
  const meta = await up(`/tokens/${addr}`, ctx);
  if (!meta || !meta.symbol)
    throw apiErr("NOT_FOUND", "That address is not a readable ERC-20 token on chain 4663.", 404,
      { address: addr });

  const [holders, counters, transfers] = await Promise.all([
    up(`/tokens/${addr}/holders`, ctx).catch(() => null),
    up(`/tokens/${addr}/counters`, ctx).catch(() => null),
    up(`/tokens/${addr}/transfers`, ctx).catch(() => null),
  ]);

  const holderCount = meta.holders_count != null ? +meta.holders_count : null;
  const decimals = meta.decimals != null ? +meta.decimals : 18;
  const holderRows = holders?.items || [];
  const A = analyzeHolders(holderRows, meta.total_supply, {
    decimals, total_holder_count: holderCount,
  });
  const catInfo = categorize(meta);
  const cat = catInfo.category;

  const tItems = transfers?.items || [];
  const lastTs = tItems[0]?.timestamp || null;
  const oldestTs = tItems.length ? tItems[tItems.length - 1].timestamp : null;
  const dayAgo = Date.now() - 864e5;
  const in24 = tItems.filter(x => new Date(x.timestamp).getTime() > dayAgo).length;
  const isLowerBound = (in24 === tItems.length && in24 >= 50);
  const in24Txt = isLowerBound ? "50+" : String(in24);
  const wallets = new Set();
  tItems.forEach(x => { wallets.add(x.from?.hash); wallets.add(x.to?.hash); });
  wallets.delete(undefined);
  let biggest = 0;
  tItems.forEach(x => { const p = A.pctOfCirc(+x.total?.value || 0); if (p != null && p > biggest) biggest = p; });
  const lastAgeDays = lastTs ? (Date.now() - new Date(lastTs).getTime()) / 864e5 : 999;
  const totalTransfers = counters?.transfers_count ? +counters.transfers_count : null;
  const attribution = launchpadAttribution(meta);

  const risk = computeRisk(cat, A, {
    holders: holderCount, lastAgeDays, pad: attribution.launchpad,
  });
  delete A.pctOfCirc;
  A.coverage.holders_returned = Math.min(A.holders.length, 10);
  A.holders_examined = A.coverage.holders_examined;   // legacy flat field, preserved
  A.holders = A.holders.slice(0, 10);

  const windowStart = oldestTs || null;
  const windowEnd = lastTs || null;
  const windowSec = (windowStart && windowEnd)
    ? Math.max(0, Math.round((new Date(windowEnd) - new Date(windowStart)) / 1000)) : null;

  return envelope({
    __rid: rid,
    token: {
      address: meta.address_hash, symbol: meta.symbol, name: meta.name,
      decimals, category: cat,
      category_detail: {
        category: cat, confidence: catInfo.confidence,
        method: catInfo.method, evidence: catInfo.evidence,
        methodology_version: CATEGORY_VERSION,
      },
      launchpad_hint: attribution.launchpad,   // legacy
      launchpad_attribution: { ...attribution, methodology_version: ATTRIBUTION_VERSION },
      price_usd: meta.exchange_rate != null ? +meta.exchange_rate : null,
      market_cap_usd: meta.circulating_market_cap != null ? +meta.circulating_market_cap : null,
      volume_24h_usd: meta.volume_24h != null ? +meta.volume_24h : null,
      holder_count: holderCount, total_supply: meta.total_supply,
    },
    holder_analysis: A,
    activity: {
      transfers_24h: in24Txt,                       // legacy ambiguous string
      transfers_24h_detail: {
        count: in24,
        is_lower_bound: isLowerBound,
        window_seconds: 86400,
        note: isLowerBound
          ? "Upstream returned a full page; the true 24h count is at least this value."
          : "Exact count within the returned transfer page.",
      },
      unique_wallets_recent: wallets.size,          // legacy
      unique_wallets_observed: wallets.size,
      largest_recent_transfer_pct_of_circulating: round(biggest),
      largest_observed_transfer_pct_of_circulating: round(biggest),
      lifetime_transfers: totalTransfers,
      velocity_tx_per_holder: (totalTransfers && holderCount) ? round(totalTransfers / holderCount) : null,
      last_transfer_at: lastTs,
      observation_window: {
        window_seconds: windowSec,
        window_start: windowStart,
        window_end: windowEnd,
        transactions_scanned: tItems.length,
        scan_complete: tItems.length < 50,
        scan_limit: 50,
        note: "'recent' above means this window only -- one upstream transfer page.",
      },
      data_as_of: lastTs || iso(),
    },
    risk,
    assessment: holderVerdict(cat, A, { in24Txt, wallets: wallets.size }),
    deprecations: [
      { field: "activity.transfers_24h", replacement: "activity.transfers_24h_detail",
        reason: "String '50+' is not machine-parseable." },
      { field: "holder_analysis.flags.liquidity_lock_verified",
        replacement: "holder_analysis.liquidity_lock_status",
        reason: "false meant 'not checked', which reads as 'confirmed unlocked'." },
      { field: "activity.unique_wallets_recent", replacement: "activity.unique_wallets_observed",
        reason: "'recent' was undefined; see activity.observation_window." },
    ],
    data_as_of: lastTs || iso(),
  });
}

async function walletXray(addr, ctx, env, opts = {}, rid = "-") {
  const limit = opts.limit != null ? opts.limit : 50;
  const cursor = opts.cursor || 0;
  const includeUnpriced = opts.include_unpriced !== false;

  const build = (rows, priceMeta, sourceDetail, extra = {}) => {
    const all = includeUnpriced ? rows : rows.filter(r => r.value_usd != null);
    const total = all.length;
    const priced = rows.filter(r => r.value_usd != null).length;
    const unpriced = rows.length - priced;
    const known = rows.reduce((s, r) => s + (r.value_usd || 0), 0);
    const page = all.slice(cursor, cursor + limit);
    const nextCursor = cursor + limit < total ? String(cursor + limit) : null;
    const coveragePct = rows.length ? round(priced / rows.length * 100) : null;

    return envelope({
      __rid: rid,
      wallet: {
        address: addr,
        // legacy, deprecated -- identical value, clearer name below
        net_worth_usd: round(known),
        erc20_positions: rows.length,
        priced_positions: priced,
        // ---- explicit valuation semantics ----
        known_value_usd: round(known),
        valuation_scope: "ERC20_ONLY",
        valuation_scope_note:
          "Covers ERC-20 balances only. Native gas token, NFTs, staked, bridged, " +
          "vested and LP-position value are NOT included.",
        native_asset_included: false,
        total_positions: rows.length,
        unpriced_positions: unpriced,
        valuation_coverage_positions_pct: coveragePct,
        price_as_of: priceMeta ? priceMeta.as_of : null,
        price_source: priceMeta ? priceMeta.source : null,
        price_source_detail: priceMeta ? priceMeta.source_detail : null,
        valuation_complete: unpriced === 0,
        valuation_warning: unpriced > 0
          ? `Incomplete valuation: ${unpriced} of ${rows.length} positions have no known ` +
            `chain-4663 price and contribute $0. known_value_usd is a FLOOR, not a total.`
          : null,
      },
      pagination: {
        limit, returned: page.length, total,
        offset: cursor, has_more: cursor + limit < total,
        next_cursor: nextCursor,
        next_url: nextCursor
          ? `/v1/wallet/${addr}?limit=${limit}&cursor=${nextCursor}` +
            (includeUnpriced ? "" : "&include_unpriced=false")
          : null,
        include_unpriced: includeUnpriced,
      },
      positions: page,
      source_detail: sourceDetail,
      note: "Valuation covers ERC-20 positions with a known chain-4663 price. " +
            "Unpriced tokens are excluded from value totals but counted in total_positions.",
      deprecations: [
        { field: "wallet.net_worth_usd", replacement: "wallet.known_value_usd",
          reason: "'net worth' implies everything the wallet owns; this is priced ERC-20 only." },
        { field: "wallet.erc20_positions", replacement: "wallet.total_positions",
          reason: "Clearer pairing with priced_positions / unpriced_positions." },
      ],
      ...extra,
    });
  };

  if (env && env.ALCHEMY_RPC) {
    try {
      const [res, prices] = await Promise.all([
        alchemy(env, "alchemy_getTokenBalances", [addr, "erc20"]),
        priceMap(ctx),
      ]);
      const rows = ((res && res.tokenBalances) || [])
        .filter(b => b.tokenBalance && !/^0x0+$/.test(b.tokenBalance))
        .map(b => {
          const meta = prices.get((b.contractAddress || "").toLowerCase()) || {};
          const dec = meta.decimals != null ? meta.decimals : 18;
          const amount = parseInt(b.tokenBalance, 16) / 10 ** dec;
          const price = meta.price != null ? meta.price : null;
          return {
            token: b.contractAddress, symbol: meta.symbol || null,
            amount: round(amount), price_usd: price,
            value_usd: price != null ? round(amount * price) : null,
            balance_raw: BigInt(b.tokenBalance).toString(),
            decimals: dec,
            priced: price != null,
            price_source: price != null ? prices.__meta.source : null,
          };
        }).sort((a, b) => (b.value_usd ?? -1) - (a.value_usd ?? -1));
      return build(rows, prices.__meta, "balances: rpc provider; prices: blockscout token registry (cached)");
    } catch (e) {
      // Degrade gracefully: any upstream problem with the RPC provider falls back
      // to the explorer rather than failing the request. Anything else is a real
      // bug and should surface.
      if (!RECOVERABLE.has(e && e.code)) throw e;
    }
  }

  const bal = await up(`/addresses/${addr}/token-balances`, ctx);
  const prices = { as_of: iso(), source: "blockscout_token_registry",
                   source_detail: "inline exchange_rate on the balance record" };
  const rows = (Array.isArray(bal) ? bal : []).filter(b => b.token?.type === "ERC-20").map(b => {
    const dec = b.token.decimals != null ? +b.token.decimals : 18;
    const amount = +b.value / 10 ** dec;
    const price = b.token.exchange_rate != null ? +b.token.exchange_rate : null;
    return {
      token: b.token.address_hash, symbol: b.token.symbol || null,
      amount: round(amount), price_usd: price,
      value_usd: price != null ? round(amount * price) : null,
      balance_raw: String(b.value), decimals: dec,
      priced: price != null, price_source: price != null ? "blockscout_token_registry" : null,
    };
  }).sort((a, b) => (b.value_usd ?? -1) - (a.value_usd ?? -1));
  const nfts = (Array.isArray(bal) ? bal : []).filter(b => b.token?.type !== "ERC-20").length;
  return build(rows, prices, "balances + prices: blockscout", { nft_positions_detected: nfts });
}

const TAPE_PAGES = 8;
const TAPE_WINDOW_SEC = 300;

async function whaleTape(minUsd, ctx, env, opts = {}, rid = "-") {
  const limit = opts.limit != null ? opts.limit : 50;
  const cursor = opts.cursor || 0;

  if (env && env.ALCHEMY_RPC) {
    try {
      const prices = await priceMap(ctx);
      const zero = /^0x0{40}$/;
      const raw = [];
      let pageKey = null, newest = null, oldest = null, pagesRead = 0, exhausted = false;

      for (let page = 0; page < TAPE_PAGES; page++) {
        const params = {
          fromBlock: "0x0", toBlock: "latest", category: ["erc20"],
          order: "desc", maxCount: "0x3e8", withMetadata: true, excludeZeroValue: true,
        };
        if (pageKey) params.pageKey = pageKey;
        const res = await alchemy(env, "alchemy_getAssetTransfers", [params]);
        const batch = (res && res.transfers) || [];
        pagesRead++;
        if (!batch.length) { exhausted = true; break; }
        raw.push(...batch);
        for (const x of batch) {
          const ts = x.metadata && x.metadata.blockTimestamp ? Date.parse(x.metadata.blockTimestamp) : null;
          if (ts == null || !isFinite(ts)) continue;
          if (newest == null || ts > newest) newest = ts;
          if (oldest == null || ts < oldest) oldest = ts;
        }
        pageKey = (res && res.pageKey) || null;
        if (!pageKey) { exhausted = true; break; }
        if (newest != null && oldest != null && (newest - oldest) / 1000 >= TAPE_WINDOW_SEC) break;
      }

      const byTx = new Map();
      for (const x of raw) {
        const ca = ((x.rawContract && x.rawContract.address) || "").toLowerCase();
        const meta = prices.get(ca) || {};
        const amount = x.value != null ? +x.value : null;
        const price = meta.price != null ? meta.price : null;
        const usd = (price != null && amount != null) ? amount * price : null;
        const from = x.from || "", to = x.to || "";
        // Only claim a kind the evidence supports. Everything else is UNKNOWN,
        // not a guess: we cannot see routers or bridges from a transfer log alone.
        let kind = "TRANSFER", kindConfidence = 0.6, kindEvidence = ["ERC-20 Transfer event"];
        if (zero.test(from)) { kind = "MINT"; kindConfidence = 0.95; kindEvidence = ["from = zero address"]; }
        else if (zero.test(to)) { kind = "BURN"; kindConfidence = 0.95; kindEvidence = ["to = zero address"]; }
        if (amount == null) { kind = "UNKNOWN"; kindConfidence = 0; kindEvidence = ["no decoded value"]; }

        const row = {
          value_usd: round(usd), amount: round(amount),
          token: { address: x.rawContract && x.rawContract.address, symbol: meta.symbol || x.asset || null },
          kind, kind_confidence: kindConfidence, kind_evidence: kindEvidence,
          priced: usd != null,
          from, to, timestamp: (x.metadata && x.metadata.blockTimestamp) || null,
          tx: x.hash, legs: 1,
        };
        const prev = byTx.get(x.hash);
        if (!prev) byTx.set(x.hash, row);
        else {
          prev.legs++;
          if ((row.value_usd || 0) > (prev.value_usd || 0)) { row.legs = prev.legs; byTx.set(x.hash, row); }
        }
      }

      const matched = [];
      for (const row of byTx.values()) {
        if (minUsd > 0 && !(row.value_usd >= minUsd)) continue;
        matched.push(row);
      }
      matched.sort((a, b) => (b.value_usd ?? 0) - (a.value_usd ?? 0));
      const page = matched.slice(cursor, cursor + limit);
      const nextCursor = cursor + limit < matched.length ? String(cursor + limit) : null;
      const windowSec = (newest != null && oldest != null) ? Math.round((newest - oldest) / 1000) : null;
      const hitScanLimit = pagesRead >= TAPE_PAGES && !exhausted;

      return envelope({
        __rid: rid,
        filter: { min_value_usd: minUsd },
        window: {
          seconds_covered: windowSec,
          window_seconds: windowSec,
          window_start: oldest != null ? iso(oldest) : null,
          window_end: newest != null ? iso(newest) : null,
          oldest_transfer_at: oldest != null ? iso(oldest) : null,
          newest_transfer_at: newest != null ? iso(newest) : null,
          transfers_scanned: raw.length,
          transactions_scanned: byTx.size,
          transactions_seen: byTx.size,
          matched: matched.length,
          scan_complete: !hitScanLimit,
          scan_limit_transfers: TAPE_PAGES * 1000,
          scan_limit_reached: hitScanLimit,
          incomplete_reason: hitScanLimit
            ? `Stopped at the ${TAPE_PAGES * 1000}-transfer scan limit before exhausting the ` +
              `${TAPE_WINDOW_SEC}s target window. Older activity in the target window was not examined.`
            : null,
          target_window_seconds: TAPE_WINDOW_SEC,
        },
        pagination: {
          limit, returned: page.length, total: matched.length,
          offset: cursor, has_more: cursor + limit < matched.length,
          next_cursor: nextCursor,
          next_url: nextCursor ? `/v1/tape?min_usd=${minUsd}&limit=${limit}&cursor=${nextCursor}` : null,
        },
        pricing: {
          as_of: prices.__meta.as_of, source: prices.__meta.source,
          source_detail: prices.__meta.source_detail,
          tokens_with_price: prices.__meta.tokens_with_price,
          tokens_in_registry: prices.__meta.tokens_in_registry,
          registry_complete: prices.__meta.registry_complete,
          note: "Transfers of tokens without a registry price have value_usd=null and are " +
                "excluded by any min_usd filter above 0.",
        },
        transfers: page,
        collapsing: {
          strategy: "ONE_ROW_PER_TRANSACTION_LARGEST_LEG",
          explanation:
            "A routed swap emits one Transfer per hop, so the raw feed shows the same trade " +
            "many times. Rows are grouped by transaction hash; the largest-USD leg is kept and " +
            "`legs` records how many transfers that transaction contained.",
          deduplication: "Grouped by transaction hash. Distinct transactions are never merged.",
        },
        kind_semantics: {
          MINT: "from address is the zero address",
          BURN: "to address is the zero address",
          TRANSFER: "an ERC-20 Transfer between two non-zero addresses",
          UNKNOWN: "value could not be decoded",
          not_detected: ["SWAP", "ROUTING", "BRIDGE"],
          not_detected_reason:
            "Swap, routing and bridge activity cannot be reliably identified from transfer " +
            "logs alone without decoding the calling contract. Rather than guess, such " +
            "transfers are reported as TRANSFER with the legs count as the routing hint.",
        },
        source_detail: "transfers: rpc provider; prices: blockscout token registry (cached)",
        note: "Largest chain-wide ERC-20 movements in the covered window, valued in USD where a " +
              "chain-4663 price is known. Multi-hop routes are collapsed to one row per transaction.",
        data_as_of: newest != null ? iso(newest) : iso(),
      });
    } catch (e) {
      if (!RECOVERABLE.has(e && e.code)) throw e;
    }
  }

  const d = await up(`/token-transfers?type=ERC-20`, ctx);
  const seen = new Set(); const zero = /^0x0{40}$/; const out = [];
  for (const x of (d.items || [])) {
    const k = x.transaction_hash + ":" + x.log_index;
    if (seen.has(k)) continue;
    seen.add(k);
    const dec = +(x.total?.decimals ?? x.token?.decimals ?? 18);
    const amount = x.total?.value != null ? +x.total.value / 10 ** dec : null;
    const price = x.token?.exchange_rate != null ? +x.token.exchange_rate : null;
    const usd = (price != null && amount != null) ? amount * price : null;
    if (minUsd > 0 && !(usd >= minUsd)) continue;
    out.push({
      value_usd: round(usd), amount: round(amount),
      token: { address: x.token?.address_hash, symbol: x.token?.symbol },
      kind: zero.test(x.from?.hash || "") ? "MINT" : zero.test(x.to?.hash || "") ? "BURN" : "TRANSFER",
      kind_confidence: 0.6, priced: usd != null,
      from: x.from?.hash, to: x.to?.hash, timestamp: x.timestamp, tx: x.transaction_hash, legs: 1,
    });
  }
  out.sort((a, b) => (b.value_usd ?? 0) - (a.value_usd ?? 0));
  const page = out.slice(cursor, cursor + limit);
  return envelope({
    __rid: rid,
    filter: { min_value_usd: minUsd },
    // `matched` must be present even here. Omitting it let a consumer default
    // it to 0 and report "no whale moves" for a tape that actually had them.
    window: { scan_complete: false, transfers_scanned: (d.items || []).length,
      matched: out.length,
      incomplete_reason: "Fallback path: a single upstream transfer page only. " +
        "window_seconds is null because this path cannot measure the time span covered; " +
        "an empty result here means 'not measured', not 'no activity'.",
      window_seconds: null, window_start: null, window_end: null,
      window_measured: false },
    pagination: { limit, returned: page.length, total: out.length, offset: cursor,
      has_more: cursor + limit < out.length,
      next_cursor: cursor + limit < out.length ? String(cursor + limit) : null },
    transfers: page,
    source_detail: "transfers + prices: blockscout (fallback path)",
    note: "Fallback tape. Window and collapsing metadata are limited on this path.",
  });
}

async function chainOverview(ctx, rid) {
  const d = await up(`/tokens?type=ERC-20`, ctx);
  const items = d.items || [];
  const toks = items.map(t => {
    const c = categorize(t);
    return {
      address: t.address_hash, symbol: t.symbol, name: t.name,
      category: c.category, category_confidence: c.confidence, category_method: c.method,
      launchpad_hint: launchpadAttribution(t).launchpad,
      price_usd: t.exchange_rate != null ? +t.exchange_rate : null,
      market_cap_usd: t.circulating_market_cap != null ? +t.circulating_market_cap : 0,
      volume_24h_usd: t.volume_24h != null ? +t.volume_24h : 0,
      holder_count: t.holders_count != null ? +t.holders_count : null,
    };
  });
  const by = c => toks.filter(t => t.category === c);
  const priced = toks.filter(t => t.price_usd != null).length;
  const turnover = toks.filter(t => t.market_cap_usd > 20000 && t.volume_24h_usd > 0)
    .map(t => ({ symbol: t.symbol, address: t.address,
      market_cap_usd: round(t.market_cap_usd), volume_24h_usd: round(t.volume_24h_usd),
      turnover_ratio: round(t.volume_24h_usd / t.market_cap_usd) }))
    .sort((a, b) => b.turnover_ratio - a.turnover_ratio).slice(0, 10);

  return envelope({
    __rid: rid,
    composition: {
      tokens_indexed: toks.length,
      tokenized_stocks: by("tokenized_stock").length,
      stablecoins: by("stablecoin").length,
      crypto: by("crypto").length,
      meme: by("meme").length,
      stablecoin_float_usd: round(by("stablecoin").reduce((s, t) => s + t.market_cap_usd, 0)),
    },
    coverage: {
      scope: "REGISTRY_PAGE_NOT_WHOLE_CHAIN",
      scope_note:
        "tokens_indexed counts the tokens on ONE page of Blockscout's ERC-20 registry, " +
        "ordered by the explorer's own ranking. It is NOT the number of tokens on chain " +
        "4663, which is far larger. Treat this as 'the most prominent tokens the explorer " +
        "surfaces', not a census.",
      tokens_examined: toks.length,
      registry_has_more_pages: !!d.next_page_params,
      total_tokens_on_chain: null,
      total_tokens_on_chain_note: "Not exposed by the upstream explorer; we do not estimate it.",
      tokens_with_price: priced,
      price_coverage_pct: toks.length ? round(priced / toks.length * 100) : null,
      price_as_of: iso(),
      price_source: "blockscout_token_registry",
    },
    methodology: {
      category_version: CATEGORY_VERSION,
      category_rules: {
        tokenized_stock: "token name contains the Robinhood Token marker",
        stablecoin: "symbol is on a fixed allowlist (USDG, USDE, USDC, USDT, DAI, USDS, PYUSD, RLUSD, FDUSD, GHO)",
        crypto: "symbol is on a fixed majors allowlist (WETH, WBTC, ETH, ARB, LINK)",
        meme: "CATCH-ALL. Anything not matching the above. Low confidence by construction -- " +
              "it is not a positive identification and will include non-meme assets.",
      },
      stablecoin_float_definition:
        "Sum of circulating_market_cap, as reported by Blockscout, for tokens whose symbol is " +
        "on the stablecoin allowlist AND that appear on the examined registry page. Stablecoins " +
        "outside that page are not counted. This is not a chain-wide stablecoin total.",
      turnover_definition:
        "volume_24h_usd / market_cap_usd, for tokens with market cap > $20,000 and non-zero volume.",
      methodology_url: METHODOLOGY_URL + "#categories",
    },
    turnover_leaders: turnover,
    top_by_market_cap: toks.slice(0, 15).map(t => ({
      symbol: t.symbol, address: t.address, category: t.category,
      category_confidence: t.category_confidence,
      price_usd: t.price_usd, market_cap_usd: round(t.market_cap_usd), holder_count: t.holder_count,
    })),
    note: "Volume figures are Blockscout-reported 24h values and may include router activity.",
  });
}

async function launchpadTrace(addr, ctx, rid) {
  const a = await up(`/addresses/${addr}`, ctx);
  if (!a || !a.hash) throw apiErr("NOT_FOUND", "No such address on chain 4663.", 404, { address: addr });
  const creator = a.creator_address_hash || null;
  const impl = (a.implementations || [])[0] || null;
  const det = classifyHolderDetailed(a);

  const fingerprints = [];
  if (impl && impl.name) fingerprints.push({ type: "IMPLEMENTATION_NAME", value: impl.name });
  if (a.proxy_type) fingerprints.push({ type: "PROXY_TYPE", value: a.proxy_type });
  if (a.name) fingerprints.push({ type: "CONTRACT_NAME", value: a.name });

  const known = /agenttoken/i.test((impl && impl.name) || "") || /virtuals/i.test(a.name || "");
  const status = known ? "INFERRED" : (creator ? "INSUFFICIENT_EVIDENCE" : "UNKNOWN");

  return envelope({
    __rid: rid,
    contract: {
      address: a.hash, name: a.name || null, verified: !!a.is_verified,
      proxy_type: a.proxy_type || null,
      implementation: impl ? { address: impl.address_hash, name: impl.name || null } : null,
    },
    deployment: {
      creator_address: creator,
      creation_tx: a.creation_transaction_hash || null,
      classification: det.classification,
      classification_detail: det,
    },
    attribution: {
      launchpad: known ? "VIRTUALS" : null,
      attribution_status: status,
      confidence: known ? 0.75 : 0,
      evidence: known
        ? ["implementation/name fingerprint matches a known launchpad token class"]
        : ["no launchpad fingerprint matched",
           creator ? "a deployer exists but is not linked to any known launchpad" : "no deployer recorded"],
      fingerprints_matched: fingerprints,
      deployer_relationship: creator
        ? { deployer: creator, relationship: "CONTRACT_CREATOR", verified: true }
        : null,
      methodology_version: ATTRIBUTION_VERSION,
      methodology_url: METHODOLOGY_URL + "#attribution",
    },
    note: "Launchpad attribution is INFERRED from deployer, contract class and implementation " +
          "fingerprints. INFERRED is not confirmation. UNKNOWN means we could not attribute it.",
  });
}

/* ================== docs ================== */

const ROUTES = {
  "/v1/health": "liveness + dependency health",
  "/v1/chain/overview": "chain composition, stablecoin float, turnover leaders",
  "/v1/token/{address}": "full dossier: holder classification, concentration, market-structure risk, assessment",
  "/v1/wallet/{address}": "ERC-20 portfolio valuation (paginated)",
  "/v1/tape?min_usd=N": "chain-wide transfers valued in USD (paginated)",
  "/v1/launchpad/{address}": "deployer + contract-class trace with attribution confidence",
  "/openapi.json": "OpenAPI 3.1 specification",
  "/docs": "human-readable documentation",
  "/methodology": "risk, classification and category methodology",
};

const ADDR_PARAM = {
  name: "address", in: "path", required: true,
  description: "Contract or wallet address, 0x + 40 hex characters. Case-insensitive.",
  schema: { type: "string", pattern: "^0x[0-9a-fA-F]{40}$" },
};
const ERR_SCHEMA = {
  type: "object",
  properties: {
    error: { type: "string", description: "Human-readable message." },
    code: { type: "string", description: "Stable machine-readable code.",
            enum: Object.keys(ERROR_CODES) },
    status: { type: "integer" },
    details: { type: ["object", "null"] },
    request_id: { type: "string" },
    api_version: { type: "string" },
    docs: { type: "string" },
    generated_at: { type: "string", format: "date-time" },
    disclaimer: { type: "string" },
  },
  required: ["error", "code", "status", "request_id"],
};
const errResp = (desc) => ({
  description: desc,
  content: { "application/json": { schema: ERR_SCHEMA, example: {
    error: "That address is not a readable ERC-20 token on chain 4663.",
    code: "NOT_FOUND", status: 404, details: { address: "0x0000000000000000000000000000000000000000" },
    request_id: "req_9f2c1a4b7e", api_version: API_VERSION, docs: DOCS_URL,
    generated_at: "2026-07-22T12:00:00.000Z", disclaimer: DISCLAIMER,
  } } },
});

export function openApiSpec() {
  const stdErrors = {
    400: errResp("Invalid address or parameter."),
    404: errResp("Address, token or endpoint not found."),
    405: errResp("Method not allowed. Only GET and OPTIONS are supported."),
    502: errResp("Upstream data provider returned an error."),
    503: errResp("Upstream data provider unavailable or rate limiting."),
    504: errResp("Upstream data provider timed out."),
  };
  const ok = (desc) => ({ description: desc,
    headers: {
      ETag: { description: "Strong-ish validator. Send back as If-None-Match for a 304.",
              schema: { type: "string" } },
      "X-Request-Id": { description: "Echoed in errors for support.", schema: { type: "string" } },
      "X-Cache": { description: "hit | miss | stale | revalidating", schema: { type: "string" } },
      "RateLimit-Policy": { description: "Rate limit policy descriptor.", schema: { type: "string" } },
    },
    content: { "application/json": { schema: { type: "object" } } } });

  return {
    openapi: "3.1.0",
    info: {
      title: "ORACLE-4663 Analytics API",
      version: API_VERSION,
      summary: "Market-structure analytics for Robinhood Chain (id 4663).",
      description:
        "Machine-readable on-chain intelligence for Robinhood Chain.\n\n" +
        "**This is not a security audit.** " + SECURITY_NOTE + "\n\n" +
        "All endpoints are public, unauthenticated, GET-only, and CORS-open.\n\n" +
        "### Versioning\n" +
        "All changes in " + API_VERSION + " are additive. Every v1.0 field still exists with " +
        "unchanged meaning. Ambiguous legacy fields are listed in each response's " +
        "`deprecations` array with their replacements.\n\n" +
        "### Rate limits\n" +
        "No per-client quota is enforced. Responses are heavily edge-cached; upstream " +
        "providers may rate limit us, in which case you receive 503 " +
        "`UPSTREAM_RATE_LIMITED` rather than a stale or fabricated answer.\n\n" +
        "### Data freshness\n" +
        "Upstream reads are cached for up to " + UP_TTL + "s with stale-while-revalidate up " +
        "to " + UP_STALE + "s. Every response carries `meta.data_as_of` and `meta.cache_status`.",
      contact: { name: "ORACLE-4663", url: "https://oracle4663.com" },
      license: { name: "Public data, no warranty", identifier: "MIT" },
    },
    servers: [
      { url: "https://api.oracle4663.com", description: "Production" },
    ],
    tags: [
      { name: "meta", description: "Service metadata and documentation." },
      { name: "chain", description: "Chain-wide analytics." },
      { name: "token", description: "Per-token forensics." },
      { name: "wallet", description: "Per-wallet valuation." },
    ],
    paths: {
      "/v1/health": { get: { tags: ["meta"], operationId: "getHealth",
        summary: "Liveness and dependency health",
        description: "Reports whether the service is up and whether each upstream dependency " +
                     "class is configured and reachable. Does not disclose provider identity or plan.",
        responses: { 200: ok("Service health.") } } },

      "/v1/chain/overview": { get: { tags: ["chain"], operationId: "getChainOverview",
        summary: "Chain composition and turnover leaders",
        description: "Composition of the examined token registry page, stablecoin float, and " +
                     "turnover leaders. See `coverage.scope` -- this is not a chain-wide census.",
        responses: { 200: ok("Chain overview."), ...stdErrors } } },

      "/v1/token/{address}": { get: { tags: ["token"], operationId: "getTokenDossier",
        summary: "Full token dossier",
        description: "Holder classification with per-address confidence and evidence, auditable " +
                     "supply and concentration with stated denominators, and an explainable " +
                     "market-structure risk score. Not a security audit.",
        parameters: [ADDR_PARAM],
        responses: { 200: ok("Token dossier."), ...stdErrors } } },

      "/v1/wallet/{address}": { get: { tags: ["wallet"], operationId: "getWallet",
        summary: "ERC-20 portfolio valuation",
        description: "Paginated ERC-20 positions. `known_value_usd` counts only positions with a " +
                     "known price and is a FLOOR, not a net worth. Native asset, NFTs and LP " +
                     "positions are excluded.",
        parameters: [ADDR_PARAM,
          { name: "limit", in: "query", description: "Positions per page.",
            schema: { type: "integer", default: 50, minimum: 1, maximum: 500 } },
          { name: "cursor", in: "query", description: "Opaque offset cursor from `pagination.next_cursor`.",
            schema: { type: "string", default: "0" } },
          { name: "include_unpriced", in: "query",
            description: "Include positions with no known price. Default true.",
            schema: { type: "boolean", default: true } }],
        responses: { 200: ok("Wallet positions."), ...stdErrors } } },

      "/v1/tape": { get: { tags: ["chain"], operationId: "getTape",
        summary: "USD-valued whale tape",
        description: "Chain-wide ERC-20 movements in the covered window. Multi-hop routes are " +
                     "collapsed to one row per transaction. Check `window.scan_complete` before " +
                     "treating an empty result as a quiet chain.",
        parameters: [
          { name: "min_usd", in: "query", description: "Minimum USD value. Unpriced transfers are excluded when > 0.",
            schema: { type: "number", default: 0, minimum: 0 } },
          { name: "limit", in: "query", description: "Transfers per page.",
            schema: { type: "integer", default: 50, minimum: 1, maximum: 200 } },
          { name: "cursor", in: "query",
            description: "Opaque offset cursor from `pagination.next_cursor`.",
            schema: { type: "string", default: "0" } }],
        responses: { 200: ok("Whale tape."), ...stdErrors } } },

      "/v1/launchpad/{address}": { get: { tags: ["token"], operationId: "getLaunchpadTrace",
        summary: "Deployer and contract-class trace",
        description: "Deployer, contract class and launchpad attribution with an explicit " +
                     "`attribution_status` of INFERRED, INSUFFICIENT_EVIDENCE or UNKNOWN.",
        parameters: [ADDR_PARAM],
        responses: { 200: ok("Launchpad trace."), ...stdErrors } } },

      "/openapi.json": { get: { tags: ["meta"], operationId: "getOpenApi",
        summary: "This specification", responses: { 200: ok("OpenAPI document.") } } },
      "/docs": { get: { tags: ["meta"], operationId: "getDocs",
        summary: "Human-readable documentation",
        responses: { 200: { description: "HTML documentation.",
          content: { "text/html": { schema: { type: "string" } } } } } } },
      "/methodology": { get: { tags: ["meta"], operationId: "getMethodology",
        summary: "Risk and classification methodology",
        responses: { 200: { description: "HTML methodology.",
          content: { "text/html": { schema: { type: "string" } } } } } } },
    },
    components: { schemas: { Error: ERR_SCHEMA } },
    externalDocs: { description: "Methodology", url: METHODOLOGY_URL },
  };
}

const DOC_CSS = `body{background:#05080a;color:#dfe9f0;font:14px/1.65 ui-monospace,SFMono-Regular,Menlo,monospace;
max-width:900px;margin:0 auto;padding:32px 20px 80px}h1{color:#00e58a;font-size:26px;margin:0 0 4px}
h2{color:#4dd8ff;font-size:17px;margin:34px 0 10px;border-bottom:1px solid #16222c;padding-bottom:6px}
h3{color:#dfe9f0;font-size:14px;margin:20px 0 6px}code{background:#0e1620;padding:1px 5px;border-radius:3px;color:#9ee7ff}
pre{background:#0b1219;border:1px solid #16222c;border-radius:6px;padding:12px;overflow-x:auto}
table{border-collapse:collapse;width:100%;margin:10px 0}td,th{border:1px solid #16222c;padding:6px 9px;text-align:left;vertical-align:top}
th{color:#7f9bb0;font-weight:600}a{color:#4dd8ff}.warn{background:#1d1206;border:1px solid #5a3a08;padding:10px 12px;border-radius:6px;color:#ffc861}
.dep{color:#ff8fa0}.muted{color:#7f9bb0}`;

function docsHtml() {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ORACLE-4663 Analytics API - Documentation</title><style>${DOC_CSS}</style></head><body>
<h1>ORACLE-4663 Analytics API</h1>
<p class="muted">v${API_VERSION} &middot; Robinhood Chain (id 4663) &middot;
<a href="/openapi.json">OpenAPI 3.1</a> &middot; <a href="/methodology">Methodology</a></p>

<div class="warn"><b>This is not a security audit.</b> ${SECURITY_NOTE}</div>

<h2>Basics</h2>
<table>
<tr><th>Base URL</th><td><code>https://api.oracle4663.com</code></td></tr>
<tr><th>Auth</th><td>None. Public.</td></tr>
<tr><th>Methods</th><td><code>GET</code>, <code>OPTIONS</code>. Anything else returns <code>405 METHOD_NOT_ALLOWED</code>.</td></tr>
<tr><th>CORS</th><td>Open (<code>*</code>). <code>ETag</code>, <code>X-Request-Id</code>, <code>X-Cache</code> are exposed.</td></tr>
<tr><th>Addresses</th><td><code>0x</code> + 40 hex. Case-insensitive; normalised to lowercase.</td></tr>
<tr><th>Timestamps</th><td>ISO-8601 UTC everywhere, including health.</td></tr>
</table>

<h2 id="rate-limits">Rate limits</h2>
<p>No per-client quota is enforced. Responses are edge-cached, so repeated calls are cheap.
Upstream providers may throttle us; you then get <code>503 UPSTREAM_RATE_LIMITED</code> rather
than a fabricated answer. The <code>RateLimit-Policy</code> header states this.</p>

<h2>Caching and freshness</h2>
<p>Upstream reads cache for up to ${UP_TTL}s with stale-while-revalidate up to ${UP_STALE}s.
Every response carries <code>meta.data_as_of</code> and <code>meta.cache_status</code>
(<code>hit</code>, <code>miss</code>, <code>stale</code>, <code>revalidating</code>).
Send <code>If-None-Match</code> with a previous <code>ETag</code> to get <code>304</code>.
Add any unused query parameter to bypass the edge cache while testing.</p>

<h2>Endpoints</h2>
${Object.entries(ROUTES).map(([k, v]) => `<h3><code>${k}</code></h3><p class="muted">${v}</p>`).join("")}

<h2>Pagination</h2>
<p><code>/v1/wallet/{address}</code> and <code>/v1/tape</code> paginate. Every paginated response
carries a <code>pagination</code> object:</p>
<pre>{
  "limit": 50, "returned": 50, "total": 98,
  "offset": 0, "has_more": true,
  "next_cursor": "50",
  "next_url": "/v1/wallet/0x...?limit=50&amp;cursor=50"
}</pre>
<p>Wallet accepts <code>limit</code> (1-500, default 50), <code>cursor</code>, and
<code>include_unpriced</code>. Tape accepts <code>limit</code> (1-200, default 50),
<code>cursor</code>, and <code>min_usd</code>.</p>

<h2>Valuation semantics</h2>
<p><code>known_value_usd</code> is the sum of positions with a known chain-4663 price. It is a
<b>floor</b>. Check <code>valuation_coverage_positions_pct</code> and
<code>valuation_warning</code>. <code>valuation_scope</code> is <code>ERC20_ONLY</code>:
native gas token, NFTs, staked, bridged, vested and LP positions are excluded.</p>

<h2>Risk</h2>
<p>Score is 0-100, <code>higher_is_worse: true</code>, <code>max_score: 100</code>.
Levels: <code>LOW</code> 0-24, <code>MODERATE</code> 25-49, <code>HIGH</code> 50-74,
<code>CRITICAL</code> 75-100. Every factor carries <code>points</code>,
<code>max_points</code>, a plain-English <code>reason</code>, <code>evidence</code> and
<code>confidence</code>. See <a href="/methodology">methodology</a>.</p>

<h2>Errors</h2>
<pre>{
  "error": "That address is not a readable ERC-20 token on chain 4663.",
  "code": "NOT_FOUND",
  "status": 404,
  "details": { "address": "0x..." },
  "request_id": "req_9f2c1a4b7e",
  "api_version": "${API_VERSION}",
  "docs": "${DOCS_URL}"
}</pre>
<table><tr><th>Code</th><th>Status</th></tr>
${Object.entries(ERROR_CODES).map(([c, s]) => `<tr><td><code>${c}</code></td><td>${s}</td></tr>`).join("")}
</table>

<h2>Deprecated fields</h2>
<p>Still returned, still correct, but superseded. Each response repeats these in a
<code>deprecations</code> array.</p>
<table><tr><th>Field</th><th>Use instead</th><th>Why</th></tr>
<tr><td class="dep">wallet.net_worth_usd</td><td>wallet.known_value_usd</td><td>"Net worth" implies everything owned; this is priced ERC-20 only.</td></tr>
<tr><td class="dep">wallet.erc20_positions</td><td>wallet.total_positions</td><td>Pairs clearly with priced/unpriced counts.</td></tr>
<tr><td class="dep">activity.transfers_24h</td><td>activity.transfers_24h_detail</td><td>The string "50+" is not machine-parseable.</td></tr>
<tr><td class="dep">activity.unique_wallets_recent</td><td>activity.unique_wallets_observed</td><td>"recent" was undefined; see observation_window.</td></tr>
<tr><td class="dep">holder_analysis.flags.liquidity_lock_verified</td><td>holder_analysis.liquidity_lock_status</td><td><code>false</code> meant "not checked", which reads as "confirmed unlocked".</td></tr>
</table>

<h2>Data sources</h2>
<p>Chain data from the public Blockscout explorer for chain 4663. Balances and transfers from an
RPC provider. Prices from the Blockscout token registry's <code>exchange_rate</code>, which is
sparse on this chain -- expect unpriced positions.</p>

<p class="muted">${DISCLAIMER}</p>
</body></html>`;
}

function methodologyHtml() {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ORACLE-4663 - Methodology</title><style>${DOC_CSS}</style></head><body>
<h1>Methodology</h1>
<p class="muted">risk ${RISK_METHODOLOGY_VERSION} &middot; classifier ${CLASSIFIER_VERSION}
&middot; attribution ${ATTRIBUTION_VERSION} &middot; categories ${CATEGORY_VERSION}
&middot; <a href="/docs">back to docs</a></p>

<div class="warn"><b>Market structure, not security.</b> ${SECURITY_NOTE}</div>

<h2 id="risk">Risk scoring</h2>
<p>0-100, higher is worse. Points accumulate from independent factors, then a category cap and
clamp are applied.</p>
<table><tr><th>Factor</th><th>Max</th><th>What it measures</th></tr>
<tr><td>individual_wallet_concentration</td><td>30</td><td>Circulating supply held by classified EOAs, x0.45.</td></tr>
<tr><td>unknown_contract_concentration</td><td>15</td><td>Supply in contracts we could not classify, x0.30.</td></tr>
<tr><td>liquidity_structure</td><td>15</td><td>0 if a pool/curve was found; 8 if unknown contracts exist; else 15.</td></tr>
<tr><td>holder_count</td><td>15</td><td>&lt;50 holders 15, &lt;200 10, &lt;500 5, else 0.</td></tr>
<tr><td>recent_activity</td><td>15</td><td>Last transfer &gt;7d 15, &gt;1d 5, else 0.</td></tr>
<tr><td>deployment_signal</td><td>10</td><td>Named launchpad 2, unnamed factory 8, no attribution 5.</td></tr>
</table>
<p>Non-meme categories are capped at 35 because custodial concentration in tokenised stocks is
by design, not a red flag. Final score is clamped to 2-98 to avoid implying certainty.</p>
<table><tr><th>Level</th><th>Legacy band</th><th>Range</th></tr>
${RISK_BANDS.map(b => `<tr><td>${b.level}</td><td>${b.band}</td><td>${b.min}-${b.max}</td></tr>`).join("")}
</table>
<p><b>Confidence</b> is the mean factor confidence, scaled down by classification coverage and
again if examined holders cover under half of supply. It expresses how much we could see -- not
a probability of any outcome.</p>

<h2 id="supply">Supply and denominators</h2>
<p><code>circulating = total_supply - burn_address_balances</code>, where burn addresses are the
canonical sinks <code>0x00..00</code>, <code>0x00..dead</code> and <code>0xdead..00</code>
<i>that appear in the examined holder set</i>. Tokens burned to addresses outside that set are
not subtracted.</p>
<p>Every percentage states its denominator. Concentration percentages use
<code>CIRCULATING_SUPPLY</code>; <code>burned_pct</code> uses <code>TOTAL_SUPPLY</code>, because a
burn's share of circulating supply is meaningless by construction. Burn addresses therefore have
<code>pct_of_circulating: null</code>.</p>

<h2 id="coverage">Coverage</h2>
<p>Concentration is computed over the holders we examined -- one upstream page, typically 50.
<code>coverage.examined_supply_coverage_pct</code> tells you how much of total supply that
represents, and <code>classification_coverage_pct</code> how much of it we could classify.
Holders beyond the examined set are not represented.</p>

<h2 id="classification">Holder classification</h2>
<p>Each address gets a class, a confidence, the evidence used, the method, and whether it was
<code>verified</code> (the chain or explorer told us directly) or inferred from naming.</p>
<table><tr><th>Class</th><th>Meaning</th></tr>
<tr><td>EOA</td><td>Wallet. Includes EIP-7702 delegated accounts -- those are wallets that opted into smart-account code.</td></tr>
<tr><td>LIQUIDITY_POOL</td><td>AMM pair/pool. Includes Uniswap V4 PoolManager and Balancer Vault, which custody pool liquidity as singletons.</td></tr>
<tr><td>BONDING_CURVE</td><td>Launchpad curve. The venue everyone trades against, not a whale.</td></tr>
<tr><td>BURN_ADDRESS</td><td>Canonical burn sink.</td></tr>
<tr><td>LOCKER</td><td>Timelock, vesting or locker contract (by name).</td></tr>
<tr><td>BRIDGE</td><td>Bridge or gateway (by name).</td></tr>
<tr><td>PROTOCOL_CONTRACT</td><td>Router, factory, position manager, permit2, entrypoint, safe.</td></tr>
<tr><td>UNKNOWN_CONTRACT</td><td>A contract we could not place. Counted separately and penalised in risk.</td></tr>
</table>
<p>Ordering matters: pool-custody singletons are tested before router/factory patterns, otherwise
Uniswap V4 liquidity would be misfiled as infrastructure.</p>

<h2 id="attribution">Launchpad attribution</h2>
<p><code>attribution_status</code> is one of <code>INFERRED</code> (fingerprint matched),
<code>INSUFFICIENT_EVIDENCE</code> (a deployer exists but links to no known launchpad) or
<code>UNKNOWN</code>. Attribution is never reported as confirmed.</p>

<h2 id="categories">Token categories</h2>
<p><code>tokenized_stock</code> from the Robinhood Token name marker. <code>stablecoin</code> and
<code>crypto</code> from fixed symbol allowlists. <code>meme</code> is the <b>catch-all</b> with
confidence 0.3 -- it is not a positive identification and will contain non-meme assets.</p>

<h2 id="tape">Tape</h2>
<p>Chain 4663 runs ~101ms blocks, so one page of transfers is about a second of chain time. The
tape pages back up to ${TAPE_PAGES * 1000} transfers aiming for a ${TAPE_WINDOW_SEC}s window, then
reports the window it actually achieved. Check <code>window.scan_complete</code>.</p>
<p>Routed swaps emit one transfer per hop, so rows are grouped by transaction hash, the largest-USD
leg is kept, and <code>legs</code> records the hop count. <code>MINT</code> and <code>BURN</code>
come from zero-address evidence. Swap, routing and bridge activity are <b>not</b> inferred from
transfer logs -- they are reported as <code>TRANSFER</code> rather than guessed.</p>

<p class="muted">${DISCLAIMER}</p>
</body></html>`;
}

const html = (body, ttl) => new Response(body, {
  headers: {
    "content-type": "text/html; charset=utf-8",
    "access-control-allow-origin": "*",
    "cache-control": `public, max-age=300, s-maxage=${ttl}`,
    "x-api-version": API_VERSION,
  },
});

/* ================== router ================== */

export default {
  async fetch(request, env, ctx) {
    const rid = reqId();
    LAST_CACHE_STATUS = "miss";
    const url = new URL(request.url);
    const p = url.pathname.replace(/\/+$/, "") || "/";
    API_KEY = (env && env.BLOCKSCOUT_KEY) || null;

    if (request.method === "OPTIONS")
      return new Response(null, { status: 204, headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, OPTIONS",
        "access-control-allow-headers": "If-None-Match, Content-Type",
        "access-control-expose-headers": "ETag, X-Request-Id, X-Cache, X-Api-Version",
        "access-control-max-age": "86400" } });

    if (request.method !== "GET")
      return failResponse(apiErr("METHOD_NOT_ALLOWED",
        "Only GET and OPTIONS are supported.", 405, { method: request.method }), rid);

    try {
      if (p === "/" || p === "/v1")
        return json({
          service: "ORACLE-4663 Analytics API",
          version: "v1", api_version: API_VERSION,
          chain: { name: "Robinhood Chain", id: 4663 },
          endpoints: ROUTES,
          documentation: { docs: DOCS_URL, openapi: "https://api.oracle4663.com/openapi.json",
                           methodology: METHODOLOGY_URL },
          methodology_versions: {
            risk: RISK_METHODOLOGY_VERSION, classifier: CLASSIFIER_VERSION,
            attribution: ATTRIBUTION_VERSION, categories: CATEGORY_VERSION,
          },
          assessment_type: "MARKET_STRUCTURE",
          security_note: SECURITY_NOTE,
          terminal: "https://oracle4663.com",
          generated_at: iso(), request_id: rid,
          disclaimer: DISCLAIMER,
        }, 300, 200, rid, request);

      if (p === "/openapi.json") return json(openApiSpec(), CACHE.docs, 200, rid, request);
      if (p === "/docs") return html(docsHtml(), CACHE.docs);
      if (p === "/methodology") return html(methodologyHtml(), CACHE.docs);

      if (p === "/v1/health") {
        // Dependency health is reported generically: configured/reachable only.
        // No provider identity, plan tier or credential state is disclosed.
        const deps = {
          chain_index: { configured: true, status: "ok",
                         description: "Block explorer index for tokens, holders and transfers." },
          balances_and_transfers: {
            configured: !!(env && env.ALCHEMY_RPC),
            status: (env && env.ALCHEMY_RPC) ? "ok" : "degraded",
            description: "RPC provider for wallet balances and the transfer tape.",
            note: (env && env.ALCHEMY_RPC) ? null
              : "Not configured; wallet and tape fall back to the explorer with reduced coverage.",
          },
        };
        const degraded = Object.values(deps).some(d => d.status !== "ok");
        return json({
          ok: true,
          status: degraded ? "degraded" : "healthy",
          ts: Date.now(),                       // legacy epoch ms
          timestamp: iso(),                     // ISO-8601
          generated_at: iso(),
          api_version: API_VERSION,
          request_id: rid,
          dependencies: deps,
          deprecations: [{ field: "ts", replacement: "timestamp",
                           reason: "Epoch ms; ISO-8601 is used everywhere else." }],
        }, 0, 200, rid, request);
      }

      if (p === "/v1/chain/overview")
        return json(await chainOverview(ctx, rid), CACHE.overview, 200, rid, request);

      if (p === "/v1/tape") {
        const rawMin = url.searchParams.get("min_usd");
        if (rawMin != null && !/^\d*\.?\d*$/.test(rawMin))
          throw apiErr("INVALID_PARAMETER", "min_usd must be a non-negative number.", 400,
            { parameter: "min_usd", received: rawMin });
        const min = Math.max(0, +rawMin || 0);
        const limit = clampInt(url.searchParams.get("limit"), 50, 1, 200);
        const cursor = clampInt(url.searchParams.get("cursor"), 0, 0, 1e6);
        return json(await whaleTape(min, ctx, env, { limit, cursor }, rid), CACHE.tape, 200, rid, request);
      }

      let m;
      if ((m = p.match(/^\/v1\/token\/(.+)$/))) {
        const a = validAddr(m[1]);
        return json(await tokenDossier(a, ctx, rid), CACHE.token, 200, rid, request);
      }
      if ((m = p.match(/^\/v1\/wallet\/(.+)$/))) {
        const a = validAddr(m[1]);
        const limit = clampInt(url.searchParams.get("limit"), 50, 1, 500);
        const cursor = clampInt(url.searchParams.get("cursor"), 0, 0, 1e6);
        const iu = url.searchParams.get("include_unpriced");
        const include_unpriced = iu == null ? true : !/^(false|0|no)$/i.test(iu);
        return json(await walletXray(a, ctx, env, { limit, cursor, include_unpriced }, rid),
          CACHE.wallet, 200, rid, request);
      }
      if ((m = p.match(/^\/v1\/launchpad\/(.+)$/))) {
        const a = validAddr(m[1]);
        return json(await launchpadTrace(a, ctx, rid), CACHE.launchpad, 200, rid, request);
      }

      throw apiErr("UNKNOWN_ENDPOINT",
        "Unknown endpoint. See / for the route list or /docs for documentation.", 404,
        { path: p, docs: DOCS_URL });
    } catch (e) {
      if (e && e.code) return failResponse(e, rid);
      // Never leak an internal stack trace or upstream detail.
      return failResponse(apiErr("INTERNAL", "Unexpected error handling the request.", 500), rid);
    }
  },
};

export function validAddr(raw) {
  const a = decodeURIComponent(String(raw || "")).trim();
  if (!isAddr(a))
    throw apiErr("INVALID_ADDRESS",
      "Address must be 0x followed by 40 hexadecimal characters.", 400,
      { received: a.slice(0, 80), expected_pattern: "^0x[0-9a-fA-F]{40}$" });
  return normAddr(a);
}
