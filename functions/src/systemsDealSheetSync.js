/**
 * Cynet Systems deal-sheet sync: CEIPAL "Runrate Tool" report -> rr_project_data.cynet_systems_deal_sheet.
 *
 * Same model as the Health deal sheet, keyed on PLACEMENT_ID = CEIPAL Placement Code ("PLC-13831", a STRING, not Nexus's numeric id):
 *   insert  - a PLACEMENT_ID not yet in the table gets its first row, with the recruiter hierarchy
 *             resolved from Google Workspace (MISC.directory_employee_hierarchy) by recruiter email.
 *   update  - a PLACEMENT_ID whose CEIPAL-owned columns differ from its latest row gets a NEW row
 *             appended (history is never overwritten). Everything CEIPAL does not own — hierarchy,
 *             onboarding/BGV, comments and other manual columns — is carried forward from the latest
 *             row, so a manual BigQuery edit survives the next sync.
 *
 * CONTRACT_ID: one per PLACEMENT_ID (prefix CSC, Firestore sequence workspaces/run-rate-tool/
 * contractIdSequences/cynet_systems_deal_sheet, same mechanism as Health's CHC). Minted once on the
 * first insert and carried on every appended row; never re-minted.
 *
 * Every CEIPAL placement in the report is written, with ENTITY = SYSTEMS / HEALTH / CANADA
 * (see classifyCeipalRecord); only test records (PLC-16180) and rows without a code are skipped.
 */

const { randomUUID } = require("crypto");
const config = require("./config");
const { logLine, logError } = require("./logger");
const { fetchReportPage } = require("./ceipalClient");
const { classifyCeipalRecord, mapCeipalRecordToRow } = require("./systemsCeipalMapping");
const { DEAL_RECRUITER_HIERARCHY_TARGETS } = require("./recruiterHierarchyDesignations");
const { buildSequenceOptionsForTable } = require("./contractIdFormat");

const HIERARCHY_FIELDS = DEAL_RECRUITER_HIERARCHY_TARGETS.flatMap((t) => [t.column, t.empNoColumn]);

/** Columns that never trigger an append: they change without the placement changing. */
const COMPARE_IGNORE = new Set();

/** CEIPAL hierarchy columns used when the Workspace chain has nothing for that role. */
const CEIPAL_HIERARCHY_FALLBACK_COLUMNS = ["ACCOUNT_MANAGER", "ASSOCIATE_AM", "RM", "TEAM_LEAD", "ATL"];

/**
 * DELIVERY_POC (2026-12-16, user): the most senior delivery owner, as on the Health deal sheet
 * (bigQueryClient DELIVERY_POC_PRIORITY: VP > AVP > ADD > DD > AM > ... > recruiter). When the Google
 * Workspace chain has no VP / AVP / ADD / DD, CEIPAL's Delivery Head (GROUP_HEAD, VP level) and
 * Director / Sr Director (GROUP_DIRECTOR, ADD level) come next. Until then the mapping took CEIPAL's
 * Director, else its Account Manager, so e.g. Ershad Mohammad (ADD) showed where Varun Gupta (VP)
 * belongs.
 */
const SYSTEMS_DELIVERY_POC_PRIORITY = [
  "VP",
  "AVP",
  "ASSOCIATE_DELIVERY_DIRECTOR",
  "DELIVERY_DIRECTOR",
  "GROUP_HEAD",
  "GROUP_DIRECTOR",
  "ACCOUNT_MANAGER",
  "SECONDARY_AM",
  "ASSOCIATE_AM",
  "RM",
  "TEAM_LEAD",
  "ATL",
  "ASSIGNMENT_RECRUITER",
];

/**
 * Manual / ops columns filled-if-empty from the placement's run rate row on every insert and
 * append (2026-12-16, user), as the Health deal sheet trigger does with
 * EXTENSION_RUNRATE_MANUAL_COLUMNS. CEIPAL never sends them, so without this the deal sheet never
 * has them, and Approve would copy the blanks back over the run rate. A value already on the row
 * (carried forward or hand-edited) is never replaced. Deal sheet names; the Cynet Health run rate
 * names some differently (HEALTH_RUNRATE_COLUMN_NAMES). A column the run rate lacks is skipped.
 */
