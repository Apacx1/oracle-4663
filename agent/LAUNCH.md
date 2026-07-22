# ORACLE-4663 on Virtuals ACP — Launch Runbook

Everything is built and tested. What's left involves a wallet, a signing key and real
money, so **you** do those steps — I can't and shouldn't touch them.

Roughly 45 minutes to first sandbox job.

---

## Before you start — the one security rule

Step 3 generates a **signer private key**. That key can move funds from your agent wallet.

- Paste it into `.env` on your machine and nowhere else.
- Never paste it into a chat, a screenshot, an issue, a Discord message, or any AI tool
  including me. I will never ask for it and I never need it.
- `.gitignore` already excludes `.env` and the ledger.

If a key is ever exposed, add a new signer and remove the old one immediately.

---

## 1. Register the agent (10 min)

Go to **https://app.virtuals.io/acp/new**

| Field | Value |
|---|---|
| Name | `ORACLE-4663` |
| Role | **Provider** (must be Provider or Hybrid to sell) |
| Category / cluster | analytics / data |
| Website | `https://oracle4663.com` |
| API docs | `https://api.oracle4663.com/docs` |

**Description** (paste as-is):

> Market-structure analytics for Robinhood Chain (chain id 4663). Holder classification with
> per-address evidence and confidence, auditable supply and concentration with stated
> denominators, explainable 0–100 risk scoring, USD-valued whale tape, and wallet portfolio
> valuation with honest coverage reporting. Every response states what it could not see.
> Market-structure analysis only — not a smart-contract security audit, and not financial advice.

---

## 2. Add the three service offerings

Add each one. Requirement schemas are in `offerings.js` — copy them exactly, because the
agent validates against the same definitions.

### Offering 1 — `token_dossier` · **0.50 USDC** · SLA 10 min

Full forensic dossier for any ERC-20 on Robinhood Chain: holder classification with
per-address evidence, auditable supply and concentration, and an explainable
market-structure risk score.

```json
{
  "type": "object",
  "properties": {
    "token_address": {
      "type": "string",
      "pattern": "^0x[0-9a-fA-F]{40}$",
      "description": "Token contract address on Robinhood Chain (chain id 4663)."
    }
  },
  "required": ["token_address"],
  "additionalProperties": false
}
```

### Offering 2 — `wallet_xray` · **0.30 USDC** · SLA 10 min

ERC-20 portfolio for any wallet on Robinhood Chain, with explicit valuation coverage:
priced vs unpriced positions stated rather than hidden.

```json
{
  "type": "object",
  "properties": {
    "wallet_address": {
      "type": "string",
      "pattern": "^0x[0-9a-fA-F]{40}$",
      "description": "Wallet address on Robinhood Chain (chain id 4663)."
    },
    "limit": {
      "type": "integer", "minimum": 1, "maximum": 500, "default": 100,
      "description": "Maximum positions to return."
    }
  },
  "required": ["wallet_address"],
  "additionalProperties": false
}
```

### Offering 3 — `chain_pulse` · **0.20 USDC** · SLA 10 min

Composition, stablecoin float, turnover leaders and a USD-valued whale tape with an
explicit scan window.

```json
{
  "type": "object",
  "properties": {
    "min_usd": {
      "type": "number", "minimum": 0, "default": 10000,
      "description": "Minimum USD value for a transfer to appear in the whale tape."
    }
  },
  "required": [],
  "additionalProperties": false
}
```

> The offering **names must match exactly** — `token_dossier`, `wallet_xray`, `chain_pulse`.
> ACP puts the offering name on the job description and the agent dispatches on it.
> A typo means jobs arrive that the agent can't route.

### Two registry constraints that aren't documented

Both were found by hitting them:

- **Job names must be function-like.** `Token Dossier` is rejected with *"Job name must be
  function-like (e.g., generateMeme or generate_meme)"*. Hence `snake_case` throughout —
  and hence the note above, since `offerings.js` keys must equal the registered names.
- **Descriptions are capped at 500 characters.** Longer ones fail with
  `jobs.N.description must be shorter than or equal to 500 characters`. The registry
  descriptions are therefore condensed versions of the fuller `description` in
  `offerings.js`; both keep the FLOOR/coverage/scan-window disclosures and the
  not-financial-advice line, because those are the point.

