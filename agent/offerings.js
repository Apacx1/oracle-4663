// ============================================================================
// ORACLE-4663 ACP service offerings.
//
// One offering per live API endpoint. These definitions are the single source
// of truth for three things that must never drift apart:
//   1. what you paste into the Service Registry (name, description, schema)
//   2. how the agent validates an incoming requirement
//   3. how the agent prices and fulfils the job
//
// Requirement schemas are JSON Schema. ACP validates the buyer's requirement
// data against the schema you register, so a malformed job is rejected before
// it ever reaches us.
// ============================================================================

const ADDRESS = {
  type: "string",
  pattern: "^0x[0-9a-fA-F]{40}$",
  description: "Contract or wallet address on Robinhood Chain (chain id 4663). 0x + 40 hex characters.",
};

export const OFFERINGS = {
  "Token Dossier": {
    price_usdc: 0.50,
    sla_minutes: 10,
    endpoint: (r) => `/v1/token/${r.token_address}`,
    summary:
      "Full forensic dossier for any ERC-20 on Robinhood Chain: holder classification " +
      "with per-address evidence, auditable supply and concentration, and an explainable " +
      "market-structure risk score.",
    description: [
      "Full forensic dossier for any ERC-20 token on Robinhood Chain (chain id 4663).",
      "",
      "You get:",
      "- Holder classification for the top holders -- liquidity pool, bonding curve, burn,",
      "  locker, bridge, protocol contract or individual wallet -- each with a confidence",
      "  score, the evidence used, and whether it was verified or inferred.",
      "- Auditable supply: total, burned and circulating in both raw and formatted units,",
      "  with the exact method used to derive circulating supply.",
      "- Concentration percentages that state their denominator, so circulating-supply and",
      "  total-supply figures are never silently mixed.",
      "- Coverage metrics: how many holders were examined, what share of supply that",
      "  represents, and how much of it could be classified.",
      "- A 0-100 market-structure risk score with named levels (LOW/MODERATE/HIGH/CRITICAL),",
      "  explicit thresholds, a confidence value, and per-factor points, maximums,",
      "  plain-English reasoning and evidence.",
      "",
      "IMPORTANT: this is a MARKET-STRUCTURE assessment.",
      "It is not a smart-contract security audit. It does not analyse bytecode and cannot",
      "detect honeypots, mint functions, proxy upgrade rights or blacklists. A low score is",
      "not a statement that a contract is safe.",
      "",
      "Analytics only -- not financial advice.",
    ].join("\n"),
    requirementSchema: {
      type: "object",
      properties: {
        token_address: ADDRESS,
      },
      required: ["token_address"],
      additionalProperties: false,
    },
    example: { token_address: "0x020bfC650A365f8BB26819deAAbF3E21291018b4" },
  },

  "Wallet X-Ray": {
    price_usdc: 0.30,
    sla_minutes: 10,
    endpoint: (r) => {
      const limit = r.limit != null ? r.limit : 100;
      return `/v1/wallet/${r.wallet_address}?limit=${limit}`;
    },
    summary:
      "ERC-20 portfolio for any wallet on Robinhood Chain, with honest valuation coverage: " +
      "priced vs unpriced positions stated explicitly rather than hidden.",
    description: [
      "ERC-20 portfolio breakdown for any wallet on Robinhood Chain (chain id 4663).",
      "",
      "You get:",
      "- Every ERC-20 position with amount, raw balance, decimals and USD value where a",
      "  price is known.",
      "- Explicit valuation coverage: total positions, how many are priced, how many are",
      "  not, and the coverage percentage.",
      "- known_value_usd, which is deliberately a FLOOR, not a claimed net worth. Scope is",
      "  ERC20_ONLY -- native gas token, NFTs, staked, bridged, vested and LP-position value",
      "  are excluded and this is stated in the response.",
      "- Price provenance: source and as-of timestamp.",
      "",
      "Prices on this chain are sparse, so most wallets will have unpriced positions. The",
      "response tells you exactly how many rather than quietly valuing them at zero.",
      "Analytics only -- not financial advice.",
    ].join("\n"),
    requirementSchema: {
      type: "object",
      properties: {
        wallet_address: ADDRESS,
        limit: {
          type: "integer", minimum: 1, maximum: 500, default: 100,
          description: "Maximum positions to return. Defaults to 100.",
        },
      },
      required: ["wallet_address"],
      additionalProperties: false,
    },
    example: { wallet_address: "0x1111111111111111111111111111111111111111", limit: 100 },
  },

  "Chain Pulse": {
    price_usdc: 0.20,
    sla_minutes: 10,
    endpoint: (r) => {
      const min = r.min_usd != null ? r.min_usd : 10000;
      return `/v1/tape?min_usd=${min}&limit=25`;
    },
    extraEndpoint: () => "/v1/chain/overview",
    summary:
      "Current state of Robinhood Chain: composition, stablecoin float, turnover leaders, " +
      "and USD-valued whale movements with an explicit scan window.",
    description: [
      "Current state of Robinhood Chain (chain id 4663) in one report.",
      "",
      "You get:",
      "- Chain composition: tokenized stocks, stablecoins, majors and the rest, with the",
      "  scope stated honestly (this reads the explorer's registry page, not a full census).",
      "- Stablecoin float, with its calculation defined.",
      "- Turnover leaders -- 24h volume divided by market cap -- which is where capital is",
      "  actually rotating rather than just where it sits.",
      "- A USD-valued whale tape above your chosen threshold, with multi-hop routes",
      "  collapsed to one row per transaction so a single routed swap does not appear",
      "  eight times.",
      "- The exact time window the scan covered, and whether it hit its scan limit. This",
      "  chain produces ~101ms blocks, so an empty result can mean 'we only saw 30 seconds',",
      "  not 'the chain was quiet' -- and the report says which.",
      "",
      "Analytics only -- not financial advice.",
    ].join("\n"),
    requirementSchema: {
      type: "object",
      properties: {
        min_usd: {
          type: "number", minimum: 0, default: 10000,
          description: "Minimum USD value for a transfer to appear in the whale tape. Defaults to 10000.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    example: { min_usd: 10000 },
  },
};

// ---- minimal JSON Schema validation (no dependency, enough for these shapes) ----
export function validateRequirement(offeringName, data) {
  const offering = OFFERINGS[offeringName];
  if (!offering) return { ok: false, errors: [`unknown offering "${offeringName}"`] };
  const schema = offering.requirementSchema;
  const errors = [];
  const d = data && typeof data === "object" ? data : {};

  for (const key of schema.required || [])
    if (d[key] === undefined || d[key] === null || d[key] === "")
      errors.push(`missing required field "${key}"`);

  for (const [key, value] of Object.entries(d)) {
    const prop = schema.properties[key];
    if (!prop) {
      if (schema.additionalProperties === false) errors.push(`unexpected field "${key}"`);
      continue;
    }
    if (prop.type === "string") {
      if (typeof value !== "string") { errors.push(`"${key}" must be a string`); continue; }
      if (prop.pattern && !new RegExp(prop.pattern).test(value))
        errors.push(`"${key}" must match ${prop.pattern} -- got "${String(value).slice(0, 60)}"`);
    }
    if (prop.type === "integer" || prop.type === "number") {
      const n = Number(value);
      if (!Number.isFinite(n)) { errors.push(`"${key}" must be a number`); continue; }
      if (prop.type === "integer" && !Number.isInteger(n)) errors.push(`"${key}" must be an integer`);
      if (prop.minimum != null && n < prop.minimum) errors.push(`"${key}" must be >= ${prop.minimum}`);
      if (prop.maximum != null && n > prop.maximum) errors.push(`"${key}" must be <= ${prop.maximum}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

// Normalise + apply defaults so downstream code sees a predictable shape.
export function normaliseRequirement(offeringName, data) {
  const schema = OFFERINGS[offeringName].requirementSchema;
  const out = {};
  for (const [key, prop] of Object.entries(schema.properties)) {
    let v = data ? data[key] : undefined;
    if (v === undefined && prop.default !== undefined) v = prop.default;
    if (v === undefined) continue;
    if (prop.pattern && typeof v === "string") v = v.trim().toLowerCase();
    if (prop.type === "integer") v = parseInt(v, 10);
    if (prop.type === "number") v = Number(v);
    out[key] = v;
  }
  return out;
}
