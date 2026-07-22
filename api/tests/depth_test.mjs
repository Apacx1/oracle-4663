// Proves analysis depth matters: a pool ranked below 10 must still count.
// Modelled on PONS, where Uniswap V4's PoolManager sits at rank ~16.
import { readFileSync } from "node:fs";
import vm from "node:vm";

function load(path) {
  const src = readFileSync(new URL(path, import.meta.url), "utf8");
  const start = src.indexOf("const BURN_SET");
  const rest = src.slice(start);
  const end = rest.indexOf("function analyzeHolders");
  const after = rest.slice(end);
  const stop = after.search(/\n(?:  )?\}\n/);
  const block = (rest.slice(0, end) + after.slice(0, stop + 4)).replace(/^export /gm, "");
  const ctx = { console, round: (n) => n == null ? null : Math.round(n * 1e4) / 1e4 };
  vm.createContext(ctx);
  vm.runInContext(block + "\n;this.analyzeHolders=analyzeHolders;", ctx);
  return ctx.analyzeHolders;
}

let pass = 0, fail = 0;
const check = (n, c, e) => {
  if (c) { pass++; console.log("  ok   " + n); }
  else { fail++; console.log("  FAIL " + n + (e ? "  -> " + e : "")); }
};

const H = (name, val, contract = true) => ({
  value: String(val),
  address: { hash: "0x" + Math.random().toString(16).slice(2, 42).padEnd(40, "0"),
             name, is_contract: contract, implementations: [], public_tags: [], proxy_type: null },
});

// 15 plain wallets, then the V4 PoolManager at rank 16 holding real liquidity
const items = [
  { value: "202371512786079101075000672",
    address: { hash: "0x000000000000000000000000000000000000dEaD", name: null,
               is_contract: false, implementations: [], public_tags: [], proxy_type: null } },
  ...Array.from({ length: 14 }, (_, i) => H(null, 10e24 - i * 1e22, false)),
  H("PoolManager", 6166206557105928610978230),
];

const apiMod = await import(new URL("../oracle-api-worker.js", import.meta.url).href);
// terminal engine is not part of this repo; the API engine is the published one
for (const [engine, path] of [["api", null]]) {
  console.log("\n" + engine);
  const analyze = path ? load(path) : apiMod.analyzeHolders;
  const supply = 1e27;

  const truncated = analyze(items.slice(0, 10), supply);
  const full = analyze(items, supply);

  // the two engines expose the same facts under different shapes
  const hasLP = (r) => r.flags ? r.flags.has_liquidity : r.hasLP;
  const lpPct = (r) => r.concentration ? r.concentration.liquidity_pool_pct : r.poolPct;
  const infra = (r) => r.concentration ? r.concentration.infrastructure_pct : r.infraPct;
  const burned = (r) => r.concentration ? r.concentration.burned_pct : r.burnedPct;

  check("old behaviour missed the pool", hasLP(truncated) === false, String(hasLP(truncated)));
  check("full depth finds the pool", hasLP(full) === true);
  const lp = lpPct(full);
  check("pool counted in liquidity_pool_pct", lp > 0.7 && lp < 0.8, String(lp));
  check("pool NOT counted as infrastructure", infra(full) === 0, String(infra(full)));
}

console.log("\n" + pass + " passed, " + fail + " failed\n");
process.exit(fail ? 1 : 0);
