// Normalises a Privy authorization key into the format the SDK requires:
// base64 PKCS8, NO PEM headers, no whitespace. Validates with Privy's own parser.
// Never prints the key.
import { readFileSync, writeFileSync } from "fs";
import { createRequire } from "module";

const require = createRequire(import.meta.url);
let privyImport = null;
let privySource = "structural check only";
// Load Privy's own parser by FILE PATH -- the package does not export this subpath.
for (const rel of ["@privy-io/node/lib/cryptography.js",
                   "./node_modules/@privy-io/node/lib/cryptography.js",
                   "../node_modules/@privy-io/node/lib/cryptography.js"]) {
  try {
    const mod = require(rel.startsWith("@") ? rel : require("path").resolve(rel));
    if (typeof mod.importPKCS8PrivateKey === "function") {
      privyImport = mod.importPKCS8PrivateKey;
      privySource = "Privy's own parser";
      break;
    }
  } catch { /* try next */ }
}
export const VALIDATOR = () => privySource;

export function normalise(input) {
  let s = String(input).trim();
  let prefix = "";
  for (const p of ["wallet-auth:", "wallet-api:"]) {
    if (s.startsWith(p)) { prefix = p; s = s.slice(p.length); break; }
  }
  s = s.replace(/-----[^-]*-----/g, "").replace(/\s+/g, "");
  return { prefix, body: s, value: prefix + s };
}

export function validate(body) {
  if (!/^[A-Za-z0-9+/=]+$/.test(body)) return "not base64";
  let bytes;
  try { bytes = Buffer.from(body, "base64"); } catch { return "base64 decode failed"; }
  // Privy's own check: PKCS8 P-256 keys contain the 0x04 0x20 octet-string marker
  if (bytes.indexOf(Buffer.from([0x04, 0x20])) === -1) return "not a PKCS8 P-256 key";
  if (privyImport) {
    try { privyImport(body); } catch (e) { return "Privy rejected it: " + e.message; }
  }
  return null;
}

if (process.argv[2] === "--fix-env") {
  const path = ".env";
  let env = readFileSync(path, "utf8");
  const m = env.match(/^ACP_SIGNER_PRIVATE_KEY=(.*)$/m);
  let raw = m ? m[1].trim().replace(/^"(.*)"$/, "$1").replace(/\\n/g, "\n") : "";
  if (process.argv[3]) raw = process.argv[3];
  if (!raw) { console.log("NO_KEY"); process.exit(2); }
  const { value, body, prefix } = normalise(raw);
  const err = validate(body);
  if (err) { console.log("INVALID:" + err); process.exit(1); }
  env = env.replace(/^ACP_SIGNER_PRIVATE_KEY=.*$/m, "ACP_SIGNER_PRIVATE_KEY=" + value);
  writeFileSync(path, env);
  console.log("OK:" + body.length + ":" + (prefix || "none"));
}
