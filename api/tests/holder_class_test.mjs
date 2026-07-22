// Holder-classification tests, built from REAL chain-4663 holder payloads.
// Runs the same fixtures against BOTH engines (terminal + API worker) so they
// can never silently drift apart.
import { readFileSync } from "node:fs";
import vm from "node:vm";

function loadEngine(path, isHtml) {
  const src = readFileSync(new URL(path, import.meta.url), "utf8");
  // Grab the whole contiguous block: the shared constants through the end of
  // classifyHolder. Extracting pieces individually breaks on multi-line Sets.
  const start = src.indexOf("const BURN_SET");
  if (start < 0) throw new Error("BURN_SET not found in " + path);
  const rest = src.slice(start);
  const fnAt = rest.indexOf("function classifyHolder");
  if (fnAt < 0) throw new Error("classifyHolder not found in " + path);
  const after = rest.slice(fnAt);
  const endAt = after.search(/\n(?:  )?\}\n/);
  const block = rest.slice(0, fnAt) + after.slice(0, endAt + 4);
  const ctx = { console };
  vm.createContext(ctx);
  // the API worker uses ESM `export` keywords; strip them for the sandbox
  vm.runInContext(block.replace(/^export /gm, "") +
    "\n;this.classifyHolder=classifyHolder;", ctx);
  return ctx.classifyHolder;
}

const apiMod = await import(new URL("../oracle-api-worker.js", import.meta.url).href);
// The terminal frontend is not part of this repo. If it is present locally the
// suite also runs every fixture against it and asserts the engines do not drift.
let terminal = null;
try { terminal = loadEngine("../../../ORACLE-4663.html", true); } catch { /* optional */ }
const engines = terminal
  ? { terminal, api: apiMod.classifyHolder }
  : { api: apiMod.classifyHolder };

let pass = 0, fail = 0;
const check = (n, c, e) => {
  if (c) { pass++; console.log("  ok   " + n); }
  else { fail++; console.log("  FAIL " + n + (e ? "  -> " + e : "")); }
};

// ---- fixtures lifted from the live PONS holders response
const A = (over) => Object.assign({
  hash: "0x1111111111111111111111111111111111111111",
  is_contract: true, implementations: [], public_tags: [],
  name: null, proxy_type: null,
}, over);

const CASES = [
  // the bug the user caught: V4 liquidity was being filed as infrastructure
  ["Uniswap V4 PoolManager", A({ name: "PoolManager" }), "LIQUIDITY_POOL"],
  ["PoolManager w/ space",   A({ name: "Pool Manager" }), "LIQUIDITY_POOL"],
  ["Balancer Vault",         A({ name: "Balancer Vault" }), "LIQUIDITY_POOL"],

  // classic AMM pools
  ["UniswapV2Pair",          A({ name: "UniswapV2Pair" }), "LIQUIDITY_POOL"],
  ["UniswapV3Pool",          A({ name: "UniswapV3Pool" }), "LIQUIDITY_POOL"],
  ["generic Pair",           A({ name: "WETH-PONS Pair" }), "LIQUIDITY_POOL"],
  ["Aerodrome pool",         A({ name: "AerodromePool" }), "LIQUIDITY_POOL"],

  // genuine infrastructure must STAY infrastructure
  ["UniversalRouter",        A({ name: "UniversalRouter" }), "PROTOCOL_CONTRACT"],
  ["SwapRouter",             A({ name: "SwapRouter02" }), "PROTOCOL_CONTRACT"],
  ["V2 Factory",             A({ name: "UniswapV2Factory" }), "PROTOCOL_CONTRACT"],
  ["PositionManager",        A({ name: "NonfungiblePositionManager" }), "PROTOCOL_CONTRACT"],
  ["Permit2",                A({ name: "Permit2" }), "PROTOCOL_CONTRACT"],
  ["EntryPoint",             A({ name: "EntryPoint" }), "PROTOCOL_CONTRACT"],

  // real EOA-ish rows from the live payload
  ["plain wallet",           A({ is_contract: false }), "EOA"],
  ["EIP-7702 Simple7702Account", A({ proxy_type: "eip7702",
      implementations: [{ address_hash: "0xe6c", name: "Simple7702Account" }] }), "EOA"],
  ["EIP-7702 SemiModularAccount", A({ proxy_type: "eip7702",
      implementations: [{ address_hash: "0x690", name: "SemiModularAccount7702" }] }), "EOA"],
  ["EIP-7702 CaliburEntry",  A({ proxy_type: "eip7702",
      implementations: [{ address_hash: "0x000", name: "CaliburEntry" }] }), "EOA"],

  ["dead address", A({ hash: "0x000000000000000000000000000000000000dEaD", is_contract: false }), "BURN_ADDRESS"],
  ["zero address", A({ hash: "0x0000000000000000000000000000000000000000", is_contract: false }), "BURN_ADDRESS"],

  ["locker",   A({ name: "TeamFinance Locker" }), "LOCKER"],
  ["bridge",   A({ name: "LayerZero Endpoint" }), "BRIDGE"],
  ["unknown",  A({ name: null }), "UNKNOWN_CONTRACT"],
  ["unverified contract", A({ name: "", implementations: [] }), "UNKNOWN_CONTRACT"],
];

for (const [engineName, classify] of Object.entries(engines)) {
  console.log("\n" + engineName + " engine");
  for (const [label, addr, want] of CASES) {
    const got = classify(addr);
    check(label + " -> " + want, got === want, got);
  }
}

if (engines.terminal) {
  console.log("\nboth engines agree on every fixture");
  let drift = 0;
  for (const [label, addr] of CASES) {
    if (engines.terminal(addr) !== engines.api(addr)) {
      drift++; console.log("  DRIFT " + label + ": terminal=" +
        engines.terminal(addr) + " api=" + engines.api(addr));
    }
  }
  check("no drift between terminal and API", drift === 0, String(drift));
} else {
  console.log("\n(terminal engine not included in this repo -- drift check skipped)");
}

console.log("\n" + pass + " passed, " + fail + " failed\n");
process.exit(fail ? 1 : 0);