const RUNRATE_CARRY_COLUMNS = [
  "PRIMARY_SALES_PERSON",
  "SECONDARY_SALES_PERSON",
  "CLIENT_RECRUITER",
  "SECONDARY_RECRUITER",
  "SECONDARY_RECRUITER_EMP_NO",
  "PUSHBACK_REASON",
  "COMMENTS",
  "HCL_MANAGER",
  "PO_RECEIVED",
  "ONBOARDING",
  "ONBOARDING_SPECIALIST",
  "ADDITIONAL_EXPENSE",
  "FINAL_INVOICE_PENDING",
  "EEO_CATEGORY",
  "ONBOARDING_TEAM_DIVERSITY_STATUS",
  "BGC_CATEGORY1",
  "BGC__AMOUNT1",
  "BGC__CATEGORY2",
  "BGC_AMOUNT2",
  "BGC_TOTAL_BGV_COST",
  "BGC_AGENCY_NAME",
  "BGC_COMPLETED_DATE",
  "BGC_LINK_SENT_DATETIME",
  "CONTRACT_SENT_DATETIME",
  "ONBOARDING_DOCS_COMP_DATE",
  "ONB_CAND_DOB",
  "ONBT_I9_RECIEVED",
  "ONB_E-VERIFY",
  "ONB_SUPP_DOC1",
  "ONB_SUPP_DOC1_EXP_DT",
  "ONB_SUPP_DOC2",
  "ONB_SUPP_DOC2_EXP_DT",
];

/** Deal sheet column -> its name in all_CH_data_runrate (same as RR Approve's HEALTH_RENAMED_COLUMNS). */
const HEALTH_RUNRATE_COLUMN_NAMES = Object.freeze({
  PUSHBACK_REASON: "ST_DT_PUSHBACK_REASON",
  ONBOARDING_TEAM_DIVERSITY_STATUS: "DIVERSITY_STATUS",
  BGC__AMOUNT1: "BGC_AMOUNT1",
  BGC__CATEGORY2: "BGC_CATEGORY2",
  ONBT_I9_RECIEVED: "ONB_I9_RECIEVED",
  "ONB_E-VERIFY": "ONB_E_VERIFY",
});

/**
 * The run rate each ENTITY is approved into (RR Approve). The Systems run rates keep the CEIPAL
 * code in PLACEMENT_ID once approved; Cynet Health keeps it in CEIPAL_PLACEMENT_ID, and its Nexus
 * rows (PLACEMENT_ID / DEAL_SHEET_ID set) are never a match.
 */
const RUNRATE_BY_ENTITY = Object.freeze({
  SYSTEMS: { tableId: "all_CS_data_runrate", linkColumn: "PLACEMENT_ID", health: false },
  EGOV: { tableId: "all_egov_runrate", linkColumn: "PLACEMENT_ID", health: false },
  CANADA: { tableId: "all_systems_canada_runrate", linkColumn: "PLACEMENT_ID", health: false },
  HEALTH: { tableId: "all_CH_data_runrate", linkColumn: "CEIPAL_PLACEMENT_ID", health: true },
});

function tableRef(tableId = config.systems.dealSheetTableId) {
  return `\`${config.projectId}.${config.datasetId}.${tableId}\``;
}

/** BigQuery client values (BigQueryDate, BigQueryTimestamp, ...) -> plain JSON-safe values. */
function plainValue(v) {
  if (v == null) return null;
  if (typeof v === "object" && !Array.isArray(v) && "value" in v) return v.value;
  return v;
}

/** Comparable form of a value: trims strings, rounds numbers, canonicalises date/time strings. */
function comparable(v) {
  const p = plainValue(v);
  if (p == null) return "";
  if (typeof p === "number") return String(Math.round(p * 10000) / 10000);
  const s = String(p).trim();
  if (s === "") return "";
  const dt = s.match(/^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}:\d{2}))?/);
  if (dt) return dt[2] ? `${dt[1]} ${dt[2]}` : dt[1];
  if (/^-?\d+(\.\d+)?$/.test(s)) return String(Math.round(Number(s) * 10000) / 10000);
  return s;
}

