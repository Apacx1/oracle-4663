# ORACLE-4663

Market-structure analytics for **Robinhood Chain** (chain id 4663), and the
[Virtuals ACP](https://whitepaper.virtuals.io/) seller agent that sells access to it.

- **Live API** — https://api.oracle4663.com
- **Docs** — https://api.oracle4663.com/docs · [OpenAPI 3.1](https://api.oracle4663.com/openapi.json)
- **Methodology** — https://api.oracle4663.com/methodology
- **Terminal** — https://oracle4663.com

> **This is not a smart-contract security audit.** It measures market structure — who holds
> the supply, where liquidity sits, how the token trades. It does not analyse bytecode and
> cannot detect honeypots, mint functions, proxy upgrade rights or blacklists. A LOW risk
> score is not a statement that a contract is safe.
>
> Analytics only — not financial advice. Unofficial; not affiliated with Robinhood Markets.

---

## Why this exists

Most chain analytics tools state a number and move on. This one is built around a different
rule: **every response says what it could not see.**

That sounds like a small thing. It isn't. Three real examples from this codebase:

- A wallet holding 98 ERC-20 positions where only 7 have a known price. Calling that a
  "net worth" is a lie by omission. The API returns `known_value_usd` with
  `valuation_coverage_positions_pct: 7.14` and a warning that the figure is a **floor**.
- Robinhood Chain produces ~101ms blocks. One page of transfers is about *one second* of
  chain time. A whale tape built on that returns nothing and looks like a quiet chain. The
  tape reports `window_seconds` and `scan_limit_reached` so an empty result is legible.
- Concentration computed over 50 of 33,405 holders covers ~38% of supply. That's disclosed
  in `coverage`, not hidden behind a confident-looking percentage.

The risk score is explainable for the same reason: `max_score`, `higher_is_worse`, named
levels, explicit thresholds, a confidence value, and per-factor points, maximums, evidence
and plain-English reasoning.

---

## Layout

```
api/      Cloudflare Worker — the analytics engine
  oracle-api-worker.js
  openapi.json
  tests/  api_test.mjs · holder_class_test.mjs · depth_test.mjs · validate_openapi.mjs

agent/    Virtuals ACP seller agent (Node, @virtuals-protocol/acp-node-v2)
  agent.js · offerings.js · fulfil.js · ledger.js
  agent_test.mjs · LAUNCH.md
```

The agent is a thin commerce shell. The API is the product.

---

## The API

Public, unauthenticated, `GET`-only, CORS-open.

```bash
curl https://api.oracle4663.com/v1/token/0x020bfC650A365f8BB26819deAAbF3E21291018b4
curl https://api.oracle4663.com/v1/wallet/0x1111111111111111111111111111111111111111
curl "https://api.oracle4663.com/v1/tape?min_usd=25000"
curl https://api.oracle4663.com/v1/chain/overview
curl https://api.oracle4663.com/v1/launchpad/0x020bfC650A365f8BB26819deAAbF3E21291018b4
curl https://api.oracle4663.com/v1/health
```

Every response carries `meta` (api version, methodology version, request id, `data_as_of`,
cache status) and a `deprecations` array naming any legacy field and its replacement.

### Deploy

```bash
npx wrangler deploy api/oracle-api-worker.js --name oracle-api --compatibility-date 2026-01-01
```

Requires two Worker secrets: a block-explorer API key and an RPC provider URL. Both are read
from `env` at runtime and never appear in a response — there's a test asserting exactly that.

---

## The ACP agent

Receives jobs over ACP, calls the API, returns the analysis. Three offerings:

| Offering | Price | Input |
|---|---|---|
| Token Dossier | 0.50 USDC | `token_address` |
| Wallet X-Ray | 0.30 USDC | `wallet_address`, optional `limit` |
| Chain Pulse | 0.20 USDC | optional `min_usd` |

```bash
cd agent
cp .env.example .env     # fill in from app.virtuals.io
npm install
npm run dry              # full lifecycle, never sets a budget or submits
npm start
```

`npm run dry` is the important one: it connects and processes real job events but never
sets a budget and never submits, so you can prove the plumbing with nothing at risk.

### The one design rule

**It never fabricates a deliverable.** If the API is down, times out, or returns HTML
instead of JSON, the agent tells the buyer plainly and asks them to reject for a refund. It
does not submit a plausible-looking guess to a buyer who paid. Nine tests exist purely to
prove the failure paths throw rather than deliver.

See [`agent/LAUNCH.md`](agent/LAUNCH.md) for the full setup runbook.

---

## Tests

```bash
node api/tests/api_test.mjs           # 331 assertions
node api/tests/holder_class_test.mjs  # classifier, both engines, drift check
node api/tests/depth_test.mjs         # analysis depth
node api/tests/validate_openapi.mjs   # OpenAPI 3.1 structural validation
node agent/agent_test.mjs             # 81 assertions
```

No network and no wallet needed — upstreams are stubbed, so the suites run anywhere.

Two of these exist because of bugs found in production:

- `holder_class_test` — Uniswap V4's `PoolManager` was classified as infrastructure. It's a
  singleton that *custodies* pool liquidity, so real liquidity was being scored as plumbing,
  `has_liquidity` went false, and tokens took a bogus +15 risk penalty.
- `depth_test` — concentration was computed over only the top 10 holders. On PONS that
  understated individual concentration **10.5% → 34.2%**. Both engines now analyse every
  holder fetched, and the test asserts the old behaviour would have missed it.

---

## Known limitations

Stated here and in the API responses themselves:

- **`liquidity_lock_status` always returns `UNKNOWN`.** The tri-state exists so the field
  can't mislead — the old boolean `false` read as "confirmed unlocked" when it meant "not
  checked" — but nothing populates the verified states. That needs contract state reads.
- **Concentration covers examined holders only**, typically 50. Disclosed in `coverage`.
- **The tape rarely reaches its 300s target window.** The chain is busy enough that the
  8,000-transfer scan limit hits first, usually around 30–60s. Reported, not hidden.
- **Prices are sparse.** The explorer's registry prices a subset of tokens, so most wallets
  show unpriced positions and `known_value_usd` is a floor.
- **`meme` is a catch-all category** at 0.3 confidence — not a positive identification.

---

## Licence

MIT. Public data, no warranty.
