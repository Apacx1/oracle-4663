// OpenAPI 3.1 structural validator.
// The sandbox blocks npm, so this checks the spec against the OpenAPI 3.1.0
// requirements directly rather than skipping validation. It is deliberately
// strict about the things that actually break generated clients.
import { openApiSpec } from "../oracle-api-worker.js";

const spec = openApiSpec();
const errors = [], warnings = [];
const E = m => errors.push(m);
const W = m => warnings.push(m);

const HTTP_METHODS = new Set(["get","put","post","delete","options","head","patch","trace"]);
const PARAM_IN = new Set(["path","query","header","cookie"]);
const JSON_TYPES = new Set(["null","boolean","object","array","number","string","integer"]);

// ---- root ----
if (!spec.openapi) E("missing `openapi`");
else if (!/^3\.1\.\d+$/.test(spec.openapi)) E("`openapi` must be 3.1.x, got " + spec.openapi);
if (!spec.info) E("missing `info`");
else {
  if (!spec.info.title) E("info.title is required");
  if (!spec.info.version) E("info.version is required");
  if (spec.info.license && !spec.info.license.name) E("info.license.name is required");
  if (spec.info.contact && spec.info.contact.url) {
    try { new URL(spec.info.contact.url); } catch { E("info.contact.url is not a URL"); }
  }
}
if (!spec.paths && !spec.components && !spec.webhooks)
  E("spec must contain at least one of paths, components or webhooks");

// ---- servers ----
if (spec.servers) {
  if (!Array.isArray(spec.servers)) E("servers must be an array");
  else spec.servers.forEach((s, i) => {
    if (!s.url) E(`servers[${i}].url is required`);
    else { try { new URL(s.url); } catch { E(`servers[${i}].url is not absolute: ${s.url}`); } }
  });
}

// ---- schema sanity (recursive) ----
function checkSchema(s, where, depth = 0) {
  if (!s || typeof s !== "object" || depth > 12) return;
  if (s.type !== undefined) {
    const types = Array.isArray(s.type) ? s.type : [s.type];
    for (const t of types)
      if (!JSON_TYPES.has(t)) E(`${where}: invalid JSON Schema type "${t}"`);
    // 3.0-only nullable must not appear in 3.1
    if (s.nullable !== undefined) E(`${where}: \`nullable\` is OpenAPI 3.0 only; use type: [..,"null"]`);
  }
  if (s.properties) for (const [k, v] of Object.entries(s.properties)) checkSchema(v, `${where}.properties.${k}`, depth + 1);
  if (s.items) checkSchema(s.items, `${where}.items`, depth + 1);
  if (s.required && !Array.isArray(s.required)) E(`${where}.required must be an array`);
  if (s.required && s.properties)
    for (const r of s.required)
      if (!(r in s.properties)) W(`${where}: required lists "${r}" which is not in properties`);
  if (s.$ref && typeof s.$ref === "string" && s.$ref.startsWith("#/")) {
    const parts = s.$ref.slice(2).split("/");
    let node = spec;
    for (const p of parts) { node = node && node[p]; }
    if (node === undefined) E(`${where}: unresolved $ref ${s.$ref}`);
  }
}