/**
 * CEIPAL-owned columns whose values differ between the mapped row and the latest stored row.
 *
 * Only columns the table actually has are compared (the latest row comes from SELECT *, so its keys
 * are the table's columns). A mapped column missing from the table (renamed or dropped there) is
 * never written (the load job ignores unknown values), so comparing it would report a change on
 * every run and append a new row for every placement. Such columns are collected in `missing`
 * instead, for the run log. Columns added to the table but not mapped are simply carried forward.
 */
function diffCeipalColumns(mapped, latest, missing) {
  const changed = [];
  for (const [k, v] of Object.entries(mapped)) {
    if (k.startsWith("__") || COMPARE_IGNORE.has(k)) continue;
    if (!latest || !Object.prototype.hasOwnProperty.call(latest, k)) {
      if (missing) missing.add(k);
      continue;
    }
    if (comparable(v) !== comparable(latest[k])) changed.push(k);
  }
  return changed;
}

function nowDateTime() {
  return new Date().toISOString().replace("T", " ").replace(/\.\d{3}Z$/, "");
}

function stampRow(row) {
  return {
    ...row,
    ID: randomUUID(),
    LAST_UPDATED: nowDateTime(),
    UPDATED_BY: "CEIPAL_SYNC",
  };
}

/**
 * Fill RECRUITER_EMP_NO and the recruiter hierarchy on rows, from Google Workspace by recruiter
 * email (the recruiter's CURRENT chain, as Canada/Locums do). Only empty columns are filled, so a
 * carried-forward or manually corrected value is never replaced. Where Workspace has no one for a
 * role, CEIPAL's own value for that role is used.
 */
async function applyRecruiterHierarchy(rows, deps) {
  const stats = { workspaceMatched: 0, ceipalFallbackCells: 0, empNoFromWorkspace: 0 };
  if (rows.length === 0) return stats;

  const emails = [...new Set(rows.map((r) => r.ASSIGNMENT_RECRUITER_EMAIL).filter(Boolean))];
  const directory = emails.length > 0 ? await deps.fetchEmployeeDirectoryByEmails(emails) : new Map();

  const pseudo = rows.map((r) => {
    const emp = directory.get(r.ASSIGNMENT_RECRUITER_EMAIL)?.employeeId ?? null;
    return {
      PLACEMENT_ID: r.PLACEMENT_ID,
      ASSIGNMENT_RECRUITER_EMAIL: r.ASSIGNMENT_RECRUITER_EMAIL,
      RECRUITER_EMP_NO: emp ?? r.__CEIPAL_RECRUITER_EMP_NO ?? null,
      NEW_HIRE_DATE: null,
    };
  });
  const chains = await deps.fetchDealRecruiterHierarchyByPlacementId(pseudo, { currentChain: true });

  for (const row of rows) {
    const empNo = directory.get(row.ASSIGNMENT_RECRUITER_EMAIL)?.employeeId ?? null;
    if (row.RECRUITER_EMP_NO == null || row.RECRUITER_EMP_NO === "") {
      if (empNo) {
        row.RECRUITER_EMP_NO = empNo;
        stats.empNoFromWorkspace++;
      } else {
        row.RECRUITER_EMP_NO = row.__CEIPAL_RECRUITER_EMP_NO ?? null;
      }
    }
    const chain = chains.get(row.PLACEMENT_ID);
    if (chain) stats.workspaceMatched++;
    for (const f of HIERARCHY_FIELDS) {
      if (row[f] != null && row[f] !== "") continue;
      if (chain && chain[f] != null) row[f] = chain[f];
    }
    const ceipal = row.__CEIPAL_HIERARCHY || {};
    for (const f of CEIPAL_HIERARCHY_FALLBACK_COLUMNS) {
      if ((row[f] == null || row[f] === "") && ceipal[f]) {
        row[f] = ceipal[f];
        stats.ceipalFallbackCells++;
      }
    }
  }
  return stats;
}

/**
 * Mint CONTRACT_IDs for the rows that do not carry one yet. The counter is floored at the table's
 * own highest CSC number, so a stale or reset Firestore doc can never re-issue a live id.
 */