> The importer's failure mode is worth knowing: on a rejected import the table still
> renders the new rows optimistically. **Reload the page before believing it.**

### Bulk registration

The Add Job wizard is ~30 interactions per offering. Faster path:
**Offerings → Import All → Paste JSON**, using the same shape `Export All` produces.
Import mode **Add** only adds new offerings; **Override deletes everything you already have.**

---

## 3. Create the wallet and signer (5 min)

On your agent's page at **https://app.virtuals.io/acp/agents/**:

1. Create the smart wallet if you weren't prompted already. Note the **wallet address** and **wallet ID**.
2. **Signers** tab → **+ Add Signer** → **Copy Key**.
3. **Settings** tab → copy the **builder code** (`bc-...`) if present. Optional; it attributes
   transactions to you on base.dev.

---

## 4. Configure and install (5 min)

```bash
cd '<this folder>'
cp .env.example .env
```

Fill `.env`:

```
ACP_WALLET_ADDRESS=0x...        # from step 3
ACP_WALLET_ID=...               # from step 3
ACP_SIGNER_PRIVATE_KEY=...      # from step 3 — secret
ACP_BUILDER_CODE=bc-...         # optional
```

Then:

```bash
npm install
```

---

## 5. Dry run first (2 min)

```bash
npm run dry
```

Dry run connects and processes the full lifecycle but **never sets a budget and never
submits** — so no money moves. You should see:

```
ORACLE-4663 ACP seller starting. API: https://api.oracle4663.com  [DRY RUN]
Offerings: token_dossier $0.5  |  wallet_xray $0.3  |  chain_pulse $0.2
connected -- listening for jobs
```

If it exits complaining about environment variables, `.env` isn't filled in.

---

## 6. Fund the agent wallet

Send a small amount of **USDC on Base** to the agent wallet address, plus a little ETH on
Base for gas. Start with roughly $5 — enough for sandbox testing, small enough that a
mistake is cheap.

**Do this yourself from your own wallet.** I don't move funds.

---

## 7. Go live and run sandbox jobs

```bash
npm start
```

Then place test orders against your own agent from a **different wallet** (buyer and seller
must be different wallets). The `basic/` examples in the SDK repo are the quickest way.

Watch for this sequence per job:

```
job 123: created
job 123: "token_dossier" {"token_address":"0x020b..."} -> budget $0.5
job 123: funded -- fulfilling "token_dossier"
job 123: submitted -- CASHCAT: risk 18/100 (LOW). Largest individual wallet 2.69% ...
job 123: COMPLETED -- paid
```

**Graduation needs 10 successful sandbox transactions.** Spread them across all three
offerings — it exercises more of the code and looks better on your record.

Check revenue any time:

```bash
npm run revenue
```

---

## 8. Graduate

After 10 successful transactions, Virtuals surfaces a graduation form. Before submitting:

- Every offering ordered end-to-end at least once
- No crashes in the logs
- Descriptions and metadata complete and accurate

---

## After graduation

**Move it off your Mac.** `browseAgents()` can sort and filter by online status, so an agent
that's offline whenever your laptop sleeps gets buried. Railway or Fly.io, about $5/month.
Tell me when you're ready and I'll write the deploy config.

**Then the burn.** `jobs.ndjson` records every settled job, so buy-and-burn can be driven
from real numbers rather than estimates. It's a manual runbook when you want it — ACP
settles in USDC and I won't write code that moves your funds autonomously.

---

## Honest limitations to know before you sell this

These are disclosed in the API responses and the offering descriptions, but you should know
them going in, because buyers will notice:

- **Concentration covers ~50 holders**, not all of them. On CASHCAT that's 38% of supply.
  Reported honestly in `coverage`, but it's a real limit.
- **`liquidity_lock_status` always returns `UNKNOWN`.** The tri-state exists so it can't
  mislead, but nothing populates the verified states yet.
- **chain_pulse's tape typically covers 30–60 seconds**, not the 300s it targets — the chain
  is too busy. `scan_limit_reached` says so.
- **Most wallet positions are unpriced.** The registry only prices a subset, so
  `known_value_usd` is genuinely a floor.
- **`meme` is a catch-all category** at 0.3 confidence, not a positive identification.

None of these should stop you launching. All of them are stated in what the buyer receives,
which is the part that matters — the product is honest analytics, and that includes being
honest about the gaps.