// ---- paths ----
const opIds = new Map();
let opCount = 0, pathCount = 0;
for (const [path, item] of Object.entries(spec.paths || {})) {
  pathCount++;
  if (!path.startsWith("/")) E(`path "${path}" must start with /`);
  const templated = [...path.matchAll(/\{([^}]+)\}/g)].map(m => m[1]);

  for (const [method, op] of Object.entries(item)) {
    if (!HTTP_METHODS.has(method)) {
      if (!["summary","description","servers","parameters","$ref"].includes(method))
        E(`${path}: "${method}" is not a valid path-item field`);
      continue;
    }
    opCount++;
    const at = `${method.toUpperCase()} ${path}`;

    if (!op.responses || !Object.keys(op.responses).length) E(`${at}: responses is required`);
    else for (const [code, resp] of Object.entries(op.responses)) {
      if (code !== "default" && !/^[1-5](\d\d|XX)$/.test(code))
        E(`${at}: "${code}" is not a valid response key`);
      if (!resp.description) E(`${at} ${code}: response.description is required`);
      if (resp.content) for (const [mt, media] of Object.entries(resp.content)) {
        if (!/^[\w.+-]+\/[\w.+*-]+/.test(mt)) E(`${at} ${code}: "${mt}" is not a media type`);
        if (media.schema) checkSchema(media.schema, `${at} ${code} ${mt}`);
      }
      if (resp.headers) for (const [hn, h] of Object.entries(resp.headers)) {
        if (!h.schema && !h.content) E(`${at} ${code}: header ${hn} needs schema or content`);
      }
    }

    if (op.operationId) {
      if (opIds.has(op.operationId))
        E(`duplicate operationId "${op.operationId}" (${at} and ${opIds.get(op.operationId)})`);
      opIds.set(op.operationId, at);
    } else W(`${at}: no operationId (client generators will invent one)`);

    const declared = new Set();
    for (const p of (op.parameters || [])) {
      if (!p.name) { E(`${at}: parameter without name`); continue; }
      if (!p.in) E(`${at}: parameter "${p.name}" missing \`in\``);
      else if (!PARAM_IN.has(p.in)) E(`${at}: parameter "${p.name}" has invalid in="${p.in}"`);
      if (p.in === "path") {
        declared.add(p.name);
        if (p.required !== true) E(`${at}: path parameter "${p.name}" must be required:true`);
      }
      if (!p.schema && !p.content) E(`${at}: parameter "${p.name}" needs schema or content`);
      if (p.schema) checkSchema(p.schema, `${at} param ${p.name}`);
      if (!p.description) W(`${at}: parameter "${p.name}" has no description`);
    }
    for (const t of templated)
      if (!declared.has(t)) E(`${at}: path template {${t}} is not declared as a path parameter`);
  }
}

// ---- components ----
for (const [name, s] of Object.entries((spec.components || {}).schemas || {})) {
  if (!/^[a-zA-Z0-9._-]+$/.test(name)) E(`components.schemas key "${name}" has invalid characters`);
  checkSchema(s, `components.schemas.${name}`);
}

// ---- serialisation ----
try {
  const round = JSON.parse(JSON.stringify(spec));
  if (JSON.stringify(round) !== JSON.stringify(spec)) E("spec is not JSON round-trip stable");
} catch (e) { E("spec is not JSON-serialisable: " + e.message); }

// ---- project-specific expectations ----
const required = ["/v1/health","/v1/chain/overview","/v1/token/{address}",
                  "/v1/wallet/{address}","/v1/tape","/v1/launchpad/{address}",
                  "/openapi.json","/docs","/methodology"];
for (const r of required) if (!spec.paths[r]) E(`spec does not document ${r}`);
for (const [p, item] of Object.entries(spec.paths)) {
  if (!item.get) continue;
  if (p === "/v1/health" || p.startsWith("/openapi") || p === "/docs" || p === "/methodology") continue;
  for (const code of ["400","404","503"])
    if (!item.get.responses[code]) W(`${p}: no documented ${code} response`);
}
if (!/not a security audit/i.test(spec.info.description || ""))
  E("info.description must state this is not a security audit");

console.log("OpenAPI " + spec.openapi + "  |  " + pathCount + " paths, " + opCount + " operations");
console.log("");
if (warnings.length) { console.log("WARNINGS (" + warnings.length + ")"); warnings.forEach(w => console.log("  ~ " + w)); console.log(""); }
if (errors.length) { console.log("ERRORS (" + errors.length + ")"); errors.forEach(e => console.log("  x " + e)); console.log(""); }
console.log(errors.length ? "INVALID" : "VALID -- conforms to OpenAPI 3.1 structural requirements");
process.exit(errors.length ? 1 : 0);