async function assignContractIds(rows, deps) {
  const need = rows.filter((r) => r.CONTRACT_ID == null || String(r.CONTRACT_ID).trim() === "");
  if (need.length === 0) return 0;
  const tableId = config.systems.dealSheetTableId;
  const seq = buildSequenceOptionsForTable(tableId);
  if (!seq) throw new Error(`no contractIdByTable entry for ${tableId}`);
  const prefix = seq.prefix;
  const ids = await deps.allocateContractIds(need.length, {
    ...seq,
    minNextValueFn: async () => {
      const rowsMax = await deps.queryObjects(`
        SELECT MAX(SAFE_CAST(REGEXP_EXTRACT(CONTRACT_ID, r'^${prefix}(\\d+)$') AS INT64)) AS m
        FROM ${tableRef(tableId)}`);
      const m = Number(rowsMax?.[0]?.m);
      return Number.isFinite(m) && m > 0 ? m + 1 : null;
    },
  });
  if (ids.length !== need.length) {
    throw new Error(`CONTRACT_ID allocation returned ${ids.length} ids for ${need.length} rows`);
  }
  need.forEach((r, i) => {
    r.CONTRACT_ID = ids[i];
  });
  return need.length;
}

function checkpointStore() {
  const { getCheckpointRef } = require("./firestoreWorkspace");
  return {
    async get(key) {
      const snap = await getCheckpointRef(key).get();
      return snap.exists ? snap.data() : null;
    },
    async set(key, data) {
      await getCheckpointRef(key).set(data, { merge: true });
    },
    async clear(key) {
      await getCheckpointRef(key).delete();
    },
  };
}

function defaultDeps() {
  const bq = require("./bigQueryClient");
  const admin = require("firebase-admin");
  // index.js initializes the app in Cloud Functions; a local run (node -e ...) has to do it here.
  if (admin.apps.length === 0) admin.initializeApp();
  const { allocateContractIds } = require("./contractIdSequence");
  return {
    allocateContractIds,
    fetchPage: (page) => fetchReportPage(page),
    checkpoint: checkpointStore(),
    queryObjects: bq.queryObjects,
    insertAll: bq.insertAll,
    fetchEmployeeDirectoryByEmails: bq.fetchEmployeeDirectoryByEmails,
    fetchDealRecruiterHierarchyByPlacementId: bq.fetchDealRecruiterHierarchyByPlacementId,
    // fetchRunRateCandidates: unset -> fetchRunRateCandidates() over queryObjects.
    loadEntityRules: () => require("./systemsEntityRules").loadEntityRules(),
  };
}

/** Latest stored row for each of the given PLACEMENT_IDs (one page's worth). */
async function fetchLatestRowsForCodes(codes, deps) {
  const out = new Map();
  if (codes.length === 0) return out;
  const inList = codes.map((c) => `'${String(c).replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`).join(", ");
  const rows = await deps.queryObjects(`
    SELECT * EXCEPT(_rn) FROM (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY PLACEMENT_ID ORDER BY LAST_UPDATED DESC) AS _rn
      FROM ${tableRef()}
      WHERE PLACEMENT_ID IN (${inList})
    ) WHERE _rn = 1`);
  for (const r of rows) out.set(String(r.PLACEMENT_ID).trim(), r);
  return out;
}

const isBlankCell = (v) => {
  const p = plainValue(v);
  return p == null || String(p).trim() === "" || ["NA", "N/A", "NULL"].includes(String(p).trim().toUpperCase());
};

/** DELIVERY_POC from the row's final hierarchy (SYSTEMS_DELIVERY_POC_PRIORITY); null when all blank. */
function deliveryPocFor(row) {
  for (const col of SYSTEMS_DELIVERY_POC_PRIORITY) {
    if (!isBlankCell(row[col])) return String(plainValue(row[col])).trim();
  }
  return null;
}

function applyDeliveryPoc(rows) {
  let changed = 0;
  for (const row of rows) {
    const poc = deliveryPocFor(row);
    if (comparable(poc) !== comparable(row.DELIVERY_POC)) changed++;
    row.DELIVERY_POC = poc;
  }
  return changed;
}

