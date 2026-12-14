/**
 * Cynet Systems ENTITY rules (2026-12-14): which business a CEIPAL placement belongs to, decided by
 * rules a super admin keeps in the RR dashboard (Settings → Workspace → Entity Rules).
 *
 * Stored at workspaces/{ws}/settings/systemsEntityRules:
 *   {
 *     entities: ["SYSTEMS", "HEALTH", "CANADA", "EGOV"],           // the dropdown's choices
 *     rules: [{ id, type: "client" | "skuPrefix" | "state", value, entity }], // e.g. { skuPrefix "E" -> EGOV }
 *     updatedAt, updatedBy
 *   }
 *
 * Order of decision (the user's choice, 2026-12-14):
 *   1. CAD rates -> CANADA (built in: a currency check, not a client or SKU; see classifyCeipalRecord)
 *   2. a Client Name rule (PARENT_CLIENT_NAME, exact, case and spacing ignored)
 *   3. a SKU Starts-With rule (longest matching prefix wins)
 *   4. a State rule (CLIENT_STATE; value is the 2-letter code, matched with stateCodeFromText so
 *      run rate text like "NJ(Remote)" counts as NJ). Added 2026-12-14; it is the broadest rule,
 *      so a client or SKU rule beats it.
 *   5. otherwise SYSTEMS
 *
 * The rules that used to be hard-coded (SKU "H..." and LabCorp / Quest Diagnostics / Fortrea Health
 * -> HEALTH) are DEFAULT_ENTITY_RULES: used until the document exists, and the seed the RR manager
 * starts from. The RR dashboard keeps its own copy of the same defaults
 * (RR-Dashboad src/utils/systemsEntityRules.js); keep both in step.
 */

const { stateCodeFromText } = require("./stateCodes");

const SETTINGS_DOC_ID = "systemsEntityRules";
const DEFAULT_ENTITY = "SYSTEMS";
const RULE_TYPES = Object.freeze(["client", "skuPrefix", "state"]);

const DEFAULT_ENTITY_RULES = Object.freeze({
  entities: Object.freeze(["SYSTEMS", "HEALTH", "CANADA"]),
  rules: Object.freeze([
    Object.freeze({ id: "default-sku-h", type: "skuPrefix", value: "H", entity: "HEALTH" }),
    Object.freeze({ id: "default-client-labcorp", type: "client", value: "LabCorp", entity: "HEALTH" }),
    Object.freeze({ id: "default-client-quest", type: "client", value: "Quest Diagnostics", entity: "HEALTH" }),
    Object.freeze({ id: "default-client-fortrea", type: "client", value: "Fortrea Health", entity: "HEALTH" }),
  ]),
});

function normalizeEntity(v) {
  if (v == null) return null;
  const s = String(v).trim().replace(/\s+/g, " ").toUpperCase();
  return s === "" ? null : s;
}

/** Client names compare case- and spacing-insensitively ("Quest  diagnostics " = "Quest Diagnostics"). */
function clientKey(v) {
  if (v == null) return null;
  const s = String(v).trim().replace(/\s+/g, " ").toLowerCase();
  return s === "" ? null : s;
}

function skuKey(v) {
  if (v == null) return null;
  const s = String(v).trim().toUpperCase();
  return s === "" ? null : s;
}

/**
 * Any stored value -> a clean rule set, ready for resolveEntity. Invalid rules are dropped, entity
 * names are upper-cased, and every entity a rule points to is in `entities`. A missing or empty
 * document gives the defaults.
 */