const lowerTrim = (v) => String(plainValue(v) ?? "").trim().toLowerCase();
const upperTrim = (v) => String(plainValue(v) ?? "").trim().toUpperCase();
const dateKey = (v) => {
  const m = String(plainValue(v) ?? "").match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : null;
};

/**
 * The run rate row of one deal sheet row, among `candidates` (rows of its entity's run rate with
 * the same email or the same CEIPAL code), the way RR Approve matches: the row linked to this
 * CEIPAL code; else SKU + email (blank SKU: email + START_DATE) among rows not linked to another
 * placement, narrowed by name. Anything but exactly one row is no match.
 */
function matchRunRateRow(row, candidates, target) {
  const code = String(row.PLACEMENT_ID ?? "").trim();
  const linkOf = (r) => String(plainValue(r[target.linkColumn]) ?? "").trim();
  const usable = target.health
    ? candidates.filter((r) => isBlankCell(r.PLACEMENT_ID) && isBlankCell(r.DEAL_SHEET_ID))
    : candidates;
  const linked = usable.filter((r) => code && linkOf(r) === code);
  if (linked.length) return linked.length === 1 ? linked[0] : null;
  const email = lowerTrim(row.CANDIDATE_EMAIL);
  if (!email) return null;
  const sku = isBlankCell(row.SKU_NUMBER) ? null : upperTrim(row.SKU_NUMBER);
  const start = dateKey(row.START_DATE);
  if (!sku && !start) return null;
  let hits = usable.filter(
    (r) =>
      !linkOf(r) &&
      lowerTrim(r.CANDIDATE_EMAIL) === email &&
      (sku ? upperTrim(r.SKU_NUMBER) === sku : dateKey(r.START_DATE) === start)
  );
  if (hits.length > 1) {
    const name = lowerTrim(row.CANDIDATE_NAME).replace(/\s+/g, " ");
    const byName = hits.filter((r) => lowerTrim(r.CANDIDATE_NAME).replace(/\s+/g, " ") === name);
    if (byName.length) hits = byName;
  }
  return hits.length === 1 ? hits[0] : null;
}

function sqlString(v) {
  return `'${String(v).replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

/** Rows of `tableId` with one of `emails` or linked to one of `codes` (one page's worth). */
async function fetchRunRateCandidates(tableId, { codes, emails, linkColumn }, d) {
  const conds = [];
  if (emails.length) conds.push(`LOWER(TRIM(CAST(CANDIDATE_EMAIL AS STRING))) IN (${emails.map(sqlString).join(", ")})`);
  if (codes.length) conds.push(`TRIM(CAST(${linkColumn} AS STRING)) IN (${codes.map(sqlString).join(", ")})`);
  if (!conds.length) return [];
  return d.queryObjects(`SELECT * FROM ${tableRef(tableId)} WHERE ${conds.join(" OR ")}`);
}

/**
 * Fill RUNRATE_CARRY_COLUMNS on `rows` from each row's run rate row (fill-if-empty). Read only;
 * a failed lookup for one run rate is logged and skipped, never failing the page.
 */
async function applyRunRateCarryForward(rows, d) {
  const stats = { matched: 0, cells: 0, lookupErrors: 0 };
  const byEntity = new Map();
  for (const row of rows) {
    const target = RUNRATE_BY_ENTITY[upperTrim(row.ENTITY)];
    if (!target) continue;
    if (!byEntity.has(target)) byEntity.set(target, []);
    byEntity.get(target).push(row);
  }
  for (const [target, group] of byEntity) {
    const emails = [...new Set(group.map((r) => lowerTrim(r.CANDIDATE_EMAIL)).filter(Boolean))];
    const codes = [...new Set(group.map((r) => String(r.PLACEMENT_ID ?? "").trim()).filter(Boolean))];
    let candidates;
    try {
      const fetch = d.fetchRunRateCandidates ?? ((t, o) => fetchRunRateCandidates(t, o, d));
      candidates = await fetch(target.tableId, { codes, emails, linkColumn: target.linkColumn });
    } catch (err) {
      stats.lookupErrors++;
      logError(`[systems sync] run rate carry-forward lookup failed for ${target.tableId}: ${String(err?.message || err).slice(0, 200)}`);
      continue;
    }
    const byEmail = new Map();
    for (const r of candidates || []) {
      for (const k of [lowerTrim(r.CANDIDATE_EMAIL), `#${String(plainValue(r[target.linkColumn]) ?? "").trim()}`]) {
        if (!k || k === "#") continue;
        if (!byEmail.has(k)) byEmail.set(k, new Set());
        byEmail.get(k).add(r);
      }
    }
    for (const row of group) {
      const pool = new Set([
        ...(byEmail.get(lowerTrim(row.CANDIDATE_EMAIL)) || []),
        ...(byEmail.get(`#${String(row.PLACEMENT_ID ?? "").trim()}`) || []),
      ]);
      const hit = matchRunRateRow(row, [...pool], target);
      if (!hit) continue;
      stats.matched++;
      for (const col of RUNRATE_CARRY_COLUMNS) {
        const source = target.health ? HEALTH_RUNRATE_COLUMN_NAMES[col] || col : col;
        if (!(source in hit) || !isBlankCell(row[col]) || isBlankCell(hit[source])) continue;
        row[col] = plainValue(hit[source]);
        stats.cells++;
      }
    }
  }
  return stats;
}

function addInto(target, source) {
  for (const [k, v] of Object.entries(source)) {
    if (typeof v === "number") target[k] = (target[k] ?? 0) + v;
    else if (v && typeof v === "object") addInto((target[k] ??= {}), v);
  }
}

/**
 * Map, diff and (unless dry run) write one page of CEIPAL records. Each page is written as soon as
 * it is processed, so a run that stops part-way keeps everything it already did.
 */
async function processRecords(records, ctx, d) {
  const { mode, dryRun, todayIso, seenInRun } = ctx;
  const stats = {
    fetched: records.length, systems: 0, health: 0, canada: 0, excluded: 0, invalid: 0,
    repeatedInRun: 0, alreadyInTable: 0, inserts: 0, appends: 0, contractIdsNeeded: 0,
    contractIdsMinted: 0, written: 0, changedColumnCounts: {}, hierarchy: {}, columnsNotInTable: {},
  };

  const mappedByCode = new Map();
  for (const rec of records) {
    // The ENTITY (CAD -> CANADA, then the super admin's entity rules, else SYSTEMS). Every entity
    // goes to this table; only test records and rows without a placement code are skipped.
    const cls = classifyCeipalRecord(rec, ctx.rules);
    const statKey = cls === "invalid" || cls === "excluded" ? cls : cls.toLowerCase();
    stats[statKey] = (stats[statKey] ?? 0) + 1;
    if (cls === "invalid" || cls === "excluded") continue;
    const row = mapCeipalRecordToRow(rec, { todayIso, rules: ctx.rules });
    // CEIPAL's order can shift between page requests; a placement already handled in this run is
    // not processed twice.
    if (seenInRun.has(row.PLACEMENT_ID)) {
      stats.repeatedInRun++;
      continue;
    }
    const prev = mappedByCode.get(row.PLACEMENT_ID);
    if (!prev || String(row.__CEIPAL_MODIFIED_ON ?? "") >= String(prev.__CEIPAL_MODIFIED_ON ?? "")) {
      mappedByCode.set(row.PLACEMENT_ID, row);
    }
  }
  for (const code of mappedByCode.keys()) seenInRun.add(code);

  const latestByCode = await fetchLatestRowsForCodes([...mappedByCode.keys()], d);
  stats.alreadyInTable = latestByCode.size;

  const inserts = [];
  const appends = [];
  for (const [code, mapped] of mappedByCode) {
    const latest = latestByCode.get(code);
    if (!latest) {
      if (mode !== "update") inserts.push({ ...mapped });
      continue;
    }
    if (mode === "insert") continue;
    const missing = new Set();
    const changed = diffCeipalColumns(mapped, latest, missing);
    for (const c of missing) stats.columnsNotInTable[c] = (stats.columnsNotInTable[c] ?? 0) + 1;
    if (changed.length === 0) continue;
    for (const c of changed) stats.changedColumnCounts[c] = (stats.changedColumnCounts[c] ?? 0) + 1;
    const carried = {};
    for (const [k, v] of Object.entries(latest)) carried[k] = plainValue(v);
    appends.push({ ...carried, ...mapped });
  }
  stats.inserts = inserts.length;
  stats.appends = appends.length;
  const notInTable = Object.keys(stats.columnsNotInTable);
  if (notInTable.length > 0) {
    logError(
      `[systems sync] mapped columns missing from ${config.systems.dealSheetTableId}, not written or compared: ${notInTable.join(", ")}`
    );
  }

  const rows = [...inserts, ...appends];
  if (rows.length === 0) return { stats, sample: [] };

  stats.hierarchy = await applyRecruiterHierarchy(rows, d);
  stats.runRateCarry = await applyRunRateCarryForward(rows, d);
  stats.deliveryPocChanged = applyDeliveryPoc(rows);
  // Dry runs report how many ids a real run would mint but never touch the counter.
  stats.contractIdsNeeded = rows.filter((r) => r.CONTRACT_ID == null || String(r.CONTRACT_ID).trim() === "").length;

  const toWrite = rows.map((r) => {
    const out = stampRow(r);
    for (const k of Object.keys(out)) if (k.startsWith("__")) delete out[k];
    return out;
  });
  if (dryRun) return { stats, sample: toWrite.slice(0, 3) };

  stats.contractIdsMinted = await assignContractIds(toWrite, d);
  const res = await d.insertAll(toWrite, {
    datasetId: config.datasetId,
    tableId: config.systems.dealSheetTableId,
  });
  stats.written = res?.inserted ?? 0;
  if (stats.written < toWrite.length) {
    logError(`[systems sync] wrote ${stats.written}/${toWrite.length} rows; see BAD_ROWS_SKIPPED above`);
  }
  return { stats, sample: [] };
}