function normalizeEntityRules(raw) {
  const src = raw && typeof raw === "object" ? raw : null;
  if (!src || (!Array.isArray(src.rules) && !Array.isArray(src.entities))) {
    return normalizeEntityRules({ ...DEFAULT_ENTITY_RULES, isDefault: true });
  }
  const rules = [];
  for (const r of Array.isArray(src.rules) ? src.rules : []) {
    if (!r || typeof r !== "object") continue;
    const type = RULE_TYPES.includes(r.type) ? r.type : null;
    const entity = normalizeEntity(r.entity);
    let value = r.value == null ? "" : String(r.value).trim().replace(/\s+/g, " ");
    // A state rule keeps only its code; a value that is not a state / province is dropped.
    if (type === "state") value = stateCodeFromText(value) ?? "";
    if (!type || !entity || value === "") continue;
    rules.push({ id: r.id == null ? null : String(r.id), type, value, entity });
  }
  const entities = [];
  const seen = new Set();
  for (const e of [DEFAULT_ENTITY, ...(Array.isArray(src.entities) ? src.entities : []), ...rules.map((r) => r.entity)]) {
    const n = normalizeEntity(e);
    if (n && !seen.has(n)) {
      seen.add(n);
      entities.push(n);
    }
  }

  const byClient = new Map();
  const byState = new Map();
  const prefixes = [];
  for (const r of rules) {
    if (r.type === "client") {
      const k = clientKey(r.value);
      // Two rules for the same client: the first one listed wins.
      if (!byClient.has(k)) byClient.set(k, r.entity);
    } else if (r.type === "state") {
      if (!byState.has(r.value)) byState.set(r.value, r.entity);
    } else {
      prefixes.push({ prefix: skuKey(r.value), entity: r.entity });
    }
  }
  // Longest prefix first; equal lengths keep their listed order (sort is stable).
  prefixes.sort((a, b) => b.prefix.length - a.prefix.length);

  return {
    entities,
    rules,
    byClient,
    prefixes,
    byState,
    isDefault: src.isDefault === true,
    updatedAt: src.updatedAt ?? null,
  };
}

/**
 * The entity a Client Name / SKU / State rule gives, or null when no rule matches (the caller then
 * uses SYSTEMS). CAD -> CANADA is not a rule; the caller checks it first.
 * @param {{ client?: string|null, sku?: string|null, state?: string|null }} row  state: a code or
 *   free text ("TX", "NJ(Remote)", "Texas")
 * @param {ReturnType<typeof normalizeEntityRules>} rules
 */
function resolveEntity({ client, sku, state } = {}, rules = DEFAULT_RULES) {
  const ck = clientKey(client);
  if (ck && rules.byClient.has(ck)) return rules.byClient.get(ck);
  const sk = skuKey(sku);
  if (sk) {
    for (const p of rules.prefixes) {
      if (sk.startsWith(p.prefix)) return p.entity;
    }
  }
  if (rules.byState && rules.byState.size > 0) {
    const st = stateCodeFromText(state);
    if (st && rules.byState.has(st)) return rules.byState.get(st);
  }
  return null;
}

/** Firestore Timestamp / Date / string -> ISO string (for comparing versions), else null. */
function toIso(v) {
  if (v == null) return null;
  if (typeof v.toDate === "function") return v.toDate().toISOString();
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "string") return v;
  return null;
}

/**
 * Read the rules from Firestore. A missing document gives the defaults; a read error is thrown, so
 * a run never silently reclassifies rows with the wrong rules.
 */
async function loadEntityRules(firestore) {
  const { getWorkspaceDocRef } = require("./firestoreWorkspace");
  const snap = await getWorkspaceDocRef(firestore).collection("settings").doc(SETTINGS_DOC_ID).get();
  if (!snap.exists) return normalizeEntityRules(null);
  const data = snap.data() || {};
  return normalizeEntityRules({ ...data, updatedAt: toIso(data.updatedAt) });
}

const DEFAULT_RULES = normalizeEntityRules(null);

module.exports = {
  SETTINGS_DOC_ID,
  DEFAULT_ENTITY,
  DEFAULT_ENTITY_RULES,
  DEFAULT_RULES,
  RULE_TYPES,
  normalizeEntity,
  normalizeEntityRules,
  resolveEntity,
  loadEntityRules,
};