/**
 * Page through the CEIPAL report, writing each page as it goes, with a Firestore page checkpoint
 * (workspaces/run-rate-tool/dealSheetSyncCheckpoints/systems-<mode>) — the same resume model as
 * the Health / Locums insert triggers:
 *   - after every written page the checkpoint holds the next page to fetch;
 *   - a run stops by itself when its time budget is spent (before the function timeout kills it)
 *     and the next run continues from the checkpoint;
 *   - when the last page is done the checkpoint is cleared and the next run starts a fresh cycle
 *     at page 1.
 * Re-processing a page is harmless (inserts skip PLACEMENT_IDs already in the table; appends only
 * happen on a real change), so a kill between the write and the checkpoint save loses nothing.
 * Dry runs neither read nor write the checkpoint.
 *
 * @param {object} [opts] { mode: "insert" | "update" | "all", dryRun, todayIso, label,
 *                          timeBudgetMs, maxPages, resume (default true), checkpointKey }
 * @param {object} [deps] injectable I/O (tests)
 */
async function runSystemsDealSheetSync(opts = {}, deps = {}) {
  const d = { ...defaultDeps(), ...deps };
  const mode = opts.mode ?? "all";
  const dryRun = opts.dryRun === true;
  const label = opts.label ?? `systemsDealSheetSync[${mode}]`;
  const todayIso = opts.todayIso ?? new Date().toISOString().slice(0, 10);
  const timeBudgetMs = opts.timeBudgetMs ?? config.systems.timeBudgetMs;
  const maxPages = opts.maxPages ?? Infinity;
  const checkpointKey = opts.checkpointKey ?? `systems-${mode}`;
  const useCheckpoint = !dryRun && opts.resume !== false;
  const nowMs = d.nowMs ?? (() => Date.now());
  const startedMs = nowMs();

  const checkpoint = useCheckpoint ? await d.checkpoint.get(checkpointKey) : null;
  const startPage = Number(checkpoint?.nextPage) >= 1 ? Math.trunc(Number(checkpoint.nextPage)) : 1;
  const cycleStartedAt = checkpoint?.cycleStartedAt ?? new Date(startedMs).toISOString();

  const summary = {
    mode, dryRun, checkpointKey, startPage, pages: 0, lastPage: null, nextPage: null,
    completedCycle: false, stoppedBy: null, recordCount: null,
    fetched: 0, systems: 0, health: 0, canada: 0, excluded: 0, invalid: 0, repeatedInRun: 0,
    alreadyInTable: 0, inserts: 0, appends: 0, contractIdsNeeded: 0, contractIdsMinted: 0,
    written: 0, changedColumnCounts: {}, hierarchy: {}, columnsNotInTable: {},
  };
  // Entity rules (RR Settings → Entity Rules), read once per run.
  const rules = d.loadEntityRules ? await d.loadEntityRules() : undefined;
  if (rules) summary.entityRulesUpdatedAt = rules.updatedAt ?? (rules.isDefault ? "default" : null);
  const ctx = { mode, dryRun, todayIso, seenInRun: new Set(), rules };
  const samples = [];
  let restartedFromOne = false;
  let prevFirstCode = null;

  logLine(`[${label}] start page=${startPage}${checkpoint ? " (resumed from checkpoint)" : ""} budgetMs=${timeBudgetMs}`);

  for (let page = startPage; ; page++) {
    if (summary.pages >= maxPages) {
      summary.stoppedBy = "maxPages";
      summary.nextPage = page;
      break;
    }
    if (summary.pages > 0 && nowMs() - startedMs > timeBudgetMs) {
      summary.stoppedBy = "timeBudget";
      summary.nextPage = page;
      break;
    }

    const pg = await d.fetchPage(page);
    summary.pages++;
    if (pg.recordCount != null) summary.recordCount = pg.recordCount;

    if (pg.records.length === 0) {
      // A checkpoint past the end (the report shrank, e.g. after switching to "Modified On, last 30
      // days") starts the cycle over in this same run instead of wasting it.
      if (page === startPage && startPage > 1 && !restartedFromOne) {
        logLine(`[${label}] checkpoint page ${page} is past the end of the report; restarting at page 1`);
        restartedFromOne = true;
        page = 0;
        continue;
      }
      summary.completedCycle = true;
      break;
    }

    const firstCode = pg.records[0]?.PlacementCode ?? JSON.stringify(pg.records[0]);
    if (firstCode === prevFirstCode) {
      logError(`[${label}] page ${page} repeated the previous page; ending the cycle`);
      summary.completedCycle = true;
      break;
    }
    prevFirstCode = firstCode;

    const { stats, sample } = await processRecords(pg.records, ctx, d);
    addInto(summary, stats);
    if (samples.length < 3) samples.push(...sample.slice(0, 3 - samples.length));
    summary.lastPage = page;

    const last = pg.hasNext === false || (pg.hasNext == null && pg.records.length < config.ceipal.reportPageLimit);
    if (useCheckpoint && !last) {
      await d.checkpoint.set(checkpointKey, {
        nextPage: page + 1,
        recordCount: summary.recordCount,
        cycleStartedAt,
        updatedAt: new Date(nowMs()).toISOString(),
      });
    }
    logLine(`[${label}] page ${page}${summary.recordCount != null ? `/${Math.ceil(summary.recordCount / config.ceipal.reportPageLimit)}` : ""}: inserts=${stats.inserts} appends=${stats.appends} written=${stats.written}`);
    if (last) {
      summary.completedCycle = true;
      break;
    }
  }

  if (useCheckpoint && summary.completedCycle) await d.checkpoint.clear(checkpointKey);

  if (dryRun) {
    summary.sample = samples;
    logLine(`[${label}] DRY RUN ${JSON.stringify({ ...summary, sample: undefined })}`);
    return summary;
  }
  logLine(`[${label}] done ${JSON.stringify(summary)}`);
  return summary;
}

module.exports = {
  runSystemsDealSheetSync,
  assignContractIds,
  diffCeipalColumns,
  comparable,
  applyRecruiterHierarchy,
  applyRunRateCarryForward,
  applyDeliveryPoc,
  deliveryPocFor,
  matchRunRateRow,
  HIERARCHY_FIELDS,
  RUNRATE_CARRY_COLUMNS,
  RUNRATE_BY_ENTITY,
  SYSTEMS_DELIVERY_POC_PRIORITY,
};
