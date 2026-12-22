/**
 * BigQuery Client
 * Handles BigQuery operations for deal sheet data
 */

const { BigQuery } = require("@google-cloud/bigquery");
const { randomUUID } = require("crypto");
const config = require("./config");
const { logDetail, logError, logLine } = require("./logger");
const { shouldExcludeRowFromBigQuery } = require("./bqRowExclusions");
const {
  readableTableSql,
  placementStartSqlExpr,
  isStartDateSwapTable,
  isStartDateSwapWriteEnabled,
  toStoredStartRowsForTable,
  storedStartSetSqlForNewInitial,
} = require("./startDateSwap");
const {
  ACTIVE_DEAL_SHEET_TABLE_IDS,
  ENDED_DEAL_SHEET_TABLE_IDS,
  resolveActiveDealSheetTableId,
  resolveActiveDealSheetTableIdForRow,
  resolveActiveDealSheetTableIdForDomain,
  rowAllowedInActiveTable,
  TABLE_CYNET_HEALTH,
  resolvePairedActiveTableId,
  resolvePairedEndedTableId,
  resolveRunrateTableIdForDealSheetTable,
} = require("./recruiterDomainTables");
const {
  API_OWNED_COLUMNS,
  PASSIVE_API_OWNED_COLUMNS,
  SYSTEM_CONTROLLED_COLUMNS,
  MANUAL_COLUMNS,
  isDidNotStartPlacementStatus,
  isDidNotAcceptPlacementStatus,
  isTentativeCapturePlacementStatus,
  startDateOnOrAfterUtcMin,
  effectiveMinFilterDate,
  applyEndedPlacementStatusByInitialStart,
  applyFtPaymentTerms,
  applyFtNewHireDateOnFirstInsert,
  canonicalCityZipcode,
} = require("./columnMappings");
const {
  isCynetHealthCanadaRecruiter,
  isCanadaDealSheetRow,
  sanitizeCanadaDealSheetRow,
  CANADA_EXCLUDED_API_OWNED_COLUMNS,
  applyCanadaNlPerDiemCarryForward,
} = require("./canadaDerivedPlacementFields");
const {
  isCynetLocumsRecruiter,
  isLocumsDealSheetRow, sanitizeLocumsDealSheetRow, LOCUMS_EXCLUDED_API_OWNED_COLUMNS,
} = require("./locumsDerivedPlacementFields");
const { buildLocumsContractLookupKey } = require("./locumsRunrateLookup");

/**
 * While Cynet Health Canada is being validated, no log table should accumulate rows keyed on its
 * placements — the deal sheet is deleted and re-synced repeatedly, so those log rows would only have
 * to be cleaned up again (see sql/cleanup_canada_test_rows.sql).
 *
 * This gates the insert-time contract-chain ownership logs, which run inside insertAll and are
 * therefore reached by EVERY insert path (scheduled trigger, manual HTTP, refresh endpoint). The
 * companion switches live in index.js (SYNC_DOMAINS_WITHOUT_AUDIT_LOG_SCANS, for the table-wide
 * scans) and syncService.js (ENRICH_LOG_WRITES_DISABLED_DOMAINS, for the per-row enrich logs).
 *
 * Set to false once Canada's data is trusted; cynet health is unaffected either way.
 */
const LOG_WRITES_DISABLED_FOR_CANADA = true;

/**
 * The exception to LOG_WRITES_DISABLED_FOR_CANADA (Sep 2026): Canada's ownership_change_logs are ON.
 * Canada has no inorganic hierarchy, so this log is the only record of who held a placement's
 * recruiter / onsite AM / CSM / hierarchy seats and from when. Every other Canada log stays off.
 * Companion switch for the scheduled scans: SYNC_DOMAINS_WITH_OWNERSHIP_LOG_SCANS_ONLY (index.js).
 */
const OWNERSHIP_LOG_WRITES_ENABLED_FOR_CANADA = true;

/**
 * Same kill-switch for Locums, on for the same reason (Sep 2026): while the domain is validated its
 * rows are deleted and re-synced repeatedly, so the scheduled trigger must write the deal sheet
 * table ONLY — no ownership, inorganic, additional-cost, termination-reason or rate-change logs.
 *
 * Set to false to let locums back into the log tables; cynet health is unaffected either way.
 */
const LOG_WRITES_DISABLED_FOR_LOCUMS = true;

/**
 * Deal sheet tables left OUT of the ch_rate_change_logs scan.
 *
 * rateChangeLogSyncTrigger is a SEPARATE scheduled function from the per-domain deal sheet triggers,
 * so the domain gates in index.js do not reach it — it scans every active table on its own schedule.
 * Canada is excluded here for the same reason its other log writes are off: its rows are deleted and
 * re-synced repeatedly while the domain is validated.
 *
 * Empty this set (or remove the option at the call sites) to let canada back in.
 */
const RATE_CHANGE_LOG_EXCLUDED_TABLE_IDS = new Set([
  ...(LOG_WRITES_DISABLED_FOR_CANADA
    ? ["cynet_health_canada_deal_sheet", "cynet_health_canada_ended_deal_sheet"]
    : []),
  ...(LOG_WRITES_DISABLED_FOR_LOCUMS
    ? ["cynet_locums_deal_sheet", "cynet_locums_ended_deal_sheet"]
    : []),
]);

/**
 * Columns each DEAL SHEET table does not have — the single source of truth for every query that
 * names columns against one of them.
 *
 * Cynet Health Canada dropped these in Aug 2026 (see sql/migrate_canada_deal_sheet_schema.sql):
 * it has no AVP role (the chain tops out at VP / Sr. VP), no 52-week tenure tracking, and no
 * Conrep client name. Any SQL that hardcodes one of them against the Canada tables fails the whole
 * run with "Unrecognized name: <col>".
 *
 * ALWAYS consult this map when writing a query that names deal-sheet columns and can run against
 * more than one domain table. Cynet health and locums are absent from it and keep every column.
 */
const DEAL_SHEET_MISSING_COLUMNS_BY_TABLE = new Map([
  [
    "cynet_health_canada_deal_sheet",
    new Set([
      "AVP",
      "AVP_EMP_NO",
      "FIFTYTWO_TENURE_RTO_LASTDATE",
      "FIFTYTWO_TENURE_CANDIDATE_STATUS",
      "CLIENT_NAME_IN_CONREP",
    ]),
  ],
  [
    "cynet_health_canada_ended_deal_sheet",
    new Set([
      "AVP",
      "AVP_EMP_NO",
      "FIFTYTWO_TENURE_RTO_LASTDATE",
      "FIFTYTWO_TENURE_CANDIDATE_STATUS",
      "CLIENT_NAME_IN_CONREP",
    ]),
  ],
]);

/**
 * Columns the given deal sheet table does not have.
 *
 * Pass the tableId a query runs against; with no tableId the query spans every active table, so the
 * union of all tables' missing columns is returned (only columns common to all are safe to name).
 *
 * EVERY query that names deal-sheet columns and can run against more than one domain table must
 * filter through this — see canadaSchemaGapGuard.test.js.
 *
 * @param {string} [tableId]
 * @returns {Set<string>}
 */
function resolveDealSheetMissingColumns(tableId) {
  const key = tableId == null ? "" : String(tableId).trim();
  if (key) return DEAL_SHEET_MISSING_COLUMNS_BY_TABLE.get(key) ?? new Set();
  const all = new Set();
  for (const set of DEAL_SHEET_MISSING_COLUMNS_BY_TABLE.values()) {
    for (const col of set) all.add(col);
  }
  return all;
}

// CONTRACT_ID allocation lives entirely in contractIdResolver.js (DEAL rows only) — this module
// only ever reuses an existing id, so it needs neither the sequence nor its options builder.
const { normalizeContractIdOrNull, getContractIdConfigForTable } = require("./contractIdFormat");
const {
  DEAL_RECRUITER_HIERARCHY_TARGETS,
  DESIGNATION_TO_INORGANIC_LOG_COLUMN,
  MANAGED_HIERARCHY_DESIGNATIONS,
  CSM_LEVEL_TARGETS,
  CSM_LEVEL_TO_INORGANIC_COLUMN,
  CSM_HIERARCHY_EXCLUDED_TITLES,
  resolveCsmLevelsFromChain,
  resolveHierarchyColumnForTitle,
  hierarchyTargetForDesignation,
  computeRecruiterHierarchyRoleChanges,
  OWNERSHIP_CHANGE_DIFF_ROLES,
} = require("./recruiterHierarchyDesignations");
const {
  DATA_TEAM_EDITED_BY,
  SYNCED_DATE_COLUMNS,
  filterNewOwnershipLogRows,
  placementFromRow,
  buildOwnershipPlacementIndex,
  resolveOwnershipEffectiveDate,
  changeFieldRoleSpec,
  hierarchySeatRoleSpec,
  buildOwnershipChangeLogRowsFromIndex,
  resolveStoredOwnershipLogDates,
  dateOnly,
} = require("./ownershipChangeLogRules");
const { fetchDepartmentEmployeesByNames, resolveActiveOrManager } = require("./departmentDataStatus");
const { backfillExtensionRehire } = require("./extensionRehire");
const { backfillExtensionRehireNew, EXT_OR_REHIRE_NEW_COLUMN } = require("./extensionRehireNew");
const {
  HIERARCHY_FROZEN_STATUS_PREFIXES,
  isHierarchyFrozenStatus,
  hierarchyOpenStatusSqlPredicate,
} = require("./hierarchyFrozenStatus");
const { backfillClusterRegions, CLUSTER_TRACE_TABLE_ID } = require("./clusterRegionResolver");
const { decideTraceRebuild } = require("./clusterFillSchedule");
// Required lazily inside the wrapper: extensionParentBackfill reads
// EXTENSION_PARENT_DEAL_INHERIT_COLUMNS back off this module, so a top-level require here would be a
// cycle and would see an empty exports object.
let backfillExtensionParentInherit = null;

let bigquery;
const tableFqn = `${config.projectId}.${config.datasetId}.${config.tableId}`;

if (config.serviceAccount.client_email && config.serviceAccount.private_key) {
  bigquery = new BigQuery({
    projectId: config.projectId,
    credentials: {
      client_email: config.serviceAccount.client_email,
      private_key: config.serviceAccount.private_key,
    },
  });
  logDetail(
    `[enriched sync] [BigQuery auth] mode=service_account client_email=${config.serviceAccount.client_email} target_table=${tableFqn}`
  );
} else {
  bigquery = new BigQuery({ projectId: config.projectId });
  logDetail(`[enriched sync] [BigQuery auth] mode=runtime_default target_table=${tableFqn}`);
}

/**
 * Escape a value for embedding inside a single-quoted BigQuery string literal.
 * BigQuery uses BACKSLASH escaping, not SQL-standard doubled quotes — `'O''Brien'` is read as two
 * adjacent literals ("concatenated string literals must be separated by whitespace"), so a value
 * like "St. Mary's" must become 'St. Mary\'s'. Backslash is escaped first so a literal backslash
 * in the value can't form an unintended escape sequence; newline/carriage-return/tab are escaped
 * because an unescaped one would terminate a single-quoted literal. Values with none of these
 * characters (e.g. numeric IDs) pass through unchanged.
 */
function escapeSqlString(value) {
  return String(value)
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'")
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t");
}

/**
 * Run a BigQuery query and return results as objects.
 *
 * maxResults is a PAGE size, not a total row cap, and bigquery.query() resolves with only the FIRST
 * page — so an under-sized value silently drops every row past it. Omit it (the default) to let the
 * client fetch the complete result set; pass a value only when a genuine cap is wanted.
 */
async function queryObjects(sql, maxResults) {
  const options = { query: sql };
  if (Number.isFinite(maxResults) && maxResults > 0) options.maxResults = maxResults;
  const [rows] = await bigquery.query(options);
  return rows;
}

/** Run a DML statement; returns updated/inserted/deleted row count when available. */
async function runDml(sql) {
  const [job] = await bigquery.createQueryJob({ query: sql });
  await job.getQueryResults();
  const query = job.metadata?.statistics?.query || {};
  const stats = query.dmlStats || {};
  // dmlStats is not always on the job metadata; numDmlAffectedRows is (an UPDATE ... FROM UNNEST
  // reported 0 through dmlStats while it changed 41 rows, 2026-12-14).
  return Number(stats.updatedRowCount ?? stats.insertedRowCount ?? stats.deletedRowCount ?? query.numDmlAffectedRows ?? 0);
}

function resolveBqDatasetTable(options = {}) {
  const datasetId =
    typeof options.datasetId === "string" && options.datasetId.trim() !== ""
      ? options.datasetId.trim()
      : config.datasetId;
  const tableId =
    typeof options.tableId === "string" && options.tableId.trim() !== ""
      ? options.tableId.trim()
      : config.tableId;
  return { datasetId, tableId };
}

/**
 * Returns a Set of DEAL_SHEET_ID values that already exist in BigQuery
 */
async function fetchExistingDealSheetIdsSet(dealSheetIds, options = {}) {
  const out = new Set();
  if (!dealSheetIds || dealSheetIds.length === 0) return out;

  const { datasetId, tableId } = resolveBqDatasetTable(options);

  const uniq = [];
  const seen = new Set();
  for (const id of dealSheetIds) {
    if (id == null || String(id).trim() === "") continue;
    const s = String(id).trim();
    if (seen.has(s)) continue;
    seen.add(s);
    uniq.push(s);
  }
  if (uniq.length === 0) return out;

  const chunkSize = 500;
  for (let i = 0; i < uniq.length; i += chunkSize) {
    const chunk = uniq.slice(i, i + chunkSize);
    const inList = chunk.map((v) => `'${escapeSqlString(v)}'`).join(", ");
    const sql = `SELECT CAST(DEAL_SHEET_ID AS STRING) AS deal_sheet_id 
                 FROM ${readableTableSql(config.projectId, datasetId, tableId)} 
                 WHERE CAST(DEAL_SHEET_ID AS STRING) IN (${inList})`;
    const rows = await queryObjects(sql, chunk.length);
    for (const row of rows) {
      const id = row?.deal_sheet_id;
      if (id != null && String(id).trim() !== "") {
        out.add(String(id).trim());
      }
    }
  }
  return out;
}

/**
 * Returns a Set of PLACEMENT_ID values that already exist in BigQuery
 */
async function fetchExistingPlacementIdsSet(placementIds, options = {}) {
  const out = new Set();
  if (!placementIds || placementIds.length === 0) return out;

  const { datasetId, tableId } = resolveBqDatasetTable(options);

  const uniq = [];
  const seen = new Set();
  for (const id of placementIds) {
    if (id == null || String(id).trim() === "") continue;
    const s = String(id).trim();
    if (seen.has(s)) continue;
    seen.add(s);
    uniq.push(s);
  }
  if (uniq.length === 0) return out;

  const chunkSize = 500;
  for (let i = 0; i < uniq.length; i += chunkSize) {
    const chunk = uniq.slice(i, i + chunkSize);
    const inList = chunk.map((v) => `'${escapeSqlString(v)}'`).join(", ");
    const sql = `SELECT CAST(PLACEMENT_ID AS STRING) AS placement_id
                 FROM ${readableTableSql(config.projectId, datasetId, tableId)}
                 WHERE CAST(PLACEMENT_ID AS STRING) IN (${inList})`;
    const rows = await queryObjects(sql, chunk.length);
    for (const row of rows) {
      const id = row?.placement_id;
      if (id != null && String(id).trim() !== "") {
        out.add(String(id).trim());
      }
    }
  }
  return out;
}

/**
 * Returns Map<placementIdString, Set<UPPERCASE placement statuses>> from BigQuery
 */
async function fetchPlacementStatusesByPlacementIds(placementIds, options = {}) {
  const out = new Map();
  if (!placementIds || placementIds.length === 0) return out;

  const { datasetId, tableId } = resolveBqDatasetTable(options);
  const uniq = [];
  const seen = new Set();
  for (const id of placementIds) {
    if (id == null || String(id).trim() === "") continue;
    const s = String(id).trim();
    if (seen.has(s)) continue;
    seen.add(s);
    uniq.push(s);
  }
  if (uniq.length === 0) return out;

  const chunkSize = 500;
  for (let i = 0; i < uniq.length; i += chunkSize) {
    const chunk = uniq.slice(i, i + chunkSize);
    const inList = chunk.map((v) => `'${escapeSqlString(v)}'`).join(", ");
    const sql = `SELECT
      CAST(PLACEMENT_ID AS STRING) AS placement_id,
      UPPER(TRIM(CAST(PLACEMENT_STATUS AS STRING))) AS placement_status
    FROM ${readableTableSql(config.projectId, datasetId, tableId)}
    WHERE CAST(PLACEMENT_ID AS STRING) IN (${inList})`;
    const rows = await queryObjects(sql, chunk.length * 5);
    for (const row of rows) {
      const pid = row?.placement_id;
      if (pid == null || String(pid).trim() === "") continue;
      const key = String(pid).trim();
      const status = row?.placement_status == null ? "" : String(row.placement_status).trim();
      if (!out.has(key)) out.set(key, new Set());
      if (status) out.get(key).add(status);
    }
  }
  return out;
}

/**
 * Returns Map<dealSheetIdString, latest row object> from BigQuery
 */
async function fetchLatestRowsByDealSheetIds(dealSheetIds, options = {}) {
  const out = new Map();
  if (!dealSheetIds || dealSheetIds.length === 0) return out;

  const { datasetId, tableId } = resolveBqDatasetTable(options);
  const uniq = [];
  const seen = new Set();
  for (const id of dealSheetIds) {
    if (id == null || String(id).trim() === "") continue;
    const s = String(id).trim();
    if (seen.has(s)) continue;
    seen.add(s);
    uniq.push(s);
  }
  if (uniq.length === 0) return out;

  const chunkSize = 500;
  for (let i = 0; i < uniq.length; i += chunkSize) {
    const chunk = uniq.slice(i, i + chunkSize);
    const inList = chunk.map((v) => `'${escapeSqlString(v)}'`).join(", ");
    const sql = `SELECT * EXCEPT(_rn)
                 FROM (
                   SELECT
                     *,
                     ROW_NUMBER() OVER (
                       PARTITION BY CAST(DEAL_SHEET_ID AS STRING)
                       ORDER BY LAST_UPDATED DESC NULLS LAST
                     ) AS _rn
                   FROM ${readableTableSql(config.projectId, datasetId, tableId)}
                   WHERE CAST(DEAL_SHEET_ID AS STRING) IN (${inList})
                 )
                 WHERE _rn = 1`;
    const rows = await queryObjects(sql, chunk.length * 2);
    for (const row of rows) {
      const key = row?.DEAL_SHEET_ID == null ? "" : String(row.DEAL_SHEET_ID).trim();
      if (!key) continue;
      out.set(key, row);
    }
  }
  return out;
}

/** Format DATE / wrapper for rate-change log dedupe key segment. */
function formatRateChangeEffectiveDateKey(value) {
  if (value == null || value === "") return "";
  if (value instanceof Date) {
    const y = value.getUTCFullYear();
    const m = String(value.getUTCMonth() + 1).padStart(2, "0");
    const d = String(value.getUTCDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  if (typeof value === "object" && value.value != null) {
    const s = String(value.value);
    return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : "";
  }
  const s = String(value).trim();
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : "";
}

/** Dedupe key: CONTRACT_ID|YYYY-MM-DD (effective date of latest rate-change row). */
function buildRateChangeLogDedupeKey(row) {
  const cid = row?.CONTRACT_ID == null ? "" : String(row.CONTRACT_ID).trim();
  const eff = formatRateChangeEffectiveDateKey(row?.RATE_CHANGE_EFFECTIVE_DATE);
  if (!cid || !eff) return "";
  return `${cid}|${eff}`;
}

/**
 * Rate columns (stored as OLD_<col> / NEW_<col>) that identify one rate-change transition.
 *
 * The CONTRACT_ID|effective-date key alone let the same change be logged again whenever its
 * effective date moved: the date is the latest version's LAST_UPDATED, or the previous placement's
 * END/TENTATIVE_END + 1, and both shift after the change (2026-12-14: ~210 duplicates, e.g.
 * placement 1470148 logged at 2027-02-02 and again at 2026-11-15). A row whose placement already has
 * a log with the same OLD and NEW rates is the same change, whatever its date.
 *
 * GM_BASED_ON_NEW_LOADING_COST is left out: it is recomputed by the sync, and its formula changed.
 */
const RATE_CHANGE_LOG_TRANSITION_COLUMNS = Object.freeze([
  "PROJECT_DURATION",
  "NBO_HOURS",
  "BILLABLE_ORIENTATION_HRS",
  "ADDITIONAL_BONUS",
  "PAY_RATE",
  "W2_PAY_RATE",
  "FINAL_PAY_RATE",
  "FINAL_COST",
  "BILL_RATE",
  "FINAL_BILL_RATE",
  "NET_MARGIN",
  "GROSS_MARGIN",
  "CLIENT_MSP_FEE",
  "WEEKLY_PER_DIEM",
  "GUARANTEED_HOURS",
  "OT_RATE",
  "HOLIDAY_RATE",
  "CALL_BACK_RATE",
  "ON_CALL_RATE",
  "CLIENT_OT_RATE",
  "CLIENT_HOLIDAY_RATE",
  "CLIENT_CALL_BACK_RATE",
  "CLIENT_ON_CALL_RATE",
  "W2_PAY_RATE_NEW",
  "FINAL_PAY_RATE_NEW",
  "FINAL_BILL_RATE_NEW",
  "FINAL_COST_NEW",
  "MARGIN",
  "CALCULATED_MARGIN",
  "GM_OT",
  "GP_PERCENTAGE",
  "TOTAL_BONUS_TAXABLE",
  "TOTAL_BONUS_NON_TAXABLE",
  "WEEKLY_WALLET_MONEY",
]);

function rateChangeLogTransitionNumber(value, col) {
  const raw = value != null && typeof value === "object" && "value" in value ? value.value : value;
  if (raw == null || raw === "") return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  const places = col === "CLIENT_MSP_FEE" ? 4 : 2;
  const f = 10 ** places;
  return Math.round(n * f) / f;
}

function rateChangeLogPlacementKey(row) {
  const raw = row?.PLACEMENT_ID;
  const v = raw != null && typeof raw === "object" && "value" in raw ? raw.value : raw;
  return v == null || String(v).trim() === "" ? "" : String(v).trim();
}

/**
 * True when two log rows record the same transition on the same placement: every OLD_/NEW_ rate
 * column both rows carry is equal (2 decimals; MSP fee 4). A column empty on either side is not
 * compared, so a row written before the Oct 2026 columns existed still matches its newer twin.
 * At least one column must be compared, so two rows with no rates never match.
 */
function rateChangeLogTransitionsMatch(a, b) {
  const pa = rateChangeLogPlacementKey(a);
  if (!pa || pa !== rateChangeLogPlacementKey(b)) return false;
  let compared = 0;
  for (const col of RATE_CHANGE_LOG_TRANSITION_COLUMNS) {
    for (const prefix of ["OLD_", "NEW_"]) {
      const x = rateChangeLogTransitionNumber(a[`${prefix}${col}`], col);
      const y = rateChangeLogTransitionNumber(b[`${prefix}${col}`], col);
      if (x == null || y == null) continue;
      if (x !== y) return false;
      compared++;
    }
  }
  return compared > 0;
}

/**
 * Reads the log rows of these contracts once: the CONTRACT_ID|date keys, and the rows per
 * PLACEMENT_ID for rateChangeLogTransitionsMatch.
 * @returns {Promise<{ keys: Set<string>, byPlacement: Map<string, object[]> }>}
 */
async function fetchExistingRateChangeLogIndex(contractIds, options = {}) {
  const keys = new Set();
  const byPlacement = new Map();
  if (!contractIds || contractIds.length === 0) return { keys, byPlacement };

  const { datasetId, tableId } = resolveBqDatasetTable(options);
  const uniq = [...new Set(contractIds.filter((id) => id != null && String(id).trim() !== "").map((id) => String(id).trim()))];
  const chunkSize = 500;
  for (let i = 0; i < uniq.length; i += chunkSize) {
    const chunk = uniq.slice(i, i + chunkSize);
    const inList = chunk.map((v) => `'${escapeSqlString(v)}'`).join(", ");
    const sql = `SELECT *
                 FROM ${readableTableSql(config.projectId, datasetId, tableId)}
                 WHERE CAST(CONTRACT_ID AS STRING) IN (${inList})`;
    const rows = await queryObjects(sql, chunk.length * 20);
    for (const row of rows) {
      const key = buildRateChangeLogDedupeKey(row);
      if (key) keys.add(key);
      const pid = rateChangeLogPlacementKey(row);
      if (!pid) continue;
      if (!byPlacement.has(pid)) byPlacement.set(pid, []);
      byPlacement.get(pid).push(row);
    }
  }
  return { keys, byPlacement };
}

/**
 * Sets every ch_rate_change_logs row's PLACEMENT_STATUS to its placement's current status: the
 * latest row (LAST_UPDATED) for that PLACEMENT_ID across the active and ended deal sheets the log
 * is built from.
 *
 * Log rows are insert-only, so until 2026-12-14 a row kept the status of the day it was written
 * (placement 1470148 stayed BOOKED after it STARTED; ~1,250 rows were stale). A blank current status
 * never overwrites the log.
 * @returns {Promise<number>} rows updated
 */
async function refreshRateChangeLogPlacementStatus(options = {}) {
  const { datasetId: logDatasetId, tableId: logTableId } = resolveBqDatasetTable({
    datasetId: options.datasetId || config.rateChangeLogDatasetId,
    tableId: options.tableId || config.rateChangeLogTableId,
  });
  const dealSheetDatasetId =
    typeof options.dealSheetDatasetId === "string" && options.dealSheetDatasetId.trim() !== ""
      ? options.dealSheetDatasetId.trim()
      : config.datasetId;
  const sourceTables = [...ACTIVE_DEAL_SHEET_TABLE_IDS, ...ENDED_DEAL_SHEET_TABLE_IDS].filter(
    (t) => !RATE_CHANGE_LOG_EXCLUDED_TABLE_IDS.has(t)
  );
  if (sourceTables.length === 0) return 0;
  const union = sourceTables
    .map(
      (t) =>
        `SELECT CAST(PLACEMENT_ID AS STRING) AS pid, PLACEMENT_STATUS, LAST_UPDATED ` +
        `FROM ${readableTableSql(config.projectId, dealSheetDatasetId, t)} WHERE PLACEMENT_ID IS NOT NULL`
    )
    .join("\n      UNION ALL\n      ");
  const sql = `UPDATE \`${config.projectId}.${logDatasetId}.${logTableId}\` l
    SET PLACEMENT_STATUS = cur.PLACEMENT_STATUS
    FROM (
      SELECT pid, PLACEMENT_STATUS FROM (
      ${union}
      )
      QUALIFY ROW_NUMBER() OVER (PARTITION BY pid ORDER BY LAST_UPDATED DESC NULLS LAST) = 1
    ) cur
    WHERE CAST(l.PLACEMENT_ID AS STRING) = cur.pid
      AND NULLIF(TRIM(cur.PLACEMENT_STATUS), '') IS NOT NULL
      AND IFNULL(l.PLACEMENT_STATUS, '') != cur.PLACEMENT_STATUS`;
  const updated = await (options.runDml ?? runDml)(sql);
  logDetail(
    `[rate-change logs] PLACEMENT_STATUS refresh: updated=${updated} sources=${sourceTables.join(",")} log=${logDatasetId}.${logTableId}`
  );
  return updated;
}

/**
 * Returns Set of "<CONTRACT_ID>|<YYYY-MM-DD>" keys already present in the log table.
 */
async function fetchExistingRateChangeLogContractKeysSet(contractIds, options = {}) {
  const out = new Set();
  if (!contractIds || contractIds.length === 0) return out;

  const { datasetId, tableId } = resolveBqDatasetTable(options);
  const uniq = [];
  const seen = new Set();
  for (const id of contractIds) {
    if (id == null || String(id).trim() === "") continue;
    const s = String(id).trim();
    if (seen.has(s)) continue;
    seen.add(s);
    uniq.push(s);
  }
  if (uniq.length === 0) return out;

  const chunkSize = 500;
  for (let i = 0; i < uniq.length; i += chunkSize) {
    const chunk = uniq.slice(i, i + chunkSize);
    const inList = chunk.map((v) => `'${escapeSqlString(v)}'`).join(", ");
    const sql = `SELECT CONTRACT_ID, RATE_CHANGE_EFFECTIVE_DATE
                 FROM ${readableTableSql(config.projectId, datasetId, tableId)}
                 WHERE CAST(CONTRACT_ID AS STRING) IN (${inList})`;
    const rows = await queryObjects(sql, chunk.length * 5);
    for (const row of rows) {
      const key = buildRateChangeLogDedupeKey(row);
      if (key) out.add(key);
    }
  }
  return out;
}

function stripRateChangeHistoryMetaFields(row) {
  if (!row || typeof row !== "object") return row;
  const out = { ...row };
  delete out._global_rn;
  delete out._table_rn;
  delete out._src_table;
  delete out._src;
  delete out.rn;
  return out;
}

/**
 * Returns Map<contractIdStr, { latest, previous }> for CONTRACT_IDs whose latest row
 * has RATE_CHANGE='YES' and at least one prior row exists (rate-change event).
 */
/**
 * Build schema-safe `SELECT ... UNION ALL` parts across the active domain deal-sheet tables. Those
 * tables have divergent schemas, so a plain `SELECT *` UNION breaks on column-count mismatch. This
 * projects the SUPERSET of columns (health table's ordinal order first, then any table-only columns)
 * and emits `CAST(NULL AS <type>) AS col` for columns a table doesn't have — so every branch has the
 * same columns in the same order, and downstream `SELECT *` code still sees every field.
 * @param {string} datasetId
 * @param {string} [whereClause] optional predicate appended per branch (e.g. "CONTRACT_ID IS NOT NULL")
 * @returns {Promise<string[]>}
 */
async function buildActiveDealSheetSchemaSafeUnionParts(datasetId, whereClause = "", options = {}) {
  // Callers can leave a domain's table out entirely (rate-change logs do this for canada while that
  // domain is being validated). Defaults to all three tables, so existing callers are unaffected.
  const excluded =
    options.excludeTableIds instanceof Set
      ? options.excludeTableIds
      : new Set(Array.isArray(options.excludeTableIds) ? options.excludeTableIds : []);
  const tableIds = ACTIVE_DEAL_SHEET_TABLE_IDS.filter((t) => !excluded.has(t));
  if (tableIds.length === 0) return [];

  const inList = tableIds.map((t) => `'${escapeSqlString(t)}'`).join(", ");
  const metaSql = `SELECT table_name, column_name, data_type, ordinal_position
                   FROM \`${config.projectId}.${datasetId}.INFORMATION_SCHEMA.COLUMNS\`
                   WHERE table_name IN (${inList})`;
  const metaRows = await queryObjects(metaSql, 100000);

  const colsByTable = new Map();
  const typeByCol = new Map();
  const healthOrdinal = new Map();
  for (const t of tableIds) colsByTable.set(t, new Set());
  for (const r of metaRows) {
    const t = r?.table_name;
    const c = r?.column_name;
    if (t == null || c == null || !colsByTable.has(t)) continue;
    colsByTable.get(t).add(c);
    if (!typeByCol.has(c)) typeByCol.set(c, String(r.data_type || "STRING"));
    if (t === tableIds[0]) healthOrdinal.set(c, Number(r.ordinal_position));
  }

  const orderedCols = [...typeByCol.keys()].sort((a, b) => {
    const oa = healthOrdinal.has(a) ? healthOrdinal.get(a) : Number.MAX_SAFE_INTEGER;
    const ob = healthOrdinal.has(b) ? healthOrdinal.get(b) : Number.MAX_SAFE_INTEGER;
    if (oa !== ob) return oa - ob;
    return a < b ? -1 : a > b ? 1 : 0;
  });

  const where = whereClause && whereClause.trim() !== "" ? ` WHERE ${whereClause}` : "";
  return tableIds.map((t) => {
    const have = colsByTable.get(t);
    const proj = orderedCols.map((c) =>
      have.has(c) ? `\`${c}\`` : `CAST(NULL AS ${typeByCol.get(c)}) AS \`${c}\``
    );
    return `SELECT ${proj.join(", ")}, '${escapeSqlString(t)}' AS _src `
      + `FROM ${readableTableSql(config.projectId, datasetId, t)}${where}`;
  });
}

async function fetchContractRateChangePairsFromActive(options = {}) {
  const out = new Map();
  const datasetId =
    typeof options.datasetId === "string" && options.datasetId.trim() !== ""
      ? options.datasetId.trim()
      : config.datasetId;

  // The 3 active domain tables have DIVERGENT schemas (different column sets/counts), so a plain
  // `SELECT *` UNION ALL fails with a column-count mismatch. Build a schema-safe union: project the
  // SUPERSET of columns (health ordinal order), and for any column a given table lacks, emit a typed
  // NULL so every UNION branch has identical columns. Robust to future per-table schema drift.
  const unionParts = await buildActiveDealSheetSchemaSafeUnionParts(
    datasetId,
    "CONTRACT_ID IS NOT NULL",
    // Canada is excluded while it is being validated — no ch_rate_change_logs row should be
    // keyed on a placement that is about to be deleted and re-synced.
    { excludeTableIds: RATE_CHANGE_LOG_EXCLUDED_TABLE_IDS }
  );

  const sql = `WITH all_rows AS (
                 ${unionParts.join("\n                 UNION ALL\n                 ")}
               ),
               ranked AS (
                 SELECT
                   *,
                   ROW_NUMBER() OVER (
                     PARTITION BY CONTRACT_ID
                     ORDER BY LAST_UPDATED DESC NULLS LAST
                   ) AS rn
                 FROM all_rows
               ),
               yes_contracts AS (
                 SELECT DISTINCT CONTRACT_ID
                 FROM ranked
                 WHERE rn = 1 AND UPPER(TRIM(CAST(RATE_CHANGE AS STRING))) = 'YES'
               )
               SELECT * FROM ranked
               WHERE rn <= 2
                 AND CONTRACT_ID IN (SELECT CONTRACT_ID FROM yes_contracts)`;

  const rows = await queryObjects(sql, 100000);
  for (const raw of rows) {
    const key = raw?.CONTRACT_ID == null ? "" : String(raw.CONTRACT_ID).trim();
    if (!key) continue;
    const rn = Number(raw.rn);
    const cleaned = stripRateChangeHistoryMetaFields(raw);
    if (!out.has(key)) {
      out.set(key, { latest: null, previous: null });
    }
    const slot = out.get(key);
    if (rn === 1) slot.latest = cleaned;
    else if (rn === 2) slot.previous = cleaned;
  }

  for (const [key, pair] of [...out.entries()]) {
    if (!pair.latest || !pair.previous) out.delete(key);
  }

  logDetail(
    `[rate-change logs BQ scan] fetchContractRateChangePairsFromActive dataset=${datasetId} pairs=${out.size}`
  );
  return out;
}

/**
 * Returns Map<dealSheetIdString, { latest, previous }> across all active domain tables.
 * latest = most recent row by LAST_UPDATED; previous = second most recent (or null).
 */
async function fetchLatestTwoRowsByDealSheetIdsAcrossActive(dealSheetIds, options = {}) {
  const out = new Map();
  if (!dealSheetIds || dealSheetIds.length === 0) return out;

  const datasetId =
    typeof options.datasetId === "string" && options.datasetId.trim() !== ""
      ? options.datasetId.trim()
      : config.datasetId;

  const uniq = [];
  const seen = new Set();
  for (const id of dealSheetIds) {
    if (id == null || String(id).trim() === "") continue;
    const s = String(id).trim();
    if (seen.has(s)) continue;
    seen.add(s);
    uniq.push(s);
  }
  if (uniq.length === 0) return out;

  const unionParts = ACTIVE_DEAL_SHEET_TABLE_IDS.map((tableId) => {
    const fqn = readableTableSql(config.projectId, datasetId, tableId);
    const src = escapeSqlString(tableId);
    return `SELECT * EXCEPT(_table_rn)
            FROM (
              SELECT
                *,
                '${src}' AS _src_table,
                ROW_NUMBER() OVER (
                  PARTITION BY CAST(DEAL_SHEET_ID AS STRING)
                  ORDER BY LAST_UPDATED DESC NULLS LAST
                ) AS _table_rn
              FROM ${fqn}
              WHERE CAST(DEAL_SHEET_ID AS STRING) IN UNNEST(@ids)
            )
            WHERE _table_rn <= 2`;
  });

  const chunkSize = 500;
  for (let i = 0; i < uniq.length; i += chunkSize) {
    const chunk = uniq.slice(i, i + chunkSize);
    const sql = `SELECT * EXCEPT(_global_rn)
                 FROM (
                   SELECT
                     *,
                     ROW_NUMBER() OVER (
                       PARTITION BY CAST(DEAL_SHEET_ID AS STRING)
                       ORDER BY LAST_UPDATED DESC NULLS LAST
                     ) AS _global_rn
                   FROM (
                     ${unionParts.join("\n                     UNION ALL\n                     ")}
                   )
                 )
                 WHERE _global_rn <= 2`;

    const [rows] = await bigquery.query({
      query: sql,
      params: { ids: chunk },
    });

    for (const raw of rows) {
      const key = raw?.DEAL_SHEET_ID == null ? "" : String(raw.DEAL_SHEET_ID).trim();
      if (!key) continue;
      const rn = Number(raw._global_rn);
      const cleaned = stripRateChangeHistoryMetaFields(raw);
      if (!out.has(key)) {
        out.set(key, { latest: null, previous: null });
      }
      const slot = out.get(key);
      if (rn === 1) slot.latest = cleaned;
      else if (rn === 2) slot.previous = cleaned;
    }
  }

  return out;
}

function buildDealSheetPlacementCompositeKey(dealSheetId, placementId) {
  const dsid = dealSheetId == null ? "" : String(dealSheetId).trim();
  const pid = placementId == null ? "" : String(placementId).trim();
  if (!dsid || !pid) return "";
  return `${dsid}|${pid}`;
}

/**
 * Triple-key (DEAL_SHEET_ID|PLACEMENT_ID|ADDITIONAL_COST_ID) used for log dedupe lookup.
 * All three components must be present for a valid key; missing parts yield "".
 */
function buildAdditionalCostLogCompositeKey(dealSheetId, placementId, additionalCostId) {
  const dsid = dealSheetId == null ? "" : String(dealSheetId).trim();
  const pid = placementId == null ? "" : String(placementId).trim();
  const cid = additionalCostId == null ? "" : String(additionalCostId).trim();
  if (!dsid || !pid || !cid) return "";
  return `${dsid}|${pid}|${cid}`;
}

/**
 * Returns Map<"DEAL_SHEET_ID|PLACEMENT_ID|ADDITIONAL_COST_ID", latest log row> from
 * the additional-cost log table. Used to skip writing unchanged snapshots.
 */
async function fetchLatestAdditionalCostLogRowsByKeys(logRows, options = {}) {
  const out = new Map();
  if (!logRows || logRows.length === 0) return out;

  const { datasetId, tableId } = resolveBqDatasetTable(options);
  const tripleMap = new Map();
  for (const row of logRows) {
    const dsid = row?.DEAL_SHEET_ID == null ? "" : String(row.DEAL_SHEET_ID).trim();
    const pid = row?.PLACEMENT_ID == null ? "" : String(row.PLACEMENT_ID).trim();
    const cid = row?.ADDITIONAL_COST_ID == null ? "" : String(row.ADDITIONAL_COST_ID).trim();
    const key = buildAdditionalCostLogCompositeKey(dsid, pid, cid);
    if (!key || tripleMap.has(key)) continue;
    tripleMap.set(key, { dsid, pid, cid });
  }
  const triples = Array.from(tripleMap.values());
  if (!triples.length) return out;

  const chunkSize = 200;
  for (let i = 0; i < triples.length; i += chunkSize) {
    const chunk = triples.slice(i, i + chunkSize);
    const wherePairs = chunk
      .map(
        ({ dsid, pid, cid }) =>
          `(CAST(DEAL_SHEET_ID AS STRING) = '${escapeSqlString(dsid)}' AND ` +
          `CAST(PLACEMENT_ID AS STRING) = '${escapeSqlString(pid)}' AND ` +
          `CAST(ADDITIONAL_COST_ID AS STRING) = '${escapeSqlString(cid)}')`
      )
      .join(" OR ");
    const sql = `SELECT * EXCEPT(_rn)
                 FROM (
                   SELECT
                     *,
                     ROW_NUMBER() OVER (
                       PARTITION BY CAST(DEAL_SHEET_ID AS STRING), CAST(PLACEMENT_ID AS STRING), CAST(ADDITIONAL_COST_ID AS STRING)
                       ORDER BY LAST_UPDATED DESC NULLS LAST
                     ) AS _rn
                   FROM ${readableTableSql(config.projectId, datasetId, tableId)}
                   WHERE ${wherePairs}
                 )
                 WHERE _rn = 1`;
    // No maxResults cap: the query is already ROW_NUMBER()-filtered to _rn = 1, so it returns at
    // most one row per key. A cap here can only truncate the baseline set, and a missing baseline
    // makes the append-on-change gate treat an existing placement as new and re-append it.
    const dbRows = await queryObjects(sql);
    for (const row of dbRows) {
      const key = buildAdditionalCostLogCompositeKey(
        row?.DEAL_SHEET_ID,
        row?.PLACEMENT_ID,
        row?.ADDITIONAL_COST_ID
      );
      if (!key) continue;
      out.set(key, row);
    }
  }
  return out;
}

/**
 * Pair-key (PLACEMENT_ID|TERMINATION_DETAIL_ID) used for termination log dedupe lookup.
 */
function buildTerminationReasonLogCompositeKey(placementId, terminationDetailId) {
  const pid = placementId == null ? "" : String(placementId).trim();
  const tid = terminationDetailId == null ? "" : String(terminationDetailId).trim();
  if (!pid || !tid) return "";
  return `${pid}|${tid}`;
}

/**
 * Returns Map<"PLACEMENT_ID|TERMINATION_DETAIL_ID", latest log row> from termination log table.
 */
async function fetchLatestTerminationReasonLogRowsByKeys(logRows, options = {}) {
  const out = new Map();
  if (!logRows || logRows.length === 0) return out;

  const { datasetId, tableId } = resolveBqDatasetTable(options);
  const pairMap = new Map();
  for (const row of logRows) {
    const key = buildTerminationReasonLogCompositeKey(row?.PLACEMENT_ID, row?.TERMINATION_DETAIL_ID);
    if (!key || pairMap.has(key)) continue;
    pairMap.set(key, {
      pid: row?.PLACEMENT_ID == null ? "" : String(row.PLACEMENT_ID).trim(),
      tid: row?.TERMINATION_DETAIL_ID == null ? "" : String(row.TERMINATION_DETAIL_ID).trim(),
    });
  }
  const pairs = Array.from(pairMap.values());
  if (!pairs.length) return out;

  const chunkSize = 200;
  for (let i = 0; i < pairs.length; i += chunkSize) {
    const chunk = pairs.slice(i, i + chunkSize);
    const wherePairs = chunk
      .map(
        ({ pid, tid }) =>
          `(CAST(PLACEMENT_ID AS STRING) = '${escapeSqlString(pid)}' AND ` +
          `CAST(TERMINATION_DETAIL_ID AS STRING) = '${escapeSqlString(tid)}')`
      )
      .join(" OR ");
    const sql = `SELECT * EXCEPT(_rn)
                 FROM (
                   SELECT
                     *,
                     ROW_NUMBER() OVER (
                       PARTITION BY CAST(PLACEMENT_ID AS STRING), CAST(TERMINATION_DETAIL_ID AS STRING)
                       ORDER BY LAST_UPDATED DESC NULLS LAST
                     ) AS _rn
                   FROM ${readableTableSql(config.projectId, datasetId, tableId)}
                   WHERE ${wherePairs}
                 )
                 WHERE _rn = 1`;
    // No maxResults cap: the query is already ROW_NUMBER()-filtered to _rn = 1, so it returns at
    // most one row per key. A cap here can only truncate the baseline set, and a missing baseline
    // makes the append-on-change gate treat an existing placement as new and re-append it.
    const dbRows = await queryObjects(sql);
    for (const row of dbRows) {
      const key = buildTerminationReasonLogCompositeKey(row?.PLACEMENT_ID, row?.TERMINATION_DETAIL_ID);
      if (!key) continue;
      out.set(key, row);
    }
  }
  return out;
}

/**
 * Returns Map<"DEAL_SHEET_ID|PLACEMENT_ID", latest row object> from BigQuery
 */
async function fetchLatestRowsByDealSheetPlacementPairs(rows, options = {}) {
  const out = new Map();
  if (!rows || rows.length === 0) return out;

  const { datasetId, tableId } = resolveBqDatasetTable(options);
  const pairMap = new Map();
  for (const row of rows) {
    const dsid = row?.DEAL_SHEET_ID == null ? "" : String(row.DEAL_SHEET_ID).trim();
    const pid = row?.PLACEMENT_ID == null ? "" : String(row.PLACEMENT_ID).trim();
    const key = buildDealSheetPlacementCompositeKey(dsid, pid);
    if (!key || pairMap.has(key)) continue;
    pairMap.set(key, { dsid, pid });
  }
  const pairs = Array.from(pairMap.values());
  if (!pairs.length) return out;

  const chunkSize = 300;
  for (let i = 0; i < pairs.length; i += chunkSize) {
    const chunk = pairs.slice(i, i + chunkSize);
    const wherePairs = chunk
      .map(
        ({ dsid, pid }) =>
          `(CAST(DEAL_SHEET_ID AS STRING) = '${escapeSqlString(dsid)}' AND CAST(PLACEMENT_ID AS STRING) = '${escapeSqlString(pid)}')`
      )
      .join(" OR ");
    const sql = `SELECT * EXCEPT(_rn)
                 FROM (
                   SELECT
                     *,
                     ROW_NUMBER() OVER (
                       PARTITION BY CAST(DEAL_SHEET_ID AS STRING), CAST(PLACEMENT_ID AS STRING)
                       ORDER BY LAST_UPDATED DESC NULLS LAST
                     ) AS _rn
                   FROM ${readableTableSql(config.projectId, datasetId, tableId)}
                   WHERE ${wherePairs}
                 )
                 WHERE _rn = 1`;
    // No maxResults cap: the query is already ROW_NUMBER()-filtered to _rn = 1, so it returns at
    // most one row per key. A cap here can only truncate the baseline set, and a missing baseline
    // makes the append-on-change gate treat an existing placement as new and re-append it.
    const dbRows = await queryObjects(sql);
    for (const row of dbRows) {
      const key = buildDealSheetPlacementCompositeKey(row?.DEAL_SHEET_ID, row?.PLACEMENT_ID);
      if (!key) continue;
      out.set(key, row);
    }
  }
  return out;
}

function normalizeForCompare(value) {
  const sanitized = sanitizeValueForStreamingInsert(value);
  if (sanitized == null) return null;
  if (typeof sanitized === "number") {
    return Number.isNaN(sanitized) ? null : `num:${String(Number(sanitized))}`;
  }
  if (typeof sanitized === "boolean") return sanitized;
  if (typeof sanitized === "string") {
    const trimmed = sanitized.trim();
    if (trimmed === "") return null;

    // Normalize numeric-equivalent strings (e.g. "100.0" vs 100).
    if (/^[+-]?\d+(\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (!Number.isNaN(n)) return `num:${String(Number(n))}`;
    }

    // Normalize common timestamp/date string formats into stable UTC ISO.
    const maybeIsoUtc = trimmed
      .replace(/\s+UTC$/i, "Z")
      .replace(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2}(?:\.\d+)?)Z$/, "$1T$2Z")
      .replace(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/, "$1T$2Z");
    if (/^\d{4}-\d{2}-\d{2}(?:T|\s)\d{2}:\d{2}:\d{2}/.test(trimmed) || /\sUTC$/i.test(trimmed)) {
      const parsedMs = Date.parse(maybeIsoUtc);
      if (!Number.isNaN(parsedMs)) return `dt:${new Date(parsedMs).toISOString()}`;
    }

    return trimmed;
  }
  if (Array.isArray(sanitized)) {
    return JSON.stringify(sanitized.map((item) => normalizeForCompare(item)));
  }
  if (typeof sanitized === "object") {
    const entries = Object.entries(sanitized)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => [k, normalizeForCompare(v)]);
    return JSON.stringify(Object.fromEntries(entries));
  }
  return String(sanitized);
}

/**
 * True when a column must be ignored for this row's domain, because the domain's table has no such
 * column. Canada is keyed on the row (CLIENT_STATE province); locums still on the recruiter email.
 */
function shouldSkipDomainExcludedApiOwnedColumn(row, key) {
  if (isCanadaDealSheetRow(row) && CANADA_EXCLUDED_API_OWNED_COLUMNS.has(key)) return true;
  // On the ROW, not the email: a GOV-desk row (@cynethealth.com, OFFERING=LOCUMS) lives in the
  // locums table, so the same columns must be excluded from its append compare.
  if (isLocumsDealSheetRow(row) && LOCUMS_EXCLUDED_API_OWNED_COLUMNS.has(key)) return true;
  return false;
}

/**
 * CITY_ZIPCODE changed shape on 2026-12-21 ("10016 New York City" → "New York City, 10016"): both
 * shapes compare equal, so the format change alone never appends a new update row.
 */
function compareValueForApiOwnedColumn(key, value) {
  return key === "CITY_ZIPCODE" ? canonicalCityZipcode(value) : value;
}

function hasBusinessColumnChanges(incomingRow, existingRow, ignoreFieldsSet) {
  if (!existingRow) return true;
  // NL: a defaulted per diem yields to the stored (possibly hand-edited) one before comparing.
  incomingRow = applyCanadaNlPerDiemCarryForward(incomingRow, existingRow);
  const isDomainTypeDerived =
    isCanadaDealSheetRow(incomingRow) || isLocumsDealSheetRow(incomingRow);
  if (isDomainTypeDerived) {
    if (normalizeForCompare(incomingRow?.PAYMENT_TYPE) !== normalizeForCompare(existingRow?.PAYMENT_TYPE)) {
      return true;
    }
  }
  for (const key of API_OWNED_COLUMNS) {
    if (ignoreFieldsSet && ignoreFieldsSet.has(key)) continue;
    // CANDIDATE_STATUS / PROVIDER_TYPE alone never append; they ride along with a real change.
    if (PASSIVE_API_OWNED_COLUMNS.has(key)) continue;
    if (shouldSkipDomainExcludedApiOwnedColumn(incomingRow, key)) continue;
    const incomingVal = normalizeForCompare(compareValueForApiOwnedColumn(key, incomingRow?.[key]));
    const existingVal = normalizeForCompare(compareValueForApiOwnedColumn(key, existingRow?.[key]));
    // CONTRACT_ID is a Cynet-internal identity resolved INSIDE the insert pipeline (reused from the
    // existing row), so a freshly-enriched incoming row still has it null at compare time. Treat
    // "incoming null vs baseline populated" as unchanged — otherwise every update refresh sees a
    // false CONTRACT_ID change and re-appends a 0-diff row forever. A genuine reassignment (both
    // non-null and different) is still detected.
    // NOTE: START_DATE/END_DATE for DID NOT ACCEPT/START rows are NOT special-cased here — the refresh
    // applies applyDidNotAcceptDateOverrides to the compare row first, so the gate already sees the
    // final dates (see refreshPlacementRecordToBigQuery). Extensions keep their own START_DATE.
    if (key === "CONTRACT_ID" && incomingVal == null && existingVal != null) continue;
    if (incomingVal !== existingVal) return true;
  }
  if (!config.newHireDateFreezeEnabled) {
    const dealType = incomingRow?.DEAL_TYPE == null
      ? ""
      : String(incomingRow.DEAL_TYPE).trim().toUpperCase();
    if (dealType === "DEAL") {
      const incomingNhd = normalizeForCompare(incomingRow?.NEW_HIRE_DATE);
      const existingNhd = normalizeForCompare(existingRow?.NEW_HIRE_DATE);
      if (incomingNhd !== existingNhd) return true;
    }
  }
  if (!config.submissionDateFreezeEnabled) {
    const incomingSub = normalizeForCompare(incomingRow?.SUBMISSION_DATE);
    const existingSub = normalizeForCompare(existingRow?.SUBMISSION_DATE);
    if (incomingSub !== existingSub) return true;
  }
  if (!config.extensionDateFreezeEnabled) {
    const dealType = incomingRow?.DEAL_TYPE == null
      ? ""
      : String(incomingRow.DEAL_TYPE).trim().toUpperCase();
    if (dealType === "EXTENSION") {
      const incomingEd = normalizeForCompare(incomingRow?.EXTENSION_DATE);
      const existingEd = normalizeForCompare(existingRow?.EXTENSION_DATE);
      if (incomingEd !== existingEd) return true;
    }
  }
  if (isDidNotStartPlacementStatus(incomingRow?.PLACEMENT_STATUS)) {
    const incomingTent = normalizeForCompare(incomingRow?.TENTATIVE_END_DATE);
    const existingTent = normalizeForCompare(existingRow?.TENTATIVE_END_DATE);
    if (incomingTent !== existingTent) return true;
  }
  if (hasLiveTentativeEndDateChange(incomingRow, existingRow)) return true;
  // PREVIOUS_RECRUITER_* is no longer written to the deal sheet, so there is no fill-when-empty
  // append to force here — a recruiter handover already shows up as an ASSIGNMENT_RECRUITER_EMAIL
  // change in the business-column comparison above.
  return false;
}

/** Default first-row allowlist for append-on-change mode when DEAL_SHEET_ID has no baseline in BigQuery */
const DEFAULT_FIRST_INSERT_PLACEMENT_STATUSES = ["STARTED", "BOOKED"];

/**
 * Build Set of uppercase placement statuses allowed for the first insert per DEAL_SHEET_ID.
 * @param {object} options - insert batch options; supports `first_insert_placement_status_allowlist` as string (CSV) or string[]
 */
function resolveFirstInsertPlacementAllowlist(options = {}) {
  const raw = options.first_insert_placement_status_allowlist;
  if (Array.isArray(raw)) {
    const set = new Set();
    for (const x of raw) {
      const k = String(x || "").trim().toUpperCase();
      if (k) set.add(k);
    }
    return set.size > 0 ? set : new Set(DEFAULT_FIRST_INSERT_PLACEMENT_STATUSES);
  }
  if (typeof raw === "string" && raw.trim() !== "") {
    const set = new Set();
    for (const part of raw.split(",")) {
      const k = part.trim().toUpperCase();
      if (k) set.add(k);
    }
    return set.size > 0 ? set : new Set(DEFAULT_FIRST_INSERT_PLACEMENT_STATUSES);
  }
  return new Set(DEFAULT_FIRST_INSERT_PLACEMENT_STATUSES);
}

function placementStatusAllowsFirstInsert(placementStatus, allowSet) {
  const key = placementStatus == null ? "" : String(placementStatus).trim().toUpperCase();
  return key !== "" && allowSet.has(key);
}

function normalizeMoveRunrate(value) {
  if (value == null) return null;
  const key = String(value).trim().toUpperCase();
  if (!key) return null;
  if (key === "TRUE") return "TRUE";
  if (key === "FALSE") return "FALSE";
  return null;
}

function applyMoveRunrateAppendOverride(incomingRow, baselineRow) {
  const baseline = normalizeMoveRunrate(baselineRow?.MOVE_RUNRATE);
  if (baseline === "TRUE") {
    return { row: { ...incomingRow, MOVE_RUNRATE: "FALSE" }, forcedFalse: true, keptNull: false };
  }
  if (baseline == null) {
    return { row: { ...incomingRow, MOVE_RUNRATE: null }, forcedFalse: false, keptNull: true };
  }
  return { row: incomingRow, forcedFalse: false, keptNull: false };
}

/**
 * For real update appends (baseline exists + business fields changed), clear rejected flag.
 * Keeps new/baseline insert rows untouched.
 */
function applyIsRejectedResetForChangedUpdate(incomingRow, baselineRow) {
  if (!baselineRow || !incomingRow || typeof incomingRow !== "object") return incomingRow;
  return { ...incomingRow, IS_REJECTED: "False" };
}

/**
 * Carry the baseline CONTRACT_ID onto an update-append row.
 *
 * A placement's contract identity is decided ONCE, at its first insert, and is immutable from then
 * on: ch_rate_change_logs / ownership_change_logs / ch_termination_reason_logs are all keyed on it,
 * and EXTENSION rows inherit it from their parent DEAL. An update-append is the SAME placement, so
 * it must reuse the id the baseline already carries.
 *
 * Without this the id was silently re-derived on every update. CONTRACT_ID is not in
 * MANUAL_COLUMNS, so applyManualColumnsCarryForward never copied it; a freshly-enriched row reaches
 * the insert path with CONTRACT_ID null, and the allocator further down then re-matched it against
 * the run-rate table from scratch. When that match landed on a different one of the candidate's
 * overlapping contracts, the same placement changed id between two appends — live example
 * (DEAL_SHEET_ID 5139885 / PLACEMENT_ID 1441464, Aug 2026): CHC20908 on 08-17, CHC20892 on 08-18,
 * every business field identical. Fixing the run-rate match determinism alone is not enough, since
 * the run-rate table itself changes underneath; the id has to stop being re-derived at all.
 *
 * Only fills a null: a baseline with no id leaves the row to the allocator, which is what a
 * placement with no contract identity yet is supposed to do.
 *
 * @returns {{row: object, carried: boolean}}
 */
function applyContractIdCarryForward(incomingRow, baselineRow) {
  if (!baselineRow || !incomingRow || typeof incomingRow !== "object") {
    return { row: incomingRow, carried: false };
  }
  const baselineId = normalizeContractIdOrNull(baselineRow.CONTRACT_ID);
  if (baselineId == null) return { row: incomingRow, carried: false };
  const incomingId = normalizeContractIdOrNull(incomingRow.CONTRACT_ID);
  if (incomingId === baselineId) return { row: incomingRow, carried: false };
  return { row: { ...incomingRow, CONTRACT_ID: baselineId }, carried: true };
}

/**
 * Approver-assigned CONTRACT_IDs for one deal sheet table (contractIdOverride.js), for the
 * append-on-change gate. A read failure yields an empty map: the batch then behaves exactly as it did
 * before overrides existed, and the next run picks the overrides up.
 * @returns {Promise<Map<string, string>>}
 */
async function loadContractIdOverridesForInsert(tableId, deps = {}) {
  try {
    const fetchFn =
      deps.fetchFn ?? require("./contractIdOverride").fetchContractIdOverridesForTable;
    return await fetchFn(tableId);
  } catch (err) {
    logDetail(
      `[enriched sync] contract id overrides unavailable (continuing without): ${String(err?.message || err).slice(0, 200)}`
    );
    return new Map();
  }
}

/**
 * Every column a DEAL row inherits from a matched legacy run-rate row, alongside CONTRACT_ID.
 *
 * When the match turns out to be wrong the id is not the only casualty: the whole entry was copied
 * off that row (see assignLegacyManualColumns / legacyDealManualColumns), so the placement is also
 * carrying the other contract's SKU, its ops/credentialing setup and its narrative. Repairing the
 * id without clearing these leaves the row half-corrected — the Juan M Silva DEAL still read
 * "Contract Extended till 09/05/2026 / Termination Reason - Contract Ended" from a contract it
 * never belonged to.
 *
 * INITIAL_START_DATE is NOT in this list because it must not be blanked — it is RESET to the row's
 * own START_DATE instead (see repairStoredContractIdForPlacement). A DEAL is the first placement of
 * its contract, so its start IS the original start; the value inherited here belonged to the other
 * contract's chain (Juan M Silva's fresh 2026-10-12 booking was carrying 2025-09-08).
 *
 * @param {string} [runrateTableId]
 * @returns {string[]}
 */
function legacyInheritedColumnsForDealRow(runrateTableId) {
  return ["SKU_NUMBER", ...legacyDealManualColumns(runrateTableId)];
}

/**
 * Re-validate a DEAL row's CONTRACT_ID against the run-rate window as it stands TODAY.
 *
 * The window a match was judged against is not fixed. It is
 * `START_DATE .. COALESCE(END_DATE, TENTATIVE_END_DATE)`, so while the previous placement is still
 * running its END_DATE is null and the window stretches to the tentative end. Once the client ends
 * that assignment the real END_DATE lands and the window SHRINKS — and a booking that legitimately
 * sat inside the optimistic window can fall outside the real one.
 *
 * That is exactly what happened to Juan M Silva (CANDIDATE_ID 7976807):
 *
 *   2026-08-31  DEAL 1464679 (2026-10-12 .. 2027-01-09) inserted. Placement 1455761 was STARTED with
 *               END_DATE null, so CHC19805's window was open-ended and the match looked right.
 *   2026-09-08  1455761 went ENDED with END_DATE 2026-09-05. CHC19805's window became
 *               2026-06-07 .. 2026-09-05 — and the DEAL now starts five weeks AFTER it closes.
 *
 * So the id was not necessarily wrong when it was assigned; it became wrong. applyContractIdCarryForward
 * makes a placement's id immutable, so nothing in the normal flow re-examines it. This runs on the
 * refresh endpoint, where a user who spots a wrong row asks for exactly that re-examination, and
 * applies the same rule the insert path enforces (legacyWindowCoversAnyOwnDate): if none of this
 * row's own dates falls inside the CURRENT window, the row belongs to a new contract.
 *
 * Returns the replacement id to write; it never leaves the row without one, so the placement is
 * never parked on a null id waiting for some later run to notice.
 *
 * Narrow by design:
 *   - DEAL rows only. An EXTENSION legitimately starts after its contract's window closes.
 *   - Only when run-rate actually has a window for that id. No evidence -> no change.
 *   - Only when the row contributes at least one date of its own.
 *
 * @param {object} incomingRow
 * @param {object|null} baselineRow
 * @param {object} [options] - { datasetId, tableId }
 * @param {object} [deps] - { fetchWindowFn, allocateFn }
 * @returns {Promise<{needsRepair: boolean, previousContractId: string|null, newContractId: string|null, clearedColumns: string[]}>}
 */
const REVALIDATE_SKIP_PLACEMENT_STATUSES = new Set(["DID NOT ACCEPT", "DID NOT START"]);

/**
 * True when the DEAL is an EARLIER link of the chain the window describes, so it keeps its id.
 *
 * Run-rate keeps one row per contract, and RR overwrites it by CONTRACT_ID. Once a later extension
 * or rebook of the same contract is approved, that row carries the later placement's id and dates,
 * so the window no longer reaches back to the DEAL that started the contract. That proves nothing
 * about the DEAL's id (Nov 2026: 21 ENDED DEALs re-minted this way, e.g. 1451239 CHC21832 -> CHC24281).
 *
 * Earlier link: every own date is before the window start, OR the DEAL starts the day right after
 * the window ends (back-to-back continuation, e.g. an Apr-1 rebook after a 03-31 end).
 * A DEAL that starts later than that (Juan M Silva: five weeks after the end) is still re-minted.
 * Only applied when the window contains this system's own rows; data-team-only windows keep the
 * old rule.
 */
function isEarlierLinkOfSameChain(spanKey, window) {
  const winStart = window?.__WINDOW_START_DATE;
  const winEnd = window?.__WINDOW_END_DATE;
  if (!winStart || !winEnd) return false;
  const own = [spanKey?.startDate, spanKey?.endDate, spanKey?.tentativeEndDate].filter(
    (d) => typeof d === "string" && d !== ""
  );
  if (own.length === 0) return false;
  if (own.every((d) => d < winStart)) return true;
  const start = spanKey?.startDate;
  if (typeof start === "string" && start !== "") {
    const dayAfterEnd = new Date(`${winEnd}T00:00:00Z`);
    dayAfterEnd.setUTCDate(dayAfterEnd.getUTCDate() + 1);
    if (start > winEnd && start <= dayAfterEnd.toISOString().slice(0, 10)) return true;
  }
  return false;
}

async function revalidateDealContractIdAgainstRunrate(incomingRow, baselineRow, options = {}, deps = {}) {
  const none = { needsRepair: false, previousContractId: null, newContractId: null, clearedColumns: [] };
  if (!incomingRow || typeof incomingRow !== "object") return none;
  if (normalizeDealTypeKey(incomingRow.DEAL_TYPE) !== "DEAL") return none;
  // DID NOT ACCEPT / DID NOT START never started, and their start date is read live from the job
  // (it moves when the job is re-dated). Re-minting one only produced a second id that the next
  // approve copied into run-rate as a duplicate row (Nov 2026: 42 DNA + 29 DNS were at risk).
  const placementStatus = String(incomingRow.PLACEMENT_STATUS ?? baselineRow?.PLACEMENT_STATUS ?? "")
    .trim()
    .toUpperCase();
  if (REVALIDATE_SKIP_PLACEMENT_STATUSES.has(placementStatus)) return none;

  const currentId =
    normalizeContractIdOrNull(incomingRow.CONTRACT_ID) ??
    normalizeContractIdOrNull(baselineRow?.CONTRACT_ID);
  if (currentId == null) return none;

  const spanKey = {
    startDate: normalizeLegacyDateOnlyOrNull(incomingRow.START_DATE) ?? "",
    endDate: normalizeLegacyDateOnlyOrNull(incomingRow.END_DATE) ?? "",
    tentativeEndDate: normalizeLegacyDateOnlyOrNull(incomingRow.TENTATIVE_END_DATE) ?? "",
  };
  if (!spanKey.startDate && !spanKey.endDate && !spanKey.tentativeEndDate) return none;

  const fetchWindowFn = deps.fetchWindowFn ?? fetchRunrateWindowForContractId;
  // The placement's OWN approved run-rate rows are left out of the window (Nov 2026). They only ever
  // echo this placement's dates, so when its start moves (a DID NOT ACCEPT job re-dated, a pushback,
  // a typo fix) the old copy made the row look "outside its own contract" and a new id was minted on
  // every move — 23 placements ended up with 2-3 ids in all_CH_data_runrate. Rows of other placements
  // and legacy rows without a PLACEMENT_ID still count exactly as before.
  const windowOptions = {
    ...options,
    excludePlacementId:
      incomingRow.PLACEMENT_ID ?? baselineRow?.PLACEMENT_ID ?? options.excludePlacementId ?? null,
  };
  let window = null;
  try {
    window = await fetchWindowFn(currentId, windowOptions);
  } catch (err) {
    // Advisory: a lookup failure must never disturb a stored id.
    logDetail(
      `[contract revalidate] window lookup failed for ${currentId} (keeping id): ${String(err?.message || err).slice(0, 200)}`
    );
    return none;
  }
  if (!window) return none;
  if (legacyWindowCoversAnyOwnDate(spanKey, window)) return none;
  if (window.__HAS_PLACEMENT_ROWS && isEarlierLinkOfSameChain(spanKey, window)) return none;

  // Preview (apply_update=false) must not consume a number from the shared sequence.
  if (deps.previewOnly === true) {
    return {
      needsRepair: true,
      previousContractId: currentId,
      newContractId: null,
      clearedColumns: legacyInheritedColumnsForDealRow(
        resolveRunrateTableIdForDealSheetTable(options.tableId)
      ),
    };
  }

  // Mint the replacement BEFORE anything is written, so the row moves old id -> new id in a single
  // step and is never left holding null. A null in between is not a harmless intermediate state:
  // hasBusinessColumnChanges treats "incoming null vs baseline null" as no change, so the row would
  // be filtered out of the insert path and simply stay unidentified.
  const allocateFn = deps.allocateFn ?? allocateContractIdForRepair;
  let newContractId = null;
  try {
    newContractId = await allocateFn(options);
  } catch (err) {
    logDetail(
      `[contract revalidate] could not mint a replacement id (keeping ${currentId}): ${String(err?.message || err).slice(0, 200)}`
    );
    return none;
  }
  if (normalizeContractIdOrNull(newContractId) == null) return none;

  const clearedColumns = legacyInheritedColumnsForDealRow(
    resolveRunrateTableIdForDealSheetTable(options.tableId)
  );

  logDetail(
    `[contract revalidate] DEAL placement=${incomingRow.PLACEMENT_ID ?? "?"} dealSheet=${incomingRow.DEAL_SHEET_ID ?? "?"} ` +
      `${currentId} -> ${newContractId}: its dates ` +
      `(${spanKey.startDate || "-"}/${spanKey.endDate || "-"}/${spanKey.tentativeEndDate || "-"}) ` +
      `are outside the current run-rate window ${window.__WINDOW_START_DATE}..${window.__WINDOW_END_DATE}; ` +
      `clearing ${clearedColumns.length} inherited columns`
  );

  return {
    needsRepair: true,
    previousContractId: currentId,
    newContractId: normalizeContractIdOrNull(newContractId),
    clearedColumns,
  };
}

/**
 * Mint one CONTRACT_ID from the same Firestore sequence the insert path uses.
 *
 * Goes through allocateContractIds (never a hand-rolled max+1) so the repair shares the one counter
 * that stops two writers issuing the same number, including its floor against the table's current
 * maximum — the safeguard added after CHC23000..CHC23033 went out twice in Aug 2026.
 *
 * @param {object} [options] - { tableId }
 * @returns {Promise<string|null>}
 */
async function allocateContractIdForRepair(options = {}) {
  // From contractIdFormat / contractIdSequence directly, NOT contractIdResolver — that module
  // requires this one, so importing it here would close a circular dependency.
  const { buildSequenceOptionsForTable } = require("./contractIdFormat");
  const { allocateContractIds } = require("./contractIdSequence");
  const tableId = options.tableId == null ? "" : String(options.tableId).trim();
  if (!tableId) return null;
  const sequenceOptions = buildSequenceOptionsForTable(tableId);
  if (!sequenceOptions) return null;

  const ids = await allocateContractIds(1, {
    ...sequenceOptions,
    minNextValueFn: async () => {
      const max = await fetchMaxContractIdSeqForTable(tableId, options);
      return max == null ? null : max + 1;
    },
  });
  return Array.isArray(ids) && ids.length > 0 ? ids[0] : null;
}

/**
 * Widest run-rate window currently recorded for one CONTRACT_ID.
 *
 * MIN/MAX across the contract's rows, so a contract split into several run-rate segments is judged
 * against its full span rather than one segment of it. END_DATE preferred over TENTATIVE_END_DATE —
 * that preference is the whole point: it is what makes the window shrink when an assignment ends.
 *
 * @returns {Promise<{__WINDOW_START_DATE: string, __WINDOW_END_DATE: string}|null>}
 */
function buildRunrateWindowForContractIdSql(contractId, { datasetId, runrateTableId, excludePlacementId } = {}) {
  // Same window start as the insert-time match, so a DEAL matched there is not re-minted here.
  const { windowStartSql } = legacyRunrateWindowStartSql(runrateTableId);
  const excludePid = excludePlacementId == null ? "" : String(excludePlacementId).trim();
  // PLACEMENT_ID NULL rows (legacy / data team) are always kept; only this placement's own rows go.
  const ownPlacementFilter = excludePid
    ? `\n      AND (PLACEMENT_ID IS NULL OR CAST(PLACEMENT_ID AS STRING) != '${escapeSqlString(excludePid)}')`
    : "";
  return `
    SELECT
      MIN(${windowStartSql}) AS window_start_date,
      MAX(COALESCE(END_DATE, TENTATIVE_END_DATE)) AS window_end_date,
      COUNTIF(PLACEMENT_ID IS NOT NULL) AS placement_row_count
    FROM ${readableTableSql(config.projectId, datasetId, runrateTableId)} r
    WHERE UPPER(TRIM(CAST(CONTRACT_ID AS STRING))) = '${escapeSqlString(String(contractId).toUpperCase())}'
      AND START_DATE IS NOT NULL
      AND COALESCE(END_DATE, TENTATIVE_END_DATE) IS NOT NULL${ownPlacementFilter}
  `;
}

async function fetchRunrateWindowForContractId(contractId, options = {}) {
  const normalized = normalizeContractIdOrNull(contractId);
  if (normalized == null) return null;

  const datasetId =
    typeof options.datasetId === "string" && options.datasetId.trim() !== ""
      ? options.datasetId.trim()
      : config.datasetId;
  const runrateTableId = resolveRunrateTableIdForDealSheetTable(options.tableId);
  const sql = buildRunrateWindowForContractIdSql(normalized, {
    datasetId,
    runrateTableId,
    excludePlacementId: options.excludePlacementId,
  });
  const rows = await queryObjects(sql, 1);
  const start = normalizeLegacyDateOnlyOrNull(rows?.[0]?.window_start_date);
  const end = normalizeLegacyDateOnlyOrNull(rows?.[0]?.window_end_date);
  if (!start || !end) return null;
  return {
    __WINDOW_START_DATE: start,
    __WINDOW_END_DATE: end,
    // Rows written by this system (approved deal sheet rows) vs legacy / data-team rows only.
    __HAS_PLACEMENT_ROWS: Number(rows?.[0]?.placement_row_count ?? 0) > 0,
  };
}

/**
 * Rewrite one placement's stored rows: old CONTRACT_ID -> new, and every column inherited from the
 * wrong run-rate row blanked.
 *
 * An UPDATE, not an append. The row is not changing because the business changed, it is changing
 * because it was wrong, so the placement should end up with the rows it should always have had
 * rather than carrying the bad id forward as its visible history.
 *
 * Safe to run right after an insert: this pipeline writes via load jobs, so there is no streaming
 * buffer for BigQuery's DML to refuse (see insertAll).
 *
 * Scoped to DEAL_SHEET_ID + PLACEMENT_ID, never to CONTRACT_ID. The same id is legitimately held by
 * other placements of the real contract — other DEAL rows whose dates DO fall inside the window, and
 * the extensions hanging off them — so a CONTRACT_ID-scoped UPDATE would corrupt correct rows.
 *
 * @param {object} params - { dealSheetId, placementId, newContractId, clearColumns }
 * @param {object} [options] - { datasetId, tableId }
 * @returns {Promise<{updatedRows: number|null}>}
 */
async function repairStoredContractIdForPlacement(params = {}, options = {}) {
  const dsid = params.dealSheetId == null ? "" : String(params.dealSheetId).trim();
  const pid = params.placementId == null ? "" : String(params.placementId).trim();
  const newId = normalizeContractIdOrNull(params.newContractId);
  if (dsid === "" || pid === "" || newId == null) return { updatedRows: null };

  const { datasetId, tableId } = resolveBqDatasetTable(options);
  const missing = resolveDealSheetMissingColumns(tableId);
  const clearColumns = (Array.isArray(params.clearColumns) ? params.clearColumns : []).filter(
    (col) => typeof col === "string" && col.trim() !== "" && !missing.has(col)
  );

  const sets = [`CONTRACT_ID = '${escapeSqlString(newId)}'`];
  for (const col of clearColumns) sets.push(`${col} = NULL`);
  // INITIAL_START_DATE is reset, not blanked: a DEAL is the first placement of its contract, so its
  // own START_DATE is the original start (the same rule applyOriginalStartDateForDealRows applies at
  // insert). The stored value came off the wrong contract's chain. Left alone when the row has no
  // usable START_DATE, rather than writing a null the insert path would then have to re-derive.
  if (!missing.has("INITIAL_START_DATE")) {
    if (isStartDateSwapTable(tableId)) {
      // Swap table: START_DATE holds the original start, so the placement's own start has to be read
      // back through the shim expression. The new original start is that own start, which also puts
      // START_DATE / EXTENSION_START_DATE back in the stored format for it.
      const ownStart = placementStartSqlExpr();
      sets.push(`INITIAL_START_DATE = ${ownStart}`);
      if (isStartDateSwapWriteEnabled()) {
        sets.push(...storedStartSetSqlForNewInitial(ownStart));
      }
    } else {
      sets.push("INITIAL_START_DATE = START_DATE");
    }
  }

  const sql = `
    UPDATE \`${config.projectId}.${datasetId}.${tableId}\`
    SET ${sets.join(", ")}
    WHERE CAST(DEAL_SHEET_ID AS STRING) = '${escapeSqlString(dsid)}'
      AND CAST(PLACEMENT_ID AS STRING) = '${escapeSqlString(pid)}'
  `;

  const [job] = await bigquery.createQueryJob({ query: sql });
  await job.getQueryResults();
  const updated = job.metadata?.statistics?.query?.dmlStats?.updatedRowCount ?? null;
  logDetail(
    `[contract revalidate] in-place UPDATE dealSheet=${dsid} placement=${pid} newContractId=${newId} ` +
      `clearedColumns=${clearColumns.length} initialStartDate=reset-to-START_DATE updatedRows=${updated ?? "n/a"}`
  );
  return { updatedRows: updated == null ? null : Number(updated) };
}

/**
 * Copy explicit MANUAL_COLUMNS from baseline onto incoming before append-on-change insert.
 * Strips enrich-spread manual keys first so baseline always wins (incl. null).
 */
function applyManualColumnsCarryForward(incomingRow, baselineRow) {
  if (!baselineRow || !incomingRow || typeof incomingRow !== "object") {
    return { row: incomingRow, carriedCount: 0 };
  }
  const email = incomingRow?.ASSIGNMENT_RECRUITER_EMAIL;
  // PAYMENT_TYPE drives the Canada burden multiplier and the locums rate family, so those domains
  // must take the API value rather than freezing the manual one. Canada is keyed on the province.
  const skipManualType = isCanadaDealSheetRow(incomingRow) || isCynetLocumsRecruiter(email);
  // Locums stamps its own ENTITY; a Canadian-province row is Canada business whoever recruited it,
  // so its ENTITY (run-rate carry or hand edit) is kept like any other manual column.
  const skipManualEntity = !isCanadaDealSheetRow(incomingRow) && isCynetLocumsRecruiter(email);
  // Same resolution hasBusinessColumnChanges compared against, so the written row matches it.
  const out = { ...applyCanadaNlPerDiemCarryForward(incomingRow, baselineRow) };
  for (const key of MANUAL_COLUMNS) {
    if (skipManualType && key === "PAYMENT_TYPE") continue;
    if (skipManualEntity && key === "ENTITY") continue;
    delete out[key];
  }
  let carriedCount = 0;
  for (const key of MANUAL_COLUMNS) {
    if (skipManualType && key === "PAYMENT_TYPE") continue;
    if (skipManualEntity && key === "ENTITY") continue;
    out[key] = Object.prototype.hasOwnProperty.call(baselineRow, key)
      ? baselineRow[key]
      : null;
    carriedCount++;
  }
  return { row: out, carriedCount };
}

/** ENTITY every cynet health deal sheet row carries when nothing else supplied one. */
const HEALTH_DEFAULT_ENTITY = "HEALTH";

/**
 * Fill ENTITY with "HEALTH" on a cynet_health_deal_sheet row that has none (business rule, Oct 2026).
 *
 * Fill-if-empty, and run at the very end of the insert pipeline, so a value from the baseline, the
 * run-rate row, a parent DEAL or a hand edit always wins. Canada and locums rows are left alone:
 * they route to their own tables and set their own ENTITY (applyCanadaDefaultEntity, LOCUMS_ENTITY).
 */
function applyHealthDefaultEntity(row) {
  if (!row || typeof row !== "object") return row;
  if (resolveActiveDealSheetTableIdForRow(row) !== TABLE_CYNET_HEALTH) return row;
  if (row.ENTITY != null && String(row.ENTITY).trim() !== "") return row;
  return { ...row, ENTITY: HEALTH_DEFAULT_ENTITY };
}

/**
 * TENTATIVE_END_DATE capture + hold (business rule, Oct 2026).
 *
 * The value is the SUBMITTAL's end_date (mapJobSubmittalToBq):
 *
 *   OFFERED / BOOKED / STARTED -> follow the incoming API value on every sync (a Nexus end-date
 *                                 change while the placement is live must show up here)
 *   DID NOT START              -> always cleared to null (no baseline carry-forward)
 *   ENDED / ENDED<30 / DID NOT ACCEPT / anything else -> carry the stored value, ignore the API
 *
 * Until Oct 2026 the date was hard-frozen at BOOKED; users need STARTED placements to pick up
 * extensions/early-end edits made in Nexus, so the freeze now starts only after the placement leaves
 * the live statuses.
 *
 * A blank API value at a live status keeps the stored date rather than wiping it. At a held status
 * with nothing stored (the placement was never seen live) the incoming value is captured instead of
 * leaving the column permanently null.
 */
function applyTentativeDateFreeze(incomingRow, baselineRow) {
  if (!baselineRow || !incomingRow || typeof incomingRow !== "object") {
    return { row: incomingRow, frozen: false };
  }
  if (isDidNotStartPlacementStatus(incomingRow?.PLACEMENT_STATUS)) {
    return { row: { ...incomingRow, TENTATIVE_END_DATE: null }, frozen: false };
  }
  const baselineHasDate = normalizeForCompare(baselineRow.TENTATIVE_END_DATE) != null;
  if (isTentativeCapturePlacementStatus(incomingRow?.PLACEMENT_STATUS)) {
    if (normalizeForCompare(incomingRow.TENTATIVE_END_DATE) == null && baselineHasDate) {
      return { row: { ...incomingRow, TENTATIVE_END_DATE: baselineRow.TENTATIVE_END_DATE }, frozen: false };
    }
    return { row: incomingRow, frozen: false };
  }
  if (!baselineHasDate) return { row: incomingRow, frozen: false };
  return {
    row: { ...incomingRow, TENTATIVE_END_DATE: baselineRow.TENTATIVE_END_DATE },
    frozen: true,
  };
}

/**
 * True when a live (OFFERED / BOOKED / STARTED) row's TENTATIVE_END_DATE differs from the stored one —
 * on its own enough to append. A blank incoming value is not a change (applyTentativeDateFreeze keeps
 * the stored date for it).
 */
function hasLiveTentativeEndDateChange(incomingRow, existingRow) {
  if (!isTentativeCapturePlacementStatus(incomingRow?.PLACEMENT_STATUS)) return false;
  const incomingTent = normalizeForCompare(incomingRow?.TENTATIVE_END_DATE);
  if (incomingTent == null) return false;
  return incomingTent !== normalizeForCompare(existingRow?.TENTATIVE_END_DATE);
}

/**
 * On an update-append where ASSIGNMENT_RECRUITER_EMAIL changed vs baseline, capture the OUTGOING
 * recruiter's identity on the IN-MEMORY temp fields __PREV_RECRUITER_NAME/EMAIL/EMP_NO. Nothing reads
 * them any more — ownership_change_logs is built from the deal sheet's own version history (see
 * ownershipChangeLogRules) — and they are stripped before the BigQuery insert — PREVIOUS_RECRUITER_* is no longer written to the deal sheet
 * (the frontend derives it itself), so the deal-sheet columns are left untouched here.
 *
 * Also VACATES any frozen hierarchy role the NEW recruiter used to hold on this placement: if the
 * new recruiter's RECRUITER_EMP_NO matches a hierarchy role's emp-no on the baseline row (e.g. they
 * were the TEAM_LEAD), that column + its *_EMP_NO are set to "NA" — one person must not hold two
 * designations at once, and hierarchy is otherwise carried forward frozen. This mirrors the
 * vacated-seat rows ownershipChangeLogRules writes to ownership_change_logs (same
 * DEAL_RECRUITER_HIERARCHY_TARGETS, same emp-no match, same "NA"), keeping the deal sheet and the
 * ownership log in lock-step. Roles the new recruiter did NOT hold are left unchanged.
 * SECONDARY_RECRUITER* is intentionally skipped — it is a frozen manual ops field and must not be
 * vacated when the assignment recruiter changes.
 */
function applyPreviousRecruiterOnRecruiterChange(incomingRow, baselineRow) {
  if (!incomingRow || typeof incomingRow !== "object") return { row: incomingRow, changed: false };
  if (!baselineRow || typeof baselineRow !== "object") return { row: incomingRow, changed: false };
  const normEmail = (v) => (v == null ? "" : String(v).trim().toLowerCase());
  const incEmail = normEmail(incomingRow.ASSIGNMENT_RECRUITER_EMAIL);
  const baseEmail = normEmail(baselineRow.ASSIGNMENT_RECRUITER_EMAIL);
  if (baseEmail === "" || incEmail === baseEmail) return { row: incomingRow, changed: false };
  const next = {
    ...incomingRow,
    // In-memory only (stripped before insert) — feeds the RECRUITER ownership log, not the deal sheet.
    __PREV_RECRUITER_NAME: baselineRow.ASSIGNMENT_RECRUITER ?? null,
    __PREV_RECRUITER_EMAIL: baselineRow.ASSIGNMENT_RECRUITER_EMAIL ?? null,
    __PREV_RECRUITER_EMP_NO: baselineRow.RECRUITER_EMP_NO ?? null,
    // Recruiter changed -> stamp OWNERSHIP_EFFECTIVE_DATE = TENTATIVE_END_DATE + 1, the same value the
    // ownership_change_logs RECRUITER row gets. Kept in sync via overwriteDealSheetEffectiveDatesFromTentative
    // (never overwritten to extension START_DATE / MIN by CONTRACT_ID).
    OWNERSHIP_EFFECTIVE_DATE: addOneDayToDateOnly(incomingRow.TENTATIVE_END_DATE),
  };
  const newRecruiterEmp = normalizeOwnershipValueForCompare(incomingRow.RECRUITER_EMP_NO);
  if (newRecruiterEmp !== "") {
    for (const target of DEAL_RECRUITER_HIERARCHY_TARGETS) {
      if (target.column === "SECONDARY_RECRUITER") continue;
      const prevEmp = normalizeOwnershipValueForCompare(baselineRow[target.empNoColumn]);
      if (prevEmp === "" || prevEmp !== newRecruiterEmp) continue;
      next[target.column] = "NA";
      next[target.empNoColumn] = "NA";
    }
  }
  return { row: next, changed: true };
}

/**
 * Freeze NEW_HIRE_DATE from baseline when present (immutable once set; DEAL and EXTENSION).
 * Skipped when config.newHireDateFreezeEnabled is false (migration backfill).
 */
function applyNewHireDateFreeze(incomingRow, baselineRow) {
  if (!config.newHireDateFreezeEnabled) {
    return { row: incomingRow, frozen: false };
  }
  if (!incomingRow || typeof incomingRow !== "object") {
    return { row: incomingRow, frozen: false };
  }
  if (!baselineRow || typeof baselineRow !== "object") {
    return { row: incomingRow, frozen: false };
  }
  if (isEmptyDateFieldValue(baselineRow.NEW_HIRE_DATE)) {
    return { row: incomingRow, frozen: false };
  }
  // A DEAL that TURNS DID NOT ACCEPT (e.g. BOOKED, then rejected) re-takes the enricher's value
  // once — the earliest OFFERED note (Dec 2026 rule). From then on the baseline is DNA and frozen.
  if (
    normalizeDealTypeKey(incomingRow.DEAL_TYPE) === "DEAL"
    && isDidNotAcceptPlacementStatus(incomingRow.PLACEMENT_STATUS)
    && !isDidNotAcceptPlacementStatus(baselineRow.PLACEMENT_STATUS)
    && !isEmptyDateFieldValue(incomingRow.NEW_HIRE_DATE)
  ) {
    return { row: incomingRow, frozen: false };
  }
  return {
    row: { ...incomingRow, NEW_HIRE_DATE: baselineRow.NEW_HIRE_DATE },
    frozen: true,
  };
}

/**
 * Freeze SUBMISSION_DATE from baseline when present (immutable once set; DEAL and EXTENSION) — the
 * same rule as NEW_HIRE_DATE. A DEAL's first SENT_TO_CLIENT never changes, and an EXTENSION's value
 * was inherited from its contract's DEAL at insert; the enriched row brings null for an EXTENSION
 * (see resolveSubmissionDateForPlacementRow), so without this an update-append would blank it.
 * Skipped when config.submissionDateFreezeEnabled is false (migration backfill).
 */
function applySubmissionDateFreeze(incomingRow, baselineRow) {
  if (!config.submissionDateFreezeEnabled) {
    return { row: incomingRow, frozen: false };
  }
  if (!incomingRow || typeof incomingRow !== "object") {
    return { row: incomingRow, frozen: false };
  }
  if (!baselineRow || typeof baselineRow !== "object") {
    return { row: incomingRow, frozen: false };
  }
  if (isEmptyDateFieldValue(baselineRow.SUBMISSION_DATE)) {
    return { row: incomingRow, frozen: false };
  }
  return {
    row: { ...incomingRow, SUBMISSION_DATE: baselineRow.SUBMISSION_DATE },
    frozen: true,
  };
}

/**
 * Freeze OFFER_TIME_START_DATE from baseline when present (immutable once set; DEAL and EXTENSION).
 * Unlike TENTATIVE_END_DATE, START_DATE changes do NOT release this freeze — offer-time start stays
 * the first stored value. Empty baseline keeps the incoming value.
 *
 * One exception (Oct 2026): the update where a row TURNS DID NOT ACCEPT. Its offer-time start is the
 * job's (resolveStartAndOfferTimeDates), but a row first stored as OFFERED / BOOKED froze the
 * submittal's, so that one transition takes the incoming job date; from then on the DNA baseline
 * freezes it again.
 */
function applyOfferTimeStartDateFreeze(incomingRow, baselineRow) {
  if (!incomingRow || typeof incomingRow !== "object") {
    return { row: incomingRow, frozen: false };
  }
  if (!baselineRow || typeof baselineRow !== "object") {
    return { row: incomingRow, frozen: false };
  }
  if (isEmptyDateFieldValue(baselineRow.OFFER_TIME_START_DATE)) {
    return { row: incomingRow, frozen: false };
  }
  // The update where the row TURNS DID NOT ACCEPT re-takes the job's date once (see doc above).
  if (
    isDidNotAcceptPlacementStatus(incomingRow.PLACEMENT_STATUS)
    && !isDidNotAcceptPlacementStatus(baselineRow.PLACEMENT_STATUS)
    && !isEmptyDateFieldValue(incomingRow.OFFER_TIME_START_DATE)
  ) {
    return { row: incomingRow, frozen: false };
  }
  return {
    row: { ...incomingRow, OFFER_TIME_START_DATE: baselineRow.OFFER_TIME_START_DATE },
    frozen: true,
  };
}

function normalizeDealTypeKey(dealType) {
  if (dealType == null) return "";
  return String(dealType).trim().toUpperCase();
}

/**
 * EXTENSION_START_DATE mirrors START_DATE for EXTENSION rows; null otherwise.
 */
function applyExtensionStartDateForRow(row) {
  if (!row || typeof row !== "object") return row;
  if (normalizeDealTypeKey(row.DEAL_TYPE) === "EXTENSION") {
    return { ...row, EXTENSION_START_DATE: row.START_DATE ?? null };
  }
  return { ...row, EXTENSION_START_DATE: null };
}

/**
 * Freeze EXTENSION_DATE from baseline when present (immutable once set).
 * Skipped when config.extensionDateFreezeEnabled is false (migration backfill).
 */
function applyExtensionDateFreeze(incomingRow, baselineRow) {
  if (!config.extensionDateFreezeEnabled) {
    return { row: incomingRow, frozen: false };
  }
  if (!incomingRow || typeof incomingRow !== "object") {
    return { row: incomingRow, frozen: false };
  }
  if (!baselineRow || typeof baselineRow !== "object") {
    return { row: incomingRow, frozen: false };
  }
  if (isEmptyDateFieldValue(baselineRow.EXTENSION_DATE)) {
    return { row: incomingRow, frozen: false };
  }
  return {
    row: { ...incomingRow, EXTENSION_DATE: baselineRow.EXTENSION_DATE },
    frozen: true,
  };
}

/**
 * Apply EXTENSION_START_DATE from START_DATE on rows about to insert.
 */
function applyExtensionStartDatesForInsertRows(rows) {
  if (!rows || rows.length === 0) return rows;
  return rows.map((row) => applyExtensionStartDateForRow(row));
}

/**
 * For DEAL rows, INITIAL_START_DATE = START_DATE (a DEAL is the first placement, so its start IS
 * the original). EXTENSION rows are untouched here (they inherit INITIAL_START_DATE from the parent
 * DEAL / runrate). A later extension's parent-DEAL inherit picks this up via
 * COALESCE(parent.INITIAL_START_DATE, parent.START_DATE) — no repeated runrate lookup needed.
 *
 * Empty -> filled from START_DATE.
 *
 * Non-empty -> the value is kept ONLY where it can be a real contract start, which means EARLIER
 * than (or equal to) this row's own START_DATE. Such a value is lineage: the contract began before
 * this placement, and this row is a later segment of it. Two writers put it there, both running
 * BEFORE this function in the insert path, and neither may be undone here:
 *   - applyLegacyContractIdentityToDealRows (contractIdResolver.js) writes the matched run-rate
 *     row's START_DATE — the contract's true start for a DEAL the run-rate table already tracks.
 *   - the EXTENSION inherit tiers carry the parent DEAL's / prior extension's value forward.
 * Overwriting either would put every placement back on its own start and re-split contracts that
 * those lookups exist to hold together.
 *
 * A value LATER than the row's own START_DATE is a different thing: no contract starts after the
 * assignment it belongs to. It is what a plain booking change leaves behind — the date the deal was
 * first written down, stranded when START_DATE moved. That is re-synced, WHATEVER the placement
 * status, because a self-contradictory date is not worth freezing.
 *
 * Live case (CANDIDATE_ID 31826743 "Lalla Drame", PLACEMENT_ID 1467110, Sep 2026): a fresh DEAL —
 * no run-rate history, no extension — booked 2026-09-21, then pulled back to 2026-09-14. While it
 * was still BOOKED the value tracked correctly. Once the row turned STARTED it froze at 09-21, a
 * week AFTER the assignment it was supposed to have started, and stayed there.
 *
 * OFFER_TIME_START_DATE is the column that holds the start as offered; it is frozen outright by
 * applyOfferTimeStartDateFreeze and START_DATE changes never release it. This column answers a
 * different question — when the CONTRACT began — so the two must not share a rule.
 *
 * A hand-edit still wins in the lineage direction; one that sets a date after the row's own start
 * is self-contradictory and is corrected, the same way the run-rate lookup rejects one
 * (see the INITIAL_START_DATE guard in applyLegacyContractIdentityToDealRows).
 */
function applyOriginalStartDateForDealRows(rows) {
  if (!rows || rows.length === 0) return rows;
  return rows.map((row) => {
    if (!row || typeof row !== "object") return row;
    if (normalizeDealTypeKey(row.DEAL_TYPE) !== "DEAL") return row;
    if (isEmptyDateFieldValue(row.START_DATE)) return row;
    if (isEmptyDateFieldValue(row.INITIAL_START_DATE)) {
      return { ...row, INITIAL_START_DATE: row.START_DATE };
    }
    const initial = String(row.INITIAL_START_DATE).trim().slice(0, 10);
    const start = String(row.START_DATE).trim().slice(0, 10);
    // Earlier (or equal) -> a real contract start (run-rate / parent lineage). Keep it.
    if (initial <= start) return row;
    // Later -> impossible as a contract start, at any status. Re-sync.
    return { ...row, INITIAL_START_DATE: row.START_DATE };
  });
}

/**
 * DID NOT ACCEPT (offer-rejected) rows: the candidate never started, so the assignment has no real
 * duration — END_DATE mirrors START_DATE and there is no tentative end date (TENTATIVE_END_DATE blank).
 * Applied at insert time and in the response finalize so it lands consistently regardless of what
 * Nexus sent. Only DID NOT ACCEPT rows are touched; every other status is left as-is.
 *
 * START_DATE itself is the job's start date for these rows, chosen at enrich
 * (resolveStartAndOfferTimeDates). A DEAL's INITIAL_START_DATE follows it; an EXTENSION keeps its
 * contract's INITIAL_START_DATE and only its EXTENSION_START_DATE mirror moves (business rule, Oct 2026).
 */
function applyDidNotAcceptDateOverridesForRow(row) {
  if (!row || typeof row !== "object") return row;
  if (String(row.PLACEMENT_STATUS ?? "").trim().toUpperCase() !== "DID NOT ACCEPT") return row;
  const start = row.START_DATE ?? null;
  const next = { ...row, END_DATE: start, TENTATIVE_END_DATE: null };
  if (!isEmptyDateFieldValue(start)) {
    const dealType = normalizeDealTypeKey(row.DEAL_TYPE);
    if (dealType === "DEAL") next.INITIAL_START_DATE = start;
    if (dealType === "EXTENSION") next.EXTENSION_START_DATE = start;
  }
  return next;
}

/**
 * DID NOT ACCEPT date freeze (business rule, Nov 2026 — replaces the Oct 2026 "read the job date
 * live on every sync"). Jobs are reused after a rejection, so the live job start kept moving a DNA
 * row's dates. Now the dates are taken ONCE, on the sync where the row turns DID NOT ACCEPT (offer
 * rejected), and frozen after that: while the stored baseline is already DID NOT ACCEPT with a
 * START_DATE, the incoming row keeps the baseline START_DATE and END_DATE = that START_DATE.
 *
 * Must run BEFORE the change gate (hasBusinessColumnChanges) so a moved job date is not seen as a
 * change. Any other status, or a baseline that was not DNA yet / has no START_DATE, is left as-is.
 */
function applyDidNotAcceptStartEndFreeze(incomingRow, baselineRow) {
  if (!incomingRow || typeof incomingRow !== "object") return { row: incomingRow, frozen: false };
  if (!baselineRow || typeof baselineRow !== "object") return { row: incomingRow, frozen: false };
  if (String(incomingRow.PLACEMENT_STATUS ?? "").trim().toUpperCase() !== "DID NOT ACCEPT") {
    return { row: incomingRow, frozen: false };
  }
  if (String(baselineRow.PLACEMENT_STATUS ?? "").trim().toUpperCase() !== "DID NOT ACCEPT") {
    return { row: incomingRow, frozen: false };
  }
  if (isEmptyDateFieldValue(baselineRow.START_DATE)) return { row: incomingRow, frozen: false };
  const start = baselineRow.START_DATE;
  return { row: { ...incomingRow, START_DATE: start, END_DATE: start }, frozen: true };
}

function applyDidNotAcceptDateOverrides(rows) {
  if (!rows || rows.length === 0) return rows;
  return rows.map((row) => applyDidNotAcceptDateOverridesForRow(row));
}

/** Offer-rejected EXTENSION rows (DEAL_TYPE=EXTENSION + DID NOT ACCEPT / DID NOT START) whose
 *  START_DATE/END_DATE should come from the candidate's most-recent prior ENDED placement. */
const OFFER_REJECTED_EXTENSION_ENDED_STATUSES = new Set(["DID NOT ACCEPT", "DID NOT START"]);

function rowNeedsOfferRejectedExtensionEndedDates(row) {
  if (!row || typeof row !== "object") return false;
  if (normalizeDealTypeKey(row.DEAL_TYPE) !== "EXTENSION") return false;
  if (!OFFER_REJECTED_EXTENSION_ENDED_STATUSES.has(String(row.PLACEMENT_STATUS ?? "").trim().toUpperCase())) {
    return false;
  }
  if (row.CANDIDATE_ID == null || String(row.CANDIDATE_ID).trim() === "") return false;
  if (!Number.isFinite(Number(row.CANDIDATE_ID))) return false;
  if (row.PLACEMENT_ID == null || String(row.PLACEMENT_ID).trim() === "") return false;
  return String(row.PARENT_CLIENT_NAME ?? "").trim() !== "";
}

function buildOfferRejectedEndedMatchStructLiterals(rows) {
  const out = [];
  for (const row of rows) {
    const pid = Number(row.PLACEMENT_ID);
    const cand = Number(row.CANDIDATE_ID);
    if (!Number.isFinite(pid) || !Number.isFinite(cand)) continue;
    const pc = escapeSqlString(String(row.PARENT_CLIENT_NAME).trim().toLowerCase());
    out.push(
      `STRUCT(${Math.trunc(pid)} AS placement_id, ${Math.trunc(cand)} AS candidate_nexus_id, '${pc}' AS parent_client)`
    );
  }
  return out;
}

/**
 * For offer-rejected EXTENSION rows, resolve START_DATE + END_DATE from the candidate's MOST-RECENT
 * prior ENDED placement (matched by CANDIDATE_ID + parent client name, latest by START_DATE).
 * Source priority: our own ACTIVE deal sheet table first, then the domain run-rate table for any
 * placement still unmatched. The _ended_deal_sheet archive tables are intentionally NOT referenced
 * (per business rule: only the active deal-sheet table + run-rate history). Returns
 * Map<PLACEMENT_ID string, {START_DATE, END_DATE}>.
 * @param {object[]} rows
 * @param {object} [options] - { datasetId, tableId } (tableId picks the domain run-rate fallback)
 */
async function fetchOfferRejectedExtensionEndedDatesByPlacementId(rows, options = {}) {
  const out = new Map();
  if (!rows || rows.length === 0) return out;
  const eligible = rows.filter(rowNeedsOfferRejectedExtensionEndedDates);
  if (eligible.length === 0) return out;

  const datasetId =
    typeof options.datasetId === "string" && options.datasetId.trim() !== ""
      ? options.datasetId.trim()
      : config.datasetId;

  const runForSource = async (sourceSql, subset) => {
    const result = new Map();
    const chunkSize = 100;
    for (let i = 0; i < subset.length; i += chunkSize) {
      const chunk = subset.slice(i, i + chunkSize);
      const structs = buildOfferRejectedEndedMatchStructLiterals(chunk);
      if (structs.length === 0) continue;
      const sql = `
        WITH targets AS (
          SELECT * FROM UNNEST([${structs.join(", ")}])
        ),
        ended AS (
          SELECT candidate_nexus_id, pc_norm, start_date, end_date, order_ts
          FROM (${sourceSql})
          WHERE UPPER(TRIM(CAST(placement_status AS STRING))) = 'ENDED'
        ),
        ranked AS (
          SELECT
            t.placement_id,
            e.start_date,
            e.end_date,
            ROW_NUMBER() OVER (
              PARTITION BY t.placement_id
              ORDER BY e.start_date DESC NULLS LAST, e.order_ts DESC NULLS LAST
            ) AS rn
          FROM targets t
          JOIN ended e
            ON e.candidate_nexus_id = t.candidate_nexus_id
           AND e.pc_norm = t.parent_client
        )
        SELECT CAST(placement_id AS STRING) AS placement_id, start_date, end_date
        FROM ranked WHERE rn = 1
      `;
      const bqRows = await queryObjects(sql, structs.length * 2);
      for (const r of bqRows) {
        const pid = r?.placement_id;
        if (pid == null || String(pid).trim() === "") continue;
        result.set(String(pid).trim(), {
          START_DATE: normalizeExtensionRunrateBackfillValue(r?.start_date),
          END_DATE: normalizeExtensionRunrateBackfillValue(r?.end_date),
        });
      }
    }
    return result;
  };

  // Source 1: our own ACTIVE deal sheet tables only (never the _ended_deal_sheet archive).
  const dealTableIds = [...ACTIVE_DEAL_SHEET_TABLE_IDS];
  const dealUnionSql = dealTableIds
    .map(
      (t) =>
        `SELECT CANDIDATE_ID AS candidate_nexus_id, LOWER(TRIM(PARENT_CLIENT_NAME)) AS pc_norm, `
        + `PLACEMENT_STATUS AS placement_status, START_DATE AS start_date, END_DATE AS end_date, `
        + `CAST(LAST_UPDATED AS STRING) AS order_ts FROM ${readableTableSql(config.projectId, datasetId, t)}`
    )
    .join("\n          UNION ALL\n          ");
  const fromDealSheets = await runForSource(dealUnionSql, eligible);
  for (const [k, v] of fromDealSheets) out.set(k, v);

  // Source 2 (fallback): the domain run-rate table, for placements still unmatched.
  const unmatched = eligible.filter((row) => !out.has(String(row.PLACEMENT_ID).trim()));
  if (unmatched.length > 0) {
    const runrateTableId = resolveRunrateTableIdForDealSheetTable(options.tableId);
    const runrateSql =
      `SELECT CANDIDATE_ID AS candidate_nexus_id, LOWER(TRIM(PARENT_CLIENT_NAME)) AS pc_norm, `
      + `PLACEMENT_STATUS AS placement_status, START_DATE AS start_date, END_DATE AS end_date, `
      + `CAST(NULL AS STRING) AS order_ts FROM ${readableTableSql(config.projectId, datasetId, runrateTableId)}`;
    const fromRunrate = await runForSource(runrateSql, unmatched);
    for (const [k, v] of fromRunrate) if (!out.has(k)) out.set(k, v);
  }

  return out;
}

/**
 * Override START_DATE + END_DATE on offer-rejected EXTENSION rows with the candidate's most-recent
 * prior ENDED placement dates (see fetchOfferRejectedExtensionEndedDatesByPlacementId).
 *
 * NOT WIRED INTO THE INSERT PIPELINE — kept (and unit-tested) for reference only. Business decision:
 * an offer-rejected extension keeps its OWN START_DATE (the extension that was offered). Borrowing
 * the prior assignment's dates stamped these rows with 2022/2024/2025 starts, misrepresenting the
 * placement and pushing them below the START_DATE >= 2026-01-01 cutoff. Re-enable by calling this in
 * insertEnrichedDealSheetBatch + finalizeDealSheetRowForResponse + the refresh compare row (all
 * three, or the change-gate will re-append 0-diff rows forever).
 */
async function applyOfferRejectedExtensionEndedDatesForInsertRows(rows, options = {}, deps = {}) {
  if (!rows || rows.length === 0) return rows;
  const eligible = rows.filter(rowNeedsOfferRejectedExtensionEndedDates);
  if (eligible.length === 0) return rows;

  const fetchFn = deps.fetchFn ?? fetchOfferRejectedExtensionEndedDatesByPlacementId;
  const datesByPlacementId = await fetchFn(eligible, options);
  if (!datesByPlacementId || datesByPlacementId.size === 0) return rows;

  let overridden = 0;
  const out = rows.map((row) => {
    if (!rowNeedsOfferRejectedExtensionEndedDates(row)) return row;
    const dates = datesByPlacementId.get(String(row.PLACEMENT_ID).trim());
    if (!dates) return row;
    let next = row;
    let changed = false;
    if (dates.START_DATE != null && dates.START_DATE !== "") {
      next = next === row ? { ...row } : next;
      next.START_DATE = dates.START_DATE;
      changed = true;
    }
    if (dates.END_DATE != null && dates.END_DATE !== "") {
      next = next === row ? { ...row } : next;
      next.END_DATE = dates.END_DATE;
      changed = true;
    }
    if (changed) overridden++;
    return next;
  });

  logDetail(
    `[enriched sync] [BigQuery insertAll] offer-rejected EXTENSION ended-date override: eligible=${eligible.length} matched=${datesByPlacementId.size} overridden=${overridden}`
  );
  return out;
}

/**
 * Latest NEW_HIRE_DATE per DEAL_SHEET_ID+PLACEMENT_ID from paired active table.
 * @param {object[]} rows
 * @param {object} options - datasetId, tableId (ended table)
 * @returns {Promise<Map<string, string>>}
 */
async function fetchNewHireDatesFromActiveTable(rows, options = {}) {
  const out = new Map();
  if (!rows || rows.length === 0) return out;

  const { datasetId, tableId } = resolveBqDatasetTable(options);
  const activeTableId = resolvePairedActiveTableId(tableId);
  if (!activeTableId) return out;

  const latestByKey = await fetchLatestRowsByDealSheetPlacementPairs(rows, {
    datasetId,
    tableId: activeTableId,
  });
  for (const [key, row] of latestByKey) {
    if (isEmptyDateFieldValue(row?.NEW_HIRE_DATE)) continue;
    out.set(key, String(row.NEW_HIRE_DATE));
  }
  return out;
}

/**
 * For ended-table inserts, inherit NEW_HIRE_DATE from active when placement already exists there.
 * @param {object[]} rows
 * @param {object} options
 * @returns {Promise<object[]>}
 */
async function resolveNewHireDatesForEndedRows(rows, options = {}) {
  if (!rows || rows.length === 0) return rows;

  const { tableId } = resolveBqDatasetTable(options);
  const endedTableId = tableId == null ? "" : String(tableId).trim();
  if (!ENDED_DEAL_SHEET_TABLE_IDS.includes(endedTableId)) return rows;

  const needsLookup = [];
  for (const row of rows) {
    const dealType = row?.DEAL_TYPE == null ? "" : String(row.DEAL_TYPE).trim().toUpperCase();
    if (dealType !== "DEAL") continue;
    if (!isEmptyDateFieldValue(row.NEW_HIRE_DATE)) continue;
    needsLookup.push(row);
  }
  if (needsLookup.length === 0) return rows;

  const lookedUp = await fetchNewHireDatesFromActiveTable(needsLookup, options);
  let inheritedCount = 0;
  let stillEmptyCount = 0;
  for (const row of needsLookup) {
    const key = buildDealSheetPlacementCompositeKey(row?.DEAL_SHEET_ID, row?.PLACEMENT_ID);
    if (!key) {
      stillEmptyCount++;
      continue;
    }
    const fromActive = lookedUp.get(key);
    if (fromActive == null || fromActive === "") {
      stillEmptyCount++;
      continue;
    }
    row.NEW_HIRE_DATE = fromActive;
    inheritedCount++;
  }
  logDetail(
    `[enriched sync] [BigQuery insertAll] ended NEW_HIRE_DATE inherit from active: inherited=${inheritedCount} stillEmpty=${stillEmptyCount}`
  );
  return rows;
}

/**
 * Compute insert ID for deduplication.
 *
 * No longer used by insertAll: since the switch from streaming inserts to load jobs there is no
 * insertId to attach. Retained because it is exported. Row-level dedupe is done explicitly in the
 * insert*Batch functions (DEAL_SHEET_ID / PLACEMENT_ID / per-log dedupe keys) before insertAll runs.
 */
function computeInsertId(obj, absoluteIndex, options = {}) {
  const field =
    typeof options.insertIdField === "string" && options.insertIdField.trim() !== ""
      ? options.insertIdField.trim()
      : config.bigQuery.insertIdField;
  const candidate = field && obj && Object.prototype.hasOwnProperty.call(obj, field) ? obj[field] : null;
  const s = candidate == null ? "" : String(candidate).trim();
  return s ? s : `idx_${absoluteIndex}`;
}

/**
 * BigQuery query() often returns DATE / TIMESTAMP / DATETIME as `{ value: "..." }`.
 * Streaming insert expects JSON primitives (ISO strings / numbers), not those wrappers.
 */
function sanitizeValueForStreamingInsert(v) {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v === "bigint") return Number(v);
  if (v instanceof Date) return v.toISOString();
  if (Array.isArray(v)) return v.map((x) => sanitizeValueForStreamingInsert(x));
  if (typeof v === "object") {
    const keys = Object.keys(v);
    if (keys.length === 1 && keys[0] === "value") {
      return sanitizeValueForStreamingInsert(v.value);
    }
    const out = {};
    for (const k of keys) {
      const inner = sanitizeValueForStreamingInsert(v[k]);
      if (inner !== undefined) out[k] = inner;
    }
    return out;
  }
  return v;
}

/**
 * Strip query-only fields and unwrap BigQuery value wrappers for table.insert(raw).
 */
function sanitizeRowForBigQueryStreamingInsert(row) {
  if (!row || typeof row !== "object") return row;
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    // Strip query-only / pipeline-internal fields: the fixed set below plus any "__"-prefixed temp
    // field (e.g. __PREV_RECRUITER_*), which never belong in the BigQuery streaming insert.
    if (k === "_rn" || k === "_INSERT_ID" || k === "rn" || k === "_src" || k === "_src_table" || k.startsWith("__")) continue;
    const inner = sanitizeValueForStreamingInsert(v);
    if (inner !== undefined) out[k] = inner;
  }
  return sanitizeLocumsDealSheetRow(sanitizeCanadaDealSheetRow(out));
}

function isEmptyDateFieldValue(value) {
  if (value == null) return true;
  if (typeof value === "string" && value.trim() === "") return true;
  return false;
}

function formatDateInTimeZone(dateTime, timeZone) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(dateTime));
}

/**
 * Reserved for insert-time date stamps. EXTENSION_DATE is set during enrich from earliest BOOKED note.
 * NEW_HIRE_DATE is sourced from job-submittal-notes during enrich (not stamped here).
 * @returns {Record<string, string>} fields to merge into insert json (may be empty)
 */
function computeDealSheetFirstInsertDateStamps() {
  return {};
}

/**
 * Build the newline-delimited JSON payload for a load job.
 *
 * Split out from insertAll so the row shaping (sanitize + LAST_UPDATED default + date stamps) can be
 * unit-tested without touching BigQuery. Returns the NDJSON buffer plus the shaped rows.
 */
function buildLoadJobPayload(rows, options = {}) {
  // Insert-time timestamp for auditing/debugging in BigQuery (TIMESTAMP column).
  // BigQuery accepts RFC3339/ISO-8601 like "2026-04-07T15:04:05.123Z".
  const insertTs = new Date().toISOString();

  const jsonRows = rows.map((row) => {
    const clean = sanitizeRowForBigQueryStreamingInsert(row);
    const dateTime = clean?.LAST_UPDATED != null && String(clean.LAST_UPDATED).trim() !== ""
      ? clean.LAST_UPDATED
      : insertTs;
    const json = {
      ...clean,
      LAST_UPDATED: dateTime,
    };
    if (options.applyDealSheetDateStamps === true) {
      Object.assign(json, computeDealSheetFirstInsertDateStamps(clean, dateTime));
    }
    // undefined would serialize away silently; null is the explicit "no value" BigQuery expects.
    for (const [k, v] of Object.entries(json)) {
      if (v === undefined) json[k] = null;
    }
    return json;
  });

  const ndjson = jsonRows.map((r) => JSON.stringify(r)).join("\n");
  return { jsonRows, buffer: Buffer.from(ndjson, "utf8") };
}

/**
 * Insert rows to BigQuery using a LOAD JOB (not the streaming insert API).
 *
 * Streaming inserts (tabledata.insertAll) park rows in a streaming buffer for up to ~90 minutes, and
 * BigQuery refuses any UPDATE/DELETE that would touch that buffer. The post-insert backfills in this
 * pipeline (DELIVERY_POC, EXT_OR_REHIRE_BY_RMG, cluster/region) run seconds after the insert, so they
 * failed on every single run. Load jobs write straight to managed storage — no buffer, so those DML
 * steps succeed immediately.
 *
 * Two streaming-only behaviours are replaced rather than lost:
 *   - skipInvalidRows  -> maxBadRecords (bad rows are skipped, the rest still load)
 *   - insertId dedupe  -> nothing. It keyed on DEAL_SHEET_ID, but this pipeline appends multiple rows
 *                         per DEAL_SHEET_ID by design (append-on-change), and BigQuery's dedupe is
 *                         best-effort within a ~1 minute window, so it never actually fired. The real
 *                         protection is the explicit DEAL_SHEET_ID/PLACEMENT_ID dedupe in
 *                         insertEnrichedDealSheetBatch, which is untouched.
 */
async function insertAll(rows, options = {}) {
  if (!rows || rows.length === 0) return { inserted: 0, attempted: 0, errors: [] };

  const { datasetId, tableId } = resolveBqDatasetTable(options);
  const table = bigquery.dataset(datasetId).table(tableId);

  // START_DATE swap: the pipeline works in the internal format; the swap tables store the other one.
  const { buffer } = buildLoadJobPayload(toStoredStartRowsForTable(rows, tableId), options);

  const loadOptions = {
    sourceFormat: "NEWLINE_DELIMITED_JSON",
    writeDisposition: "WRITE_APPEND",
    createDisposition: "CREATE_NEVER",
    ignoreUnknownValues: config.bigQuery.ignoreUnknownValues,
    // Streaming used skipInvalidRows to drop bad rows and keep the rest; maxBadRecords is the load-job
    // equivalent. Unbounded so a single malformed row can never fail an otherwise good batch.
    maxBadRecords: config.bigQuery.skipInvalidRows ? rows.length : 0,
  };

  try {
    // table.load() only accepts a file path / GCS file, so feed the NDJSON through a write stream.
    const completed = await new Promise((resolve, reject) => {
      const stream = table.createWriteStream(loadOptions);
      stream.on("error", reject);
      stream.on("job", (job) => {
        job.on("error", reject);
        job.on("complete", (meta) => resolve(meta));
      });
      stream.end(buffer);
    });

    // outputRows is what actually landed; rows skipped via maxBadRecords are reported here (and in
    // status.errors) rather than thrown, mirroring how skipInvalidRows silently dropped rows before.
    const outputRows = Number(completed?.statistics?.load?.outputRows);
    const inserted = Number.isFinite(outputRows) ? outputRows : rows.length;
    const skippedErrors = completed?.status?.errors ?? [];
    if (inserted < rows.length) {
      logError(
        `[enriched sync] [BigQuery insertAll] BAD_ROWS_SKIPPED attempted=${rows.length} inserted=${inserted} sample=${JSON.stringify(skippedErrors.slice(0, 3))}`
      );
    }
    return { inserted, attempted: rows.length, errors: skippedErrors };
  } catch (e) {
    // Load jobs report row problems as job errors rather than per-row entries. Keep the same return
    // shape (and log prefix) as the streaming path so callers and log greps keep working.
    const errors = Array.isArray(e?.errors) && e.errors.length > 0 ? e.errors : null;
    if (errors) {
      logError(
        `[enriched sync] [BigQuery insertAll] LOAD_ERRORS sample=${JSON.stringify(errors.slice(0, 3))}`
      );
      return { inserted: 0, attempted: rows.length, errors };
    }
    throw e;
  }
}

/**
 * Insert enriched deal sheet batch with deduplication
 */
async function insertEnrichedDealSheetBatch(combinedRows, insertIdBase, options = {}) {
  if (!combinedRows || combinedRows.length === 0) {
    logDetail(`[enriched sync] [BigQuery insertAll] SKIP: no rows to insert`);
    return { inserted: 0, attempted: 0, errorBatches: 0, insertedKeys: new Set() };
  }

  let rowsToInsert = combinedRows;
  const skipExistingDealSheets = options.skipExistingDealSheets === true;
  const dedupeByPlacementId = options.dedupeByPlacementId === true;
  const skipDidNotAcceptIfAlreadyDidNotAccept = options.skipDidNotAcceptIfAlreadyDidNotAccept === true;
  const appendOnChangeByDealSheet = options.appendOnChangeByDealSheet === true;
  const rejectIfExistingDealSheetOrPlacement = options.rejectIfExistingDealSheetOrPlacement === true;
  // Health insert trigger: an existing DEAL_SHEET_ID alone no longer blocks a row — only an existing
  // PLACEMENT_ID does (reject-existing below). See isPlacementKeyedDealSheetTable.
  const dedupeExistingByPlacementOnly = options.dedupeExistingByPlacementOnly === true;
  const compareIgnoreFields = Array.isArray(options.compareIgnoreFields) ? options.compareIgnoreFields : [];

  if (dedupeByPlacementId && rowsToInsert.length > 0) {
    const seenPlacementIdsInBatch = new Set();
    const filtered = [];
    let droppedSameBatchPlacement = 0;
    for (const row of rowsToInsert) {
      const pidRaw = row?.PLACEMENT_ID;
      const pid = pidRaw == null ? "" : String(pidRaw).trim();
      if (!pid) {
        filtered.push(row);
        continue;
      }
      if (seenPlacementIdsInBatch.has(pid)) {
        droppedSameBatchPlacement++;
        continue;
      }
      seenPlacementIdsInBatch.add(pid);
      filtered.push(row);
    }
    rowsToInsert = filtered;
    if (droppedSameBatchPlacement > 0) {
      logDetail(
        `[enriched sync] [BigQuery insertAll] dedupe(same batch PLACEMENT_ID): dropped=${droppedSameBatchPlacement} remaining=${rowsToInsert.length}`
      );
    }
  }

  if (skipExistingDealSheets && !dedupeExistingByPlacementOnly) {
    const ids = [];
    for (const row of combinedRows) {
      const id = row?.DEAL_SHEET_ID;
      if (id != null && String(id).trim() !== "") {
        ids.push(String(id).trim());
      }
    }

    const existingIds = await fetchExistingDealSheetIdsSet(ids, {
      datasetId: options.datasetId,
      tableId: options.tableId,
    });
    if (existingIds.size > 0) {
      const filtered = [];
      let skipped = 0;
      for (const row of combinedRows) {
        const dsid = row?.DEAL_SHEET_ID;
        const key = dsid == null ? "" : String(dsid).trim();
        if (key !== "" && existingIds.has(key)) {
          skipped++;
          continue;
        }
        filtered.push(row);
      }
      rowsToInsert = filtered;
      logDetail(
        `[enriched sync] [BigQuery insertAll] dedupe(existing DEAL_SHEET_ID): skipped=${skipped} remaining=${rowsToInsert.length}`
      );
    }
  }

  if ((dedupeByPlacementId || skipDidNotAcceptIfAlreadyDidNotAccept) && rowsToInsert.length > 0) {
    const placementIds = [];
    for (const row of rowsToInsert) {
      const pid = row?.PLACEMENT_ID;
      if (pid == null || String(pid).trim() === "") continue;
      placementIds.push(String(pid).trim());
    }
    const existingByPlacement = await fetchPlacementStatusesByPlacementIds(placementIds, {
      datasetId: options.datasetId,
      tableId: options.tableId,
    });

    if (existingByPlacement.size > 0) {
      const filtered = [];
      let skippedByPlacementId = 0;
      let skippedByDidNotAccept = 0;
      for (const row of rowsToInsert) {
        const pidRaw = row?.PLACEMENT_ID;
        const pid = pidRaw == null ? "" : String(pidRaw).trim();
        if (!pid) {
          filtered.push(row);
          continue;
        }
        const existingStatuses = existingByPlacement.get(pid);
        if (!existingStatuses || existingStatuses.size === 0) {
          filtered.push(row);
          continue;
        }

        if (dedupeByPlacementId) {
          skippedByPlacementId++;
          continue;
        }

        if (skipDidNotAcceptIfAlreadyDidNotAccept && existingStatuses.has("DID NOT ACCEPT")) {
          skippedByDidNotAccept++;
          continue;
        }

        filtered.push(row);
      }

      rowsToInsert = filtered;
      logDetail(
        `[enriched sync] [BigQuery insertAll] dedupe(existing PLACEMENT_ID): skippedByPlacementId=${skippedByPlacementId} skippedByDidNotAccept=${skippedByDidNotAccept} remaining=${rowsToInsert.length}`
      );
    }
  }

  if (
    rejectIfExistingDealSheetOrPlacement &&
    !appendOnChangeByDealSheet &&
    rowsToInsert.length > 0
  ) {
    const dealSheetIds = [];
    const placementIds = [];
    for (const row of rowsToInsert) {
      const dsid = row?.DEAL_SHEET_ID;
      if (dsid != null && String(dsid).trim() !== "") dealSheetIds.push(String(dsid).trim());
      const pid = row?.PLACEMENT_ID;
      if (pid != null && String(pid).trim() !== "") placementIds.push(String(pid).trim());
    }
    const existingDealSheets = dedupeExistingByPlacementOnly
      ? new Set()
      : await fetchExistingDealSheetIdsSet(dealSheetIds, {
        datasetId: options.datasetId,
        tableId: options.tableId,
      });
    const existingPlacements = await fetchExistingPlacementIdsSet(placementIds, {
      datasetId: options.datasetId,
      tableId: options.tableId,
    });
    if (existingDealSheets.size > 0 || existingPlacements.size > 0) {
      const filtered = [];
      let skippedExistingDealSheet = 0;
      let skippedExistingPlacement = 0;
      for (const row of rowsToInsert) {
        const dsKey = row?.DEAL_SHEET_ID == null ? "" : String(row.DEAL_SHEET_ID).trim();
        const pidKey = row?.PLACEMENT_ID == null ? "" : String(row.PLACEMENT_ID).trim();
        if (dsKey !== "" && existingDealSheets.has(dsKey)) {
          skippedExistingDealSheet++;
          continue;
        }
        if (pidKey !== "" && existingPlacements.has(pidKey)) {
          skippedExistingPlacement++;
          continue;
        }
        filtered.push(row);
      }
      rowsToInsert = filtered;
      logDetail(
        `[enriched sync] [BigQuery insertAll] reject-existing(DEAL_SHEET_ID|PLACEMENT_ID): skippedExistingDealSheet=${skippedExistingDealSheet} skippedExistingPlacement=${skippedExistingPlacement} remaining=${rowsToInsert.length}`
      );
    }
  }

  if (!appendOnChangeByDealSheet && rowsToInsert.length > 0 && options.first_insert_placement_status_allowlist != null) {
    const firstInsertAllowSet = resolveFirstInsertPlacementAllowlist(options);
    const filtered = [];
    let skippedByPlacementStatus = 0;
    for (const row of rowsToInsert) {
      if (placementStatusAllowsFirstInsert(row?.PLACEMENT_STATUS, firstInsertAllowSet)) {
        filtered.push(row);
      } else {
        skippedByPlacementStatus++;
      }
    }
    rowsToInsert = filtered;
    if (skippedByPlacementStatus > 0) {
      logDetail(
        `[enriched sync] [BigQuery insertAll] insert-only first_insert_allowlist: skippedByPlacementStatus=${skippedByPlacementStatus} remaining=${rowsToInsert.length}`
      );
    }
  }

  // DID NOT ACCEPT rows have END_DATE/TENTATIVE_END_DATE overwritten further down the pipeline (END_DATE =
  // START_DATE, TENTATIVE_END_DATE blank). Apply that override BEFORE the change-gate so the gate compares
  // the FINAL dates against the stored (already-overridden) baseline — otherwise the pre-override
  // END_DATE differs from the baseline on every run and appends a 0-diff row forever. Idempotent: the
  // later call at insert time still runs (it also covers rows that skip this gate).
  rowsToInsert = applyDidNotAcceptDateOverrides(rowsToInsert);

  if (appendOnChangeByDealSheet && rowsToInsert.length > 0) {
    const ignoreFieldsSet = new Set(compareIgnoreFields.map((f) => String(f).trim()).filter(Boolean));
    const firstInsertAllowSet = resolveFirstInsertPlacementAllowlist(options);
    const latestRowsByCompositeKey = await fetchLatestRowsByDealSheetPlacementPairs(rowsToInsert, {
      datasetId: options.datasetId,
      tableId: options.tableId,
    });
    // Lazy: contractIdOverride requires this module.
    const { contractIdOverrideForRow } = require("./contractIdOverride");
    const contractIdOverrides = await loadContractIdOverridesForInsert(resolveBqDatasetTable(options).tableId);
    let contractIdOverrideReappended = 0;

    const filtered = [];
    let unchangedSkipped = 0;
    let changedIncluded = 0;
    let noBaselineIncluded = 0;
    let newRowSkippedByPlacementStatus = 0;
    let missingPlacementIdCount = 0;
    let moveRunrateForcedFalse = 0;
    let moveRunrateKeptNull = 0;
    let isRejectedResetCount = 0;
    let contractIdCarriedCount = 0;
    let manualColumnsCarriedTotal = 0;
    let tentativeFrozenCount = 0;
    let newHireFrozenCount = 0;
    let submissionFrozenCount = 0;
    let extensionFrozenCount = 0;
    let offerTimeFrozenCount = 0;
    for (const row of rowsToInsert) {
      const dsid = row?.DEAL_SHEET_ID == null ? "" : String(row.DEAL_SHEET_ID).trim();
      if (!dsid) {
        noBaselineIncluded++;
        filtered.push(row);
        continue;
      }
      const pid = row?.PLACEMENT_ID == null ? "" : String(row.PLACEMENT_ID).trim();
      if (!pid) {
        missingPlacementIdCount++;
        if (placementStatusAllowsFirstInsert(row?.PLACEMENT_STATUS, firstInsertAllowSet)) {
          noBaselineIncluded++;
          filtered.push(row);
        } else {
          newRowSkippedByPlacementStatus++;
        }
        continue;
      }
      const compositeKey = buildDealSheetPlacementCompositeKey(dsid, pid);
      const existing = latestRowsByCompositeKey.get(compositeKey);
      if (!existing) {
        if (placementStatusAllowsFirstInsert(row?.PLACEMENT_STATUS, firstInsertAllowSet)) {
          noBaselineIncluded++;
          filtered.push(row);
        } else {
          newRowSkippedByPlacementStatus++;
        }
        continue;
      }
      // ENDED vs ENDED<30 against the INITIAL_START_DATE this row will carry (the baseline's — it is
      // a manual column), so the gate compares the FINAL status. Without this an API row that maps
      // to plain ENDED would differ from a stored ENDED<30 on every run and append a 0-diff row.
      // DID NOT ACCEPT: dates frozen from the baseline BEFORE the gate, so a reused job's moved
      // start date neither appends a row nor changes the stored dates.
      const dnaFrozenRow = applyDidNotAcceptDateOverridesForRow(
        applyDidNotAcceptStartEndFreeze(row, existing).row
      );
      const endedStatusRow = applyEndedPlacementStatusByInitialStart(dnaFrozenRow, existing.INITIAL_START_DATE);
      // An approver-assigned id (contractIdOverride.js) IS this placement's id, whatever the stored
      // latest row says. A latest row that disagrees was appended by a run that read its baseline
      // before the approve rewrote it, so it is re-appended even with no other change.
      const overrideId = contractIdOverrideForRow(row, contractIdOverrides);
      const overrideMismatch =
        overrideId != null && normalizeContractIdOrNull(existing.CONTRACT_ID) !== overrideId;
      if (overrideMismatch) contractIdOverrideReappended++;
      if (hasBusinessColumnChanges(endedStatusRow, existing, ignoreFieldsSet) || overrideMismatch) {
        changedIncluded++;
        const carryForward = applyManualColumnsCarryForward(endedStatusRow, existing);
        manualColumnsCarriedTotal += carryForward.carriedCount;
        const previousRecruiterAdjusted = applyPreviousRecruiterOnRecruiterChange(carryForward.row, existing);
        const tentativeAdjusted = applyTentativeDateFreeze(previousRecruiterAdjusted.row, existing);
        if (tentativeAdjusted.frozen) tentativeFrozenCount++;
        const newHireAdjusted = applyNewHireDateFreeze(tentativeAdjusted.row, existing);
        if (newHireAdjusted.frozen) newHireFrozenCount++;
        const submissionAdjusted = applySubmissionDateFreeze(newHireAdjusted.row, existing);
        if (submissionAdjusted.frozen) submissionFrozenCount++;
        const extensionAdjusted = applyExtensionDateFreeze(submissionAdjusted.row, existing);
        if (extensionAdjusted.frozen) extensionFrozenCount++;
        const offerTimeAdjusted = applyOfferTimeStartDateFreeze(extensionAdjusted.row, existing);
        if (offerTimeAdjusted.frozen) offerTimeFrozenCount++;
        const moveRunrateAdjusted = applyMoveRunrateAppendOverride(offerTimeAdjusted.row, existing);
        const withRejectedReset = applyIsRejectedResetForChangedUpdate(moveRunrateAdjusted.row, existing);
        if (moveRunrateAdjusted.forcedFalse) moveRunrateForcedFalse++;
        if (moveRunrateAdjusted.keptNull) moveRunrateKeptNull++;
        if (withRejectedReset?.IS_REJECTED === "False") isRejectedResetCount++;
        const contractIdCarried = applyContractIdCarryForward(
          withRejectedReset,
          overrideId != null ? { ...existing, CONTRACT_ID: overrideId } : existing
        );
        if (contractIdCarried.carried) contractIdCarriedCount++;
        // Mark as an update-append (has a baseline): hierarchy is carried forward verbatim and
        // must NOT be re-derived from the directory. Re-deriving would re-fill a field a
        // recruiter-hierarchy MOVE deliberately vacated (see applyRecruiterHierarchyMovesToDealSheet)
        // and put the same person in two fields. Freeze = set once at first insert.
        filtered.push(
          applyFrozenStatusCsmCarryForward({ ...contractIdCarried.row, __CARRIED_FORWARD_UPDATE: true }, existing)
        );
        continue;
      }
      unchangedSkipped++;
    }
    rowsToInsert = filtered;
    logDetail(
      `[enriched sync] [BigQuery insertAll] append-on-change(DEAL_SHEET_ID+PLACEMENT_ID): changedIncluded=${changedIncluded} noBaselineIncluded=${noBaselineIncluded} newRowSkippedByPlacementStatus=${newRowSkippedByPlacementStatus} missingPlacementIdCount=${missingPlacementIdCount} moveRunrateForcedFalse=${moveRunrateForcedFalse} moveRunrateKeptNull=${moveRunrateKeptNull} unchangedSkipped=${unchangedSkipped} remaining=${rowsToInsert.length}`
      + ` isRejectedResetCount=${isRejectedResetCount} manualColumnsCarriedTotal=${manualColumnsCarriedTotal}`
      + ` contractIdCarriedCount=${contractIdCarriedCount}`
      + ` contractIdOverrides=${contractIdOverrides.size} contractIdOverrideReappended=${contractIdOverrideReappended}`
      + ` tentativeFrozenCount=${tentativeFrozenCount}`
      + ` newHireFrozenCount=${newHireFrozenCount}`
      + ` submissionFrozenCount=${submissionFrozenCount}`
      + ` extensionFrozenCount=${extensionFrozenCount}`
      + ` offerTimeFrozenCount=${offerTimeFrozenCount}`
    );
  }

  // PREVIOUS_RECRUITER_* is no longer written to the deal sheet (the frontend derives it); the
  // ownership log reads the recruiter handover from the deal sheet's version history instead.

  rowsToInsert = await applyPreviousRecruiterIntoNewRecruiterHierarchyForRows(rowsToInsert);

  // FT DEAL first insert: NEW_HIRE_DATE = insert time, BEFORE the hierarchy step (it anchors on
  // NEW_HIRE_DATE). Ended tables wait until after the active-table inherit below, so an FT placement
  // already in the active table keeps its original insert date there.
  const ftNewHireInsertTs = new Date().toISOString();
  const insertIntoEndedTable = ENDED_DEAL_SHEET_TABLE_IDS.includes(
    String(resolveBqDatasetTable(options).tableId ?? "").trim()
  );
  if (!insertIntoEndedTable) {
    rowsToInsert = rowsToInsert.map((row) => applyFtNewHireDateOnFirstInsert(row, ftNewHireInsertTs));
  }

  rowsToInsert = await applyDealRecruiterHierarchyForInsertRows(
    rowsToInsert,
    resolveBqDatasetTable(options)
  );

  if (!rowsToInsert || rowsToInsert.length === 0) {
    logDetail(`[enriched sync] [BigQuery insertAll] SKIP: all rows filtered by dedupe rules`);
    return { inserted: 0, attempted: 0, errorBatches: 0, insertedKeys: new Set() };
  }

  const beforeTrainingFilter = rowsToInsert.length;
  rowsToInsert = rowsToInsert.filter((r) => !shouldExcludeRowFromBigQuery(r));
  const droppedTraining = beforeTrainingFilter - rowsToInsert.length;
  if (droppedTraining > 0) {
    logDetail(
      `[enriched sync] [BigQuery insertAll] training/dummy filter: dropped=${droppedTraining} remaining=${rowsToInsert.length}`
    );
  }

  if (!rowsToInsert.length) {
    logDetail(`[enriched sync] [BigQuery insertAll] SKIP: all rows filtered by training/dummy rules`);
    return { inserted: 0, attempted: 0, errorBatches: 0, insertedKeys: new Set() };
  }

  if (options.skip_contract_id === true) {
    rowsToInsert = rowsToInsert.map((row) => ({ ...row, CONTRACT_ID: null }));
    logDetail(
      `[enriched sync] [BigQuery insertAll] skip_contract_id: CONTRACT_ID cleared for insert count=${rowsToInsert.length}`
    );
  } else {
    // Phase B: allocate Firestore-backed CONTRACT_IDs only for rows that will
    // actually be inserted (defer allocation pattern). Rows already carrying a
    // CONTRACT_ID from Phase A (resolveContractIdsForRows) are left untouched.
    // Phase B also re-checks BigQuery by DEAL_SHEET_ID before minting (safety net
    // when Phase A missed due to timing or lookup failure).
    // Lazy require to avoid module-load circular dependency with contractIdResolver.
    const { allocateContractIdsForInsertableRows } = require("./contractIdResolver");
    // bqOptions carries the dataset/table actually being written. Without it the existing-id
    // reuse inside the allocator (applyExistingContractIdsByDealSheetId ->
    // fetchContractIdsByDealSheetIds) fell back to config defaults, so a placement that already
    // had a CONTRACT_ID in the destination table looked brand new and got a freshly minted id.
    await allocateContractIdsForInsertableRows(rowsToInsert, {
      tableId: options.tableId,
      bqOptions: resolveBqDatasetTable(options),
    });
  }

  // AFTER the run-rate identity rule above, deliberately. That rule matches an EXTENSION against the
  // run-rate row's date window, which is the only thing that can tell one of a candidate's contracts
  // from the next; the tiers below match on candidate+client identity alone and cannot. Every tier
  // here is fill-if-empty, so running them second makes them a fallback for extensions the window
  // could not place (a contract whose run-rate END_DATE has not caught up with the extension yet)
  // instead of a competitor that wins by going first.
  rowsToInsert = await applyExtensionInheritForInsertRows(
    rowsToInsert,
    resolveBqDatasetTable(options)
  );

  const generatedUuidField =
    typeof options.generatedUuidField === "string" && options.generatedUuidField.trim() !== ""
      ? options.generatedUuidField.trim()
      : "";
  if (generatedUuidField) {
    rowsToInsert = rowsToInsert.map((row) => {
      const next = { ...row };
      const raw = next[generatedUuidField];
      const existing = raw == null ? "" : String(raw).trim();
      if (!existing) next[generatedUuidField] = randomUUID();
      return next;
    });
  }

  rowsToInsert = await resolveNewHireDatesForEndedRows(rowsToInsert, {
    datasetId: options.datasetId,
    tableId: options.tableId,
  });

  // Ended-table FT DEAL not found in the active table: stamp the insert time (fill-if-empty).
  rowsToInsert = rowsToInsert.map((row) => applyFtNewHireDateOnFirstInsert(row, ftNewHireInsertTs));

  rowsToInsert = applyExtensionStartDatesForInsertRows(rowsToInsert);

  // DEAL rows: INITIAL_START_DATE = START_DATE (first placement's own start is the original).
  rowsToInsert = applyOriginalStartDateForDealRows(rowsToInsert);

  // ENDED vs ENDED<30 from INITIAL_START_DATE -> END_DATE, now that INITIAL_START_DATE is final.
  rowsToInsert = rowsToInsert.map((row) => applyEndedPlacementStatusByInitialStart(row));

  // DID NOT ACCEPT rows: END_DATE = START_DATE, TENTATIVE_END_DATE blank (never started).
  rowsToInsert = applyDidNotAcceptDateOverrides(rowsToInsert);

  // NOTE: offer-rejected EXTENSION rows are NOT date-overridden from the candidate's prior ENDED
  // placement any more (applyOfferRejectedExtensionEndedDatesForInsertRows). Business decision: the
  // row keeps its OWN START_DATE — the extension that was offered. Pulling the prior assignment's
  // dates stamped these rows with 2022/2024/2025 starts, which both misrepresented the placement and
  // put them below the START_DATE >= 2026-01-01 cutoff. END_DATE for them is handled by
  // applyDidNotAcceptDateOverrides above (never worked -> end = start).

  rowsToInsert = await applyOnsiteAmCsmHierarchyForRows(rowsToInsert, resolveBqDatasetTable(options));

  // Enforce name/emp-no consistency (name "NA"/blank -> emp-no "NA") before DELIVERY_POC is derived.
  rowsToInsert = rowsToInsert.map((row) => applyHierarchyNameEmpConsistency(row));

  // Derive DELIVERY_POC from the now-final hierarchy columns (frozen on first insert).
  rowsToInsert = await applyDeliveryPocForInsertRows(rowsToInsert);

  // Health rows default ENTITY to HEALTH, after every carry/inherit tier above has had its say.
  rowsToInsert = rowsToInsert.map((row) => applyHealthDefaultEntity(row));

  // FT rows: both payment-terms columns are "FT", overriding whatever a carry tier put there.
  rowsToInsert = rowsToInsert.map((row) => applyFtPaymentTerms(row));

  // FINAL min-START_DATE gate. The caller's pre-insert filter (transform_rows_fn) runs on the
  // ENRICHED row, but steps above still rewrite START_DATE afterwards — most notably
  // applyOfferRejectedExtensionEndedDatesForInsertRows, which pulls START_DATE/END_DATE from the
  // candidate's most-recent PRIOR ended assignment (often years old). Those rows passed the caller's
  // filter on their own start date and then landed with a 2022/2024/2025 START_DATE. Re-check here,
  // against the FINAL value, so nothing below the cutoff can reach the table by any path.
  if (Number.isFinite(Number(options.min_start_date_ms)) && rowsToInsert.length > 0) {
    const minMs = Number(options.min_start_date_ms);
    const kept = rowsToInsert.filter((row) =>
      startDateOnOrAfterUtcMin(effectiveMinFilterDate(row), minMs)
    );
    const droppedBelowMinStart = rowsToInsert.length - kept.length;
    if (droppedBelowMinStart > 0) {
      logDetail(
        `[enriched sync] [BigQuery insertAll] final min_start_date gate: droppedBelowMinStart=${droppedBelowMinStart}`
        + ` min_start_date=${new Date(minMs).toISOString().slice(0, 10)} remaining=${kept.length}`
      );
    }
    rowsToInsert = kept;
    if (rowsToInsert.length === 0) {
      return { inserted: 0, attempted: 0, errorBatches: 0, insertedKeys: new Set() };
    }
  }

  const result = await insertAll(rowsToInsert, {
    insertIdBase,
    datasetId: options.datasetId,
    tableId: options.tableId,
    applyDealSheetDateStamps: true,
  });
  const hasErrors = result.errors && result.errors.length > 0;

  const insertedKeys = new Set();
  for (const row of rowsToInsert) {
    const key = buildDealSheetPlacementCompositeKey(row?.DEAL_SHEET_ID, row?.PLACEMENT_ID);
    if (key) insertedKeys.add(key);
  }

  logDetail(
    `[enriched sync] [BigQuery insertAll] ${hasErrors ? "PARTIAL" : "OK"} attempted=${result.attempted} inserted=${result.inserted}`
  );

  // CONTRACT_CHAIN ownership logs for the rows just written, in THIS run. The scheduled scan runs
  // once at the end of a trigger and would otherwise leave a new extension's handover row missing
  // until a later run — a visible gap where the deal exists but its ownership log does not. Non-fatal
  // and idempotent (the log batch dedupes), so the scheduled scan stays as the safety net.
  //
  // Locums rows are excluded while that domain is being validated: its deal sheet is deleted and
  // re-synced repeatedly, and each run would otherwise seed ownership_change_logs rows keyed on
  // placements that are about to disappear. Canada's ownership logs are ON
  // (OWNERSHIP_LOG_WRITES_ENABLED_FOR_CANADA). Filtered on the ROWS themselves (Canada by CLIENT_STATE
  // province, Locums by recruiter email), not on a caller flag, so no insert path can miss the gate.
  // Province beats the locums recruiter email, as it does everywhere else.
  let contractChainOwnershipLog = null;
  const ownershipLogRows = rowsToInsert.filter((row) => {
    if (isCanadaDealSheetRow(row)) return OWNERSHIP_LOG_WRITES_ENABLED_FOR_CANADA;
    if (LOG_WRITES_DISABLED_FOR_LOCUMS && isCynetLocumsRecruiter(row?.ASSIGNMENT_RECRUITER_EMAIL)) {
      return false;
    }
    return true;
  });
  if (
    options.skipInsertTimeContractChainOwnershipLogs !== true &&
    result.inserted > 0 &&
    ownershipLogRows.length > 0
  ) {
    try {
      contractChainOwnershipLog = await insertContractChainOwnershipLogsForInsertedRows(ownershipLogRows, {
        dealSheetDatasetId: options.datasetId,
      });
    } catch (ownErr) {
      logError(
        `[enriched sync] insert-time contract-chain ownership logs FAILED (non-fatal)`,
        ownErr
      );
    }
  }

  return {
    inserted: result.inserted,
    attempted: result.attempted,
    errorBatches: hasErrors ? 1 : 0,
    insertedKeys,
    contractChainOwnershipLog,
    // Fully-derived rows exactly as written (hierarchy, DELIVERY_POC, CSM, SKU, etc.). Callers
    // that need to echo the final row (e.g. the refresh API response) use this.
    finalRows: rowsToInsert,
  };
}

/**
 * Partition enriched rows by ASSIGNMENT_RECRUITER_EMAIL domain and insert each group into its table.
 */
async function insertEnrichedDealSheetBatchRouted(combinedRows, insertIdBase, options = {}) {
  if (!combinedRows || combinedRows.length === 0) {
    logDetail(`[enriched sync] [BigQuery insertAll] routed SKIP: no rows to insert`);
    return { inserted: 0, attempted: 0, errorBatches: 0, insertedKeys: new Set() };
  }

  const groups = new Map();
  const resolveTableId =
    typeof options.resolveTableId === "function"
      ? options.resolveTableId
      : (row) => resolveActiveDealSheetTableIdForRow(row);
  let skippedNotAllowed = 0;
  for (const row of combinedRows) {
    const tid = resolveTableId(row);
    // cynet_locums_deal_sheet takes OFFERING=LOCUMS only — see rowAllowedInActiveTable. Guarded here
    // too (not just in the domain filter) so a manual run with no sync_domain cannot write one.
    if (!rowAllowedInActiveTable(tid, row)) {
      skippedNotAllowed++;
      continue;
    }
    if (!groups.has(tid)) groups.set(tid, []);
    groups.get(tid).push(row);
  }
  if (skippedNotAllowed > 0) {
    logLine(
      `[enriched sync] [BigQuery insertAll] routed: skipped ${skippedNotAllowed} row(s) not allowed in their table (locums table takes OFFERING=LOCUMS only)`
    );
  }

  let inserted = 0;
  let attempted = 0;
  let errorBatches = 0;
  let base = insertIdBase;
  const parts = [];
  const insertedKeys = new Set();
  const finalRows = [];
  for (const [tableId, rows] of groups) {
    parts.push(`${tableId}=${rows.length}`);
    const r = await insertEnrichedDealSheetBatch(rows, base, { ...options, tableId });
    if (Array.isArray(r.finalRows)) finalRows.push(...r.finalRows);
    inserted += r.inserted;
    attempted += r.attempted;
    errorBatches += r.errorBatches;
    base += r.attempted;
    if (r.insertedKeys && typeof r.insertedKeys[Symbol.iterator] === "function") {
      for (const k of r.insertedKeys) insertedKeys.add(k);
    }
  }
  if (groups.size > 1) {
    logDetail(`[enriched sync] [BigQuery insertAll] routed partitions: ${parts.join(", ")}`);
  }

  return { inserted, attempted, errorBatches, insertedKeys, finalRows };
}

/**
 * Insert rate-change logs (only RATE_CHANGE === YES; defense in depth vs transform in syncService).
 */
async function insertRateChangeLogBatch(logRows, insertIdBase, options = {}) {
  if (!logRows || logRows.length === 0) {
    logDetail(`[rate-change logs] [BigQuery insertAll] SKIP: no rows to insert`);
    return { inserted: 0, attempted: 0, errorBatches: 0 };
  }

  const generatedUuidField =
    typeof options.generatedUuidField === "string" && options.generatedUuidField.trim() !== ""
      ? options.generatedUuidField.trim()
      : "ID";
  if (generatedUuidField) {
    logRows = logRows.map((row) => {
      const next = { ...row };
      const raw = next[generatedUuidField];
      const existing = raw == null ? "" : String(raw).trim();
      if (!existing) next[generatedUuidField] = randomUUID();
      return next;
    });
  }

  const beforeYesFilter = logRows.length;
  logRows = logRows.filter((r) => String(r?.RATE_CHANGE ?? "").trim().toUpperCase() === "YES");
  const droppedNonYes = beforeYesFilter - logRows.length;
  if (droppedNonYes > 0) {
    logDetail(`[rate-change logs] RATE_CHANGE=YES only: dropped=${droppedNonYes} non-YES row(s)`);
  }
  if (logRows.length === 0) {
    logDetail(`[rate-change logs] [BigQuery insertAll] SKIP: no YES rows after filter`);
    return { inserted: 0, attempted: 0, errorBatches: 0 };
  }

  const seenKeys = new Set();
  const batchByPlacement = new Map();
  let deduped = [];
  let droppedDupBatch = 0;
  for (const row of logRows) {
    const dedupeKey = buildRateChangeLogDedupeKey(row);
    if (dedupeKey !== "") {
      if (seenKeys.has(dedupeKey)) {
        droppedDupBatch++;
        continue;
      }
    }
    const pid = rateChangeLogPlacementKey(row);
    if (pid && (batchByPlacement.get(pid) || []).some((other) => rateChangeLogTransitionsMatch(row, other))) {
      droppedDupBatch++;
      continue;
    }
    if (dedupeKey !== "") seenKeys.add(dedupeKey);
    if (pid) {
      if (!batchByPlacement.has(pid)) batchByPlacement.set(pid, []);
      batchByPlacement.get(pid).push(row);
    }
    deduped.push(row);
  }
  if (droppedDupBatch > 0) {
    logDetail(
      `[rate-change logs] dedupe(same batch CONTRACT_ID+OWNERSHIP_EFFECTIVE_DATE): dropped=${droppedDupBatch} remaining=${deduped.length}`
    );
  }

  const skipExisting = options.skipExistingDealSheets === true || options.skipExistingRateChangeLogs === true;
  if (skipExisting && deduped.length > 0) {
    const contractIds = [];
    const seenCids = new Set();
    for (const row of deduped) {
      const cid = row?.CONTRACT_ID;
      if (cid == null || String(cid).trim() === "") continue;
      const key = String(cid).trim();
      if (seenCids.has(key)) continue;
      seenCids.add(key);
      contractIds.push(key);
    }
    const { keys: existingKeys, byPlacement: existingByPlacement } = await (
      options.fetchExistingIndex ?? fetchExistingRateChangeLogIndex
    )(contractIds, {
      datasetId: options.datasetId,
      tableId: options.tableId,
    });
    if (existingKeys.size > 0 || existingByPlacement.size > 0) {
      const filtered = [];
      let skipped = 0;
      let skippedSameTransition = 0;
      for (const row of deduped) {
        const key = buildRateChangeLogDedupeKey(row);
        if (key !== "" && existingKeys.has(key)) {
          skipped++;
          continue;
        }
        const pid = rateChangeLogPlacementKey(row);
        if (pid && (existingByPlacement.get(pid) || []).some((old) => rateChangeLogTransitionsMatch(row, old))) {
          skippedSameTransition++;
          continue;
        }
        filtered.push(row);
      }
      deduped = filtered;
      logDetail(
        `[rate-change logs] [BigQuery insertAll] dedupe(existing in log table): skippedSameDate=${skipped} skippedSameTransition=${skippedSameTransition} remaining=${deduped.length}`
      );
    }
  }

  const beforeTraining = deduped.length;
  deduped = deduped.filter((r) => !shouldExcludeRowFromBigQuery(r));
  const droppedTraining = beforeTraining - deduped.length;
  if (droppedTraining > 0) {
    logDetail(
      `[rate-change logs] training/dummy filter: dropped=${droppedTraining} remaining=${deduped.length}`
    );
  }

  if (!deduped.length) {
    logDetail(`[rate-change logs] [BigQuery insertAll] SKIP: all rows filtered by training/dummy rules`);
    return { inserted: 0, attempted: 0, errorBatches: 0 };
  }

  const rowsForInsert = deduped.map((row) => {
    const dedupeKey = buildRateChangeLogDedupeKey(row);
    return dedupeKey ? { ...row, _INSERT_ID: dedupeKey } : row;
  });

  const result = await (options.insertAllFn ?? insertAll)(rowsForInsert, {
    insertIdBase,
    datasetId: options.datasetId,
    tableId: options.tableId,
    insertIdField: "_INSERT_ID",
  });
  const hasErrors = result.errors && result.errors.length > 0;

  logDetail(
    `[rate-change logs] [BigQuery insertAll] ${hasErrors ? "PARTIAL" : "OK"} attempted=${result.attempted} inserted=${result.inserted}`
  );
  return { inserted: result.inserted, attempted: result.attempted, errorBatches: hasErrors ? 1 : 0 };
}

/**
 * Insert additional-cost line-item audit logs (append-only snapshot per sync run).
 * Streaming insertId uses the composite key when present so retries do not double-insert.
 */
async function insertAdditionalCostLogBatch(logRows, insertIdBase, options = {}) {
  if (!logRows || logRows.length === 0) {
    logDetail(`[additional-cost logs] [BigQuery insertAll] SKIP: no rows to insert`);
    return { inserted: 0, attempted: 0, errorBatches: 0 };
  }

  const generatedUuidField =
    typeof options.generatedUuidField === "string" && options.generatedUuidField.trim() !== ""
      ? options.generatedUuidField.trim()
      : "ID";
  let rowsToInsert = logRows.map((row) => {
    const next = { ...row };
    if (generatedUuidField) {
      const raw = next[generatedUuidField];
      const existing = raw == null ? "" : String(raw).trim();
      if (!existing) next[generatedUuidField] = randomUUID();
    }
    const dedupeKey = buildAdditionalCostLogCompositeKey(
      next?.DEAL_SHEET_ID,
      next?.PLACEMENT_ID,
      next?.ADDITIONAL_COST_ID
    );
    if (dedupeKey) next._INSERT_ID = dedupeKey;
    return next;
  });

  const result = await insertAll(rowsToInsert, {
    insertIdBase,
    datasetId: options.datasetId,
    tableId: options.tableId,
    insertIdField: "_INSERT_ID",
  });
  const hasErrors = result.errors && result.errors.length > 0;

  logDetail(
    `[additional-cost logs] [BigQuery insertAll] ${hasErrors ? "PARTIAL" : "OK"} attempted=${result.attempted} inserted=${result.inserted}`
  );
  return { inserted: result.inserted, attempted: result.attempted, errorBatches: hasErrors ? 1 : 0 };
}

/**
 * Insert termination-reason audit logs (append-only snapshot per sync run).
 * Streaming insertId uses PLACEMENT_ID|TERMINATION_DETAIL_ID when present for retry safety.
 */
async function insertTerminationReasonLogBatch(logRows, insertIdBase, options = {}) {
  if (!logRows || logRows.length === 0) {
    logDetail(`[termination-reason logs] [BigQuery insertAll] SKIP: no rows to insert`);
    return { inserted: 0, attempted: 0, errorBatches: 0 };
  }

  const generatedUuidField =
    typeof options.generatedUuidField === "string" && options.generatedUuidField.trim() !== ""
      ? options.generatedUuidField.trim()
      : "ID";
  let rowsToInsert = logRows.map((row) => {
    const next = { ...row };
    if (generatedUuidField) {
      const raw = next[generatedUuidField];
      const existing = raw == null ? "" : String(raw).trim();
      if (!existing) next[generatedUuidField] = randomUUID();
    }
    const dedupeKey = buildTerminationReasonLogCompositeKey(
      next?.PLACEMENT_ID,
      next?.TERMINATION_DETAIL_ID
    );
    if (dedupeKey) next._INSERT_ID = dedupeKey;
    return next;
  });

  const result = await insertAll(rowsToInsert, {
    insertIdBase,
    datasetId: options.datasetId,
    tableId: options.tableId,
    insertIdField: "_INSERT_ID",
  });
  const hasErrors = result.errors && result.errors.length > 0;

  logDetail(
    `[termination-reason logs] [BigQuery insertAll] ${hasErrors ? "PARTIAL" : "OK"} attempted=${result.attempted} inserted=${result.inserted}`
  );
  return { inserted: result.inserted, attempted: result.attempted, errorBatches: hasErrors ? 1 : 0 };
}

/**
 * Get row count from deal sheet table (optional dataset/table override).
 * @param {object} [options] - `{ datasetId?, tableId? }` merged with config defaults
 * @returns {Promise<number|null>}
 */
async function getDealSheetRowCount(options = {}) {
  const { datasetId, tableId } = resolveBqDatasetTable(options);
  const sql = `SELECT COUNT(1) AS row_count FROM ${readableTableSql(config.projectId, datasetId, tableId)}`;
  const rows = await queryObjects(sql, 1);
  const n = rows?.[0]?.row_count;
  return n == null ? null : Number(n);
}

/**
 * Sum of row counts across all domain-routed active deal sheet tables (bootstrap vs expanded submittal codes).
 * @param {object} [options]
 * @param {string} [options.datasetId]
 * @returns {Promise<number|null>}
 */
async function getActiveDealSheetTotalRowCount(options = {}) {
  const datasetId =
    typeof options.datasetId === "string" && options.datasetId.trim() !== ""
      ? options.datasetId.trim()
      : config.datasetId;
  const sumExpr = ACTIVE_DEAL_SHEET_TABLE_IDS.map(
    (tid) => `(SELECT COUNT(1) FROM ${readableTableSql(config.projectId, datasetId, tid)})`
  ).join(" + ");
  const sql = `SELECT ${sumExpr} AS row_count`;
  const rows = await queryObjects(sql, 1);
  const n = rows?.[0]?.row_count;
  return n == null ? null : Number(n);
}

function normalizePlacementStatusFromBigQuery(value) {
  if (value == null) return null;
  const s = String(value).trim().toUpperCase();
  return s === "" ? null : s;
}

/**
 * Update-sync targets: one row per DEAL_SHEET_ID (latest row); PLACEMENT_ID-only when DEAL_SHEET_ID is null.
 * @param {object} [options]
 * @param {string} [options.datasetId]
 * @returns {Promise<Array<{deal_sheet_id: string|null, placement_id: string|null, table_id: string, placement_status: string|null}>>}
 */
async function fetchActiveDealSheetUpdateTargets(options = {}) {
  const datasetId =
    typeof options.datasetId === "string" && options.datasetId.trim() !== ""
      ? options.datasetId.trim()
      : config.datasetId;

  const out = [];
  const seenDealSheets = new Set();
  const seenPlacementFallback = new Set();

  // Domain-scoped runs pass a single table id; unscoped runs scan all three (legacy behaviour).
  const requestedTableIds = Array.isArray(options.tableIds)
    ? options.tableIds
        .map((t) => (t == null ? "" : String(t).trim()))
        .filter((t) => ACTIVE_DEAL_SHEET_TABLE_IDS.includes(t))
    : [];
  const tableIdsToScan =
    requestedTableIds.length > 0 ? requestedTableIds : ACTIVE_DEAL_SHEET_TABLE_IDS;

  for (const tableId of tableIdsToScan) {
    const sqlByDealSheet = `SELECT
      CAST(DEAL_SHEET_ID AS STRING) AS deal_sheet_id,
      CAST(PLACEMENT_ID AS STRING) AS placement_id,
      UPPER(TRIM(CAST(PLACEMENT_STATUS AS STRING))) AS placement_status,
      CAST(LAST_UPDATED AS STRING) AS latest_date
    FROM (
      SELECT
        DEAL_SHEET_ID,
        PLACEMENT_ID,
        PLACEMENT_STATUS,
        LAST_UPDATED,
        ROW_NUMBER() OVER (
          PARTITION BY CAST(DEAL_SHEET_ID AS STRING)
          ORDER BY LAST_UPDATED DESC NULLS LAST
        ) AS _rn
      FROM ${readableTableSql(config.projectId, datasetId, tableId)}
      WHERE DEAL_SHEET_ID IS NOT NULL
    )
    WHERE _rn = 1`;

    const rowsByDs = await queryObjects(sqlByDealSheet, 500000);
    for (const row of rowsByDs) {
      const deal_sheet_id = row?.deal_sheet_id == null ? "" : String(row.deal_sheet_id).trim();
      if (!deal_sheet_id) continue;
      const dedupeKey = `ds|${deal_sheet_id}`;
      if (seenDealSheets.has(dedupeKey)) continue;
      seenDealSheets.add(dedupeKey);
      const placement_id = row?.placement_id == null ? null : String(row.placement_id).trim() || null;
      const placement_status = normalizePlacementStatusFromBigQuery(row?.placement_status);
      const rawLatest = row?.latest_date == null ? null : String(row.latest_date).trim();
      const parsedLatestMs = rawLatest ? Date.parse(rawLatest) : null;
      const latest_date_ms = Number.isFinite(parsedLatestMs) ? parsedLatestMs : null;
      out.push({ deal_sheet_id, placement_id, table_id: tableId, placement_status, latest_date_ms });
    }

    const sqlByPlacementFallback = `SELECT
      CAST(PLACEMENT_ID AS STRING) AS placement_id,
      UPPER(TRIM(CAST(PLACEMENT_STATUS AS STRING))) AS placement_status,
      CAST(LAST_UPDATED AS STRING) AS latest_date
    FROM (
      SELECT
        PLACEMENT_ID,
        PLACEMENT_STATUS,
        LAST_UPDATED,
        ROW_NUMBER() OVER (
          PARTITION BY CAST(PLACEMENT_ID AS STRING)
          ORDER BY LAST_UPDATED DESC NULLS LAST
        ) AS _rn
      FROM ${readableTableSql(config.projectId, datasetId, tableId)}
      WHERE DEAL_SHEET_ID IS NULL AND PLACEMENT_ID IS NOT NULL
    )
    WHERE _rn = 1`;

    const rowsByPid = await queryObjects(sqlByPlacementFallback, 500000);
    for (const row of rowsByPid) {
      const placement_id = row?.placement_id == null ? "" : String(row.placement_id).trim();
      if (!placement_id) continue;
      const dedupeKey = `pid|${placement_id}`;
      if (seenPlacementFallback.has(dedupeKey)) continue;
      seenPlacementFallback.add(dedupeKey);
      const placement_status = normalizePlacementStatusFromBigQuery(row?.placement_status);
      const rawLatest = row?.latest_date == null ? null : String(row.latest_date).trim();
      const parsedLatestMs = rawLatest ? Date.parse(rawLatest) : null;
      const latest_date_ms = Number.isFinite(parsedLatestMs) ? parsedLatestMs : null;
      out.push({ deal_sheet_id: null, placement_id, table_id: tableId, placement_status, latest_date_ms });
    }
  }

  logDetail(
    `[BigQuery] fetchActiveDealSheetUpdateTargets dataset=${datasetId} tables=${ACTIVE_DEAL_SHEET_TABLE_IDS.length} targets=${out.length} byDealSheet=${seenDealSheets.size} placementFallback=${seenPlacementFallback.size}`
  );
  return out;
}

/** Union of existing IDs across all active domain tables (for pre-enrich candidate filters). */
async function fetchExistingDealSheetIdsSetAnyActiveTable(dealSheetIds, options = {}) {
  const datasetId =
    typeof options.datasetId === "string" && options.datasetId.trim() !== ""
      ? options.datasetId.trim()
      : config.datasetId;
  const out = new Set();
  for (const tableId of ACTIVE_DEAL_SHEET_TABLE_IDS) {
    const part = await fetchExistingDealSheetIdsSet(dealSheetIds, { datasetId, tableId });
    for (const id of part) out.add(id);
  }
  return out;
}

/** Union of existing placement IDs across all active domain tables. */
async function fetchExistingPlacementIdsSetAnyActiveTable(placementIds, options = {}) {
  const datasetId =
    typeof options.datasetId === "string" && options.datasetId.trim() !== ""
      ? options.datasetId.trim()
      : config.datasetId;
  const out = new Set();
  for (const tableId of ACTIVE_DEAL_SHEET_TABLE_IDS) {
    const part = await fetchExistingPlacementIdsSet(placementIds, { datasetId, tableId });
    for (const id of part) out.add(id);
  }
  return out;
}

/** @deprecated Use fetchActiveDealSheetUpdateTargets */
async function fetchLatestActiveDealSheetPlacementPairs(options = {}) {
  return fetchActiveDealSheetUpdateTargets(options);
}

/**
 * Fetch distinct placement IDs from source table
 */
async function fetchDistinctPlacementIdsFromTable(options = {}) {
  const { datasetId, tableId } = resolveBqDatasetTable(options);
  const lookbackDaysRaw = Number(options.lookbackDays);
  const lookbackDays = Number.isFinite(lookbackDaysRaw) && lookbackDaysRaw > 0 ? Math.trunc(lookbackDaysRaw) : 0;
  const limitRaw = Number(options.limit);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.trunc(limitRaw) : 0;
  const whereLookback =
    lookbackDays > 0
      ? `AND LAST_UPDATED >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL ${lookbackDays} DAY)`
      : "";
  const sql = `SELECT DISTINCT CAST(PLACEMENT_ID AS STRING) AS placement_id
               FROM ${readableTableSql(config.projectId, datasetId, tableId)}
               WHERE PLACEMENT_ID IS NOT NULL
               ${whereLookback}
               ${limit > 0 ? `LIMIT ${limit}` : ""}`;
  logDetail(
    `[active->ended] [BigQuery] fetchDistinctPlacementIds table=${config.projectId}.${datasetId}.${tableId} lookbackDays=${lookbackDays || "none"} limit=${limit || "none"}`
  );
  const rows = await queryObjects(sql, limit > 0 ? limit : 200000);
  const out = [];
  const seen = new Set();
  for (const row of rows) {
    const pid = row?.placement_id == null ? "" : String(row.placement_id).trim();
    if (!pid || seen.has(pid)) continue;
    seen.add(pid);
    out.push(pid);
  }
  logDetail(`[active->ended] [BigQuery] fetchDistinctPlacementIds done count=${out.length}`);
  return out;
}

/**
 * Fetch latest active row per placement ID from source table
 */
async function fetchLatestRowsByPlacementIds(placementIds, options = {}) {
  if (!placementIds || placementIds.length === 0) return [];
  const { datasetId, tableId } = resolveBqDatasetTable(options);
  const uniq = [];
  const seen = new Set();
  for (const id of placementIds) {
    const s = id == null ? "" : String(id).trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    uniq.push(s);
  }
  if (!uniq.length) return [];
  logDetail(
    `[active->ended] [BigQuery] fetchLatestRowsByPlacementIds source=${config.projectId}.${datasetId}.${tableId} placementCount=${uniq.length}`
  );
  const out = [];
  const chunkSize = 500;
  for (let i = 0; i < uniq.length; i += chunkSize) {
    const chunk = uniq.slice(i, i + chunkSize);
    const inList = chunk.map((v) => `'${escapeSqlString(v)}'`).join(", ");
    const sql = `SELECT * EXCEPT(_rn)
                 FROM (
                   SELECT
                     *,
                     ROW_NUMBER() OVER (
                       PARTITION BY CAST(PLACEMENT_ID AS STRING)
                       ORDER BY LAST_UPDATED DESC NULLS LAST
                     ) AS _rn
                   FROM ${readableTableSql(config.projectId, datasetId, tableId)}
                   WHERE CAST(PLACEMENT_ID AS STRING) IN (${inList})
                 )
                 WHERE _rn = 1`;
    const rows = await queryObjects(sql, chunk.length * 2);
    out.push(...rows);
  }
  logDetail(`[active->ended] [BigQuery] fetchLatestRowsByPlacementIds done rows=${out.length}`);
  return out;
}

/**
 * Upsert ended rows (idempotent by placement id).
 * Existing placement IDs are treated as updates and skipped for insert.
 */
async function upsertEndedRecordsByPlacementId(rows, insertIdBase, options = {}) {
  if (!rows || rows.length === 0) {
    logDetail(`[active->ended] [BigQuery] upsertEndedRecords SKIP: no rows`);
    return { attempted: 0, inserted: 0, updated: 0, errors: [] };
  }
  const placementIds = [];
  for (const row of rows) {
    const pid = row?.PLACEMENT_ID;
    if (pid == null || String(pid).trim() === "") continue;
    placementIds.push(String(pid).trim());
  }
  const existingByPlacement = await fetchPlacementStatusesByPlacementIds(placementIds, {
    datasetId: options.datasetId,
    tableId: options.tableId,
  });
  const toInsert = [];
  let updated = 0;
  for (const row of rows) {
    const pid = row?.PLACEMENT_ID == null ? "" : String(row.PLACEMENT_ID).trim();
    if (!pid) continue;
    if (existingByPlacement.has(pid)) {
      updated++;
      continue;
    }
    toInsert.push(row);
  }
  const insertedResult =
    toInsert.length > 0
      ? await insertAll(toInsert, {
          insertIdBase,
          datasetId: options.datasetId,
          tableId: options.tableId,
        })
      : { inserted: 0, attempted: 0, errors: [] };
  logDetail(
    `[active->ended] [BigQuery] upsertEndedRecords attempted=${rows.length} inserted=${insertedResult.inserted} updated=${updated} target=${config.projectId}.${options.datasetId || config.datasetId}.${options.tableId || config.tableId}`
  );
  return {
    attempted: rows.length,
    inserted: insertedResult.inserted,
    updated,
    errors: insertedResult.errors || [],
  };
}

/**
 * Delete source-active rows for placements that already exist in ended table.
 * Use safetyAgeHours to avoid streaming buffer mutations for recent rows.
 */
async function deleteActiveRowsMatchedInEnded(options = {}) {
  const source = resolveBqDatasetTable({
    datasetId: options.sourceDatasetId,
    tableId: options.sourceTableId,
  });
  const target = resolveBqDatasetTable({
    datasetId: options.targetDatasetId,
    tableId: options.targetTableId,
  });
  const safetyAgeHoursRaw = Number(options.safetyAgeHours);
  const safetyAgeHours = Number.isFinite(safetyAgeHoursRaw) && safetyAgeHoursRaw > 0 ? Math.trunc(safetyAgeHoursRaw) : 0;
  const whereAge =
    safetyAgeHours > 0
      ? `AND a.LAST_UPDATED < TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL ${safetyAgeHours} HOUR)`
      : "";
  const dryRun = options.dryRun === true;
  const sqlCount = `SELECT COUNT(1) AS row_count
                    FROM \`${config.projectId}.${source.datasetId}.${source.tableId}\` a
                    WHERE EXISTS (
                      SELECT 1
                      FROM \`${config.projectId}.${target.datasetId}.${target.tableId}\` e
                      WHERE CAST(e.PLACEMENT_ID AS STRING) = CAST(a.PLACEMENT_ID AS STRING)
                    )
                    ${whereAge}`;
  const countRows = await queryObjects(sqlCount, 1);
  const rowCount = Number(countRows?.[0]?.row_count || 0);
  logDetail(
    `[active->ended] [BigQuery] cleanup candidates source=${config.projectId}.${source.datasetId}.${source.tableId} target=${config.projectId}.${target.datasetId}.${target.tableId} safetyAgeHours=${safetyAgeHours || "none"} matched=${rowCount} dryRun=${dryRun ? "yes" : "no"}`
  );
  if (dryRun || rowCount === 0) return { attempted: rowCount, deleted: 0, dryRun };
  const sqlDelete = `DELETE FROM \`${config.projectId}.${source.datasetId}.${source.tableId}\` a
                     WHERE EXISTS (
                       SELECT 1
                       FROM \`${config.projectId}.${target.datasetId}.${target.tableId}\` e
                       WHERE CAST(e.PLACEMENT_ID AS STRING) = CAST(a.PLACEMENT_ID AS STRING)
                     )
                     ${whereAge}`;
  await bigquery.query({ query: sqlDelete });
  logDetail(`[active->ended] [BigQuery] cleanup delete done deleted=${rowCount}`);
  return { attempted: rowCount, deleted: rowCount, dryRun: false };
}

/**
 * Format a date-like value as YYYY-MM-DD for BigQuery DATE literals.
 * @param {Date|string|object|null} value
 * @returns {string|null}
 */
function formatDateOnlyForSql(value) {
  if (value == null || value === "") return null;
  // BigQuery query results wrap DATE/TIMESTAMP/DATETIME columns as {value: "..."} objects
  // (BigQueryDate/BigQueryTimestamp). String(wrapper) is "[object Object]", so unwrap first —
  // otherwise every date read back OUT of BigQuery (e.g. the ownership-change-log context) is
  // silently dropped to null.
  if (value != null && typeof value === "object" && !(value instanceof Date) && "value" in value) {
    return formatDateOnlyForSql(value.value);
  }
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) return null;
    return value.toISOString().slice(0, 10);
  }
  const s = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

/**
 * Build UNION ALL SQL over all active domain deal sheet tables.
 * @param {string} datasetId
 * @param {string} [tableId] When set, single-table SQL instead of union
 * @returns {string}
 */
const ACTIVE_DEAL_SHEET_UNION_BASE_COLUMNS = [
  "DEAL_SHEET_ID",
  "PLACEMENT_ID",
  "CONTRACT_ID",
  "START_DATE",
  "INITIAL_START_DATE",
  "EDIT_DATE",
  "CANDIDATE_ID",
  "CANDIDATE_EMAIL",
  "CELL_PHONE",
  "INTERNAL_JOB_ID",
  "CLIENT_ID",
  "DEAL_TYPE",
];

/**
 * UNION ALL over active domain deal-sheet tables, projecting a fixed base column set. Callers that
 * need additional columns (e.g. the EXTENSION parent-deal inherit query, which reads NEW_HIRE_DATE
 * and the hierarchy columns) pass them via `extraColumns`; they are de-duped against the base set.
 * Every column listed must exist in all unioned tables or BigQuery rejects the query.
 */
function buildActiveDealSheetsUnionSql(datasetId, tableId, extraColumns = []) {
  const tableIds =
    typeof tableId === "string" && tableId.trim() !== ""
      ? [tableId.trim()]
      : ACTIVE_DEAL_SHEET_TABLE_IDS;
  const seen = new Set(ACTIVE_DEAL_SHEET_UNION_BASE_COLUMNS);
  const columns = [...ACTIVE_DEAL_SHEET_UNION_BASE_COLUMNS];
  for (const col of Array.isArray(extraColumns) ? extraColumns : []) {
    if (col == null || String(col).trim() === "" || seen.has(col)) continue;
    seen.add(col);
    columns.push(col);
  }
  const columnList = columns.join(", ");
  return tableIds.map(
    (tid) =>
      `SELECT ${columnList} FROM ${readableTableSql(config.projectId, datasetId, tid)}`
  ).join(" UNION ALL ");
}

/**
 * Explicit column set for the recruiter-change / ownership-change latest-vs-previous scans. These
 * scans CANNOT use `SELECT *` in their UNION ALL: the Canada active table drops several columns
 * (W2_PAY_RATE_NEW, REGULAR_HOURS_*, etc.), so `SELECT *` across domains has mismatched column
 * counts and BigQuery rejects the union. This list contains only columns that exist in ALL active
 * tables and that buildInorganicHierarchyLogCandidate / buildOwnershipChangeLogRowsFromVersions read.
 */
const ACTIVE_CHANGE_SCAN_COLUMNS = [
  "DEAL_SHEET_ID",
  "PLACEMENT_ID",
  "LAST_UPDATED",
  "DEAL_TYPE",
  "PLACEMENT_STATUS",
  // Province: isCanadaDealSheetRow reads it, so the ownership builders can tell a Canada row (which
  // also logs its recruiter-hierarchy seats) from a health / locums one.
  "CLIENT_STATE",
  "CANDIDATE_NAME",
  "CANDIDATE_EMAIL",
  "CANDIDATE_ID",
  "CONTRACT_ID",
  "SKU_NUMBER",
  "START_DATE",
  // ownership_change_logs.INITIAL_START_DATE is copied from it.
  "INITIAL_START_DATE",
  "END_DATE",
  "TENTATIVE_END_DATE",
  "NEW_HIRE_DATE",
  "EXTENSION_DATE",
  "ASSIGNMENT_RECRUITER",
  "ASSIGNMENT_RECRUITER_EMAIL",
  "RECRUITER_EMP_NO",
  // PREVIOUS_RECRUITER_EMAIL / _EMP_NO are dropped from the deal-sheet schema; only
  // PREVIOUS_RECRUITER_NAME remains (legacy values on existing rows, never written on new ones).
  "PREVIOUS_RECRUITER_NAME",
  "ONSITE_AM",
  "ONSITE_AM_EMAIL",
  "LEVEL_2_CSM",
  "LEVEL_3_CSM",
  "LEVEL_4_CSM",
  "ATL", "ATL_EMP_NO",
  "SECONDARY_RECRUITER", "SECONDARY_RECRUITER_EMP_NO",
  "TEAM_LEAD", "TEAM_LEAD_EMP_NO",
  "RM", "RM_EMP_NO",
  "SECONDARY_AM", "SECONDARY_AM_EMP_NO",
  "ASSOCIATE_AM", "ASSOCIATE_AM_EMP_NO",
  "ACCOUNT_MANAGER", "ACCOUNT_MANAGER_EMP_NO",
  "DELIVERY_DIRECTOR", "DELIVERY_DIRECTOR_EMP_NO",
  "ASSOCIATE_DELIVERY_DIRECTOR", "ASSOCIATE_DELIVERY_DIRECTOR_EMP_NO",
  "AVP", "AVP_EMP_NO",
  "VP", "VP_EMP_NO",
];
Object.freeze(ACTIVE_CHANGE_SCAN_COLUMNS);

/**
 * Columns in ACTIVE_CHANGE_SCAN_COLUMNS that a specific deal sheet table does not have.
 *
 * Cynet Health Canada has no AVP role (the chain tops out at VP / Sr. VP), so AVP / AVP_EMP_NO were
 * dropped from its tables. This scan UNIONs all three domain tables, so naming AVP unconditionally
 * failed the whole query — including the cynet health trigger that runs it — with
 * "Unrecognized name: AVP". Such a column is selected as NULL for that table instead of being
 * omitted, because a UNION ALL needs every branch to have the same shape in the same order.
 */
const ACTIVE_CHANGE_SCAN_MISSING_COLUMNS_BY_TABLE = DEAL_SHEET_MISSING_COLUMNS_BY_TABLE;

/** `col` or `CAST(NULL AS STRING) AS col` per table, so every UNION branch lines up. */
function buildActiveChangeScanColumnList(tableId) {
  const missing = ACTIVE_CHANGE_SCAN_MISSING_COLUMNS_BY_TABLE.get(tableId);
  if (!missing || missing.size === 0) return ACTIVE_CHANGE_SCAN_COLUMNS.join(", ");
  return ACTIVE_CHANGE_SCAN_COLUMNS.map((col) =>
    missing.has(col) ? `CAST(NULL AS STRING) AS ${col}` : col
  ).join(", ");
}

/**
 * Per-table SELECTs (explicit columns) for the change-detection scans, UNION ALL'd. Each row is
 * tagged with `_src` (source table id). Safe across domains with differing full schemas.
 *
 * `domain` scopes this to ONE domain's table ("health" | "canada" | "locums") instead of unioning
 * all three. Every one of these shared audit-log scans (recruiter-change, CSM/hierarchy divergence,
 * per-role ownership handover, contract-chain ownership) is invoked once per scheduled trigger, and
 * each trigger owns exactly one domain — so without this a health trigger run's scan also read (and
 * could write log rows for) canada and locums placements. Omitting `domain` keeps the old
 * all-three behaviour for any caller that has not been updated yet.
 * @param {string} datasetId
 * @param {string|null} [domain] - "health" | "canada" | "locums", or null/omitted for all three
 */
function buildActiveChangeScanUnionParts(datasetId, domain = null) {
  const tableIds = domain
    ? [resolveActiveDealSheetTableIdForDomain(domain)]
    : ACTIVE_DEAL_SHEET_TABLE_IDS;
  return tableIds.map((tableId) => {
    const fqn = readableTableSql(config.projectId, datasetId, tableId);
    const src = escapeSqlString(tableId);
    const columnList = buildActiveChangeScanColumnList(tableId);
    return `SELECT ${columnList}, '${src}' AS _src FROM ${fqn} WHERE DEAL_SHEET_ID IS NOT NULL AND PLACEMENT_ID IS NOT NULL`;
  });
}

/**
 * Latest non-null CONTRACT_ID per DEAL_SHEET_ID across active domain tables.
 * @param {Array<string|number>} dealSheetIds
 * @param {object} [options]
 * @returns {Promise<Map<string, string>>} dealSheetId string -> contract id
 */
/**
 * Highest CONTRACT_ID sequence number already present for a table's prefix.
 *
 * Used as a FLOOR for the Firestore sequence counter. The counter doc is normally authoritative, but
 * when it reads below reality (never created, deleted, restored from an older snapshot, or written by
 * a run whose commit rolled back) the sequence restarts at startValue and re-mints ids that are
 * already live — CHC23000..CHC23033 landed on two unrelated candidates each that way (Aug 2026).
 *
 * @param {string} tableId
 * @param {object} [options] datasetId
 * @returns {Promise<number|null>} max sequence, or null when nothing is issued / lookup fails
 */
async function fetchMaxContractIdSeqForTable(tableId, options = {}) {
  const tid = tableId == null ? "" : String(tableId).trim();
  if (!tid) return null;
  const cfg = getContractIdConfigForTable(tid);
  if (!cfg) return null;

  const datasetId =
    typeof options.datasetId === "string" && options.datasetId.trim() !== ""
      ? options.datasetId.trim()
      : config.datasetId;

  // Both the active and the paired ended table can carry ids from this sequence, so the floor has to
  // clear the highest of the two — an id retired into the ended table is still spent.
  const endedTableId = resolvePairedEndedTableId(tid);
  const tables = endedTableId && endedTableId !== tid ? [tid, endedTableId] : [tid];
  const pattern = `^${cfg.prefix}\\d+$`;
  const parts = tables.map(
    (t) =>
      `SELECT MAX(CAST(REGEXP_EXTRACT(CONTRACT_ID, r'^${cfg.prefix}(\\d+)$') AS INT64)) AS max_seq
       FROM ${readableTableSql(config.projectId, datasetId, t)}
       WHERE REGEXP_CONTAINS(CONTRACT_ID, r'${pattern}')`
  );
  const sql = `SELECT MAX(max_seq) AS max_seq FROM (${parts.join(" UNION ALL ")})`;
  const rows = await queryObjects(sql, 1);
  const raw = rows && rows.length > 0 ? rows[0]?.max_seq : null;
  if (raw == null) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

/**
 * Latest stored CONTRACT_ID per DEAL_SHEET_ID across the active tables.
 *
 * `options.matchPlacement: true` ranks per DEAL_SHEET_ID + PLACEMENT_ID instead and keys the result
 * `${dealSheetId}|${placementId}` (see contractReuseKeyForRow in contractIdResolver.js), so a deal
 * sheet Nexus moved onto a new placement does not hand that placement the old one's id.
 */
async function fetchContractIdsByDealSheetIds(dealSheetIds, options = {}) {
  const matchPlacement = options.matchPlacement === true;
  const out = new Map();
  if (!dealSheetIds || dealSheetIds.length === 0) return out;

  const datasetId =
    typeof options.datasetId === "string" && options.datasetId.trim() !== ""
      ? options.datasetId.trim()
      : config.datasetId;
  // LAST_UPDATED is NOT in ACTIVE_DEAL_SHEET_UNION_BASE_COLUMNS, but the ranking below orders by it,
  // so it has to be requested explicitly — otherwise the inner union never projects it and the query
  // fails with "Unrecognized name: LAST_UPDATED".
  const unionSql = buildActiveDealSheetsUnionSql(datasetId, undefined, ["LAST_UPDATED"]);

  const uniq = [];
  const seen = new Set();
  for (const id of dealSheetIds) {
    if (id == null || String(id).trim() === "") continue;
    const s = String(id).trim();
    if (seen.has(s)) continue;
    seen.add(s);
    uniq.push(s);
  }
  if (uniq.length === 0) return out;

  const chunkSize = 500;
  for (let i = 0; i < uniq.length; i += chunkSize) {
    const chunk = uniq.slice(i, i + chunkSize);
    const inList = chunk.map((v) => `'${escapeSqlString(v)}'`).join(", ");
    const sql = `
      WITH all_rows AS (
        ${unionSql}
      ),
      ranked AS (
        SELECT
          CAST(DEAL_SHEET_ID AS STRING) AS deal_sheet_id,
          CAST(PLACEMENT_ID AS STRING) AS placement_id,
          CONTRACT_ID AS contract_id,
          ROW_NUMBER() OVER (
            PARTITION BY DEAL_SHEET_ID${matchPlacement ? ", CAST(PLACEMENT_ID AS STRING)" : ""}
            ORDER BY LAST_UPDATED DESC NULLS LAST, CONTRACT_ID ASC
          ) AS rn
        FROM all_rows
        WHERE CAST(DEAL_SHEET_ID AS STRING) IN (${inList})
          AND CONTRACT_ID IS NOT NULL
      )
      SELECT deal_sheet_id, placement_id, contract_id
      FROM ranked
      WHERE rn = 1
    `;
    // One row per deal sheet, or per deal sheet + placement (no fixed bound) when matchPlacement.
    const rows = await queryObjects(sql, matchPlacement ? undefined : chunk.length);
    for (const row of rows) {
      const dsid = row?.deal_sheet_id;
      const cid = row?.contract_id;
      if (dsid == null || String(dsid).trim() === "") continue;
      if (cid == null || String(cid).trim() === "") continue;
      const normalized = String(cid).trim().toUpperCase();
      const key = matchPlacement
        ? `${String(dsid).trim()}|${row?.placement_id == null ? "" : String(row.placement_id).trim()}`
        : String(dsid).trim();
      out.set(key, normalized);
    }
  }

  return out;
}

/**
 * Resolve employee_id (emp no) + external_id by recruiter/hierarchy email from the shared
 * employee directory. external_id is the join key into directory_employee_hierarchy.
 *
 * A directory row qualifies when it has EITHER identifier — external_id or employee_id. It used to
 * require employee_id IS NOT NULL, which silently dropped anyone whose directory record carries an
 * external_id but no emp no (e.g. onsite AM Chelsea Waszak). Those people resolved to no
 * externalId, so fetchOnsiteAmCsmHierarchyByKey skipped them entirely and their LEVEL_*_CSM came
 * out null even though directory_employee_hierarchy held a perfectly good chain. employee_id is
 * not needed to walk the hierarchy — only external_id is — so it must not gate the lookup.
 * employeeId is null in the returned entry when the directory has none; the one consumer that
 * reads it (INORGANIC_RECRUITER_EMP_NO) already null-coalesces.
 * @param {string[]} emails
 * @returns {Promise<Map<string, {employeeId: string|null, externalId: string|null, nameFull: string|null}>>}
 *   lowercased/trimmed email -> directory identity
 */
async function fetchEmployeeDirectoryByEmails(emails, options = {}) {
  const out = new Map();
  if (!emails || emails.length === 0) return out;

  // Fixed MISC.directory_employees. Deliberately does NOT read options.datasetId/tableId — callers
  // routinely pass a deal-sheet-scoped options object, and honoring it here would query the wrong
  // table (this class of bug recurred repeatedly). Tests override via the directoryFetchFn dep.
  const datasetId = config.directoryEmployees.datasetId;
  const tableId = config.directoryEmployees.tableId;

  const uniq = [];
  const seen = new Set();
  for (const email of emails) {
    if (email == null) continue;
    const norm = String(email).trim().toLowerCase();
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    uniq.push(norm);
  }
  if (uniq.length === 0) return out;

  const chunkSize = 500;
  for (let i = 0; i < uniq.length; i += chunkSize) {
    const chunk = uniq.slice(i, i + chunkSize);
    const inList = chunk.map((v) => `'${escapeSqlString(v)}'`).join(", ");
    const sql = `
      WITH ranked AS (
        SELECT
          LOWER(TRIM(email)) AS email_norm,
          employee_id,
          external_id,
          name_full,
          ROW_NUMBER() OVER (
            PARTITION BY LOWER(TRIM(email))
            ORDER BY (status = 'ACTIVE') DESC, (external_id IS NOT NULL) DESC, updated_at DESC
          ) AS rn
        FROM ${readableTableSql(config.projectId, datasetId, tableId)}
        WHERE LOWER(TRIM(email)) IN (${inList})
          AND (external_id IS NOT NULL OR employee_id IS NOT NULL)
      )
      SELECT email_norm, employee_id, external_id, name_full
      FROM ranked
      WHERE rn = 1
    `;
    const rows = await queryObjects(sql, chunk.length);
    for (const row of rows) {
      const emailNorm = row?.email_norm;
      const empId = row?.employee_id;
      if (emailNorm == null || String(emailNorm).trim() === "") continue;
      const externalId = row?.external_id;
      const nameFull = row?.name_full;
      // Keep the entry when either identifier is present — a missing emp no must not hide an
      // external_id (that is what blocked CSM hierarchy resolution).
      const employeeIdNorm = empId == null || String(empId).trim() === "" ? null : String(empId).trim();
      const externalIdNorm =
        externalId == null || String(externalId).trim() === "" ? null : String(externalId).trim();
      if (employeeIdNorm == null && externalIdNorm == null) continue;
      out.set(String(emailNorm).trim(), {
        employeeId: employeeIdNorm,
        externalId: externalIdNorm,
        nameFull: nameFull == null || String(nameFull).trim() === ""
          ? null
          : String(nameFull).trim(),
      });
    }
  }

  return out;
}

/**
 * DEAL placement statuses (upper-cased) for an assignment that never ran, so the DEAL cannot be the
 * contract an EXTENSION continues. See fetchContractIdsForExtensions.
 */
const NEVER_WORKED_DEAL_PLACEMENT_STATUSES = Object.freeze([
  "RETRACTED",
  "WITHDRAWN",
  "DID NOT START",
  "DID NOT ACCEPT",
]);

/**
 * For EXTENSION rows, find original DEAL CONTRACT_ID across active tables.
 * DEALs whose latest status is in NEVER_WORKED_DEAL_PLACEMENT_STATUSES are never a source.
 * @param {Array<{placementId: number, candidateNexusId: number, candidateEmail?: string|null, phoneNumber?: string|null, clientId: number, startDate?: *}>} extensionRows
 * @param {object} [options]
 * @param {boolean} [options.includeExtensionSource] - when true, also treat prior EXTENSION rows
 *   (not just DEAL rows) with a non-null CONTRACT_ID as a valid source. Used so a runrate-only
 *   placement chain (no DEAL row ever inserted) still reuses the same CONTRACT_ID across repeat
 *   extensions instead of minting a new one each time (see applyExtensionRunrateBackfillForInsertRows).
 * @returns {Promise<Map<string, string|null>>} placementId string -> contract id or null
 */
async function fetchContractIdsForExtensions(extensionRows, options = {}) {
  const out = new Map();
  if (!extensionRows || extensionRows.length === 0) return out;

  const datasetId =
    typeof options.datasetId === "string" && options.datasetId.trim() !== ""
      ? options.datasetId.trim()
      : config.datasetId;
  const tableId =
    typeof options.tableId === "string" && options.tableId.trim() !== ""
      ? options.tableId.trim()
      : "";
  // PLACEMENT_STATUS + LAST_UPDATED: the never-worked DEAL filter below reads the placement's
  // latest status.
  const unionSql = buildActiveDealSheetsUnionSql(datasetId, tableId || undefined, [
    "PLACEMENT_STATUS",
    "LAST_UPDATED",
  ]);
  const neverWorkedStatusList = [...NEVER_WORKED_DEAL_PLACEMENT_STATUSES]
    .map((s) => `'${escapeSqlString(s)}'`)
    .join(", ");
  const chunkSize = 100;

  for (let i = 0; i < extensionRows.length; i += chunkSize) {
    const chunk = extensionRows.slice(i, i + chunkSize);
    const structLiterals = [];

    for (const ext of chunk) {
      const pid = Number(ext.placementId);
      const cand = Number(ext.candidateNexusId);
      const client = Number(ext.clientId);
      if (!Number.isFinite(pid) || !Number.isFinite(cand)) continue;
      if (!Number.isFinite(client)) continue;

      const email = escapeSqlString(
        ext.candidateEmail == null ? "" : String(ext.candidateEmail).trim().toLowerCase()
      );
      const phone = escapeSqlString(
        ext.phoneNumber == null ? "" : String(ext.phoneNumber).trim()
      );
      const startDateSql = (() => {
        const d = formatDateOnlyForSql(ext.startDate);
        return d == null ? "CAST(NULL AS DATE)" : `DATE '${escapeSqlString(d)}'`;
      })();

      structLiterals.push(
        `STRUCT(${Math.trunc(pid)} AS placement_id, ${Math.trunc(cand)} AS candidate_nexus_id, '${email}' AS candidate_email, '${phone}' AS phone_number, ${Math.trunc(client)} AS client_id, ${startDateSql} AS start_date)`
      );
    }

    if (structLiterals.length === 0) continue;

    // Decorrelated: BigQuery cannot run a correlated subquery in the SELECT
    // list when the inner FROM is a UNION ALL across tables, so we materialize
    // candidate DEAL rows into a CTE, LEFT JOIN them with the extensions on
    // the match key + start-date constraint, and pick the latest per
    // placement_id with ROW_NUMBER. LEFT JOIN preserves extensions with no
    // matching DEAL (they come back with contract_id = NULL = orphan).
    const sql = `
      WITH extensions AS (
        SELECT * FROM UNNEST([${structLiterals.join(", ")}])
      ),
      source_rows AS (
        SELECT
          CONTRACT_ID,
          CANDIDATE_ID,
          ${SQL_CANDIDATE_EMAIL_NORM} AS candidate_email_norm,
          ${SQL_PHONE_NUMBER_NORM} AS phone_norm,
          CLIENT_ID,
          START_DATE,
          EDIT_DATE,
          UPPER(TRIM(DEAL_TYPE)) AS deal_type_norm,
          -- Status of the placement's LATEST version: older versions of a Retracted DEAL still say
          -- BOOKED / STARTED, so a per-row status check would let them through.
          FIRST_VALUE(UPPER(TRIM(PLACEMENT_STATUS))) OVER (
            PARTITION BY DEAL_SHEET_ID, PLACEMENT_ID
            ORDER BY LAST_UPDATED DESC NULLS LAST
          ) AS latest_status_norm
        FROM (${unionSql})
        WHERE ${options.includeExtensionSource === true
          ? "UPPER(TRIM(DEAL_TYPE)) IN ('DEAL', 'EXTENSION')"
          : "UPPER(TRIM(DEAL_TYPE)) = 'DEAL'"}
      ),
      deals AS (
        SELECT * EXCEPT(latest_status_norm)
        FROM source_rows
        WHERE CONTRACT_ID IS NOT NULL
          -- A DEAL that never ran (Retracted / Withdrawn / DID NOT START / DID NOT ACCEPT) has no
          -- contract to extend. Live case (Kim Reasons, CANDIDATE_ID 20537925, Dec 2026): her chain
          -- CHC20863 is EXTENSION rows only, so Retracted rebook DEAL 1469410 was the one DEAL the
          -- lookup could reach, and extensions 1470519, 1474420 and 1478087 each took its CHC23713.
          -- With it excluded the extension falls through to the run-rate window match
          -- (allocateContractIdsForInsertableRows), which places it on CHC20863. EXTENSION rows keep
          -- their status-blind match: a DID NOT START extension still belongs to its chain.
          AND NOT (deal_type_norm = 'DEAL'
                   AND COALESCE(latest_status_norm, '') IN (${neverWorkedStatusList}))
      ),
      joined AS (
        SELECT
          ext.placement_id,
          d.CONTRACT_ID,
          ROW_NUMBER() OVER (
            PARTITION BY ext.placement_id
            ORDER BY d.START_DATE DESC NULLS LAST, d.EDIT_DATE DESC NULLS LAST
          ) AS rn
        FROM extensions ext
        LEFT JOIN deals d
          ON d.CANDIDATE_ID = ext.candidate_nexus_id
         AND d.candidate_email_norm = ext.candidate_email
         AND d.phone_norm = ext.phone_number
         AND d.CLIENT_ID = ext.client_id
         -- A parent DEAL must have started BEFORE the extension. A DEAL starting the SAME day is the
         -- same assignment booked twice, never the contract being extended: placement 1470658
         -- (2026-09-30) took CHC23778 from DEAL 1470294, a same-day 11-22 rebooking that was
         -- retracted, instead of its real parent CHC22640 (started 08-24), and inherited that DEAL's
         -- INITIAL_START_DATE. A prior EXTENSION of the same chain may share the start date.
         AND (ext.start_date IS NULL OR d.START_DATE < ext.start_date
              OR (d.deal_type_norm = 'EXTENSION' AND d.START_DATE = ext.start_date))
      )
      SELECT
        CAST(placement_id AS STRING) AS placement_id,
        CONTRACT_ID AS contract_id
      FROM joined
      WHERE rn = 1
    `;

    const rows = await queryObjects(sql, structLiterals.length);
    for (const row of rows) {
      const pid = row?.placement_id;
      if (pid == null || String(pid).trim() === "") continue;
      const cid = row?.contract_id;
      out.set(
        String(pid).trim(),
        cid == null || String(cid).trim() === ""
          ? null
          : String(cid).trim().toUpperCase()
      );
    }
  }

  return out;
}

/**
 * Placement statuses that never became a working assignment, so no SKU_NUMBER belongs on the row.
 * A SKU identifies an assignment that actually ran; CONTRACT_ID identifies the contract chain and is
 * still carried onto these rows. Mirrored for DEAL rows in contractIdResolver.js.
 */
const SKU_INELIGIBLE_PLACEMENT_STATUSES = new Set(["DID NOT START", "DID NOT ACCEPT"]);

/** @returns {boolean} true when this placement status may hold a SKU_NUMBER. */
function skuAllowedForPlacementStatus(status) {
  const key = status == null ? "" : String(status).trim().toUpperCase();
  return !SKU_INELIGIBLE_PLACEMENT_STATUSES.has(key);
}

/** Trimmed SKU_NUMBER, or null when the legacy row never carried one. */
function normalizeLegacySkuOrNull(value) {
  if (value == null) return null;
  const s = String(value).trim();
  return s === "" ? null : s;
}

/**
 * `YYYY-MM-DD` out of a run-rate DATE column, or null.
 *
 * BigQuery hands DATE back as a `{ value: "2026-02-02" }` wrapper, so unwrap before stringifying —
 * the same trap `assignLegacyManualColumns` documents for FIFTYTWO_TENURE_RTO_LASTDATE, where a
 * wrapper reaching date handling silently became null.
 */
function normalizeLegacyDateOnlyOrNull(value) {
  if (value == null) return null;
  const raw =
    typeof value === "object" && !(value instanceof Date) && "value" in value ? value.value : value;
  if (raw == null) return null;
  const s = (raw instanceof Date ? raw.toISOString() : String(raw)).trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

/**
 * Manual / ops columns a DEAL row takes from its matched legacy run-rate row, fill-if-empty.
 *
 * Deliberately the same list EXTENSION rows use (EXTENSION_RUNRATE_MANUAL_COLUMNS): a placement that
 * the run-rate table already tracked carries the same hand-maintained ops detail whether this sync
 * happens to see it as a DEAL or as an EXTENSION, so the two sides must not drift apart. The list is
 * read at call time rather than copied here for that reason.
 *
 * These ride alongside CONTRACT_ID / SKU_NUMBER on the very same matched row, so they cost no extra
 * query — only extra columns in the SELECT.
 *
 * Unlike SKU_NUMBER these are NOT gated on PLACEMENT_STATUS: a DID NOT START / DID NOT ACCEPT
 * placement still belongs to the contract and still has an entity, payment terms, a mentor and so on.
 * Only the SKU (which identifies an assignment that actually ran) is withheld from those rows.
 * @returns {string[]}
 */
function legacyDealManualColumns(runrateTableId) {
  const key = runrateTableId == null ? "" : String(runrateTableId).trim();
  const extra = RUNRATE_EXTRA_MANUAL_COLUMNS_BY_TABLE.get(key);
  const missing = RUNRATE_MANUAL_MISSING_COLUMNS_BY_TABLE.get(key);
  if (!extra && !missing) return EXTENSION_RUNRATE_MANUAL_COLUMNS;

  const base = missing && missing.size > 0
    ? EXTENSION_RUNRATE_MANUAL_COLUMNS.filter((col) => !missing.has(col))
    : EXTENSION_RUNRATE_MANUAL_COLUMNS;
  return extra && extra.length > 0 ? [...base, ...extra] : base;
}

/**
 * Manual columns that describe WHAT HAPPENED ON ONE BOOKING AT ONE LOCATION, not the contract
 * chain as a whole. A run-rate row only gets to supply these when it is the same placement
 * location as the extension, judged on NEXUS_PARENT_CLIENT_ID + CLIENT_ID (see
 * `same_location_by_id` in fetchExtensionRunrateBackfillByPlacementId) — never on facility or
 * parent-client NAME, which are spelled differently across the two tables.
 *
 * Why: the run-rate match tiers degrade to identity-only at the bottom (EMAIL_VMS_JOB_ID and
 * NEXUS_LATEST_BEFORE_EXT check no client at all), so a candidate who moved between health
 * systems matches a row from the WRONG hospital whenever their own row is not in run-rate yet.
 *
 * Live case (CANDIDATE_ID 26592850 "Patrick Kennedy", PLACEMENT_ID 1463269, Sep 2026): the
 * Weirton / WVU Medicine extension was inserted 2026-07-10, two months before its own run-rate
 * row (START_DATE 2026-09-13) existed. The only rows available that day were West Penn and
 * Cleveland Clinic, both matching on NEXUS_LATEST_BEFORE_EXT; Cleveland won the
 * `runrate_start_date DESC` tiebreak and the extension came up carrying "Delay by Client" and
 * "Termination - Client Terminated - Negative" from a hospital it never worked at — on an
 * assignment that is still running and has no END_DATE. Its own run-rate row has both fields
 * null, and backfill runs once at insert (`__CARRIED_FORWARD_UPDATE`), so it never self-corrected.
 *
 * Everything else in EXTENSION_RUNRATE_MANUAL_COLUMNS stays ungated: sales / credentialing /
 * payment terms / ENTITY and friends follow the candidate and the contract, not the building.
 */
const RUNRATE_LOCATION_SCOPED_MANUAL_COLUMNS = new Set([
  "ST_DT_PUSHBACK_REASON",
  "BACKOUT_OR_TERMINATION",
  "COMMENTS",
]);
Object.freeze(RUNRATE_LOCATION_SCOPED_MANUAL_COLUMNS);

/**
 * SQL for `same_location_by_id` in fetchExtensionRunrateBackfillByPlacementId: is the matched
 * run-rate row (`r`) the same placement location as the extension (`e2`)?
 *
 * Default — IDs only. Names are spelled differently across the two tables and a facility can be
 * renamed, so NEXUS_PARENT_CLIENT_ID + CLIENT_ID are the only trustworthy test. Both ids must be
 * present on both sides and agree; anything else is "unknown or different location", never "same".
 *
 * Cynet Health Canada — NAMES. Its run-rate table carries no client ids at all, so the id test was
 * false on every row and a Canada extension never received COMMENTS / BACKOUT_OR_TERMINATION /
 * ST_DT_PUSHBACK_REASON. PARENT_CLIENT_NAME + FACILITY_NAME are compared the way the Canada DEAL
 * lookup already matches (LOWER(TRIM(..)) equality, see fetchLegacyContractIdentityForDealRows).
 * Both names must be non-empty on both sides, so a missing name still reads as "not same".
 *
 * Keyed on the run-rate table, so health and locums keep the id test unchanged.
 *
 * @param {string} runrateTableId
 * @returns {string}
 */
function buildExtensionSameLocationSql(runrateTableId) {
  if (runrateTableId === config.runrateCanadaTableId) {
    return `          (
            NULLIF(LOWER(TRIM(e2.deal_parent_client)), '') IS NOT NULL
            AND LOWER(TRIM(r.runrate_parent_client)) = LOWER(TRIM(e2.deal_parent_client))
            AND NULLIF(LOWER(TRIM(e2.deal_facility)), '') IS NOT NULL
            AND LOWER(TRIM(r.runrate_facility)) = LOWER(TRIM(e2.deal_facility))
          )`;
  }
  return `          (
            NULLIF(e2.deal_parent_client_id, '') IS NOT NULL
            AND r.runrate_parent_client_id IS NOT NULL
            AND CAST(r.runrate_parent_client_id AS STRING) = e2.deal_parent_client_id
            AND NULLIF(e2.deal_facility_id, '') IS NOT NULL
            AND r.runrate_client_id IS NOT NULL
            AND CAST(r.runrate_client_id AS STRING) = e2.deal_facility_id
          )`;
}

/**
 * Hierarchy name + `_EMP_NO` columns an EXTENSION row takes from its matched legacy run-rate row.
 *
 * The run-rate window match is the ONLY tier that can tell one of a candidate's contracts from the
 * next (the identity-only tiers in applyExtensionInheritForInsertRows cannot), so the row it picks
 * has to supply the hierarchy too — not just CONTRACT_ID / SKU_NUMBER / the manual ops columns.
 *
 * Without this the two halves came off DIFFERENT run-rate rows: the window match set CONTRACT_ID and
 * SKU from the correct contract, left every hierarchy column empty because they were not in the
 * SELECT, and the prior-EXTENSION tier then filled them from the candidate's PREVIOUS contract. Live
 * example (CANDIDATE_ID 22101746, PLACEMENT_ID 1462717, Aug 2026): CONTRACT_ID CHC22685 + SKU ONB6947
 * came from the Aug-27 run-rate row while ASSOCIATE_DELIVERY_DIRECTOR came from the Jan-18 row of
 * contract CHC19540.
 *
 * DEAL rows deliberately do NOT get these — their hierarchy is resolved from the employee directory
 * manager chain (applyDealRecruiterHierarchyForInsertRows), which is authoritative there.
 * @returns {string[]}
 */
function legacyExtensionHierarchyColumns(runrateTableId) {
  const names = resolveExtensionRunrateHierarchyColumns(runrateTableId);
  return names.flatMap((col) => [col, `${col}_EMP_NO`]);
}

/**
 * Every run-rate column the legacy lookup carries across for a given row type.
 * EXTENSION rows additionally take the hierarchy (see legacyExtensionHierarchyColumns).
 * @returns {string[]}
 */
function legacyCarryColumns(runrateTableId, includeHierarchy = false) {
  const manual = legacyDealManualColumns(runrateTableId);
  if (!includeHierarchy) return manual;
  const seen = new Set(manual);
  return [...manual, ...legacyExtensionHierarchyColumns(runrateTableId).filter((c) => !seen.has(c))];
}

/** `col AS col_lower` list for the legacy lookup SELECT, plus the alias->column mapping back. */
function buildLegacyManualColumnSql(prefix = "r", runrateTableId, includeHierarchy = false) {
  const cols = legacyCarryColumns(runrateTableId, includeHierarchy);
  const select = cols.map((c) => `${prefix}.${c} AS ${c.toLowerCase()}`).join(",\n          ");
  return { cols, select };
}

/**
 * Copy the manual columns off a BigQuery result row into an identity object.
 *
 * DATE/TIMESTAMP columns arrive as { value: "2025-08-31" } wrapper objects, so
 * FIFTYTWO_TENURE_RTO_LASTDATE is unwrapped here — the same trap documented on
 * formatTimestampLiteralForSql, where a wrapper reaching date handling silently became null.
 */
function assignLegacyManualColumns(target, bqRow, runrateTableId, includeHierarchy = false) {
  for (const col of legacyCarryColumns(runrateTableId, includeHierarchy)) {
    const raw = bqRow?.[col.toLowerCase()];
    const value =
      raw && typeof raw === "object" && !(raw instanceof Date) && "value" in raw ? raw.value : raw;
    target[col] = value === undefined ? null : value;
  }
  return target;
}

/**
 * A Nexus client id (CLIENT_ID / NEXUS_PARENT_CLIENT_ID) as a match-key string, or "" when absent.
 *
 * Both the deal sheet and the run-rate table store these as INT64, so the string form is only for
 * key building — "" means "this row cannot match on id", which pushes it onto the name fallback.
 */
function normalizeClientIdKeyPart(value) {
  if (value == null) return "";
  const n = Number(String(value).trim());
  return Number.isFinite(n) && n !== 0 ? String(Math.trunc(n)) : "";
}

/**
 * Lookup key for a DEAL row against the legacy run-rate table.
 *
 * `spanKey` is the primary key (the data team's own matching rule); `nexusKey` is the fallback.
 * Both are returned whenever the row can form them — which one actually decides the match is
 * settled in fetchLegacyContractIdentityForDealRows, not here.
 *
 * Cynet Locums does NOT use this key at all — see buildLocumsContractLookupKey.
 *
 * @returns {{rowKey: string, spanKey: object|null, nexusKey: string|null}|null}
 */
function buildLegacyContractLookupKey(row) {
  if (!row || typeof row !== "object") return null;

  const candidateId = row.CANDIDATE_ID == null ? "" : String(row.CANDIDATE_ID).trim();
  const jobId = row.INTERNAL_JOB_ID == null ? "" : String(row.INTERNAL_JOB_ID).trim();
  const nexusKey = candidateId !== "" && jobId !== "" ? `${candidateId}|${jobId}` : null;

  const email = row.CANDIDATE_EMAIL == null ? "" : String(row.CANDIDATE_EMAIL).trim().toLowerCase();
  const dateOnly = (v) => {
    const s = v == null ? "" : String(v).trim().slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : "";
  };
  const startDate = dateOnly(row.START_DATE);
  // An end date earlier than the row's own start is stale, not a probe: Nexus leaves the previous
  // assignment's end on the new segment. Live case (CANDIDATE_ID 25280540 "Melody Bonongwe",
  // PLACEMENT_ID 1454462, Sep 2026): START_DATE 2026-06-22 with TENTATIVE_END_DATE 2026-05-16 — that
  // date sat inside the OLD contract's window (CHC18029, 2025-05-11..2026-05-16), so the row took
  // CHC18029 and its SKU / hierarchy / comments instead of the new contract CHC22056, and the next
  // extension (1467618) inherited the same wrong contract.
  const endDateOrBlankIfStale = (value) => {
    const d = dateOnly(value);
    return d !== "" && startDate !== "" && d < startDate ? "" : d;
  };
  const endDate = endDateOrBlankIfStale(row.END_DATE);
  const tentativeEndDate = endDateOrBlankIfStale(row.TENTATIVE_END_DATE);
  const facility =
    row.FACILITY_NAME == null ? "" : String(row.FACILITY_NAME).trim().toLowerCase();
  const parentClient =
    row.PARENT_CLIENT_NAME == null ? "" : String(row.PARENT_CLIENT_NAME).trim().toLowerCase();
  // Nexus client ids, preferred over the names above when both sides carry them. Kept as strings so
  // a blank simply never matches, the same way the name halves behave.
  const facilityId = normalizeClientIdKeyPart(row.CLIENT_ID);
  const parentClientId = normalizeClientIdKeyPart(row.NEXUS_PARENT_CLIENT_ID);

  // Primary match rule, specified by the data team: candidate (id OR email) + facility + parent
  // client, plus ANY ONE of the deal row's three dates falling inside the run-rate row's window.
  // The candidate half is satisfied by either identifier, since 4,653 of 21,849 run-rate rows carry
  // no CANDIDATE_ID at all but every one of them has an email.
  //
  // Why any-of rather than START_DATE alone (Aug 2026): Nexus re-issues a contract mid-flight with a
  // SHIFTED start, so the deal row can begin BEFORE the run-rate row it belongs to and START_DATE
  // then falls outside the window entirely. Jemal Saleh's deal started 2026-03-15 against a run-rate
  // window of 2026-03-28..2026-12-12 — START_DATE missed, END_DATE (2026-03-31) and
  // TENTATIVE_END_DATE (2026-06-27) both landed inside, and because nothing matched the row minted a
  // second CONTRACT_ID (CHC23149) for a contract that already had one (CHC21804).
  //
  // Requiring all three dates instead was measured and rejected: it collapses matches from 1,865 to
  // 709, because a BOOKED/STARTED placement has no END_DATE yet. Any-of resolves 1,905 with the same
  // 5 ambiguous rows as before.
  // The client half is satisfied by EITHER the id pair or the name pair. Ids are preferred inside the
  // SQL (see the join below); the names stay on the key so a run-rate row carrying no ids at all —
  // 975 of 21,926 live rows — still has something to match on.
  const hasClientIds = facilityId !== "" && parentClientId !== "";
  const hasClientNames = facility !== "" && parentClient !== "";
  const spanKey =
    (candidateId !== "" || email !== "") &&
    (startDate !== "" || endDate !== "" || tentativeEndDate !== "") &&
    (hasClientIds || hasClientNames)
      ? {
          candidateId,
          email,
          startDate,
          endDate,
          tentativeEndDate,
          facility,
          parentClient,
          facilityId,
          parentClientId,
        }
      : null;

  if (!spanKey && !nexusKey) return null;

  // Row identity for the returned map: DEAL_SHEET_ID is unique per deal sheet; PLACEMENT_ID backs it
  // up, and the composite key itself is the last resort so two rows never collide.
  const rowKey =
    row.DEAL_SHEET_ID != null && String(row.DEAL_SHEET_ID).trim() !== ""
      ? `ds:${String(row.DEAL_SHEET_ID).trim()}`
      : row.PLACEMENT_ID != null && String(row.PLACEMENT_ID).trim() !== ""
        ? `pl:${String(row.PLACEMENT_ID).trim()}`
        : `k:${spanKey ? buildSpanKeyString(spanKey) : nexusKey}`;

  // DEAL_TYPE=DEAL gates the new-contract guard in the result loop. An EXTENSION legitimately
  // starts after its contract's run-rate window closes, so it must never be judged by that rule.
  const isDealRow = normalizeDealTypeKey(row.DEAL_TYPE) === "DEAL";

  return { rowKey, spanKey, nexusKey, isDealRow };
}

/**
 * Stable string form of a spanKey, used for map lookups on both sides of the SQL round trip.
 *
 * IDENTITY ONLY — candidate + client. The three dates are deliberately NOT part of it even though
 * they travel in the same struct, because they are join INPUTS (which run-rate window does this row
 * fall inside?) and not part of who the row is.
 *
 * Including them made the key per-ROW instead of per-CONTRACT. The deal sheet is append-only, so one
 * contract owns several placement-level rows and each carries its OWN START_DATE / END_DATE /
 * TENTATIVE_END_DATE; two rows of the same contract therefore built two different keys, the SQL
 * PARTITION BY split them into two independent windows, and each resolved its own CONTRACT_ID. That
 * is the "one contract, two ids" split — deterministic on rerun, but not consistent across the rows
 * of a contract. Keying on identity alone collapses them onto one match, and the dates still do
 * their real job inside the join predicate below.
 */
function buildSpanKeyString(spanKey) {
  if (!spanKey) return "";
  return [
    spanKey.candidateId ?? "",
    spanKey.email ?? "",
    spanKey.facility ?? "",
    spanKey.parentClient ?? "",
    spanKey.facilityId ?? "",
    spanKey.parentClientId ?? "",
  ].join("|");
}

/**
 * SQL for where a run-rate row's contract window opens, against alias `r`.
 *
 * Health only: the window opens at the contract's INITIAL_START_DATE, not START_DATE. Approving an
 * extension rewrites the contract's run-rate row in place, so START_DATE becomes the latest
 * segment's start and the DEAL's own dates fall before the window. Live case (CANDIDATE_ID 23541963
 * "Linda Anyachebelu", Nov 2026): CHC22241 started 2026-06-08, the 09-13 extension was approved over
 * it, and DEAL 1458001 (06-08..09-12) then matched nothing and minted CHC23640 — which extension
 * 1470549 inherited. LEAST guards a bad INITIAL_START_DATE later than the row's own start.
 * Canada / Locums keep START_DATE until the same case is confirmed there.
 *
 * The exact-hit test accepts the contract's initial start (a DEAL) or the latest segment's start
 * (an extension); outside health it stays the bare START_DATE test so that SQL does not change.
 *
 * @param {string} runrateTableId
 * @returns {{windowStartSql: string, exactStartHitSql: string}}
 */
function legacyRunrateWindowStartSql(runrateTableId) {
  if (runrateTableId !== config.runrateTableId) {
    return {
      windowStartSql: "r.START_DATE",
      exactStartHitSql: "r.START_DATE IN UNNEST(w.probe_dates)",
    };
  }
  const windowStartSql = "LEAST(COALESCE(r.INITIAL_START_DATE, r.START_DATE), r.START_DATE)";
  return {
    windowStartSql,
    exactStartHitSql: `(${windowStartSql} IN UNNEST(w.probe_dates) OR r.START_DATE IN UNNEST(w.probe_dates))`,
  };
}

/**
 * Legacy CONTRACT_ID / SKU_NUMBER for brand-new DEAL rows that the run-rate table already knows.
 *
 * Most placements landing here as DEAL_TYPE='DEAL' are not new business — they were already tracked
 * in the legacy run-rate table with a CONTRACT_ID (and often a SKU_NUMBER). Minting a fresh Firestore
 * id for them split one real contract across two ids (run-rate CHC22144 vs newly minted CHC23016) and
 * left SKU_NUMBER empty. That then propagated: EXTENSION rows inherit CONTRACT_ID from their parent
 * DEAL, and ch_rate_change_logs / ownership_change_logs / ch_termination_reason_logs are all keyed on
 * it. This looks the row up first so the existing identity wins; only placements with no run-rate
 * history fall through to a freshly minted id.
 *
 * Two match tiers, tried in order — the first that matches wins:
 *   1. The data team's rule (primary): candidate (CANDIDATE_ID OR CANDIDATE_EMAIL) + FACILITY_NAME +
 *      PARENT_CLIENT_NAME, plus ANY ONE of the deal row's START_DATE / END_DATE /
 *      TENTATIVE_END_DATE falling inside the run-rate row's window. The window is
 *      START_DATE .. COALESCE(END_DATE, TENTATIVE_END_DATE). See buildLegacyContractLookupKey for why
 *      any-of rather than START_DATE alone, and why requiring all three was rejected.
 *   2. CANDIDATE_ID + INTERNAL_JOB_ID (fallback): exact Nexus identity, 17,005 of 21,849 run-rate
 *      rows. Tier 1 owns the decision; this only catches what it cannot see. Both tiers were
 *      measured head to head on live data: tier 1 resolves 442 rows tier 2 misses, tier 2 resolves
 *      250 rows tier 1 misses (facility/parent-client spelled differently across the two tables, or
 *      a contract that moved between facilities of one health system mid-assignment). Keeping tier 2
 *      as a net takes coverage to 2,306 of 2,354 and stops those 250 from minting a second id for a
 *      contract that already has one.
 *
 * Earlier revisions also tried CANDIDATE_EMAIL + exact START_DATE, CANDIDATE_ID + VMS_JOB_ID, and a
 * bare CANDIDATE_ID + span as separate tiers; all three are now subsumed by tier 1 and were removed.
 *
 * The key is candidate + client IDENTITY only; the dates travel alongside it as probe values for the
 * window join but are NOT part of the key. See buildSpanKeyString for why — keying on them made the
 * key per-row instead of per-contract and split one contract across two ids.
 *
 * A key mapping to more than one CONTRACT_ID resolves to an exact probe-date match first, then the
 * LATEST START_DATE, then the lowest CONTRACT_ID, then the lowest ID — deterministic across reruns.
 * Latest rather than earliest because the span is inclusive: a re-booking at the same facility also
 * falls inside the window of the contract it replaced. Tier 2 uses the same LATEST ordering.
 *
 * NOTE: this resolves the contract for a placement that has NO id yet. A placement that already has
 * one keeps it — applyContractIdCarryForward copies the baseline id onto every update-append, so a
 * re-derivation here can never change an existing placement's contract identity.
 *
 * @param {object[]} rows - DEAL rows needing an id
 * @param {object} [options]
 * @param {string} [options.datasetId]
 * @param {string} [options.tableId] - destination deal sheet table (selects the domain's run-rate table)
 * @param {string} [options.runrateTableId]
 * @param {boolean} [options.includeHierarchy=false] - also carry the hierarchy name/_EMP_NO columns
 *   off the matched row. EXTENSION rows only: the window match is the sole tier that knows which
 *   contract the row belongs to, so it must supply the hierarchy rather than leaving it to the
 *   identity-only tiers downstream. DEAL rows resolve hierarchy from the employee directory instead.
 * @returns {Promise<Map<string, {CONTRACT_ID: string|null, SKU_NUMBER: string|null}>>} rowKey -> legacy identity
 */
async function fetchLegacyContractIdentityForDealRows(rows, options = {}) {
  const out = new Map();
  if (!rows || rows.length === 0) return out;

  const datasetId =
    typeof options.datasetId === "string" && options.datasetId.trim() !== ""
      ? options.datasetId.trim()
      : config.datasetId;
  const runrateTableId =
    typeof options.runrateTableId === "string" && options.runrateTableId.trim() !== ""
      ? options.runrateTableId.trim()
      : resolveRunrateTableIdForDealSheetTable(options.tableId);
  const runrateFqn = readableTableSql(config.projectId, datasetId, runrateTableId);
  const includeHierarchy = options.includeHierarchy === true;
  const { windowStartSql, exactStartHitSql } = legacyRunrateWindowStartSql(runrateTableId);

  const keyed = [];
  const nexusKeys = new Set();
  // Identity string -> the span key plus the UNION of every date those rows contributed.
  //
  // The key is now identity-only, so all the placement-level rows of one contract land on the same
  // entry. Their dates still differ, and each one is a legitimate probe into the run-rate window —
  // a BOOKED row has no END_DATE, a re-issued row has a shifted START_DATE — so they are collected
  // rather than overwritten. Taking just one row's dates ("last wins") would throw away the only
  // date that lands inside the window and lose the match entirely.
  const spanKeysByString = new Map();
  for (const row of rows) {
    const key = buildLegacyContractLookupKey(row);
    if (!key) continue;
    keyed.push(key);
    if (key.nexusKey) nexusKeys.add(key.nexusKey);
    if (!key.spanKey) continue;
    const keyString = buildSpanKeyString(key.spanKey);
    let entry = spanKeysByString.get(keyString);
    if (!entry) {
      entry = { spanKey: key.spanKey, dates: new Set() };
      spanKeysByString.set(keyString, entry);
    }
    for (const d of [key.spanKey.startDate, key.spanKey.endDate, key.spanKey.tentativeEndDate]) {
      if (d) entry.dates.add(d);
    }
  }
  if (keyed.length === 0) return out;

  const bySpanKey = new Map();
  const byNexusKey = new Map();

  if (spanKeysByString.size > 0) {
    // Every date the contract's rows contributed, as an ARRAY. An empty array simply never satisfies
    // the EXISTS below, which is the same "absent date never matches" behaviour the three nullable
    // scalar columns had.
    const dateArrayLit = (dates) => {
      const lits = [...dates]
        .sort()
        .map((d) => `DATE '${escapeSqlString(d)}'`);
      return lits.length === 0 ? "CAST([] AS ARRAY<DATE>)" : `[${lits.join(", ")}]`;
    };
    const structs = [...spanKeysByString.values()].map(
      ({ spanKey: k, dates }) =>
        `STRUCT('${escapeSqlString(k.candidateId)}' AS cand, '${escapeSqlString(k.email)}' AS em, ` +
        `${dateArrayLit(dates)} AS probe_dates, '${escapeSqlString(k.facility)}' AS fac, ` +
        `'${escapeSqlString(k.parentClient)}' AS pc, ` +
        `'${escapeSqlString(k.facilityId)}' AS fac_id, ` +
        `'${escapeSqlString(k.parentClientId)}' AS pc_id)`
    );
    // The candidate half matches on either identifier; a blank one on the deal row simply never
    // matches, since the run-rate side is compared against a non-empty value.
    // ROW_NUMBER picks one contract per IDENTITY (see the PARTITION BY below); an exact probe-date
    // hit wins, then the latest START_DATE, then CONTRACT_ID and ID break ties so repeated runs
    // always resolve identically.
    const { cols: manualCols, select: manualSelect } = buildLegacyManualColumnSql("r", runrateTableId, includeHierarchy);
    const manualOut = manualCols.map((c) => c.toLowerCase()).join(", ");
    const sql = `
      WITH wanted_keys AS (SELECT * FROM UNNEST([${structs.join(", ")}])),
      -- One row per (identity, probe date). A contract whose placement rows contributed four dates
      -- gets four chances at the run-rate window; the PARTITION BY on identity below then collapses
      -- however many of them hit back down to a single chosen contract.
      wanted AS (
        SELECT k.* EXCEPT(probe_dates), k.probe_dates AS probe_dates, probe
        FROM wanted_keys k CROSS JOIN UNNEST(k.probe_dates) AS probe
      ),
      ranked AS (
        SELECT
          w.cand AS cand,
          w.em AS em,
          w.fac AS fac,
          w.pc AS pc,
          w.fac_id AS fac_id,
          w.pc_id AS pc_id,
          r.CONTRACT_ID AS contract_id,
          r.SKU_NUMBER AS sku_number,
          -- The matched run-rate row is the contract, so its window start is the contract's true
          -- initial start. A deal sheet splits one contract into several placement-level rows on
          -- every rate / ownership change, and each of those carries its OWN start; taking it from
          -- here keeps every row of the contract on the same INITIAL_START_DATE.
          ${windowStartSql} AS initial_start_date,
          -- The matched row's own window, carried out so the per-row guard in the result loop can
          -- check THIS row's dates against it (see legacyWindowCoversAnyOwnDate). The probe dates
          -- are pooled per identity, so a hit here may have been won by a SIBLING row's date.
          ${windowStartSql} AS window_start_date,
          COALESCE(r.END_DATE, r.TENTATIVE_END_DATE) AS window_end_date,
          ${manualSelect},
          ROW_NUMBER() OVER (
            -- Identity only (candidate + client), matching buildSpanKeyString. The dates are join
            -- inputs, not identity: partitioning by them gave every placement-level row of one
            -- contract its own window and let each pick a different CONTRACT_ID.
            PARTITION BY w.cand, w.em, w.fac, w.pc, w.fac_id, w.pc_id
            -- An exact hit on ANY of the contract's probe dates wins over a merely-spanning one. The
            -- window is inclusive, so a re-booking at the same facility sits inside its own
            -- predecessor's window too (the previous contract runs to 2026-02-28, the new one starts
            -- 2026-02-23) and ordering by START_DATE alone would hand the row to the contract it just
            -- replaced. Preferring the exact match keeps the window as what it was meant to be: a
            -- fallback for shifted dates.
            --
            -- Then: the run-rate row whose window covers the MOST of the contract's probe dates
            -- wins. Two rows can share a START_DATE while one is the real contract and the other a
            -- stub that was opened and closed the same day — live example (CANDIDATE_ID 20118086,
            -- Aug 2026): CHC20908 runs 2026-01-05..2026-01-31 (tentative 04-04) and carries SKU
            -- H14319, while CHC20892 runs 2026-01-05..2026-01-05 with no SKU. START_DATE ties, so
            -- CONTRACT_ID ASC used to break it and handed the placement to the stub. Coverage is the
            -- discriminator that actually distinguishes them: the real contract spans every one of
            -- the placement's dates, the stub spans one.
            ORDER BY
              CASE WHEN ${exactStartHitSql} THEN 0 ELSE 1 END ASC,
              (
                SELECT COUNT(1) FROM UNNEST(w.probe_dates) AS pd
                WHERE pd BETWEEN ${windowStartSql} AND COALESCE(r.END_DATE, r.TENTATIVE_END_DATE)
              ) DESC,
              r.START_DATE DESC,
              r.CONTRACT_ID ASC,
              r.ID ASC
          ) AS rn
        FROM ${runrateFqn} r
        JOIN wanted w
          ON ( (w.cand != '' AND CAST(r.CANDIDATE_ID AS STRING) = w.cand)
               OR (w.em != '' AND LOWER(TRIM(r.CANDIDATE_EMAIL)) = w.em) )
         -- ANY ONE of the contract's probe dates inside the run-rate window is enough. A shifted
         -- re-issue can push START_DATE outside it while END/TENTATIVE_END still land inside, and a
         -- BOOKED row has no END_DATE at all — so every date from every placement-level row of the
         -- contract gets a shot at the window.
         -- The probe column comes from the CROSS JOIN UNNEST in the wanted CTE rather than an EXISTS
         -- subquery, which BigQuery rejects inside a join predicate. One matching probe date is
         -- enough, and the PARTITION BY collapses the duplicate rows a multi-probe hit produces.
         AND probe BETWEEN ${windowStartSql} AND COALESCE(r.END_DATE, r.TENTATIVE_END_DATE)
         -- Client half: Nexus ids when BOTH sides carry them, else the names. Ids are exact where
         -- names are not — the two tables spell the same facility differently often enough that
         -- 749 candidate/client pairs match by id and fail by name, with none matching by name
         -- alone. The name arm only engages when either side is missing an id, so a genuine id
         -- mismatch is never papered over by a coincidental name hit.
         AND ( CASE
                 WHEN w.fac_id != '' AND w.pc_id != ''
                  AND r.CLIENT_ID IS NOT NULL AND r.NEXUS_PARENT_CLIENT_ID IS NOT NULL
                   THEN CAST(r.CLIENT_ID AS STRING) = w.fac_id
                    AND CAST(r.NEXUS_PARENT_CLIENT_ID AS STRING) = w.pc_id
                 ELSE LOWER(TRIM(r.FACILITY_NAME)) = w.fac
                  AND LOWER(TRIM(r.PARENT_CLIENT_NAME)) = w.pc
               END )
        -- A run-rate row is worth matching when it carries EITHER a contract id OR a SKU: the
        -- canada run-rate table has no contract ids at all (0/620) but 498 SKUs, and the manual ops
        -- columns ride on the same row. Requiring a contract id here filtered every canada row out,
        -- so nothing matched and SKU_NUMBER / ENTITY / CLIENT_RECRUITER all landed blank.
        WHERE (
              (r.CONTRACT_ID IS NOT NULL AND TRIM(r.CONTRACT_ID) != '')
           OR (r.SKU_NUMBER IS NOT NULL AND TRIM(r.SKU_NUMBER) != '')
          )
          AND r.START_DATE IS NOT NULL
          -- The window needs an end: END_DATE preferred, TENTATIVE_END_DATE when it is absent.
          AND COALESCE(r.END_DATE, r.TENTATIVE_END_DATE) IS NOT NULL
      )
      SELECT cand, em, fac, pc, fac_id, pc_id, contract_id, sku_number, initial_start_date,
             window_start_date, window_end_date, ${manualOut}
      FROM ranked WHERE rn = 1
    `;
    const found = await queryObjects(sql, spanKeysByString.size);
    for (const r of found) {
      // Same identity-only shape as buildSpanKeyString — the dates were join inputs and never
      // came back out.
      const keyString = [
        r.cand ?? "",
        r.em ?? "",
        r.fac ?? "",
        r.pc ?? "",
        r.fac_id ?? "",
        r.pc_id ?? "",
      ].join("|");
      bySpanKey.set(
        keyString,
        assignLegacyManualColumns(
          {
            CONTRACT_ID: normalizeContractIdOrNull(r.contract_id),
            SKU_NUMBER: normalizeLegacySkuOrNull(r.sku_number),
            INITIAL_START_DATE: normalizeLegacyDateOnlyOrNull(r.initial_start_date),
            // Matched row's window, for the per-row guard below. Stripped before the entry is used.
            __WINDOW_START_DATE: normalizeLegacyDateOnlyOrNull(r.window_start_date),
            __WINDOW_END_DATE: normalizeLegacyDateOnlyOrNull(r.window_end_date),
          },
          r,
          runrateTableId,
          includeHierarchy
        )
      );
    }
  }

  if (nexusKeys.size > 0) {
    const pairs = [...nexusKeys].map((k) => {
      const [cand, job] = k.split("|");
      return `STRUCT('${escapeSqlString(cand)}' AS cand, '${escapeSqlString(job)}' AS job)`;
    });
    // ROW_NUMBER picks the LATEST contract per key; CONTRACT_ID then ID break ties so repeated runs
    // always resolve identically. Latest, not earliest, to match the span tier above: the two tiers
    // resolve the same candidate's rows (whichever one a given row falls to), so opposite orderings
    // had them pick contracts from opposite ends of the candidate's history and hand two rows of one
    // contract two different ids.
    const { cols: manualCols, select: manualSelect } = buildLegacyManualColumnSql("r", runrateTableId, includeHierarchy);
    const manualOut = manualCols.map((c) => c.toLowerCase()).join(", ");
    const sql = `
      WITH wanted AS (SELECT * FROM UNNEST([${pairs.join(", ")}])),
      ranked AS (
        SELECT
          CAST(r.CANDIDATE_ID AS STRING) AS cand,
          CAST(r.INTERNAL_JOB_ID AS STRING) AS job,
          r.CONTRACT_ID AS contract_id,
          r.SKU_NUMBER AS sku_number,
          ${windowStartSql} AS initial_start_date,
          ${manualSelect},
          ROW_NUMBER() OVER (
            PARTITION BY CAST(r.CANDIDATE_ID AS STRING), CAST(r.INTERNAL_JOB_ID AS STRING)
            ORDER BY r.START_DATE DESC, r.CONTRACT_ID ASC, r.ID ASC
          ) AS rn
        FROM ${runrateFqn} r
        JOIN wanted w
          ON CAST(r.CANDIDATE_ID AS STRING) = w.cand
         AND CAST(r.INTERNAL_JOB_ID AS STRING) = w.job
        -- Same rule as tier 1: a SKU-only run-rate row still carries the manual ops columns.
        WHERE (
              (r.CONTRACT_ID IS NOT NULL AND TRIM(r.CONTRACT_ID) != '')
           OR (r.SKU_NUMBER IS NOT NULL AND TRIM(r.SKU_NUMBER) != '')
          )
      )
      SELECT cand, job, contract_id, sku_number, initial_start_date, ${manualOut} FROM ranked WHERE rn = 1
    `;
    const found = await queryObjects(sql, nexusKeys.size);
    for (const r of found) {
      byNexusKey.set(
        `${r.cand}|${r.job}`,
        assignLegacyManualColumns(
          {
            CONTRACT_ID: normalizeContractIdOrNull(r.contract_id),
            SKU_NUMBER: normalizeLegacySkuOrNull(r.sku_number),
            INITIAL_START_DATE: normalizeLegacyDateOnlyOrNull(r.initial_start_date),
          },
          r,
          runrateTableId,
          includeHierarchy
        )
      );
    }
  }

  // Tier 1 (the data team's rule) decides; tier 2 only fills what it could not match.
  let spanHits = 0;
  let nexusHits = 0;
  let newContractCount = 0;
  for (const key of keyed) {
    let tier1 = key.spanKey ? bySpanKey.get(buildSpanKeyString(key.spanKey)) : null;
    // New-contract guard (DEAL rows only): the pooled probe dates can win a window this row does
    // not itself touch, which relabels a fresh booking as an old contract. See
    // legacyWindowCoversAnyOwnDate. Dropping tier 1 here deliberately falls through to tier 2
    // (exact CANDIDATE_ID + INTERNAL_JOB_ID) — that tier does not depend on the window at all, so
    // a row whose Nexus job is genuinely the run-rate row's job still keeps its identity.
    if (tier1 && key.isDealRow && !legacyWindowCoversAnyOwnDate(key.spanKey, tier1)) {
      tier1 = null;
      newContractCount++;
    }
    const tier2 = tier1 ? null : key.nexusKey ? byNexusKey.get(key.nexusKey) : null;
    const hit = tier1 ?? tier2;
    // A hit is worth keeping when it carries EITHER a contract id OR a SKU / manual ops columns.
    // The canada run-rate table has no contract ids at all (0/620) but 498 SKUs, so requiring one
    // here threw away every canada match AFTER the SQL had already found it — matched=0 in the log
    // while the same join run by hand returned rows.
    if (!hit) continue;
    const hasContract = hit.CONTRACT_ID != null;
    const hasSku = hit.SKU_NUMBER != null && String(hit.SKU_NUMBER).trim() !== "";
    if (!hasContract && !hasSku) continue;
    if (tier1) spanHits++;
    else nexusHits++;
    // The window fields are guard-internal — never let them reach a deal-sheet row.
    const { __WINDOW_START_DATE, __WINDOW_END_DATE, ...entry } = hit;
    out.set(key.rowKey, entry);
  }

  logDetail(
    `[legacy contract lookup] runrate=${runrateTableId} dealRows=${rows.length} keyed=${keyed.length} matched=${out.size} (spanKey=${spanHits} nexusKey=${nexusHits}) newContractGuard=${newContractCount}`
  );

  return out;
}

/**
 * Cynet Locums run-rate lookup — its OWN two tiers, never the shared span/nexus ones above.
 *
 * The shared lookup cannot work here: all_locums_runrate carries no client ids at all (CLIENT_ID and
 * NEXUS_PARENT_CLIENT_ID are null on all 913 rows), so the id half of its span key never forms, and
 * the two sides spell facilities differently ("HCA Florida Gulf Coast Hospital - HP" against "Gulf
 * Coast Regional Medical Center") so the name half misses too.
 *
 * Measured on live data (446 distinct deals):
 *   Tier 1  candidate + START_DATE    378
 *   Tier 2  candidate + VMS_JOB_ID    +31   -> 409 / 446 (91.7%)
 *
 * Tier 2 exists because the locums desk books one candidate onto several short assignments at once,
 * so a START_DATE that slipped a few days leaves the row unmatched though the JOB is the same. The
 * candidate half is mandatory in both: VMS_JOB_ID identifies the job POSTING, not the placement, and
 * on its own it put 32 of 50 hits on a different candidate.
 *
 * @param {Array<Record<string, *>>} rows
 * @param {{datasetId?: string, runrateTableId?: string, includeHierarchy?: boolean}} [options]
 * @returns {Promise<Map<string, Record<string, *>>>} rowKey -> carried identity
 */
async function fetchLocumsRunrateIdentityForDealRows(rows, options = {}) {
  const out = new Map();
  if (!rows || rows.length === 0) return out;

  const datasetId =
    typeof options.datasetId === "string" && options.datasetId.trim() !== ""
      ? options.datasetId.trim()
      : config.datasetId;
  const runrateTableId =
    typeof options.runrateTableId === "string" && options.runrateTableId.trim() !== ""
      ? options.runrateTableId.trim()
      : config.runrateLocumsTableId;
  const runrateFqn = readableTableSql(config.projectId, datasetId, runrateTableId);
  const includeHierarchy = options.includeHierarchy === true;

  const keyed = [];
  const dateKeys = new Map();
  const vmsKeys = new Map();
  for (const row of rows) {
    const key = buildLocumsContractLookupKey(row);
    if (!key) continue;
    keyed.push(key);
    if (key.dateKey && !dateKeys.has(key.dateKey)) dateKeys.set(key.dateKey, key);
    if (key.vmsKey && !vmsKeys.has(key.vmsKey)) vmsKeys.set(key.vmsKey, key);
  }
  if (keyed.length === 0) return out;

  const { cols: manualCols, select: manualSelect } =
    buildLegacyManualColumnSql("r", runrateTableId, includeHierarchy);
  const manualOut = manualCols.map((c) => c.toLowerCase()).join(", ");
  // Either identifier satisfies the candidate half — some run-rate rows carry only one.
  const CANDIDATE_PREDICATE = `(
           (w.cand != '' AND CAST(r.CANDIDATE_ID AS STRING) = w.cand)
        OR (w.em != '' AND LOWER(TRIM(r.CANDIDATE_EMAIL)) = w.em)
      )`;
  // A SKU-only run-rate row still carries the manual ops columns, so it is worth matching.
  const WORTH_MATCHING = `(
          (r.CONTRACT_ID IS NOT NULL AND TRIM(r.CONTRACT_ID) != '')
       OR (r.SKU_NUMBER IS NOT NULL AND TRIM(r.SKU_NUMBER) != '')
      )`;
  // ROW_NUMBER picks the LATEST run-rate row per key; CONTRACT_ID then ID break ties so repeated
  // runs always resolve identically.
  const RANK = "ORDER BY r.START_DATE DESC, r.CONTRACT_ID ASC, r.ID ASC";

  const runTier = async (keyMap, joinPredicate, structFn) => {
    const found = new Map();
    if (keyMap.size === 0) return found;
    const wanted = [...keyMap.entries()].map(([k, v]) => structFn(k, v));
    const sql = `
      WITH wanted AS (SELECT * FROM UNNEST([${wanted.join(", ")}])),
      ranked AS (
        SELECT
          w.k AS k,
          r.CONTRACT_ID AS contract_id,
          r.SKU_NUMBER AS sku_number,
          r.START_DATE AS initial_start_date,
          ${manualSelect},
          ROW_NUMBER() OVER (PARTITION BY w.k ${RANK}) AS rn
        FROM ${runrateFqn} r
        JOIN wanted w ON ${joinPredicate} AND ${CANDIDATE_PREDICATE}
        WHERE ${WORTH_MATCHING}
      )
      SELECT k, contract_id, sku_number, initial_start_date, ${manualOut} FROM ranked WHERE rn = 1
    `;
    for (const r of await queryObjects(sql, keyMap.size)) {
      found.set(
        r.k,
        assignLegacyManualColumns(
          {
            CONTRACT_ID: normalizeContractIdOrNull(r.contract_id),
            SKU_NUMBER: normalizeLegacySkuOrNull(r.sku_number),
            INITIAL_START_DATE: normalizeLegacyDateOnlyOrNull(r.initial_start_date),
          },
          r,
          runrateTableId,
          includeHierarchy
        )
      );
    }
    return found;
  };

  const byDateKey = await runTier(
    dateKeys,
    "r.START_DATE = PARSE_DATE('%Y-%m-%d', w.sd)",
    (k, v) =>
      `STRUCT('${escapeSqlString(k)}' AS k, '${escapeSqlString(v.candidateId)}' AS cand, ` +
      `'${escapeSqlString(v.email)}' AS em, '${escapeSqlString(v.startDate)}' AS sd)`
  );
  // Only the rows tier 1 could not place are probed on VMS, so tier 1 always wins a tie.
  const unresolvedVms = new Map();
  for (const key of keyed) {
    if (key.vmsKey && !(key.dateKey && byDateKey.has(key.dateKey)) && !unresolvedVms.has(key.vmsKey)) {
      unresolvedVms.set(key.vmsKey, key);
    }
  }
  // The run-rate side prefixes some ids with the MSP ("AHSA/65803", "HealthTrust/ 968157"); the deal
  // sheet carries the bare id. Stripped the same way normalizeVmsJobIdKeyPart does in JS.
  const byVmsKey = await runTier(
    unresolvedVms,
    "UPPER(TRIM(REGEXP_REPLACE(r.VMS_JOB_ID, r'^[^/]*/\\s*', ''))) = w.vms",
    (k, v) =>
      `STRUCT('${escapeSqlString(k)}' AS k, '${escapeSqlString(v.candidateId)}' AS cand, ` +
      `'${escapeSqlString(v.email)}' AS em, '${escapeSqlString(v.vmsJobId)}' AS vms)`
  );

  let dateHits = 0;
  let vmsHits = 0;
  for (const key of keyed) {
    const tier1 = key.dateKey ? byDateKey.get(key.dateKey) : null;
    const tier2 = tier1 ? null : key.vmsKey ? byVmsKey.get(key.vmsKey) : null;
    const hit = tier1 ?? tier2;
    if (!hit) continue;
    const hasContract = hit.CONTRACT_ID != null;
    const hasSku = hit.SKU_NUMBER != null && String(hit.SKU_NUMBER).trim() !== "";
    if (!hasContract && !hasSku) continue;
    if (tier1) dateHits++;
    else vmsHits++;
    out.set(key.rowKey, hit);
  }

  logDetail(
    `[locums runrate lookup] runrate=${runrateTableId} dealRows=${rows.length} keyed=${keyed.length} matched=${out.size} (startDate=${dateHits} vmsJobId=${vmsHits})`
  );

  return out;
}

/**
 * Does the matched run-rate window cover ANY of THIS row's own dates?
 *
 * The tier-1 lookup key is identity-only (candidate + client) and the probe dates of every row
 * sharing that identity are POOLED into one Set before the window join (see the `wanted` CTE). That
 * pooling is deliberate — a BOOKED row has no END_DATE and a re-issued row has a shifted START_DATE,
 * so one contract's rows have to lend each other dates or the match is lost entirely.
 *
 * It also means a row can win a window it does not itself touch, using a SIBLING row's date. When
 * the candidate has more than one contract at the same client, that hands a genuinely NEW booking
 * the id of an OLD contract, and every manual/ops column rides along with it (COMMENTS,
 * ST_DT_PUSHBACK_REASON, BACKOUT_OR_TERMINATION — see EXTENSION_RUNRATE_MANUAL_COLUMNS, which
 * legacyDealManualColumns applies to DEAL rows too).
 *
 * Live case (CANDIDATE_ID 7976807 "Juan M Silva", DEAL_SHEET_ID 5255548 / PLACEMENT_ID 1464679,
 * Aug 2026): a fresh DEAL starting 2026-10-12 took CHC19805, whose run-rate window is
 * 2026-06-07..2026-09-05 — five weeks BEFORE it. The two dates that won that window (2026-06-07 and
 * 2026-09-05) both belonged to placement 1455761, a different contract segment of the same
 * candidate; the deal's own dates (2026-10-12 / 2027-01-09) are outside it. It arrived carrying that
 * contract's id plus its "Contract Extended till 09/05/2026 / Termination Reason - Contract Ended"
 * narrative.
 *
 * So: a DEAL row must stand on its OWN dates. If none of START_DATE / END_DATE /
 * TENTATIVE_END_DATE falls inside the matched window, this is a new contract and the match is
 * dropped, letting the Firestore allocator mint a fresh id.
 *
 * Applied to DEAL rows only. An EXTENSION legitimately starts after its contract's run-rate window
 * closes (that is what an extension IS) and inherits identity from its parent DEAL / prior
 * extension, so the same rule there would strip ids the extension is supposed to keep.
 *
 * A row with no usable date, or a match with no usable window, is left alone — absent data is not
 * evidence of a new contract.
 *
 * @param {{startDate?: string, endDate?: string, tentativeEndDate?: string}} spanKey
 * @param {{__WINDOW_START_DATE?: string|null, __WINDOW_END_DATE?: string|null}} hit
 * @returns {boolean}
 */
function legacyWindowCoversAnyOwnDate(spanKey, hit) {
  const winStart = hit?.__WINDOW_START_DATE;
  const winEnd = hit?.__WINDOW_END_DATE;
  // No window to judge against (e.g. canada run-rate rows matched on SKU alone) -> do not reject.
  if (!winStart || !winEnd) return true;

  const own = [spanKey?.startDate, spanKey?.endDate, spanKey?.tentativeEndDate].filter(
    (d) => typeof d === "string" && d !== ""
  );
  // The row contributed no date at all -> nothing to judge -> do not reject.
  if (own.length === 0) return true;

  // ISO yyyy-mm-dd strings compare correctly with <= / >=, same as the SQL BETWEEN above.
  return own.some((d) => d >= winStart && d <= winEnd);
}

/**
 * Non-assignment hierarchy columns backfilled from all_CH_data_runrate for brand-new EXTENSION
 * rows. ASSIGNMENT_RECRUITER* / RECRUITER_ID / RECRUITER_EMP_NO / PREVIOUS_RECRUITER_* stay
 * excluded — the current Nexus assignment wins. Sales / credentialing / payment / SECONDARY_RECRUITER
 * come from EXTENSION_RUNRATE_MANUAL_COLUMNS (fill-if-empty, same as SKU_NUMBER).
 * This list holds only the NAME columns, but each one's `${col}_EMP_NO` companion is now read
 * straight from the run-rate table too (all_CH_data_runrate and all_Health_Canada_data_Runrate
 * both carry the *_EMP_NO columns) — see fetchExtensionRunrateBackfillByPlacementId, which selects
 * both and puts them in the entry, and the runrateFields list in applyExtensionInheritForInsertRows,
 * which merges the name and its `${col}_EMP_NO`. (Earlier this emp-no was resolved by a separate
 * name+designation lookup against MISC.directory_employees; that lookup has been removed.)
 */
const EXTENSION_RUNRATE_HIERARCHY_COLUMNS = [
  "TEAM_LEAD",
  "ATL",
  "RM",
  "ACCOUNT_MANAGER",
  "SECONDARY_AM",
  "ASSOCIATE_AM",
  "ASSOCIATE_DELIVERY_DIRECTOR",
  "DELIVERY_DIRECTOR",
  "AVP",
  "VP",
];
Object.freeze(EXTENSION_RUNRATE_HIERARCHY_COLUMNS);

/**
 * Manual / ops columns copied onto brand-new EXTENSION rows fill-if-empty from the matched
 * run-rate row (and also from parent DEAL / prior EXTENSION inherit). Same merge semantics as
 * SKU_NUMBER / INITIAL_START_DATE — never overwrites a non-empty value.
 * ASSIGNMENT_RECRUITER* / RECRUITER_ID / RECRUITER_EMP_NO / PREVIOUS_RECRUITER_* / RECRUITER_CLUSTER_REGION
 * stay out (Nexus or hand-edit only).
 */
const EXTENSION_RUNRATE_MANUAL_COLUMNS = [
  "CLIENT_RECRUITER",
  "CREDENTIALING_SPECIALIST",
  "CREDENTIALING_LEAD",
  "PRIMARY_SALES_PERSON",
  "SECONDARY_SALES_PERSON",
  "RECRUITMENT_MENTOR",
  "INVOICE_CYCLE_TO_CLIENT",
  "CLIENT_PAYMENT_TERMS",
  "CANDIDATE_PAYMENT_TERMS",
  "SECONDARY_RECRUITER",
  "SECONDARY_RECRUITER_EMP_NO",
  // Added Aug 2026 alongside extending this list to DEAL rows. All five are hand-maintained ops
  // fields that live on the contract rather than the individual booking, so an extension or a
  // re-tracked deal should keep whatever the run-rate row already recorded.
  // CLIENT_NAME_IN_CONREP was INT64 on the deal sheet while the run-rate column is a STRING of client
  // names; the deal sheet column was empty in all six tables, so it was altered to STRING rather than
  // dropping the data on the floor.
  "ENTITY",
  "FIFTYTWO_TENURE_RTO_LASTDATE",
  "FIFTYTWO_TENURE_CANDIDATE_STATUS",
  "ST_DT_PUSHBACK_REASON",
  "CLIENT_NAME_IN_CONREP",
  // Both are hand-written narrative that only ever existed on the run-rate side: every one of the
  // 2,387 DEAL and 2,074 EXTENSION rows in cynet_health_deal_sheet has them null, against 19,844
  // and 21,613 populated run-rate rows. Nexus does not supply either, so without carrying them
  // across the deal sheet simply never has them.
  "BACKOUT_OR_TERMINATION",
  "COMMENTS",
  // Added Aug 2026: the remaining hand-maintained ops columns. Measured on live data — each is
  // well populated on the run-rate side and 100% EMPTY on every deal sheet row (e.g. TYPE_OF_CLIENT
  // 21,926/21,926 vs 0/5,053; ACC_DIR_OR_VERT_HEAD 21,896; the BGC_* and ONB_* groups 12-14k each),
  // so without carrying them across the deal sheet simply never has them. Nexus supplies none of
  // them. Same fill-if-empty semantics as everything above: a hand-edit on the deal sheet always
  // wins.
  "TYPE_OF_CLIENT",
  "WEEKLY_WALLET_MONEY",
  "DIVERSITY_STATUS",
  "PO_RECEIVED",
  "PAYLOCITY_ID",
  // Background-check group: category/amount triplets plus the agency and rolled-up cost.
  "BGC_CATEGORY1",
  "BGC_AMOUNT1",
  "BGC_CATEGORY2",
  "BGC_AMOUNT2",
  "BGC_CATEGORY3",
  "BGC_AMOUNT3",
  "BGC_TOTAL_BGV_COST",
  "BGC_AGENCY_NAME",
  // Onboarding document group. ONB_SUPP_DOC2_EXP_DT is sparse (4 live rows) but belongs with its
  // sibling — splitting the pair would leave a document with no expiry.
  "ONB_CAND_DOB",
  "ONB_I9_RECIEVED",
  "ONB_E_VERIFY",
  "ONB_SUPP_DOC1",
  "ONB_SUPP_DOC1_EXP_DT",
  "ONB_SUPP_DOC2",
  "ONB_SUPP_DOC2_EXP_DT",
];
Object.freeze(EXTENSION_RUNRATE_MANUAL_COLUMNS);

/**
 * Per-runrate-table schema gaps: columns in EXTENSION_RUNRATE_HIERARCHY_COLUMNS that a specific
 * run-rate table does not have (confirmed via INFORMATION_SCHEMA.COLUMNS). all_locums_runrate has
 * every hierarchy column except AVP/AVP_EMP_NO — selecting it throws "Unrecognized name: AVP".
 * Add an entry here (never edit EXTENSION_RUNRATE_HIERARCHY_COLUMNS itself) if another domain's
 * run-rate table turns out to be missing a different column.
 */
const RUNRATE_HIERARCHY_MISSING_COLUMNS_BY_TABLE = new Map([
  // all_locums_runrate keeps its own names for most of the delivery chain (VP_SRVP,
  // GRP_DIR_ASSOC_GRP_DIR, DELIVERY_POC), so the shared hierarchy names below are absent from it.
  // Re-confirmed against the recreated table's schema, Sep 2026.
  ["all_locums_runrate", new Set(["AVP", "VP", "DELIVERY_DIRECTOR", "ASSOCIATE_DELIVERY_DIRECTOR"])],
  // Cynet Health Canada has no AVP role — the hierarchy tops out at VP / Sr. VP — so neither the
  // Canada run-rate table nor the Canada deal sheet tables carry AVP / AVP_EMP_NO. Selecting it
  // would fail the extension backfill query with "Unrecognized name: AVP".
  ["all_Health_Canada_data_Runrate", new Set(["AVP"])],
]);

/**
 * Extra manual columns to carry, for one run-rate table only.
 *
 * The inverse of RUNRATE_HIERARCHY_MISSING_COLUMNS_BY_TABLE: instead of removing a column a table
 * lacks, this adds columns only a specific domain has. A column can only be carried when BOTH sides
 * have it, and these five exist on the Canada pair but not on health's or locums' — so putting them
 * in EXTENSION_RUNRATE_MANUAL_COLUMNS would break the health SELECT with "Unrecognized name".
 * Keeping them here leaves cynet health's behaviour byte-identical.
 *
 * Verified on live data (all_Health_Canada_data_Runrate, 620 rows):
 *   CLIENT_AVERAGING_AGREEMENT     301 populated
 *   CANDIDATE_AVERAGING_AGREEMENT  301
 *   NO_OF_TIME_EXTENSION_RECEIVED  116
 *   DT_RATE / CLIENT_DT_RATE       612 each
 *
 * DT_RATE / CLIENT_DT_RATE do exist on the health tables, but adding them to the shared list would
 * change what health carries; Canada asked for them, health did not, so they ride here too.
 */
const RUNRATE_EXTRA_MANUAL_COLUMNS_BY_TABLE = new Map([
  [
    "all_Health_Canada_data_Runrate",
    Object.freeze([
      "CLIENT_AVERAGING_AGREEMENT",
      "CANDIDATE_AVERAGING_AGREEMENT",
      "NO_OF_TIME_EXTENSION_RECEIVED",
      "DT_RATE",
      "CLIENT_DT_RATE",
    ]),
  ],
  [
    // Sep 2026. Three ops columns only the Locums pair has on both sides — the run-rate table
    // carries them and the deal sheet gained matching columns in the same change. Measured on live
    // data (913 run-rate rows / 623 deal sheet rows, joined on candidate + START_DATE):
    //   DIRECT_MANAGER     551 populated on the run-rate side, 0 on the deal sheet
    //   SHIFTS              68                                  0
    //   CREDENTIALED_DATE   12                                  0
    // Adding them to the shared EXTENSION_RUNRATE_MANUAL_COLUMNS would break health's SELECT with
    // "Unrecognized name", so they ride here.
    "all_locums_runrate",
    Object.freeze([
      "DIRECT_MANAGER",
      "CREDENTIALED_DATE",
      "SHIFTS",
      // The manual loading fraction the locums sheet already agreed for this contract (20 of the
      // 913 run-rate rows carry one, e.g. 0.06). Carried fill-if-empty like the rest, so a value
      // typed in the tool always wins. Because it is an INPUT to FINAL_PAY_RATE rather than an
      // output, the derived rate/margin fields are recomputed after the carry — see
      // recomputeLocumsDerivedFieldsAfterCarry in contractIdResolver.js.
      "LOADING_COST_EXCEPTION",
    ]),
  ],
]);

/**
 * Manual columns a specific run-rate table does NOT have, so they must be left out of its SELECT.
 *
 * Same idea as RUNRATE_HIERARCHY_MISSING_COLUMNS_BY_TABLE but for the manual/ops list. Confirmed
 * against all_Health_Canada_data_Runrate's schema: these three are the only members of
 * EXTENSION_RUNRATE_MANUAL_COLUMNS it lacks, and all three are also columns Canada dropped from its
 * own deal sheet tables, so there is nothing to carry either way.
 */
const RUNRATE_MANUAL_MISSING_COLUMNS_BY_TABLE = new Map([
  [
    "all_Health_Canada_data_Runrate",
    new Set([
      "CLIENT_NAME_IN_CONREP",
      "FIFTYTWO_TENURE_RTO_LASTDATE",
      "FIFTYTWO_TENURE_CANDIDATE_STATUS",
    ]),
  ],
  [
    // Confirmed against all_locums_runrate's schema (Sep 2026): these are the members of
    // EXTENSION_RUNRATE_MANUAL_COLUMNS it does not have, so selecting one fails the whole backfill
    // with "Unrecognized name: <col>".
    "all_locums_runrate",
    new Set([
      "INVOICE_CYCLE_TO_CLIENT",
      "CLIENT_PAYMENT_TERMS",
      "CANDIDATE_PAYMENT_TERMS",
      "FIFTYTWO_TENURE_RTO_LASTDATE",
      "FIFTYTWO_TENURE_CANDIDATE_STATUS",
      "PAYLOCITY_ID",
    ]),
  ],
]);

/** Hierarchy columns that actually exist on `runrateTableId`, safe to reference in a SELECT. */
function resolveExtensionRunrateHierarchyColumns(runrateTableId) {
  const missing = RUNRATE_HIERARCHY_MISSING_COLUMNS_BY_TABLE.get(runrateTableId);
  if (!missing || missing.size === 0) return EXTENSION_RUNRATE_HIERARCHY_COLUMNS;
  return EXTENSION_RUNRATE_HIERARCHY_COLUMNS.filter((col) => !missing.has(col));
}

/** Placement statuses eligible as runrate backfill sources for EXTENSION insert rows. */
const EXTENSION_RUNRATE_ELIGIBLE_PLACEMENT_STATUSES = Object.freeze([
  "STARTED",
  "BOOKED",
  "ENDED",
  "ENDED<30",
]);
const EXTENSION_RUNRATE_ELIGIBLE_PLACEMENT_STATUS_SET = new Set(
  EXTENSION_RUNRATE_ELIGIBLE_PLACEMENT_STATUSES
);

function isExtensionRunrateEligiblePlacementStatus(status) {
  if (status == null) return false;
  const key = String(status).trim().toUpperCase().replace(/\s+/g, " ");
  return key !== "" && EXTENSION_RUNRATE_ELIGIBLE_PLACEMENT_STATUS_SET.has(key);
}

function buildRunrateEligiblePlacementStatusSqlPredicate(columnRef = "PLACEMENT_STATUS") {
  const list = EXTENSION_RUNRATE_ELIGIBLE_PLACEMENT_STATUSES.map((s) => `'${s}'`).join(", ");
  return `UPPER(TRIM(CAST(${columnRef} AS STRING))) IN (${list})`;
}

/**
 * Snapshot fields inherited from the earliest matching parent DEAL row already in the
 * destination deal sheet table. ASSIGNMENT_RECRUITER* / RECRUITER_ID / PREVIOUS_RECRUITER_*
 * are excluded — the current Nexus assignment wins. Sales / credentialing / payment /
 * SECONDARY_RECRUITER mirror EXTENSION_RUNRATE_MANUAL_COLUMNS (fill-if-empty only).
 * RECRUITER_CLUSTER_REGION stays manual-only (not auto-inherited).
 */
const EXTENSION_PARENT_DEAL_INHERIT_COLUMNS = [
  // The parent DEAL is the authoritative source of the contract identity, so it must be able to
  // supply CONTRACT_ID directly — the run-rate tier below also proposes one now (Aug 2026), and
  // fill-if-empty means whichever tier runs first wins. Parent runs first, as it should.
  "CONTRACT_ID",
  "NEW_HIRE_DATE",
  // The contract's DEAL date (first SENT_TO_CLIENT) — an EXTENSION is never sent to client itself.
  "SUBMISSION_DATE",
  "TEAM_LEAD",
  "TEAM_LEAD_EMP_NO",
  "ATL",
  "ATL_EMP_NO",
  "RM",
  "RM_EMP_NO",
  "ACCOUNT_MANAGER",
  "ACCOUNT_MANAGER_EMP_NO",
  "SECONDARY_AM",
  "SECONDARY_AM_EMP_NO",
  "ASSOCIATE_AM",
  "ASSOCIATE_AM_EMP_NO",
  "ASSOCIATE_DELIVERY_DIRECTOR",
  "ASSOCIATE_DELIVERY_DIRECTOR_EMP_NO",
  // AVP was missing from this list until Sep 2026 while every other hierarchy role was here, so a
  // parent DEAL's AVP was never handed down to its extensions (5 of the 23 rows found had one).
  // Canada has no AVP role and its tables carry no such column — that is already handled per table
  // by DEAL_SHEET_MISSING_COLUMNS_BY_TABLE, which strips the pair before the SQL is built.
  "AVP",
  "AVP_EMP_NO",
  "VP",
  "VP_EMP_NO",
  "SECONDARY_RECRUITER",
  "SECONDARY_RECRUITER_EMP_NO",
  "DELIVERY_DIRECTOR",
  "DELIVERY_DIRECTOR_EMP_NO",
  "DELIVERY_POC",
  // ACC_DIR_OR_VERT_HEAD is deliberately absent (Oct 2026): replaced by the Level 1-4 CSM
  // hierarchy, so it is not inherited from the run-rate row or a parent DEAL any more.
  "CREDENTIALING_SPECIALIST",
  "CREDENTIALING_LEAD",
  "CLIENT_RECRUITER",
  "PRIMARY_SALES_PERSON",
  "SECONDARY_SALES_PERSON",
  "RECRUITMENT_MENTOR",
  "INVOICE_CYCLE_TO_CLIENT",
  "CLIENT_PAYMENT_TERMS",
  "CANDIDATE_PAYMENT_TERMS",
  // Contract-level ops detail that was already inheritable from the run-rate row but not from a
  // parent DEAL, so an extension whose contract the run-rate window could not place lost it. These
  // describe the contract, not the individual booking, so the parent DEAL is just as valid a source.
  // extensionParentBackfill.js listed the first five separately as EXTRA_PARENT_BACKFILL_COLUMNS;
  // holding them here instead keeps the insert path and the post-sync repair on one list.
  "ENTITY",
  "FIFTYTWO_TENURE_RTO_LASTDATE",
  "FIFTYTWO_TENURE_CANDIDATE_STATUS",
  "ST_DT_PUSHBACK_REASON",
  "CLIENT_NAME_IN_CONREP",
  "BACKOUT_OR_TERMINATION",
  "COMMENTS",
  // Added Aug 2026: the remaining hand-maintained ops columns. Measured on live data — each is
  // well populated on the run-rate side and 100% EMPTY on every deal sheet row (e.g. TYPE_OF_CLIENT
  // 21,926/21,926 vs 0/5,053; ACC_DIR_OR_VERT_HEAD 21,896; the BGC_* and ONB_* groups 12-14k each),
  // so without carrying them across the deal sheet simply never has them. Nexus supplies none of
  // them. Same fill-if-empty semantics as everything above: a hand-edit on the deal sheet always
  // wins.
  "TYPE_OF_CLIENT",
  "WEEKLY_WALLET_MONEY",
  "DIVERSITY_STATUS",
  "PO_RECEIVED",
  "PAYLOCITY_ID",
  // Background-check group: category/amount triplets plus the agency and rolled-up cost.
  "BGC_CATEGORY1",
  "BGC_AMOUNT1",
  "BGC_CATEGORY2",
  "BGC_AMOUNT2",
  "BGC_CATEGORY3",
  "BGC_AMOUNT3",
  "BGC_TOTAL_BGV_COST",
  "BGC_AGENCY_NAME",
  // Onboarding document group. ONB_SUPP_DOC2_EXP_DT is sparse (4 live rows) but belongs with its
  // sibling — splitting the pair would leave a document with no expiry.
  "ONB_CAND_DOB",
  "ONB_I9_RECIEVED",
  "ONB_E_VERIFY",
  "ONB_SUPP_DOC1",
  "ONB_SUPP_DOC1_EXP_DT",
  "ONB_SUPP_DOC2",
  "ONB_SUPP_DOC2_EXP_DT",
  "SKU_NUMBER",
];
Object.freeze(EXTENSION_PARENT_DEAL_INHERIT_COLUMNS);

/**
 * Parent-DEAL inherit columns a specific deal sheet table does not have.
 *
 * The cynet health canada tables dropped these three (Aug 2026), so selecting them off a Canada
 * parent DEAL row failed the extension-inherit query with "Unrecognized name:
 * FIFTYTWO_TENURE_RTO_LASTDATE". Unlike the change-scan union, these queries run against ONE table
 * at a time, so the column is simply left out rather than selected as NULL.
 *
 * cynet health and locums are absent from this map and keep the full 61-column list.
 */
const PARENT_DEAL_INHERIT_MISSING_COLUMNS_BY_TABLE = DEAL_SHEET_MISSING_COLUMNS_BY_TABLE;

/**
 * Parent-DEAL inherit columns that exist on ONE domain's tables only.
 *
 * EXTENSION_PARENT_DEAL_INHERIT_COLUMNS is shared across all three domains, so a column only canada
 * has cannot live in it — naming it against cynet health would fail the query. These three are
 * canada-only sheet columns with no API source, and they describe the CONTRACT rather than the
 * individual booking: an extension of the same contract must keep whatever its parent DEAL recorded.
 *
 * They already come across from the run-rate row (RUNRATE_EXTRA_MANUAL_COLUMNS_BY_TABLE); this adds
 * the second path, so a placement whose contract has no run-rate history still inherits them from
 * the parent deal already in the table.
 */
const PARENT_DEAL_INHERIT_EXTRA_COLUMNS_BY_TABLE = new Map([
  [
    "cynet_health_canada_deal_sheet",
    Object.freeze([
      "CLIENT_AVERAGING_AGREEMENT",
      "CANDIDATE_AVERAGING_AGREEMENT",
      "NO_OF_TIME_EXTENSION_RECEIVED",
    ]),
  ],
  [
    "cynet_health_canada_ended_deal_sheet",
    Object.freeze([
      "CLIENT_AVERAGING_AGREEMENT",
      "CANDIDATE_AVERAGING_AGREEMENT",
      "NO_OF_TIME_EXTENSION_RECEIVED",
    ]),
  ],
]);

/**
 * Parent-DEAL inherit columns that actually exist on `tableId`, safe to name in a SELECT.
 *
 * With no tableId the query spans every active table, so only columns common to all of them are
 * safe — the Canada-missing three are dropped in that case too.
 *
 * @param {string} [tableId]
 * @returns {string[]}
 */
function resolveExtensionParentDealInheritColumns(tableId) {
  const missing = resolveDealSheetMissingColumns(tableId);
  const extra = PARENT_DEAL_INHERIT_EXTRA_COLUMNS_BY_TABLE.get(
    tableId == null ? "" : String(tableId).trim()
  );
  const base =
    missing.size === 0
      ? EXTENSION_PARENT_DEAL_INHERIT_COLUMNS
      : EXTENSION_PARENT_DEAL_INHERIT_COLUMNS.filter((col) => !missing.has(col));
  if (!extra || extra.length === 0) return base;
  const seen = new Set(base);
  return [...base, ...extra.filter((col) => !seen.has(col))];
}

function runrateAliasForColumn(col) {
  return `runrate_${col.toLowerCase()}`;
}

function proposedAliasForColumn(col) {
  return `proposed_${col.toLowerCase()}`;
}

function parentDealAliasForColumn(col) {
  return `parent_${col.toLowerCase()}`;
}

/**
 * True for brand-new EXTENSION rows eligible for insert-time backfill (parent DEAL inherit
 * and/or run-rate fallback). CONTRACT_ID may already be resolved from a parent DEAL.
 */
function rowNeedsExtensionInsertBackfill(row) {
  if (!row || typeof row !== "object") return false;
  // Update-appends carry hierarchy forward verbatim (frozen at first insert); never re-derive it
  // from the prior-extension inherit, or a field a recruiter-hierarchy MOVE deliberately vacated
  // (see applyRecruiterHierarchyMovesToDealSheet) gets re-filled every run — the MOVE re-vacates it
  // the next run, and the two writers flap forever, appending a duplicate row each cycle. Mirrors
  // rowNeedsDealRecruiterHierarchyBackfill's __CARRIED_FORWARD_UPDATE guard on the DEAL side.
  if (row.__CARRIED_FORWARD_UPDATE === true) return false;
  if (String(row.DEAL_TYPE || "").trim().toUpperCase() !== "EXTENSION") return false;
  if (row.CANDIDATE_ID == null || String(row.CANDIDATE_ID).trim() === "") return false;
  if (row.PLACEMENT_ID == null || String(row.PLACEMENT_ID).trim() === "") return false;
  return true;
}

/** @deprecated Use rowNeedsExtensionInsertBackfill — kept for existing tests/callers. */
function rowNeedsExtensionRunrateBackfill(row) {
  return rowNeedsExtensionInsertBackfill(row);
}

/**
 * Shared BQ identity-normalize fragments for EXTENSION match joins (parent DEAL, prior
 * EXTENSION, CONTRACT_ID reuse). Must mirror the JS `.trim()` / `.toLowerCase()` applied when
 * building extension UNNEST structs — without TRIM on the stored-row side, trailing whitespace
 * on CANDIDATE_EMAIL / CELL_PHONE silently drops the parent match.
 */
const SQL_CANDIDATE_EMAIL_NORM = "LOWER(TRIM(IFNULL(CANDIDATE_EMAIL, '')))";
const SQL_PHONE_NUMBER_NORM = "TRIM(IFNULL(CELL_PHONE, ''))";

/**
 * @param {object[]} rows
 * @returns {string[]}
 */
function buildExtensionContractMatchStructLiterals(rows) {
  const structLiterals = [];

  for (const row of rows) {
    const pid = Number(row.PLACEMENT_ID);
    const cand = Number(row.CANDIDATE_ID);
    const client = Number(row.CLIENT_ID);
    if (!Number.isFinite(pid) || !Number.isFinite(cand) || !Number.isFinite(client)) continue;

    const email = escapeSqlString(
      row.CANDIDATE_EMAIL == null ? "" : String(row.CANDIDATE_EMAIL).trim().toLowerCase()
    );
    const phone = escapeSqlString(
      row.CELL_PHONE == null ? "" : String(row.CELL_PHONE).trim()
    );
    // Carried so the parent-DEAL join can reject DEALs that start after this extension; a row with
    // no usable START_DATE yields NULL and the date guard simply lets every candidate through.
    const startDateSql = (() => {
      const d = formatDateOnlyForSql(row.START_DATE);
      return d == null ? "CAST(NULL AS DATE)" : `DATE '${escapeSqlString(d)}'`;
    })();
    // The contract this row has ALREADY been resolved to, when it has one. The run-rate window match
    // runs before these tiers and is the only one that can tell one of a candidate's contracts from
    // the next, so once it has spoken, an identity-only tier must not pull detail off a row of a
    // DIFFERENT contract. Empty when unresolved, which leaves the guard inert.
    const resolvedContractId = normalizeContractIdOrNull(row.CONTRACT_ID);
    const contractIdSql = resolvedContractId == null
      ? "''"
      : `'${escapeSqlString(resolvedContractId)}'`;

    // The contract's SKU, as a stand-in identity for a row that has no CONTRACT_ID yet. A SKU is
    // per-contract, so where the id is still blank it separates one of the candidate's contracts
    // from the next exactly as the id would — see the prior-extension tier's guard for why an
    // unresolved row needs a second key at all. Resolved before this runs: the legacy run-rate
    // lookup in allocateContractIdsForInsertableRows fills SKU_NUMBER on EXTENSION rows, and that
    // call precedes applyExtensionInheritForInsertRows in the insert path.
    const skuNumber = normalizeLegacySkuOrNull(row.SKU_NUMBER);
    const skuSql = skuNumber == null ? "''" : `'${escapeSqlString(skuNumber)}'`;

    structLiterals.push(
      `STRUCT(${Math.trunc(pid)} AS placement_id, ${Math.trunc(cand)} AS candidate_nexus_id, `
      + `'${email}' AS candidate_email, '${phone}' AS phone_number, ${Math.trunc(client)} AS client_id, `
      + `${startDateSql} AS extension_start_date, ${contractIdSql} AS resolved_contract_id, `
      + `${skuSql} AS resolved_sku_number)`
    );
  }

  return structLiterals;
}

/**
 * @param {object} row
 * @param {object} backfill
 * @param {string[]} fieldsToFill Filled only when the row's own value is empty.
 * @param {string[]} [fieldsToOverwrite] Filled even over a non-empty row value. Used for the
 *   parent-DEAL hierarchy on EXTENSION rows: Nexus ships the extension with whatever hierarchy the
 *   candidate's *earlier* contract carried, so fill-if-empty leaves that stale name in place and the
 *   parent DEAL's correct hierarchy never lands (an extension of CHC22062 kept the CHC17277
 *   associate delivery director). The parent DEAL is authoritative for its own contract chain.
 */
function mergeExtensionBackfillFields(row, backfill, fieldsToFill, fieldsToOverwrite = []) {
  if (!backfill) return { row, changed: false };

  let next = row;
  let changed = false;
  const applyField = (field, allowOverwrite) => {
    if (!allowOverwrite && !isEmptyDateFieldValue(next[field])) return;
    const value = backfill[field];
    if (value == null || (typeof value === "string" && value.trim() === "")) return;
    if (isSameExtensionBackfillValue(next[field], value)) return;
    if (!changed) {
      next = { ...row };
      changed = true;
    }
    next[field] = value;
  };

  for (const field of fieldsToFill) applyField(field, false);
  for (const field of fieldsToOverwrite) applyField(field, true);
  return { row: next, changed };
}

/** True when an inherit value would be a no-op against what the row already holds. */
function isSameExtensionBackfillValue(current, incoming) {
  if (current == null || incoming == null) return false;
  const a = typeof current === "string" ? current.trim() : current;
  const b = typeof incoming === "string" ? incoming.trim() : incoming;
  return String(a) === String(b);
}

function extensionBackfillEntryHasValues(entry, fieldsToFill) {
  if (!entry) return false;
  return fieldsToFill.some((field) => {
    const value = entry[field];
    return value != null && !(typeof value === "string" && value.trim() === "");
  });
}

/** Unwrap BigQuery {value} wrappers/Date instances and blank-trim strings to null. */
function normalizeExtensionRunrateBackfillValue(value) {
  const sanitized = sanitizeValueForStreamingInsert(value);
  if (sanitized == null) return null;
  if (typeof sanitized === "string") {
    const trimmed = sanitized.trim();
    return trimmed === "" ? null : trimmed;
  }
  return sanitized;
}

/**
 * Earliest matching parent DEAL row in the destination active deal sheet table (same 4-field
 * match key as fetchContractIdsForExtensions). INITIAL_START_DATE uses
 * COALESCE(parent.INITIAL_START_DATE, parent.START_DATE).
 * @param {object[]} rows
 * @param {object} [options]
 * @param {string} [options.tableId]
 * @returns {Promise<Map<string, object>>}
 */
async function fetchExtensionParentDealInheritByPlacementId(rows, options = {}) {
  const out = new Map();
  if (!rows || rows.length === 0) return out;

  const datasetId =
    typeof options.datasetId === "string" && options.datasetId.trim() !== ""
      ? options.datasetId.trim()
      : config.datasetId;
  const tableId =
    typeof options.tableId === "string" && options.tableId.trim() !== ""
      ? options.tableId.trim()
      : "";
  // The inner union must project the hierarchy columns this query reads (NEW_HIRE_DATE + the
  // EXTENSION_PARENT_DEAL_INHERIT_COLUMNS) plus LAST_UPDATED for the latest-append tiebreaker;
  // the base union column set does not include them.
  // Canada dropped three of these columns, so the list is resolved per table before it reaches the
  // SQL (see PARENT_DEAL_INHERIT_MISSING_COLUMNS_BY_TABLE). Health/locums get the full list.
  const inheritColumns = resolveExtensionParentDealInheritColumns(tableId);
  const unionSql = buildActiveDealSheetsUnionSql(
    datasetId,
    tableId || undefined,
    [...inheritColumns, "LAST_UPDATED"]
  );

  const parentDealSelectColumns = inheritColumns
    .map((col) => `          ${col}`)
    .join(",\n");
  const parentDealJoinedSelect = inheritColumns
    .map((col) => `          d.${col}`)
    .join(",\n");
  const parentDealOuterSelect = inheritColumns
    .map((col) => `        ${col}`)
    .join(",\n");

  const chunkSize = 100;
  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize);
    const structLiterals = buildExtensionContractMatchStructLiterals(chunk);
    if (structLiterals.length === 0) continue;

    const sql = `
      WITH extensions AS (
        SELECT * FROM UNNEST([${structLiterals.join(", ")}])
      ),
      deals AS (
        SELECT
          CANDIDATE_ID,
          ${SQL_CANDIDATE_EMAIL_NORM} AS candidate_email_norm,
          ${SQL_PHONE_NUMBER_NORM} AS phone_norm,
          CLIENT_ID,
          START_DATE,
          LAST_UPDATED,
          PLACEMENT_ID,
          COALESCE(INITIAL_START_DATE, START_DATE) AS proposed_original_start_date,
${parentDealSelectColumns}
        FROM (${unionSql})
        WHERE UPPER(TRIM(DEAL_TYPE)) = 'DEAL'
      ),
      joined AS (
        SELECT
          ext.placement_id,
          d.proposed_original_start_date,
${parentDealJoinedSelect},
          -- LATEST qualifying DEAL, not the earliest. The 4-field identity cannot tell one contract
          -- from another (CLIENT_ID is identical across a candidate's successive contracts at the
          -- same client), so the extension's own START_DATE is what separates them: the parent is
          -- the most recent DEAL that had already begun. Earliest-wins handed a Feb-02 contract's
          -- identity to an extension of the Aug-04 contract that replaced it.
          ROW_NUMBER() OVER (
            PARTITION BY ext.placement_id
            ORDER BY d.START_DATE DESC NULLS LAST, d.LAST_UPDATED DESC NULLS LAST, d.PLACEMENT_ID DESC NULLS LAST
          ) AS rn
        FROM extensions ext
        INNER JOIN deals d
          ON d.CANDIDATE_ID = ext.candidate_nexus_id
         AND d.candidate_email_norm = ext.candidate_email
         AND d.phone_norm = ext.phone_number
         AND d.CLIENT_ID = ext.client_id
         -- A DEAL starting AFTER this extension belongs to a LATER contract and must never be its
         -- parent. Without this, an extension inserted before its own contract's DEAL rows landed
         -- picked up a future contract's CONTRACT_ID / SKU_NUMBER / INITIAL_START_DATE, leaving an
         -- INITIAL_START_DATE ahead of the row's own START_DATE — impossible on its face.
         AND (ext.extension_start_date IS NULL OR d.START_DATE IS NULL
              OR d.START_DATE < ext.extension_start_date)
         -- Strictly before: a DEAL starting the same day is a duplicate booking of the same
         -- assignment, not this extension's parent (placement 1470658, see fetchContractIdsForExtensions).
         -- Only a DEAL that already carries the contract identity can pass it on; an unresolved
         -- parent would otherwise "match" and hand down nulls.
         AND d.CONTRACT_ID IS NOT NULL AND TRIM(d.CONTRACT_ID) != ''
         -- ...and it must be the SAME contract. The date guard above only rejects LATER deals, so a
         -- candidate's PREVIOUS, already-ended contract predates the extension and sails through it,
         -- and the 4-field identity cannot tell the two apart because successive contracts at one
         -- client share all four. Live case (CANDIDATE_ID 21472994, Sep 2026): CHC18361 ran
         -- 2025-05-07 to 2026-05-07, CHC22011 started 2026-06-17, and CHC22011's extensions took
         -- CHC18361's INITIAL_START_DATE.
         --
         -- A row whose CONTRACT_ID is not resolved yet inherits NOTHING here, rather than falling
         -- back to a guess. Every proxy for "same contract" that does not read the id itself is an
         -- estimate: a date gap picks an arbitrary cutoff and wrongly rejects a genuine extension
         -- that resumed after a long break, and a job id identifies a POSTING, not a contract. The
         -- row simply stays empty until its id is resolved, and backfillExtensionParentInherit --
         -- which runs post-sync, when the id IS known, and matches on it -- fills it in then. An
         -- empty column that gets filled correctly beats a populated one that is wrong.
         AND ext.resolved_contract_id != ''
         AND d.CONTRACT_ID = ext.resolved_contract_id
      )
      SELECT
        CAST(placement_id AS STRING) AS placement_id,
        proposed_original_start_date,
${parentDealOuterSelect}
      FROM joined
      WHERE rn = 1
    `;

    const bqRows = await queryObjects(sql, structLiterals.length);
    // Same per-table list the SELECT used, or a column the query never projected reads as undefined.
    const parentFields = ["INITIAL_START_DATE", ...inheritColumns];

    for (const bqRow of bqRows) {
      const pid = bqRow?.placement_id;
      if (pid == null || String(pid).trim() === "") continue;

      const entry = {
        INITIAL_START_DATE: normalizeExtensionRunrateBackfillValue(bqRow?.proposed_original_start_date),
      };
      for (const col of inheritColumns) {
        entry[col] = normalizeExtensionRunrateBackfillValue(bqRow?.[col]);
      }
      if (!extensionBackfillEntryHasValues(entry, parentFields)) continue;

      out.set(String(pid).trim(), entry);
    }
  }

  return out;
}

/**
 * Same-table EXTENSION chain inherit: covers the case where a candidate's original placement
 * only ever exists in the legacy run-rate table (never as a DEAL_TYPE='DEAL' row here), but an
 * EARLIER EXTENSION for that same candidate+client identity already sits in our own destination
 * table. Rather than re-deriving from run-rate's stale hierarchy text on every subsequent
 * extension, this treats that existing EXTENSION chain as the source:
 *   - CONTRACT_ID / INITIAL_START_DATE / NEW_HIRE_DATE / SKU_NUMBER: taken from the EARLIEST
 *     (lowest START_DATE) prior EXTENSION row — these describe the original placement and must
 *     never drift extension-to-extension.
 *   - Hierarchy (the DEAL_RECRUITER_HIERARCHY_FIELDS name+EMP_NO pairs) and
 *     EXTENSION_RUNRATE_MANUAL_COLUMNS (sales/credentialing/payment): taken from the LATEST
 *     (highest START_DATE) prior EXTENSION row, copied as-is with no fresh directory lookup, so
 *     hierarchy / ops fields roll forward to whatever the most recent extension already resolved.
 * Matched by the same 4-field identity as fetchExtensionParentDealInheritByPlacementId
 * (CANDIDATE_ID + email + phone + CLIENT_ID) — the incoming row has no CONTRACT_ID yet at
 * this point, so identity is the only usable key, but since every row in a chain was itself
 * linked via this same identity, it lands on the same set of rows CONTRACT_ID would.
 * @param {object[]} rows
 * @param {object} [options]
 * @param {string} [options.tableId]
 * @returns {Promise<Map<string, object>>}
 */
async function fetchExtensionPriorExtensionInheritByPlacementId(rows, options = {}) {
  const out = new Map();
  if (!rows || rows.length === 0) return out;

  const datasetId =
    typeof options.datasetId === "string" && options.datasetId.trim() !== ""
      ? options.datasetId.trim()
      : config.datasetId;
  const tableId =
    typeof options.tableId === "string" && options.tableId.trim() !== ""
      ? options.tableId.trim()
      : "";

  const priorExtensionDateSkuFields = [
    "CONTRACT_ID",
    "INITIAL_START_DATE",
    "NEW_HIRE_DATE",
    "SUBMISSION_DATE",
    "SKU_NUMBER",
  ];
  // Manual ops columns not already covered by DEAL_RECRUITER_HIERARCHY_FIELDS (SECONDARY_RECRUITER*
  // is in both lists — hierarchy path already selects them).
  const priorManualExtraColumns = EXTENSION_RUNRATE_MANUAL_COLUMNS.filter(
    (col) => !DEAL_RECRUITER_HIERARCHY_FIELDS.includes(col)
  );
  // Filter to columns THIS deal sheet table actually has. Canada has no AVP / AVP_EMP_NO, and
  // DEAL_RECRUITER_HIERARCHY_FIELDS names both — selecting them failed the whole run with
  // "Unrecognized name: AVP". With no tableId the query spans every active table, so only columns
  // common to all of them are safe.
  const priorMissing = resolveDealSheetMissingColumns(tableId);
  const priorLatestFields = [...DEAL_RECRUITER_HIERARCHY_FIELDS, ...priorManualExtraColumns].filter(
    (col) => !priorMissing.has(col)
  );
  const unionSql = buildActiveDealSheetsUnionSql(datasetId, tableId || undefined, [
    ...priorExtensionDateSkuFields,
    ...priorLatestFields,
    "LAST_UPDATED",
  ]);

  const dateSkuSelect = priorExtensionDateSkuFields.map((col) => `          ${col}`).join(",\n");
  const hierarchySelect = priorLatestFields.map((col) => `          ${col}`).join(",\n");
  const dateSkuJoinedSelect = priorExtensionDateSkuFields.map((col) => `          p.${col}`).join(",\n");
  const hierarchyJoinedSelect = priorLatestFields.map((col) => `          p.${col}`).join(",\n");
  const hierarchyOuterSelect = priorLatestFields
    .map((col) => `        hr.${col} AS proposed_${col.toLowerCase()}`)
    .join(",\n");

  const chunkSize = 100;
  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize);
    const structLiterals = buildExtensionContractMatchStructLiterals(chunk);
    if (structLiterals.length === 0) continue;

    const sql = `
      WITH extensions AS (
        SELECT * FROM UNNEST([${structLiterals.join(", ")}])
      ),
      prior_extensions AS (
        SELECT
          DEAL_SHEET_ID,
          LAST_UPDATED,
          CANDIDATE_ID,
          ${SQL_CANDIDATE_EMAIL_NORM} AS candidate_email_norm,
          ${SQL_PHONE_NUMBER_NORM} AS phone_norm,
          CLIENT_ID,
          START_DATE,
${dateSkuSelect},
${hierarchySelect}
        FROM (${unionSql})
        WHERE UPPER(TRIM(DEAL_TYPE)) = 'EXTENSION'
      ),
      -- Same underlying extension gets re-appended on every update; collapse to its single
      -- most-recent row per DEAL_SHEET_ID first so stale duplicate rows can't multiply the
      -- number of tied candidates below.
      latest_prior_extension AS (
        SELECT * EXCEPT(dedup_rn) FROM (
          SELECT *, ROW_NUMBER() OVER (
            PARTITION BY DEAL_SHEET_ID
            ORDER BY LAST_UPDATED DESC NULLS LAST
          ) AS dedup_rn
          FROM prior_extensions
        )
        WHERE dedup_rn = 1
      ),
      date_sku_ranked AS (
        SELECT
          ext.placement_id,
${dateSkuJoinedSelect},
          ROW_NUMBER() OVER (
            PARTITION BY ext.placement_id
            ORDER BY p.START_DATE DESC NULLS LAST, p.LAST_UPDATED DESC NULLS LAST
          ) AS rn
        FROM extensions ext
        INNER JOIN latest_prior_extension p
          ON p.CANDIDATE_ID = ext.candidate_nexus_id
         AND p.candidate_email_norm = ext.candidate_email
         AND p.phone_norm = ext.phone_number
         AND p.CLIENT_ID = ext.client_id
         -- Same contract-boundary guard as the parent-DEAL tier: a prior extension that starts after
         -- this one belongs to a later contract. Ranked DESC so the nearest preceding extension of
         -- the SAME contract wins, rather than the oldest extension the identity can reach.
         AND (ext.extension_start_date IS NULL OR p.START_DATE IS NULL
              OR p.START_DATE <= ext.extension_start_date)
         AND p.CONTRACT_ID IS NOT NULL AND TRIM(p.CONTRACT_ID) != ''
         -- Contract guard: once the run-rate window match has resolved this row's contract, a prior
         -- extension of a DIFFERENT contract must not supply its hierarchy / ops detail. This tier
         -- matches on candidate+client identity alone, which cannot tell one contract from the next —
         -- the START_DATE guard above only rejects LATER rows, so the candidate's previous contract
         -- sailed through it. Live case (CANDIDATE_ID 22101746, PLACEMENT_ID 1462717, Aug 2026): the
         -- row was already on CHC22685 and still took ASSOCIATE_DELIVERY_DIRECTOR off the CHC19540
         -- extension.
         -- Written as a required match, NOT as "resolved_contract_id = '' OR ...": that form left the
         -- guard INERT exactly when it was needed most, because a brand-new extension has no
         -- CONTRACT_ID yet, so '' disabled it and the previous contract walked back in
         -- (CANDIDATE_ID 21472994, Sep 2026: CHC22011's rows took ended contract CHC18361's
         -- BACKOUT_OR_TERMINATION / COMMENTS / ST_DT_PUSHBACK_REASON).
         --
         -- SKU_NUMBER is the second arm, for the row that has no id YET. Requiring the id alone left
         -- this tier shut for exactly the chain it exists to serve: an EXTENSION-only contract (no
         -- DEAL row anywhere) whose next segment starts after a gap, so the run-rate window cannot
         -- place it either. Live case (CANDIDATE_ID 16009590 "Ashley Saunders", PLACEMENT_ID
         -- 1469883, Sep 2026): CHC20745 ran as four EXTENSION segments on SKU H14126; the fourth
         -- began 2026-09-21, nine days after the third ended, matched nothing, and minted CHC23663
         -- for a contract that already had an id.
         -- A SKU is per-contract, so it draws the same line the id would: the CHC18361 case above
         -- stays blocked, because that contract's SKU is not this one's.
         AND ( ( ext.resolved_contract_id != ''
                 AND p.CONTRACT_ID = ext.resolved_contract_id )
            OR ( ext.resolved_contract_id = ''
                 AND ext.resolved_sku_number != ''
                 AND p.SKU_NUMBER = ext.resolved_sku_number ) )
      ),
      hierarchy_ranked AS (
        SELECT
          ext.placement_id,
${hierarchyJoinedSelect},
          ROW_NUMBER() OVER (
            PARTITION BY ext.placement_id
            ORDER BY p.START_DATE DESC NULLS LAST, p.LAST_UPDATED DESC NULLS LAST
          ) AS rn
        FROM extensions ext
        INNER JOIN latest_prior_extension p
          ON p.CANDIDATE_ID = ext.candidate_nexus_id
         AND p.candidate_email_norm = ext.candidate_email
         AND p.phone_norm = ext.phone_number
         AND p.CLIENT_ID = ext.client_id
         AND (ext.extension_start_date IS NULL OR p.START_DATE IS NULL
              OR p.START_DATE <= ext.extension_start_date)
         -- Contract guard: once the run-rate window match has resolved this row's contract, a prior
         -- extension of a DIFFERENT contract must not supply its hierarchy / ops detail. This tier
         -- matches on candidate+client identity alone, which cannot tell one contract from the next —
         -- the START_DATE guard above only rejects LATER rows, so the candidate's previous contract
         -- sailed through it. Live case (CANDIDATE_ID 22101746, PLACEMENT_ID 1462717, Aug 2026): the
         -- row was already on CHC22685 and still took ASSOCIATE_DELIVERY_DIRECTOR off the CHC19540
         -- extension.
         -- Written as a required match, NOT as "resolved_contract_id = '' OR ...": that form left the
         -- guard INERT exactly when it was needed most, because a brand-new extension has no
         -- CONTRACT_ID yet, so '' disabled it and the previous contract walked back in
         -- (CANDIDATE_ID 21472994, Sep 2026: CHC22011's rows took ended contract CHC18361's
         -- BACKOUT_OR_TERMINATION / COMMENTS / ST_DT_PUSHBACK_REASON).
         -- Same two-arm rule as the date/SKU tier above: the id when the row has one, otherwise the
         -- SKU, so an EXTENSION-only chain resuming after a gap keeps its hierarchy and ops detail
         -- instead of starting over. See that guard for the live case.
         AND ( ( ext.resolved_contract_id != ''
                 AND p.CONTRACT_ID = ext.resolved_contract_id )
            OR ( ext.resolved_contract_id = ''
                 AND ext.resolved_sku_number != ''
                 AND p.SKU_NUMBER = ext.resolved_sku_number ) )
      )
      SELECT
        CAST(ds.placement_id AS STRING) AS placement_id,
        ds.CONTRACT_ID AS proposed_contract_id,
        ds.INITIAL_START_DATE AS proposed_original_start_date,
        ds.NEW_HIRE_DATE AS proposed_new_hire_date,
        ds.SUBMISSION_DATE AS proposed_submission_date,
        ds.SKU_NUMBER AS proposed_sku_number,
${hierarchyOuterSelect}
      FROM date_sku_ranked ds
      JOIN hierarchy_ranked hr ON hr.placement_id = ds.placement_id AND hr.rn = 1
      WHERE ds.rn = 1
    `;

    const bqRows = await queryObjects(sql, structLiterals.length);
    const priorExtensionFields = [
      "CONTRACT_ID",
      "INITIAL_START_DATE",
      "NEW_HIRE_DATE",
      "SUBMISSION_DATE",
      "SKU_NUMBER",
      ...priorLatestFields,
    ];

    for (const bqRow of bqRows) {
      const pid = bqRow?.placement_id;
      if (pid == null || String(pid).trim() === "") continue;

      const entry = {
        CONTRACT_ID: normalizeExtensionRunrateBackfillValue(bqRow?.proposed_contract_id),
        INITIAL_START_DATE: normalizeExtensionRunrateBackfillValue(bqRow?.proposed_original_start_date),
        NEW_HIRE_DATE: normalizeExtensionRunrateBackfillValue(bqRow?.proposed_new_hire_date),
        SUBMISSION_DATE: normalizeExtensionRunrateBackfillValue(bqRow?.proposed_submission_date),
        SKU_NUMBER: normalizeExtensionRunrateBackfillValue(bqRow?.proposed_sku_number),
      };
      for (const col of priorLatestFields) {
        entry[col] = normalizeExtensionRunrateBackfillValue(bqRow?.[`proposed_${col.toLowerCase()}`]);
      }
      if (!extensionBackfillEntryHasValues(entry, priorExtensionFields)) continue;

      out.set(String(pid).trim(), entry);
    }
  }

  return out;
}

/**
 * Query the domain-appropriate run-rate table (see resolveRunrateTableIdForDealSheetTable —
 * all_CH_data_runrate for cynet_health, a separate table per domain for canada/locums) for a
 * batch of brand-new EXTENSION rows, porting the tiered match (exact nexus+tentative ->
 * nexus+parent+facility -> nexus+parent -> email+vms_job_id -> latest nexus before extension)
 * used to find "this candidate's prior stint at this same client".
 *
 * CONTRACT_ID comes from the matched run-rate row, exactly like SKU_NUMBER (Aug 2026). Both
 * identify the original contract chain, so an EXTENSION of a run-rate-only placement inherits the
 * pair together. The run-rate CONTRACT_ID is sparsely populated, so a null just means "no id to
 * inherit" — the row stays null and picks one up later if a parent DEAL lands. Nothing here ever
 * mints an id; that happens for DEAL_TYPE='DEAL' rows only (see contractIdResolver.js).
 * @param {object[]} rows - enriched rows eligible per rowNeedsExtensionInsertBackfill
 * @param {object} [options]
 * @param {string} [options.tableId] - destination deal sheet table, used to pick the domain's run-rate table
 * @returns {Promise<Map<string, object>>} PLACEMENT_ID string -> { CONTRACT_ID, INITIAL_START_DATE, NEW_HIRE_DATE, SKU_NUMBER, ...hierarchy }
 */
async function fetchExtensionRunrateBackfillByPlacementId(rows, options = {}) {
  const out = new Map();
  if (!rows || rows.length === 0) return out;

  const datasetId =
    typeof options.datasetId === "string" && options.datasetId.trim() !== ""
      ? options.datasetId.trim()
      : config.datasetId;
  const runrateTableId =
    typeof options.runrateTableId === "string" && options.runrateTableId.trim() !== ""
      ? options.runrateTableId.trim()
      : resolveRunrateTableIdForDealSheetTable(options.tableId);
  const runrateFqn = readableTableSql(config.projectId, datasetId, runrateTableId);
  const runrateHierarchyColumns = resolveExtensionRunrateHierarchyColumns(runrateTableId);

  // Pull each hierarchy name AND its *_EMP_NO straight from the run-rate table (both columns exist
  // there now); no directory-by-name emp-no lookup anymore. Columns this specific run-rate table
  // doesn't have (see RUNRATE_HIERARCHY_MISSING_COLUMNS_BY_TABLE) are left out of the SELECT — the
  // caller still gets an entry for them below, just with a null value, same as no match at all.
  // EXTENSION_RUNRATE_MANUAL_COLUMNS (sales/credentialing/payment/SECONDARY_RECRUITER) are selected
  // the same way — fill-if-empty on the JS merge side.
  const runrateHierarchyAndEmpNoColumns = runrateHierarchyColumns.flatMap((col) => [
    col,
    `${col}_EMP_NO`,
  ]);
  // Use the per-table manual list, NOT the raw one: the canada run-rate table has no
  // FIFTYTWO_TENURE_* / CLIENT_NAME_IN_CONREP columns, and naming them failed the whole run with
  // "Unrecognized name: FIFTYTWO_TENURE_RTO_LASTDATE". legacyDealManualColumns() also adds the
  // columns only canada has (averaging agreements, DT rates), which this SELECT should pick up too.
  const runrateSelectColumns = [
    ...runrateHierarchyAndEmpNoColumns,
    ...legacyDealManualColumns(runrateTableId),
  ];
  // Dedupe SECONDARY_RECRUITER* if it ever appears in both lists (it doesn't today for hierarchy).
  const runrateSelectColumnsUnique = [...new Set(runrateSelectColumns)];
  const runrateSelectHierarchy = runrateSelectColumnsUnique
    .map((col) => `      ${col} AS ${runrateAliasForColumn(col)}`)
    .join(",\n");
  const sameLocationSql = buildExtensionSameLocationSql(runrateTableId);
  // Location-scoped narrative columns are nulled out unless the matched run-rate row is the same
  // placement location (see RUNRATE_LOCATION_SCOPED_MANUAL_COLUMNS). Everything else is projected
  // straight through.
  const bestMatchHierarchySelect = runrateSelectColumnsUnique
    .map((col) => {
      const src = `b.${runrateAliasForColumn(col)}`;
      const alias = proposedAliasForColumn(col);
      return RUNRATE_LOCATION_SCOPED_MANUAL_COLUMNS.has(col)
        ? `        IF(b.same_location_by_id, ${src}, NULL) AS ${alias}`
        : `        ${src} AS ${alias}`;
    })
    .join(",\n");

  const chunkSize = 100;
  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize);
    const structLiterals = [];

    for (const row of chunk) {
      const pid = Number(row.PLACEMENT_ID);
      const cand = Number(row.CANDIDATE_ID);
      if (!Number.isFinite(pid) || !Number.isFinite(cand)) continue;

      const email = escapeSqlString(
        row.CANDIDATE_EMAIL == null ? "" : String(row.CANDIDATE_EMAIL).trim().toLowerCase()
      );
      const parentClient = escapeSqlString(
        row.PARENT_CLIENT_NAME == null ? "" : String(row.PARENT_CLIENT_NAME).trim()
      );
      const facility = escapeSqlString(
        row.FACILITY_NAME == null ? "" : String(row.FACILITY_NAME).trim()
      );
      // Nexus client ids for the id-first tiers below; "" falls back to the name comparison.
      const facilityId = escapeSqlString(normalizeClientIdKeyPart(row.CLIENT_ID));
      const parentClientId = escapeSqlString(
        normalizeClientIdKeyPart(row.NEXUS_PARENT_CLIENT_ID)
      );
      const vmsJobId = escapeSqlString(
        row.VMS_JOB_ID == null ? "" : String(row.VMS_JOB_ID).trim()
      );
      const startDateSql = (() => {
        const d = formatDateOnlyForSql(row.START_DATE);
        return d == null ? "CAST(NULL AS DATE)" : `DATE '${escapeSqlString(d)}'`;
      })();
      const tentativeDateSql = (() => {
        const d = formatDateOnlyForSql(row.TENTATIVE_END_DATE);
        // A tentative end before the row's own start is the previous assignment's stale end (see
        // buildLegacyContractLookupKey). Left in, it hits the EXACT_NEXUS_TENTATIVE tier against
        // the OLD contract's run-rate row, whose tentative end it is.
        const start = formatDateOnlyForSql(row.START_DATE);
        if (d == null || (start != null && d < start)) return "CAST(NULL AS DATE)";
        return `DATE '${escapeSqlString(d)}'`;
      })();

      structLiterals.push(
        `STRUCT(${Math.trunc(pid)} AS placement_id, ${Math.trunc(cand)} AS candidate_nexus_id, `
        + `'${email}' AS candidate_email, '${parentClient}' AS deal_parent_client, `
        + `'${facility}' AS deal_facility, ${startDateSql} AS extension_start_date, `
        + `${tentativeDateSql} AS extension_tentative_date, '${vmsJobId}' AS deal_vms_job_id, `
        + `'${facilityId}' AS deal_facility_id, '${parentClientId}' AS deal_parent_client_id)`
      );
    }

    if (structLiterals.length === 0) continue;

    const placementStatusPredicate = buildRunrateEligiblePlacementStatusSqlPredicate();

    // Ported from the analyst-authored matching query: same tiered match priority and the same
    // client_first_assignment/sku_first_assignment fallback chain for INITIAL_START_DATE and
    // NEW_HIRE_DATE.
    //
    // The original carried a fixed `runrate.START_DATE < 2026-05-01` cutoff, on the assumption that
    // run-rate was a frozen historical snapshot and everything after that boundary lived in the deal
    // sheet instead. That stopped being true — run-rate now holds rows starting well after it (live
    // example, Sep 2026: CHC22142 / Michelle Mercedes Brooks, run-rate START_DATE 2026-05-27) — so
    // the cutoff silently dropped those rows from this CTE, the extension matched nothing, and its
    // hierarchy stayed null forever (the __CARRIED_FORWARD_UPDATE guard in
    // rowNeedsExtensionInsertBackfill means first insert is the only chance). 23 rows had been hit
    // before it was found. The cutoff is gone: the tiered match (email + client id + facility + VMS
    // job id, each against the run-rate row's own date window) is what distinguishes one of a
    // candidate's contracts from the next — a blanket date filter never was.
    //
    // Only delta from the original one-off analysis query: `extensions` is this batch's
    // UNNEST(...) literal instead of a table scan (CONTRACT_ID IS NULL / DEAL_TYPE = EXTENSION
    // already enforced in JS).
    const sql = `
      WITH extensions AS (
        SELECT * FROM UNNEST([${structLiterals.join(", ")}])
      ),
      runrate AS (
        SELECT
          ID AS runrate_id,
          CANDIDATE_ID AS nexus_id,
          LOWER(TRIM(CANDIDATE_EMAIL)) AS email,
          TRIM(CAST(VMS_JOB_ID AS STRING)) AS vms_job_id,
          PARENT_CLIENT_NAME AS runrate_parent_client,
          FACILITY_NAME AS runrate_facility,
          CLIENT_ID AS runrate_client_id,
          NEXUS_PARENT_CLIENT_ID AS runrate_parent_client_id,
          START_DATE AS runrate_start_date,
          TENTATIVE_END_DATE AS runrate_tentative_date,
          INITIAL_START_DATE AS runrate_initial_start_date,
          SKU_NUMBER AS runrate_sku,
          CONTRACT_ID AS runrate_contract_id,
          NEW_HIRE_DATE AS runrate_new_hire_date,
          SUBMISSION_DATE AS runrate_submission_date,
${runrateSelectHierarchy}
        FROM ${runrateFqn}
        WHERE ${placementStatusPredicate}
      ),
      -- Keyed on the parent client id where the run-rate row has one, falling back to the lowered
      -- name otherwise, so this "candidate's first assignment at this client" fallback groups the
      -- same way the match tiers above do. The join below builds its probe key identically.
      client_first_assignment AS (
        SELECT
          CANDIDATE_ID,
          COALESCE(
            CAST(NEXUS_PARENT_CLIENT_ID AS STRING),
            LOWER(TRIM(PARENT_CLIENT_NAME))
          ) AS parent_client_key,
          START_DATE AS client_original_start_date,
          NEW_HIRE_DATE AS client_new_hire_date,
          ROW_NUMBER() OVER (
            PARTITION BY CANDIDATE_ID, COALESCE(
              CAST(NEXUS_PARENT_CLIENT_ID AS STRING),
              LOWER(TRIM(PARENT_CLIENT_NAME))
            )
            ORDER BY START_DATE ASC, PLACEMENT_ID ASC, ID
          ) AS rn
        FROM ${runrateFqn}
        WHERE CANDIDATE_ID IS NOT NULL
          AND (
            NEXUS_PARENT_CLIENT_ID IS NOT NULL
            OR TRIM(IFNULL(PARENT_CLIENT_NAME, '')) != ''
          )
          AND START_DATE IS NOT NULL
          AND ${placementStatusPredicate}
      ),
      sku_first_assignment AS (
        SELECT
          TRIM(SKU_NUMBER) AS sku_key,
          MIN(START_DATE) AS sku_original_start_date,
          ARRAY_AGG(NEW_HIRE_DATE IGNORE NULLS ORDER BY START_DATE ASC LIMIT 1)[SAFE_OFFSET(0)] AS sku_new_hire_date,
          ARRAY_AGG(SUBMISSION_DATE IGNORE NULLS ORDER BY START_DATE ASC LIMIT 1)[SAFE_OFFSET(0)] AS sku_submission_date
        FROM ${runrateFqn}
        WHERE SKU_NUMBER IS NOT NULL AND TRIM(SKU_NUMBER) != '' AND START_DATE IS NOT NULL
          AND ${placementStatusPredicate}
        GROUP BY sku_key
      ),
      joined AS (
        SELECT
          e.placement_id,
          r.*,
          CASE
            WHEN e.candidate_nexus_id = r.nexus_id
             AND e.extension_tentative_date = r.runrate_tentative_date
              THEN 'EXACT_NEXUS_TENTATIVE'
            -- Id-based client tiers come FIRST: CLIENT_ID / NEXUS_PARENT_CLIENT_ID are exact where
            -- the names are not (the same facility is spelled differently across the two tables).
            -- Each id tier is immediately followed by its name-based twin, so a row whose ids are
            -- missing on either side still resolves exactly as it did before.
            WHEN e.candidate_nexus_id = r.nexus_id
             AND NULLIF(e.deal_parent_client_id, '') IS NOT NULL
             AND r.runrate_parent_client_id IS NOT NULL
             AND CAST(r.runrate_parent_client_id AS STRING) = e.deal_parent_client_id
             AND NULLIF(e.deal_facility_id, '') IS NOT NULL
             AND r.runrate_client_id IS NOT NULL
             AND CAST(r.runrate_client_id AS STRING) = e.deal_facility_id
             AND (e.extension_start_date IS NULL OR r.runrate_start_date < e.extension_start_date)
              THEN 'NEXUS_PARENT_FACILITY_ID'
            WHEN e.candidate_nexus_id = r.nexus_id
             AND LOWER(IFNULL(e.deal_parent_client, '')) = LOWER(IFNULL(r.runrate_parent_client, ''))
             AND (
               LOWER(IFNULL(e.deal_facility, '')) = LOWER(IFNULL(r.runrate_facility, ''))
               OR STRPOS(LOWER(IFNULL(r.runrate_facility, '')), LOWER(IFNULL(e.deal_facility, ''))) > 0
               OR STRPOS(LOWER(IFNULL(e.deal_facility, '')), LOWER(IFNULL(r.runrate_facility, ''))) > 0
             )
             AND (e.extension_start_date IS NULL OR r.runrate_start_date < e.extension_start_date)
              THEN 'NEXUS_PARENT_FACILITY'
            WHEN e.candidate_nexus_id = r.nexus_id
             AND NULLIF(e.deal_parent_client_id, '') IS NOT NULL
             AND r.runrate_parent_client_id IS NOT NULL
             AND CAST(r.runrate_parent_client_id AS STRING) = e.deal_parent_client_id
             AND (e.extension_start_date IS NULL OR r.runrate_start_date < e.extension_start_date)
              THEN 'NEXUS_PARENT_CLIENT_ID'
            WHEN e.candidate_nexus_id = r.nexus_id
             AND LOWER(IFNULL(e.deal_parent_client, '')) = LOWER(IFNULL(r.runrate_parent_client, ''))
             AND (e.extension_start_date IS NULL OR r.runrate_start_date < e.extension_start_date)
              THEN 'NEXUS_PARENT_CLIENT'
            WHEN NULLIF(e.candidate_email, '') IS NOT NULL
             AND e.candidate_email = r.email
             AND NULLIF(e.deal_vms_job_id, '') IS NOT NULL
             AND e.deal_vms_job_id = NULLIF(r.vms_job_id, '')
              THEN 'EMAIL_VMS_JOB_ID'
            WHEN e.candidate_nexus_id = r.nexus_id
             AND (e.extension_start_date IS NULL OR r.runrate_start_date < e.extension_start_date)
              THEN 'NEXUS_LATEST_BEFORE_EXT'
            ELSE NULL
          END AS match_method
        FROM extensions e
        JOIN runrate r
          ON e.candidate_nexus_id = r.nexus_id
          OR (
            NULLIF(e.candidate_email, '') IS NOT NULL
            AND e.candidate_email = r.email
            AND NULLIF(e.deal_vms_job_id, '') IS NOT NULL
            AND e.deal_vms_job_id = NULLIF(r.vms_job_id, '')
          )
      ),
      ranked AS (
        SELECT
          j.*,
          CASE j.match_method
            WHEN 'EXACT_NEXUS_TENTATIVE' THEN 1
            WHEN 'NEXUS_PARENT_FACILITY_ID' THEN 2
            WHEN 'NEXUS_PARENT_FACILITY' THEN 3
            WHEN 'NEXUS_PARENT_CLIENT_ID' THEN 4
            WHEN 'NEXUS_PARENT_CLIENT' THEN 5
            WHEN 'EMAIL_VMS_JOB_ID' THEN 6
            WHEN 'NEXUS_LATEST_BEFORE_EXT' THEN 7
            ELSE 99
          END AS match_priority,
          ROW_NUMBER() OVER (
            PARTITION BY j.placement_id
            ORDER BY
              CASE j.match_method
                WHEN 'EXACT_NEXUS_TENTATIVE' THEN 1
                WHEN 'NEXUS_PARENT_FACILITY_ID' THEN 2
                WHEN 'NEXUS_PARENT_FACILITY' THEN 3
                WHEN 'NEXUS_PARENT_CLIENT_ID' THEN 4
                WHEN 'NEXUS_PARENT_CLIENT' THEN 5
                WHEN 'EMAIL_VMS_JOB_ID' THEN 6
                WHEN 'NEXUS_LATEST_BEFORE_EXT' THEN 7
                ELSE 99
              END,
              j.runrate_start_date DESC NULLS LAST,
              j.runrate_id
          ) AS rn
        FROM joined j
        WHERE j.match_method IS NOT NULL
      ),
      best_match AS (
        SELECT
          r.*,
          -- Is the matched run-rate row the SAME placement location as this extension?
${sameLocationSql}
          AS same_location_by_id
        FROM ranked r
        JOIN extensions e2 ON e2.placement_id = r.placement_id
        WHERE r.rn = 1
      )
      SELECT
        CAST(e.placement_id AS STRING) AS placement_id,
        -- Prefer the SKU-based origin over the parent-client-based one. SKU_NUMBER (from the MATCHED
        -- parent b) identifies the specific contract chain, whereas the parent-client-only key is too
        -- broad: a candidate can have SEPARATE engagements at the same client years apart (e.g. an
        -- old 2022 assignment + a new 2026 one), and client-first wrongly reaches back to the oldest,
        -- putting a stale 2022 INITIAL_START_DATE / NEW_HIRE_DATE on a 2026 extension.
        --
        -- The matched row's own INITIAL_START_DATE comes first, though. The run-rate keeps only a
        -- contract's LATEST segment, so the SKU's earliest START_DATE is that segment's start, not
        -- the contract's: Angela Addy (CANDIDATE_ID 8718000, PLACEMENT_ID 1468972, Sep 2026) got
        -- 2026-08-30 on CHC10980 / H8251, a contract that began 2023-05-08 — which the run-rate row
        -- itself carried. Taken only when it is not after the row's own START_DATE (a contract
        -- cannot start after one of its segments); otherwise the SKU / client fallback stands.
        COALESCE(
          IF(b.runrate_initial_start_date <= b.runrate_start_date, b.runrate_initial_start_date, NULL),
          s.sku_original_start_date,
          c.client_original_start_date
        ) AS proposed_original_start_date,
        COALESCE(s.sku_new_hire_date, c.client_new_hire_date, b.runrate_new_hire_date) AS proposed_new_hire_date,
        -- The contract's earliest segment (SKU) first, then the matched row. No client_first_assignment
        -- step, unlike NEW_HIRE_DATE: that is the candidate's first stint at the client, which can be
        -- a different contract, and a submission date belongs to exactly one contract's DEAL.
        COALESCE(s.sku_submission_date, b.runrate_submission_date) AS proposed_submission_date,
        b.runrate_sku AS proposed_sku_number,
        -- Same source and same matched row as the SKU above: both identify the original contract
        -- chain, so they are inherited together. Sparsely populated in run-rate, so this is often
        -- null — which simply means there is no id to inherit yet.
        b.runrate_contract_id AS proposed_contract_id,
${bestMatchHierarchySelect}
      FROM extensions e
      JOIN best_match b ON e.placement_id = b.placement_id
      LEFT JOIN client_first_assignment c
        ON e.candidate_nexus_id = c.CANDIDATE_ID
       AND COALESCE(
             NULLIF(e.deal_parent_client_id, ''),
             LOWER(TRIM(IFNULL(e.deal_parent_client, '')))
           ) = c.parent_client_key
       AND c.rn = 1
      LEFT JOIN sku_first_assignment s
        ON NULLIF(TRIM(b.runrate_sku), '') = s.sku_key
    `;

    const bqRows = await queryObjects(sql, structLiterals.length);
    for (const bqRow of bqRows) {
      const pid = bqRow?.placement_id;
      if (pid == null || String(pid).trim() === "") continue;
      const key = String(pid).trim();
      const entry = {
        INITIAL_START_DATE: normalizeExtensionRunrateBackfillValue(bqRow?.proposed_original_start_date),
        NEW_HIRE_DATE: normalizeExtensionRunrateBackfillValue(bqRow?.proposed_new_hire_date),
        SUBMISSION_DATE: normalizeExtensionRunrateBackfillValue(bqRow?.proposed_submission_date),
        SKU_NUMBER: normalizeExtensionRunrateBackfillValue(bqRow?.proposed_sku_number),
        CONTRACT_ID: normalizeContractIdOrNull(
          normalizeExtensionRunrateBackfillValue(bqRow?.proposed_contract_id)
        ),
      };
      // Both loops must read exactly what the SELECT above projected for THIS run-rate table —
      // a column the query never selected is always undefined on the result row.
      for (const col of runrateHierarchyColumns) {
        entry[col] = normalizeExtensionRunrateBackfillValue(bqRow?.[proposedAliasForColumn(col)]);
        entry[`${col}_EMP_NO`] = normalizeExtensionRunrateBackfillValue(
          bqRow?.[proposedAliasForColumn(`${col}_EMP_NO`)]
        );
      }
      for (const col of legacyDealManualColumns(runrateTableId)) {
        entry[col] = normalizeExtensionRunrateBackfillValue(bqRow?.[proposedAliasForColumn(col)]);
      }
      out.set(key, entry);
    }
  }

  return out;
}

/**
 * Resolve CONTRACT_ID for EXTENSION rows that matched in the run-rate table but still have no
 * CONTRACT_ID. The run-rate table's own CONTRACT_ID column is always null, so it can't be copied
 * (see fetchExtensionRunrateBackfillByPlacementId).
 *
 * REUSE ONLY — a CONTRACT_ID is minted exclusively for DEAL_TYPE='DEAL' rows (Aug 2026). This looks
 * for an id already on ANY prior row (DEAL or EXTENSION) for the same candidate+client identity in
 * the destination table (fetchContractIdsForExtensions with includeExtensionSource: true), which
 * keeps repeat extensions of the same run-rate-only placement on one CONTRACT_ID. When nothing
 * matches, the row is left with CONTRACT_ID = null rather than getting a fresh id: an EXTENSION with
 * no originating DEAL has no contract of its own to identify, and minting one here used to create
 * standalone ids that no DEAL row ever shared. Such a row picks up its id later — as soon as the
 * parent DEAL lands in the table and applyExtensionInheritForInsertRows can inherit from it.
 *
 * This mirrors how SKU_NUMBER works: inherited down a contract chain, never generated for an
 * EXTENSION.
 * @param {object[]} rows - eligible rows that had a run-rate match
 * @param {object} [options]
 * @param {string} [options.tableId] - destination deal sheet table
 * @param {object} [deps]
 * @param {typeof fetchContractIdsForExtensions} [deps.fetchContractIdsForExtensionsFn]
 * @returns {Promise<Map<string, string>>} PLACEMENT_ID string -> CONTRACT_ID
 */
async function resolveContractIdsForRunrateMatchedExtensions(rows, options = {}, deps = {}) {
  const out = new Map();
  if (!rows || rows.length === 0) return out;

  const fetchContractIdsForExtensionsFn = deps.fetchContractIdsForExtensionsFn ?? fetchContractIdsForExtensions;

  const tableId =
    typeof options.tableId === "string" && options.tableId.trim() !== ""
      ? options.tableId.trim()
      : "";

  const lookupInput = [];
  for (const row of rows) {
    const pid = Number(row.PLACEMENT_ID);
    const cand = Number(row.CANDIDATE_ID);
    const client = Number(row.CLIENT_ID);
    if (!Number.isFinite(pid) || !Number.isFinite(cand) || !Number.isFinite(client)) continue;
    lookupInput.push({
      placementId: pid,
      candidateNexusId: cand,
      candidateEmail: row.CANDIDATE_EMAIL,
      phoneNumber: row.CELL_PHONE,
      clientId: client,
      startDate: row.START_DATE,
    });
  }

  let reusedCount = 0;
  if (lookupInput.length > 0) {
    const reused = await fetchContractIdsForExtensionsFn(lookupInput, {
      datasetId: options.datasetId,
      tableId: tableId || undefined,
      includeExtensionSource: true,
    });
    for (const [pid, cid] of reused) {
      const normalized = normalizeContractIdOrNull(cid);
      if (normalized != null) {
        out.set(String(pid), normalized);
        reusedCount++;
      }
    }
  }

  const unresolvedCount = rows.length - out.size;
  logDetail(
    `[enriched sync] [BigQuery insertAll] EXTENSION runrate CONTRACT_ID resolution (reuse-only): reused=${reusedCount} unresolved=${unresolvedCount}`
  );

  return out;
}

/**
 * Insert-time backfill for brand-new EXTENSION rows:
 *   1. Earliest parent DEAL row in the destination deal sheet (dates, hierarchy, *_EMP_NO)
 *   2. Same-table prior EXTENSION chain for the same candidate+client identity (when no DEAL
 *      row exists) — CONTRACT_ID/INITIAL_START_DATE/NEW_HIRE_DATE/SKU_NUMBER from the earliest
 *      prior extension, hierarchy name+EMP_NO pairs copied as-is from the latest prior extension
 *   3. Run-rate table fallback for any still-empty fields (only reached when neither a DEAL nor
 *      a prior EXTENSION exists for this candidate+client identity) — CONTRACT_ID comes from the
 *      matched run-rate row alongside SKU_NUMBER, both describing the same original contract chain
 *   4. Last resort for a row still lacking an id: reuse one from any prior row of the same
 *      candidate+client identity already in the destination table
 * Fills only empty fields — never overwrites existing values. No step here mints a CONTRACT_ID;
 * allocation is for DEAL_TYPE='DEAL' rows only (contractIdResolver.js).
 * @param {object[]} rows
 * @param {object} [options]
 * @param {object} [deps]
 * @param {typeof fetchExtensionParentDealInheritByPlacementId} [deps.parentFetchFn]
 * @param {typeof fetchExtensionPriorExtensionInheritByPlacementId} [deps.priorExtensionFetchFn]
 * @param {typeof fetchExtensionRunrateBackfillByPlacementId} [deps.runrateFetchFn]
 * @param {typeof fetchExtensionRunrateBackfillByPlacementId} [deps.fetchFn]
 * @param {typeof resolveContractIdsForRunrateMatchedExtensions} [deps.resolveContractIdsFn]
 */
/**
 * The run-rate backfill entry, or null when it describes a DIFFERENT contract than the one the row
 * already resolved to.
 *
 * The backfill matches on candidate + client and the latest run-rate row starting before the
 * extension, so it can land on the candidate's previous contract while the window match has already
 * put the row on the right one. Fill-if-empty would then pour the old contract's INITIAL_START_DATE,
 * NEW_HIRE_DATE, hierarchy and ops columns into the gaps. Live case (PLACEMENT_ID 1454462, Sep
 * 2026): the window match gives CHC22056 / H15300, the backfill still matches CHC18029 / H12951.
 * Compared on CONTRACT_ID when both carry one, else on SKU_NUMBER; a row with neither takes the
 * entry as before.
 */
function runrateEntryForResolvedContract(row, entry) {
  if (!entry) return entry;
  const norm = (v) => (v == null ? "" : String(v).trim().toUpperCase());
  const rowId = norm(normalizeContractIdOrNull(row?.CONTRACT_ID));
  const entryId = norm(entry.CONTRACT_ID);
  if (rowId && entryId) return rowId === entryId ? entry : null;
  const rowSku = norm(row?.SKU_NUMBER);
  const entrySku = norm(entry.SKU_NUMBER);
  if (rowSku && entrySku) return rowSku === entrySku ? entry : null;
  return entry;
}

async function applyExtensionInheritForInsertRows(rows, options = {}, deps = {}) {
  if (!rows || rows.length === 0) return rows;

  const eligible = rows.filter(rowNeedsExtensionInsertBackfill);
  if (eligible.length === 0) return rows;

  const parentFetchFn = deps.parentFetchFn ?? fetchExtensionParentDealInheritByPlacementId;
  const priorExtensionFetchFn =
    deps.priorExtensionFetchFn ?? fetchExtensionPriorExtensionInheritByPlacementId;
  const runrateFetchFn = deps.runrateFetchFn ?? deps.fetchFn ?? fetchExtensionRunrateBackfillByPlacementId;
  const resolveContractIdsFn = deps.resolveContractIdsFn ?? resolveContractIdsForRunrateMatchedExtensions;

  const parentByPlacementId = await parentFetchFn(eligible, options);
  const priorExtensionByPlacementId = await priorExtensionFetchFn(eligible, options);
  const runrateByPlacementId = await runrateFetchFn(eligible, options);

  const matchedRunrateRows = eligible.filter((row) =>
    runrateByPlacementId.has(String(row.PLACEMENT_ID).trim())
  );
  const contractIdByPlacementId =
    matchedRunrateRows.length > 0
      ? await resolveContractIdsFn(matchedRunrateRows, options, deps)
      : new Map();

  // Hierarchy the parent DEAL owns outright: overwrite it on the extension rather than filling only
  // when empty, so a stale name carried over from the candidate's previous contract cannot survive.
  // Restricted to fields the parent-DEAL query actually selects; everything else stays fill-if-empty.
  // Must match the list fetchExtensionParentDealInheritByPlacementId actually selected for this
  // table — Canada drops three of them, and a column the query never projected is always undefined.
  const parentInheritColumns = resolveExtensionParentDealInheritColumns(options?.tableId);
  const parentMissingColumns = resolveDealSheetMissingColumns(options?.tableId);
  const parentHierarchyOverwriteFields = DEAL_RECRUITER_HIERARCHY_FIELDS.filter((col) =>
    parentInheritColumns.includes(col)
  );
  const parentFields = ["INITIAL_START_DATE", ...parentInheritColumns].filter(
    (col) => !parentHierarchyOverwriteFields.includes(col)
  );
  const priorManualExtraColumns = EXTENSION_RUNRATE_MANUAL_COLUMNS.filter(
    (col) => !DEAL_RECRUITER_HIERARCHY_FIELDS.includes(col)
  );
  // Must match what fetchExtensionPriorExtensionInheritByPlacementId actually selected for this
  // table — a column the query never projected is always undefined on the result row.
  const priorExtensionFields = [
    "CONTRACT_ID",
    "INITIAL_START_DATE",
    "NEW_HIRE_DATE",
    "SUBMISSION_DATE",
    "SKU_NUMBER",
    ...DEAL_RECRUITER_HIERARCHY_FIELDS,
    ...priorManualExtraColumns,
  ].filter((col) => !parentMissingColumns.has(col));
  const runrateFields = [
    // CONTRACT_ID rides along with SKU_NUMBER: same matched run-rate row, same contract chain.
    // Fill-if-empty like every other field here, so a parent DEAL's id already on the row wins.
    "CONTRACT_ID",
    "INITIAL_START_DATE",
    "NEW_HIRE_DATE",
    "SUBMISSION_DATE",
    "SKU_NUMBER",
    ...EXTENSION_RUNRATE_HIERARCHY_COLUMNS,
    ...EXTENSION_RUNRATE_HIERARCHY_COLUMNS.map((col) => `${col}_EMP_NO`),
    ...EXTENSION_RUNRATE_MANUAL_COLUMNS,
  ];

  // Canada / Locums take the managed recruiter hierarchy from the current directory instead
  // (usesLiveRecruiterHierarchy), so none of the three sources may supply or overwrite it there.
  const liveManaged = new Set([
    ...LIVE_MANAGED_HIERARCHY_FIELDS,
    ...EXTENSION_RUNRATE_HIERARCHY_COLUMNS.filter((col) => MANAGED_HIERARCHY_DESIGNATIONS.includes(col))
      .flatMap((col) => [col, `${col}_EMP_NO`]),
  ]);
  const withoutLiveManaged = (cols) => cols.filter((col) => !liveManaged.has(col));
  const liveParentFields = withoutLiveManaged(parentFields);
  const livePriorExtensionFields = withoutLiveManaged(priorExtensionFields);
  const liveRunrateFields = withoutLiveManaged(runrateFields);

  const eligibleSet = new Set(eligible.map((row) => String(row.PLACEMENT_ID).trim()));
  let parentBackfilledCount = 0;
  let priorExtensionBackfilledCount = 0;
  let runrateBackfilledCount = 0;
  let skuClearedCount = 0;
  let selfReferenceVacatedCount = 0;
  let duplicatePersonVacatedCount = 0;

  // Live directory designation per emp-no — overrides seniority when the two disagree.
  const authoritativeColumnByEmpNo = await fetchAuthoritativeHierarchyColumnByEmpNo(
    rows,
    options,
    deps
  );

  const out = rows.map((row) => {
    const key = String(row.PLACEMENT_ID).trim();
    if (!eligibleSet.has(key)) return row;

    let current = row;
    let rowChanged = false;
    const live = usesLiveRecruiterHierarchy(row);

    const parentMerged = mergeExtensionBackfillFields(
      current,
      parentByPlacementId.get(key),
      live ? liveParentFields : parentFields,
      live ? withoutLiveManaged(parentHierarchyOverwriteFields) : parentHierarchyOverwriteFields
    );
    if (parentMerged.changed) {
      current = parentMerged.row;
      rowChanged = true;
      parentBackfilledCount++;
    }

    const priorExtensionMerged = mergeExtensionBackfillFields(
      current,
      priorExtensionByPlacementId.get(key),
      live ? livePriorExtensionFields : priorExtensionFields
    );
    if (priorExtensionMerged.changed) {
      current = priorExtensionMerged.row;
      rowChanged = true;
      priorExtensionBackfilledCount++;
    }

    const runrateMerged = mergeExtensionBackfillFields(
      current,
      runrateEntryForResolvedContract(current, runrateByPlacementId.get(key)),
      live ? liveRunrateFields : runrateFields
    );
    if (runrateMerged.changed) {
      current = runrateMerged.row;
      rowChanged = true;
      runrateBackfilledCount++;
    }

    if (isEmptyDateFieldValue(current.CONTRACT_ID)) {
      const contractId = contractIdByPlacementId.get(key);
      if (contractId != null && String(contractId).trim() !== "") {
        current = { ...current, CONTRACT_ID: contractId };
        rowChanged = true;
      }
    }

    // A DID NOT START / DID NOT ACCEPT extension never became a working assignment, so it must not
    // carry a SKU_NUMBER — undo whatever the three inherit sources above filled in. Applied after the
    // merges rather than inside each one because all three (parent DEAL, prior EXTENSION, run-rate)
    // can supply it. CONTRACT_ID is deliberately left alone: that identifies the contract chain the
    // row belongs to, which is still true for a placement that fell through.
    if (!skuAllowedForPlacementStatus(current.PLACEMENT_STATUS) && !isEmptyDateFieldValue(current.SKU_NUMBER)) {
      const inheritedSku = isEmptyDateFieldValue(row.SKU_NUMBER);
      if (inheritedSku) {
        current = { ...current, SKU_NUMBER: null };
        rowChanged = true;
        skuClearedCount++;
      }
    }

    // One person cannot hold two roles on one placement. Applied after all three inherit tiers for
    // the same reason the SKU clearing above is: any of them can introduce the collision.
    //
    // How it happens: the recruiter gets promoted into the slot that used to be their own manager's.
    // The parent DEAL rows still record the pre-promotion truth, and hierarchy is OVERWRITTEN from
    // the parent (not fill-if-empty), so the extension inherits the recruiter's own name into a
    // manager column — live example (CANDIDATE_ID 30947933, Aug 2026): Srijana Chhetri was ATL over
    // recruiter Yuvraj Gupta on placements 1445680 / 1452652, then took over as recruiter on
    // extension 1465994 and inherited ATL='Srijana Chhetri' from those parents, becoming her own ATL.
    // Run-rate and the prior extension both carried the correct 'NA' but are fill-if-empty, so
    // neither could correct it.
    const vacated = vacateSelfReferencedHierarchyRoles(current);
    if (vacated.changed) {
      current = vacated.row;
      rowChanged = true;
      selfReferenceVacatedCount += vacated.vacatedColumns.length;
    }

    // Same reason, one step further: the collision above is the recruiter appearing as their own
    // manager, this one is any ONE person appearing in TWO manager columns because the inherit tiers
    // disagree about their designation (promoted since the older source was written).
    const deduped = vacateDuplicatePersonHierarchyRoles(current, authoritativeColumnByEmpNo);
    if (deduped.changed) {
      current = deduped.row;
      rowChanged = true;
      duplicatePersonVacatedCount += deduped.vacatedColumns.length;
    }

    return rowChanged ? current : row;
  });

  if (parentByPlacementId.size > 0) {
    logDetail(
      `[enriched sync] [BigQuery insertAll] EXTENSION parent-deal inherit: eligible=${eligible.length} matched=${parentByPlacementId.size} backfilled=${parentBackfilledCount}`
    );
  }
  if (priorExtensionByPlacementId.size > 0) {
    logDetail(
      `[enriched sync] [BigQuery insertAll] EXTENSION prior-extension inherit: eligible=${eligible.length} matched=${priorExtensionByPlacementId.size} backfilled=${priorExtensionBackfilledCount}`
    );
  }
  if (runrateByPlacementId.size > 0) {
    logDetail(
      `[enriched sync] [BigQuery insertAll] EXTENSION runrate backfill: eligible=${eligible.length} matched=${runrateByPlacementId.size} backfilled=${runrateBackfilledCount}`
    );
  }
  if (skuClearedCount > 0) {
    logDetail(
      `[enriched sync] [BigQuery insertAll] EXTENSION SKU_NUMBER cleared on DID NOT START / DID NOT ACCEPT: ${skuClearedCount}`
    );
  }
  if (selfReferenceVacatedCount > 0) {
    logDetail(
      `[enriched sync] [BigQuery insertAll] EXTENSION hierarchy roles vacated to NA (held by the row's own recruiter): ${selfReferenceVacatedCount}`
    );
  }
  if (duplicatePersonVacatedCount > 0) {
    logDetail(
      `[enriched sync] [BigQuery insertAll] EXTENSION hierarchy roles vacated to NA (same person in a more senior column): ${duplicatePersonVacatedCount}`
    );
  }

  return out;
}

/** @deprecated Use applyExtensionInheritForInsertRows */
async function applyExtensionRunrateBackfillForInsertRows(rows, options = {}, deps = {}) {
  return applyExtensionInheritForInsertRows(rows, options, deps);
}

/** All name + emp-no fields filled by the DEAL recruiter-hierarchy backfill. */
const DEAL_RECRUITER_HIERARCHY_FIELDS = DEAL_RECRUITER_HIERARCHY_TARGETS.flatMap(
  ({ column, empNoColumn }) => [column, empNoColumn]
);

/**
 * Cynet Health Canada and Cynet Locums have NO inorganic hierarchy.
 *
 * Health freezes a placement's recruiter hierarchy at hire (NEW_HIRE_DATE snapshot for a DEAL,
 * run-rate / parent DEAL for an EXTENSION) and records anyone who joins the chain later in
 * inorganic_hierarchy_logs. Canada and Locums do not work that way: a person is effective the moment
 * they are in the recruiter's chain. So for their rows (business rule, Sep 2026):
 *   - DEAL and EXTENSION inserts take the recruiter's CURRENT chain from the directory;
 *   - an EXTENSION does not inherit the managed hierarchy from its parent DEAL / prior extension /
 *     run-rate row (that would bring back a stale chain);
 *   - while the placement is not ENDED, a chain change is written straight onto the deal sheet by
 *     applyLiveRecruiterHierarchyToDealSheet, as a new appended version;
 *   - no inorganic_hierarchy_logs row is ever written (see syncInorganicHierarchyLogsFromBigQuery).
 * Keyed on the ROW (Canada by CLIENT_STATE province, Locums by recruiter email / OFFERING).
 * @param {Record<string, *>|null|undefined} row
 * @returns {boolean}
 */
function usesLiveRecruiterHierarchy(row) {
  return isCanadaDealSheetRow(row) || isLocumsDealSheetRow(row);
}

/**
 * The auto-managed recruiter-hierarchy name + emp-no fields — the ones a live chain owns.
 * SECONDARY_RECRUITER / SECONDARY_AM stay out: they are manual fields (MANAGED_HIERARCHY_DESIGNATIONS).
 */
const LIVE_MANAGED_HIERARCHY_FIELDS = Object.freeze(
  DEAL_RECRUITER_HIERARCHY_TARGETS.filter((t) => MANAGED_HIERARCHY_DESIGNATIONS.includes(t.column))
    .flatMap(({ column, empNoColumn }) => [column, empNoColumn])
);

/** The placeholder the business uses for a hierarchy role nobody holds. */
const HIERARCHY_ROLE_VACANT = "NA";

/**
 * Recruiter name as a comparison key. The deal sheet stores ASSIGNMENT_RECRUITER with a cluster-code
 * suffix ("Srijana Chhetri (R1N)") while the manager columns hold the bare name ("Srijana Chhetri"),
 * so the suffix has to come off before the two can be compared.
 */
function normalizeHierarchyPersonName(value) {
  if (value == null) return "";
  return String(value)
    .replace(/\s*\([^)]*\)\s*$/, "")
    .trim()
    .toLowerCase();
}

/** Emp-no as a comparison key; "" when absent. */
function normalizeHierarchyEmpNo(value) {
  if (value == null) return "";
  return String(value).trim().toUpperCase();
}

/**
 * Set to NA any hierarchy role held by the row's own ASSIGNMENT_RECRUITER.
 *
 * A placement's recruiter cannot also be their own manager: one person, one role per placement. When
 * a recruiter is promoted into the slot their manager used to hold, inherited hierarchy can put their
 * name in both places (see the caller for the live case). The role is vacated to NA — the same
 * placeholder the business uses elsewhere — rather than nulled, so it reads as "nobody holds this"
 * instead of "not yet resolved", and the emp-no companion is cleared with it.
 *
 * Matching prefers RECRUITER_EMP_NO over the name: emp numbers are exact, whereas the name columns
 * differ in formatting (see normalizeHierarchyPersonName). ASSIGNMENT_RECRUITER itself is never
 * touched — the Nexus assignment is the authority on who the recruiter is.
 *
 * @returns {{row: object, changed: boolean, vacatedColumns: string[]}}
 */
function vacateSelfReferencedHierarchyRoles(row) {
  const vacatedColumns = [];
  if (!row || typeof row !== "object") return { row, changed: false, vacatedColumns };

  const recruiterEmpNo = normalizeHierarchyEmpNo(row.RECRUITER_EMP_NO);
  const recruiterName = normalizeHierarchyPersonName(row.ASSIGNMENT_RECRUITER);
  if (recruiterEmpNo === "" && recruiterName === "") {
    return { row, changed: false, vacatedColumns };
  }

  let next = row;
  for (const { column, empNoColumn } of DEAL_RECRUITER_HIERARCHY_TARGETS) {
    const heldName = normalizeHierarchyPersonName(next[column]);
    if (heldName === "" || heldName === HIERARCHY_ROLE_VACANT.toLowerCase()) continue;

    const heldEmpNo = normalizeHierarchyEmpNo(next[empNoColumn]);
    // Emp-no is the reliable signal; fall back to the name only when one side has no emp-no, so two
    // different people who share a name are not merged on the strength of the name alone.
    const isSelf =
      recruiterEmpNo !== "" && heldEmpNo !== ""
        ? heldEmpNo === recruiterEmpNo
        : recruiterName !== "" && heldName === recruiterName;
    if (!isSelf) continue;

    if (next === row) next = { ...row };
    next[column] = HIERARCHY_ROLE_VACANT;
    next[empNoColumn] = null;
    vacatedColumns.push(column);
  }

  return { row: next, changed: vacatedColumns.length > 0, vacatedColumns };
}

/**
 * Hierarchy columns ordered least -> most senior, for deciding which of two seats held by one
 * person is the real one. NOT the same order as DEAL_RECRUITER_HIERARCHY_TARGETS, which groups
 * related columns rather than ranking them (it lists ASSOCIATE_DELIVERY_DIRECTOR after
 * DELIVERY_DIRECTOR, and SECONDARY_RECRUITER after ATL).
 */
const HIERARCHY_COLUMN_SENIORITY_ORDER = Object.freeze([
  "SECONDARY_RECRUITER",
  "ATL",
  "TEAM_LEAD",
  "RM",
  "ASSOCIATE_AM",
  "SECONDARY_AM",
  "ACCOUNT_MANAGER",
  "ASSOCIATE_DELIVERY_DIRECTOR",
  "DELIVERY_DIRECTOR",
  "AVP",
  "VP",
]);
const HIERARCHY_COLUMN_SENIORITY_RANK = new Map(
  HIERARCHY_COLUMN_SENIORITY_ORDER.map((col, index) => [col, index])
);

/** Seniority rank of a hierarchy column; -1 for anything unranked (never wins a tie). */
function hierarchySeniorityRank(column) {
  const rank = HIERARCHY_COLUMN_SENIORITY_RANK.get(column);
  return rank == null ? -1 : rank;
}

/**
 * Set to NA every DUPLICATE hierarchy field held by the same person (matched on emp-no), keeping
 * only their most senior seat.
 *
 * One person, one designation per placement. The insert-time inherit tiers can each supply a
 * hierarchy field independently, and they disagree whenever somebody was promoted between when the
 * older source was written and now: the run-rate row still records the pre-promotion designation
 * while the live directory already has the new one, so the same emp-no lands in BOTH columns.
 *
 * Live example (placement 1466750, Aug 2026): Mohit Arora was promoted from Associate Delivery
 * Director to Delivery Director. Run-rate supplied ASSOCIATE_DELIVERY_DIRECTOR='Mohit Arora' and
 * the directory supplied DELIVERY_DIRECTOR='Mohit Arora', so the row went in holding one person in
 * two designations. The scheduled MOVE reconciliation (computeRecruiterHierarchyRoleChanges) later
 * vacated the stale one, but only hours after the row was already visible — this applies the same
 * rule at insert time so the row is never stored wrong in the first place.
 *
 * Seniority (HIERARCHY_COLUMN_SENIORITY_RANK) decides which seat is kept, matching what the MOVE
 * reconciliation converges on: the promotion is the newer truth, so the higher role wins and the
 * stale lower one is vacated.
 *
 * Emp-no only, deliberately: two different people can share a name, and vacating a real manager's
 * seat is worse than leaving a duplicate for the scheduled scan to clean up. Rows whose emp-no is
 * missing on one side are left alone.
 *
 * `titleColumnByEmpNo` (optional) overrides seniority with the LIVE directory title: when the
 * directory says this emp-no's designation IS a specific column, that column is the keeper and every
 * other seat is vacated, regardless of rank. Seniority is only a tie-break for the promotion case it
 * was written for (run-rate holds the pre-promotion role, directory the new one, higher wins). It is
 * the WRONG rule when the stale source happens to name the more senior column: e.g. run-rate said
 * VP='Maneet Gupta' while the directory says AVP - Delivery, and rank alone kept the stale VP seat
 * and vacated the correct AVP one. The directory is the live source of truth, so when it has an
 * opinion it wins outright.
 */
/**
 * emp-no -> the hierarchy column the LIVE directory title says that person occupies, for the
 * emp-nos present in `rows`' hierarchy columns. Only unambiguous people are included: an emp-no
 * whose titles resolve to more than one column is omitted so the caller falls back to seniority.
 *
 * Feeds vacateDuplicatePersonHierarchyRoles so a stale run-rate/parent value can never keep a seat
 * the directory disagrees with (the VP-vs-AVP case).
 */
async function fetchAuthoritativeHierarchyColumnByEmpNo(rows, options = {}, deps = {}) {
  const out = new Map();
  if (!rows || rows.length === 0) return out;

  const empNos = new Set();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    for (const target of DEAL_RECRUITER_HIERARCHY_TARGETS) {
      const emp = normalizeHierarchyEmpNo(row[target.empNoColumn]);
      if (emp !== "" && emp !== HIERARCHY_ROLE_VACANT) empNos.add(emp);
    }
  }
  if (empNos.size === 0) return out;

  const queryFn = deps.queryObjectsFn ?? queryObjects;
  const hierarchyFqn = `\`${config.projectId}.${config.directoryEmployeeHierarchy.datasetId}.${config.directoryEmployeeHierarchy.tableId}\``;
  const list = [...empNos];

  for (let i = 0; i < list.length; i += 500) {
    const chunk = list.slice(i, i + 500);
    const inList = chunk.map((v) => `'${escapeSqlString(v)}'`).join(", ");
    const sql = `
      SELECT DISTINCT CAST(manager_employee_id AS STRING) AS emp_no, manager_title
      FROM ${hierarchyFqn}
      WHERE CAST(manager_employee_id AS STRING) IN (${inList})
        AND manager_title IS NOT NULL AND TRIM(manager_title) != ''
    `;
    let queried;
    try {
      queried = await queryFn(sql, chunk.length);
    } catch (err) {
      logDetail(
        `[enriched sync] authoritative hierarchy title lookup failed (non-fatal): ${String(err?.message || err).slice(0, 200)}`
      );
      return out;
    }
    // emp-no -> set of columns its titles resolve to; ambiguous (>1) is dropped below.
    const columnsByEmp = new Map();
    for (const r of queried || []) {
      const emp = r?.emp_no == null ? "" : String(r.emp_no).trim();
      if (emp === "") continue;
      const column = resolveHierarchyColumnForTitle(r?.manager_title);
      if (column == null) continue;
      if (!columnsByEmp.has(emp)) columnsByEmp.set(emp, new Set());
      columnsByEmp.get(emp).add(column);
    }
    for (const [emp, columns] of columnsByEmp) {
      if (columns.size === 1) out.set(emp, [...columns][0]);
    }
  }

  return out;
}

function vacateDuplicatePersonHierarchyRoles(row, titleColumnByEmpNo = null) {
  const vacatedColumns = [];
  if (!row || typeof row !== "object") return { row, changed: false, vacatedColumns };

  // emp-no -> the most senior target this person currently occupies.
  const mostSeniorByEmpNo = new Map();
  for (const target of DEAL_RECRUITER_HIERARCHY_TARGETS) {
    const heldName = normalizeHierarchyPersonName(row[target.column]);
    if (heldName === "" || heldName === HIERARCHY_ROLE_VACANT.toLowerCase()) continue;
    const empNo = normalizeHierarchyEmpNo(row[target.empNoColumn]);
    if (empNo === "" || empNo === HIERARCHY_ROLE_VACANT) continue;
    // Live directory title wins outright over seniority when it names one of this row's columns.
    const authoritative = titleColumnByEmpNo?.get?.(empNo) ?? null;
    if (authoritative != null) {
      mostSeniorByEmpNo.set(empNo, authoritative);
      continue;
    }
    const incumbent = mostSeniorByEmpNo.get(empNo);
    if (
      incumbent == null ||
      hierarchySeniorityRank(target.column) > hierarchySeniorityRank(incumbent)
    ) {
      mostSeniorByEmpNo.set(empNo, target.column);
    }
  }

  let next = row;
  for (const target of DEAL_RECRUITER_HIERARCHY_TARGETS) {
    const empNo = normalizeHierarchyEmpNo(row[target.empNoColumn]);
    if (empNo === "" || empNo === HIERARCHY_ROLE_VACANT) continue;
    const keeper = mostSeniorByEmpNo.get(empNo);
    if (keeper == null || keeper === target.column) continue;

    if (next === row) next = { ...row };
    next[target.column] = HIERARCHY_ROLE_VACANT;
    next[target.empNoColumn] = null;
    vacatedColumns.push(target.column);
  }

  return { row: next, changed: vacatedColumns.length > 0, vacatedColumns };
}

/**
 * True for brand-new DEAL rows eligible for insert-time recruiter-hierarchy backfill from the
 * employee directory. Mirrors rowNeedsExtensionInsertBackfill's shape for the DEAL side.
 */
function rowNeedsDealRecruiterHierarchyBackfill(row, options = {}) {
  if (!row || typeof row !== "object") return false;
  // Update-appends carry hierarchy forward verbatim (frozen at first insert); never re-derive,
  // or a MOVE-vacated field would be re-filled from the hire-date snapshot.
  if (row.__CARRIED_FORWARD_UPDATE === true) return false;
  const dealType = normalizeDealTypeKey(row.DEAL_TYPE);
  // Canada / Locums EXTENSION rows take the current directory chain too (usesLiveRecruiterHierarchy),
  // as do the rows the live-hierarchy scan resolves (options.currentChain).
  const liveExtension =
    dealType === "EXTENSION" && (options?.currentChain === true || usesLiveRecruiterHierarchy(row));
  if (dealType !== "DEAL" && !liveExtension) return false;
  if (row.ASSIGNMENT_RECRUITER_EMAIL == null || String(row.ASSIGNMENT_RECRUITER_EMAIL).trim() === "") {
    return false;
  }
  if (row.PLACEMENT_ID == null || String(row.PLACEMENT_ID).trim() === "") return false;
  return DEAL_RECRUITER_HIERARCHY_FIELDS.some((field) => isEmptyDateFieldValue(row[field]));
}

/**
 * Format a JS date-like value as a BigQuery TIMESTAMP literal, or CAST(NULL AS TIMESTAMP).
 */
function formatTimestampLiteralForSql(value) {
  if (value == null || value === "") return "CAST(NULL AS TIMESTAMP)";
  // BigQuery timestamp/datetime columns come back as { value: "..." } wrapper objects. On an
  // update-append NEW_HIRE_DATE is carried from the baseline (a wrapper), and `new Date(wrapper)` is
  // Invalid → this used to emit CAST(NULL) → null anchor → the hierarchy/CSM lookup fell back to the
  // EARLIEST snapshot (months-old, e.g. a since-departed manager) instead of the hire-date snapshot.
  const raw = value && typeof value === "object" && !(value instanceof Date) && "value" in value ? value.value : value;
  if (raw == null || raw === "") return "CAST(NULL AS TIMESTAMP)";
  const d = raw instanceof Date ? raw : new Date(raw);
  if (!Number.isFinite(d.getTime())) return "CAST(NULL AS TIMESTAMP)";
  return `TIMESTAMP '${escapeSqlString(d.toISOString())}'`;
}

/**
 * Shared hierarchy resolver: for each {key, externalId, anchorDate} target, returns the employee's
 * manager chain (one row per hierarchy_level) picking, PER LEVEL independently, that level's
 * snapshot nearest the anchor. Per-level (not one shared synced_at) is deliberate: partial syncs
 * mean a given synced_at may only contain some levels (e.g. a 2026-06-05 pull with only level 1),
 * so pinning the whole chain to one synced_at would drop the levels absent from it. Resolving each
 * level on its own nearest snapshot keeps the chain complete.
 * direction "on_or_after" (default): each level's earliest snapshot on/after anchorDate, else (no
 *   anchorDate, or anchorDate after all of that level's snapshots) that level's most recent.
 * direction "on_or_before": each level's latest snapshot on/before anchorDate, else that level's
 *   earliest. (null anchorDate + on_or_before still yields earliest; for the current chain use
 *   on_or_after with a null anchorDate, which yields most recent.)
 * @param {Array<{key: string, externalId: string, anchorDate: *}>} targets
 * @param {object} [options]
 * @param {"on_or_after"|"on_or_before"} [options.direction]
 * @returns {Promise<Map<string, object[]>>} target key -> hierarchy_level rows (rows ordered by
 *   hierarchy_level ascending)
 */
/**
 * SQL predicate mirroring isCsmHierarchyExcludedTitle for a title column: normalized
 * (lower + collapsed whitespace) substring match against CSM_HIERARCHY_EXCLUDED_TITLES. Generated
 * from that same set so the JS and SQL sides can never drift apart.
 * @param {string} titleColumn - column expression holding the manager title
 * @returns {string} boolean SQL expression (FALSE for NULL titles)
 */
function csmExcludedTitleSqlPredicate(titleColumn) {
  // LOWER + collapse-whitespace + TRIM, matching normalizeDesignationTitle exactly.
  const normalized = `LOWER(TRIM(REGEXP_REPLACE(${titleColumn}, r'\\s+', ' ')))`;
  const clauses = [...CSM_HIERARCHY_EXCLUDED_TITLES].map(
    (title) => `${normalized} LIKE '%${escapeSqlString(title)}%'`
  );
  return `COALESCE(${titleColumn} IS NOT NULL AND (${clauses.join(" OR ")}), FALSE)`;
}

async function fetchHierarchyLevelChainsByKey(targets, options = {}) {
  const out = new Map();
  if (!targets || targets.length === 0) return out;
  const direction = options.direction === "on_or_before" ? "on_or_before" : "on_or_after";

  // Fixed MISC.directory_employee_hierarchy. Deliberately does NOT read options.datasetId/tableId
  // (only options.direction) — callers pass deal-sheet-scoped options, and honoring a table
  // override here would query the wrong table (this class of bug recurred repeatedly).
  const datasetId = config.directoryEmployeeHierarchy.datasetId;
  const tableId = config.directoryEmployeeHierarchy.tableId;
  const hierarchyFqn = `\`${config.projectId}.${datasetId}.${tableId}\``;

  const chunkSize = 100;
  for (let i = 0; i < targets.length; i += chunkSize) {
    const chunk = targets.slice(i, i + chunkSize);
    const structLiterals = chunk.map(
      (t) =>
        `STRUCT('${escapeSqlString(t.key)}' AS target_key, `
        + `'${escapeSqlString(t.externalId)}' AS external_id, `
        + `${formatTimestampLiteralForSql(t.anchorDate)} AS anchor_date)`
    );

    // Rank each level's rows independently (PARTITION BY target_key, hierarchy_level) so a level
    // missing from the "best" snapshot of another level is still resolved from its own snapshots.
    const rankOrder = direction === "on_or_before"
      ? `CASE WHEN h.synced_at <= t.anchor_date THEN 0 ELSE 1 END,
              CASE WHEN h.synced_at <= t.anchor_date THEN h.synced_at END DESC,
              h.synced_at ASC`
      : `CASE WHEN h.synced_at >= t.anchor_date THEN 0 ELSE 1 END,
              CASE WHEN h.synced_at >= t.anchor_date THEN h.synced_at END ASC,
              h.synced_at DESC`;

    const sql = `
      WITH targets AS (
        SELECT * FROM UNNEST([${structLiterals.join(", ")}])
      ),
      hierarchy AS (
        SELECT
          employee_external_id,
          hierarchy_level,
          manager_name,
          manager_employee_id,
          manager_title,
          synced_at
        FROM ${hierarchyFqn}
        WHERE employee_external_id IN (SELECT DISTINCT external_id FROM targets)
      ),
      -- Person-level CSM exclusion flag. manager_title is unreliable per-snapshot (the same manager
      -- shows up as "Chief Growth Officer (CGO)", "CGO - Chief Growth Officer", "Permanent", and
      -- NULL across snapshots), so a per-row title test let C-level managers leak into
      -- LEVEL_3_CSM/LEVEL_4_CSM on snapshots where their title was NULL. Scan EVERY snapshot of
      -- each manager across the whole table: once a manager has ever carried an excluded title,
      -- they are excluded on every row, NULL title included.
      manager_exclusions AS (
        SELECT
          manager_employee_id,
          LOGICAL_OR(${csmExcludedTitleSqlPredicate("manager_title")}) AS manager_excluded_ever
        FROM ${hierarchyFqn}
        WHERE manager_employee_id IS NOT NULL
        GROUP BY manager_employee_id
      ),
      ranked AS (
        SELECT
          t.target_key,
          h.hierarchy_level,
          h.manager_name,
          h.manager_employee_id,
          h.manager_title,
          COALESCE(x.manager_excluded_ever, FALSE) AS manager_excluded_ever,
          ROW_NUMBER() OVER (
            PARTITION BY t.target_key, h.hierarchy_level
            ORDER BY ${rankOrder}
          ) AS rn
        FROM targets t
        JOIN hierarchy h ON h.employee_external_id = t.external_id
        LEFT JOIN manager_exclusions x ON x.manager_employee_id = h.manager_employee_id
      )
      SELECT target_key, hierarchy_level, manager_name, manager_employee_id, manager_title,
             manager_excluded_ever
      FROM ranked
      WHERE rn = 1
      ORDER BY target_key, SAFE_CAST(hierarchy_level AS INT64)
    `;

    const bqRows = await queryObjects(sql, chunk.length * 10);
    for (const bqRow of bqRows) {
      const key = bqRow?.target_key;
      if (key == null || String(key).trim() === "") continue;
      const trimmedKey = String(key).trim();
      if (!out.has(trimmedKey)) out.set(trimmedKey, []);
      out.get(trimmedKey).push(bqRow);
    }
  }

  return out;
}

/**
 * Resolve recruiter hierarchy (TEAM_LEAD, ATL, RM, ACCOUNT_MANAGER, SECONDARY_AM, ASSOCIATE_AM,
 * ASSOCIATE_DELIVERY_DIRECTOR, VP, DELIVERY_DIRECTOR, SECONDARY_RECRUITER + their *_EMP_NO
 * companions) for brand-new DEAL rows, from cynetdatabase.MISC.directory_employee_hierarchy.
 *
 * Per recruiter (employee external_id), the hierarchy table holds one full org-chart snapshot
 * (all hierarchy_level rows) per synced_at. The snapshot used is the LATEST one whose synced_at
 * is on/before the row's NEW_HIRE_DATE (the hierarchy as it actually stood on the day this
 * candidate was hired — not a later reorg that happened to sync shortly after); if none qualifies
 * (no NEW_HIRE_DATE, or hire date is before every snapshot), the earliest snapshot available is
 * used instead. Same direction as fetchOnsiteAmCsmHierarchyByKey. Each snapshot's manager_title
 * values are then matched against known designations (see recruiterHierarchyDesignations.js) to
 * pick the column. Any drift after this snapshot (the SAME recruiter's manager chain changing
 * post-hire) is reconciled separately and continuously by fetchRecruiterHierarchyReconciliation
 * (role changes move the regular field; brand-new people go to the inorganic log).
 *
 * @param {object[]} rows - enriched rows eligible per rowNeedsDealRecruiterHierarchyBackfill
 * @param {object} [options]
 * @returns {Promise<Map<string, object>>} PLACEMENT_ID string -> partial row of matched columns
 */
async function fetchDealRecruiterHierarchyByPlacementId(rows, options = {}, deps = {}) {
  const out = new Map();
  if (!rows || rows.length === 0) return out;

  // Hierarchy is resolved from the DEAL-SHEET (current/Assignment) recruiter's chain. (Previously it
  // preferred PREVIOUS_RECRUITER on a submittal handover; that handover path was removed — the
  // deal-sheet recruiter is the owner, so its chain is the hierarchy.)
  const hierarchyEmailForRow = (row) => {
    const cur = row?.ASSIGNMENT_RECRUITER_EMAIL;
    return cur == null ? "" : String(cur).trim().toLowerCase();
  };

  const directoryFetchFn = deps.directoryFetchFn ?? fetchEmployeeDirectoryByEmails;
  const emails = [];
  const emailSeen = new Set();
  for (const row of rows) {
    const norm = hierarchyEmailForRow(row);
    if (!norm || emailSeen.has(norm)) continue;
    emailSeen.add(norm);
    emails.push(norm);
  }
  if (emails.length === 0) return out;

  const directoryByEmail = await directoryFetchFn(emails);

  const targets = [];
  const currentRecruiterEmpByKey = new Map();
  for (const row of rows) {
    const pid = row?.PLACEMENT_ID;
    if (pid == null || String(pid).trim() === "") continue;
    const norm = hierarchyEmailForRow(row);
    const externalId = norm ? directoryByEmail.get(norm)?.externalId : null;
    if (!externalId) continue;
    const key = String(pid).trim();
    // Canada / Locums (and the live-hierarchy scan) take the recruiter's CURRENT chain: no anchor +
    // on_or_after = each level's most recent snapshot. Everyone else is anchored on NEW_HIRE_DATE.
    const live = options?.currentChain === true || usesLiveRecruiterHierarchy(row);
    targets.push({ key, externalId, anchorDate: live ? null : row?.NEW_HIRE_DATE ?? null, live });
    const curEmp = normalizeExtensionRunrateBackfillValue(row?.RECRUITER_EMP_NO);
    if (curEmp != null) currentRecruiterEmpByKey.set(key, String(curEmp).trim().toUpperCase());
  }
  if (targets.length === 0) return out;

  // Never forward `options` here: it carries the destination deal-sheet table's datasetId/tableId
  // (from insertEnrichedDealSheetBatch), which would make this query the wrong table entirely —
  // the hierarchy lookup always targets the fixed directory_employee_hierarchy table.
  // An empty target list issues no query, so a batch of one kind costs one lookup, as before.
  const levelsByKey = new Map([
    ...(await fetchHierarchyLevelChainsByKey(
      targets.filter((t) => !t.live),
      { direction: "on_or_before" }
    )),
    ...(await fetchHierarchyLevelChainsByKey(
      targets.filter((t) => t.live),
      { direction: "on_or_after" }
    )),
  ]);

  for (const [placementId, levelRows] of levelsByKey) {
    const entry = {};
    const filledColumns = new Set();
    const newRecruiterEmp = currentRecruiterEmpByKey.get(placementId) ?? null;
    for (const levelRow of levelRows) {
      const column = resolveHierarchyColumnForTitle(levelRow?.manager_title);
      if (!column || filledColumns.has(column)) continue;
      const target = DEAL_RECRUITER_HIERARCHY_TARGETS.find((t) => t.column === column);
      if (!target) continue;
      const name = normalizeExtensionRunrateBackfillValue(levelRow?.manager_name);
      const empNo = normalizeExtensionRunrateBackfillValue(levelRow?.manager_employee_id);
      if (name == null && empNo == null) continue;
      filledColumns.add(column);
      // Vacate: this chain came from the PREVIOUS recruiter, and the person sitting here is the
      // NEW recruiter (matched by emp-no) — they can't be both, so their old slot is now "NA".
      const isNowRecruiter =
        newRecruiterEmp != null && empNo != null && String(empNo).trim().toUpperCase() === newRecruiterEmp;
      if (isNowRecruiter) {
        entry[target.column] = "NA";
        entry[target.empNoColumn] = "NA";
      } else {
        entry[target.column] = name;
        entry[target.empNoColumn] = empNo;
      }
    }
    if (Object.keys(entry).length > 0) out.set(placementId, entry);
  }

  return out;
}

/**
 * Backfill recruiter hierarchy (see fetchDealRecruiterHierarchyByPlacementId) onto brand-new
 * DEAL_TYPE=DEAL rows only. Only ever fills a column that is currently empty — a row whose
 * hierarchy columns were already carried forward from a baseline (an update-append, not a
 * first insert) is left untouched, and a manual BigQuery edit is never overwritten.
 */
async function applyDealRecruiterHierarchyForInsertRows(rows, options = {}, deps = {}) {
  if (!rows || rows.length === 0) return rows;

  const eligible = rows.filter((row) => rowNeedsDealRecruiterHierarchyBackfill(row, options));
  if (eligible.length === 0) return rows;

  const fetchFn = deps.fetchFn ?? fetchDealRecruiterHierarchyByPlacementId;
  const hierarchyByPlacementId = await fetchFn(eligible, options, deps);

  const eligibleSet = new Set(eligible.map((row) => String(row.PLACEMENT_ID).trim()));
  let backfilledCount = 0;
  let selfReferenceVacatedCount = 0;
  let duplicatePersonVacatedCount = 0;

  // Live directory designation per emp-no — overrides seniority when the two disagree.
  const authoritativeColumnByEmpNo = await fetchAuthoritativeHierarchyColumnByEmpNo(
    rows,
    options,
    deps
  );

  const out = rows.map((row) => {
    const key = String(row.PLACEMENT_ID).trim();
    if (!eligibleSet.has(key)) return row;

    const merged = mergeExtensionBackfillFields(
      row,
      hierarchyByPlacementId.get(key),
      DEAL_RECRUITER_HIERARCHY_FIELDS
    );
    if (merged.changed) backfilledCount++;

    // Same one-person-one-role rule the EXTENSION path applies. The directory snapshot is anchored on
    // NEW_HIRE_DATE, so a recruiter promoted since then can still be listed as their own manager in
    // it; that has to be vacated here rather than stored.
    let current = merged.row;
    const vacated = vacateSelfReferencedHierarchyRoles(current);
    if (vacated.changed) {
      current = vacated.row;
      selfReferenceVacatedCount += vacated.vacatedColumns.length;
    }

    // One person in two manager columns — see vacateDuplicatePersonHierarchyRoles. The directory
    // chain alone can produce this when a stale hierarchy value is already on the row.
    const deduped = vacateDuplicatePersonHierarchyRoles(current, authoritativeColumnByEmpNo);
    if (deduped.changed) {
      current = deduped.row;
      duplicatePersonVacatedCount += deduped.vacatedColumns.length;
    }
    return current;
  });

  if (hierarchyByPlacementId.size > 0) {
    logDetail(
      `[enriched sync] [BigQuery insertAll] DEAL recruiter-hierarchy backfill: eligible=${eligible.length} matched=${hierarchyByPlacementId.size} backfilled=${backfilledCount}`
    );
  }
  if (selfReferenceVacatedCount > 0) {
    logDetail(
      `[enriched sync] [BigQuery insertAll] DEAL hierarchy roles vacated to NA (held by the row's own recruiter): ${selfReferenceVacatedCount}`
    );
  }
  if (duplicatePersonVacatedCount > 0) {
    logDetail(
      `[enriched sync] [BigQuery insertAll] DEAL hierarchy roles vacated to NA (same person in a more senior column): ${duplicatePersonVacatedCount}`
    );
  }

  return out;
}

/**
 * Where the OUTGOING recruiter sits in the NEW recruiter's manager chain, or null.
 *
 * Matched on emp-no; on the name (cluster suffix stripped) only when either side has no emp-no. The
 * designation comes from that level's manager_title, else from `titleColumnByEmpNo` (the person's
 * one unambiguous directory title — some snapshots carry a NULL title). Only managed designations
 * qualify: SECONDARY_RECRUITER / SECONDARY_AM are manual fields.
 *
 * @param {object} row - update-append row carrying __PREV_RECRUITER_NAME / __PREV_RECRUITER_EMP_NO
 * @param {object[]} levelRows - the new recruiter's chain (fetchHierarchyLevelChainsByKey rows)
 * @param {Map<string,string>|null} [titleColumnByEmpNo]
 * @returns {{column: string, empNoColumn: string, name: string|null, empNo: string|null}|null}
 */
function findPreviousRecruiterSeatInChain(row, levelRows, titleColumnByEmpNo = null) {
  if (!row || !Array.isArray(levelRows) || levelRows.length === 0) return null;
  const prevEmp = normalizeHierarchyEmpNo(row.__PREV_RECRUITER_EMP_NO);
  const prevName = normalizeHierarchyPersonName(row.__PREV_RECRUITER_NAME);
  if (prevEmp === "" && prevName === "") return null;

  for (const levelRow of levelRows) {
    const chainEmp = normalizeHierarchyEmpNo(levelRow?.manager_employee_id);
    const chainName = normalizeHierarchyPersonName(levelRow?.manager_name);
    const isPrevious =
      prevEmp !== "" && chainEmp !== "" ? chainEmp === prevEmp : prevName !== "" && chainName === prevName;
    if (!isPrevious) continue;

    const column =
      resolveHierarchyColumnForTitle(levelRow?.manager_title)
      ?? (chainEmp !== "" ? titleColumnByEmpNo?.get?.(chainEmp) ?? null : null);
    if (column == null || !MANAGED_HIERARCHY_DESIGNATIONS.includes(column)) return null;
    const target = DEAL_RECRUITER_HIERARCHY_TARGETS.find((t) => t.column === column);
    if (!target) return null;
    return {
      column: target.column,
      empNoColumn: target.empNoColumn,
      name: normalizeExtensionRunrateBackfillValue(levelRow?.manager_name),
      empNo:
        normalizeExtensionRunrateBackfillValue(levelRow?.manager_employee_id)
        ?? normalizeExtensionRunrateBackfillValue(row.__PREV_RECRUITER_EMP_NO),
    };
  }
  return null;
}

/**
 * Recruiter changed and the OUTGOING recruiter is now in the NEW recruiter's chain: they become that
 * placement's organic (regular field) holder of that designation.
 *
 * Live case (placement 1472372, Oct 2026): Alex Smith (Recruitment Manager) handed the placement to
 * Kartik Gupta, who reports to Alex. The appended row carried the frozen hierarchy with RM empty; the
 * business wants RM = Alex Smith / CY3248, since he is in the new recruiter's hierarchy anyway.
 *
 * Runs on update-appends only (rows applyPreviousRecruiterOnRecruiterChange stamped with
 * __PREV_RECRUITER_*). Reads the new recruiter's chain on the same snapshot rule as the insert-time
 * hierarchy: on/before NEW_HIRE_DATE (current chain for Canada / Locums). Fills that one seat (overwriting whatever was frozen
 * there) and nothing else: the rest of the hierarchy stays frozen, and the inorganic / ownership
 * flows are unchanged (the inorganic filter drops a slot that already matches the regular field).
 */
async function applyPreviousRecruiterIntoNewRecruiterHierarchyForRows(rows, deps = {}) {
  if (!rows || rows.length === 0) return rows;

  const isCandidate = (row) =>
    row?.__CARRIED_FORWARD_UPDATE === true
    // ENDED / DNS / DNA: hierarchy is final, the new recruiter's chain is not applied.
    && !isHierarchyFrozenStatus(row.PLACEMENT_STATUS)
    && row.ASSIGNMENT_RECRUITER_EMAIL != null
    && String(row.ASSIGNMENT_RECRUITER_EMAIL).trim() !== ""
    && (normalizeHierarchyEmpNo(row.__PREV_RECRUITER_EMP_NO) !== ""
      || normalizeHierarchyPersonName(row.__PREV_RECRUITER_NAME) !== "")
    && normalizeHierarchyEmpNo(row.__PREV_RECRUITER_EMP_NO) !== normalizeHierarchyEmpNo(row.RECRUITER_EMP_NO);
  const candidates = rows.filter(isCandidate);
  if (candidates.length === 0) return rows;

  const directoryFetchFn = deps.directoryFetchFn ?? fetchEmployeeDirectoryByEmails;
  const chainFetchFn = deps.chainFetchFn ?? fetchHierarchyLevelChainsByKey;
  const titleColumnFetchFn = deps.titleColumnFetchFn ?? fetchAuthoritativeHierarchyColumnByEmpNo;

  const emailOf = (row) => String(row.ASSIGNMENT_RECRUITER_EMAIL).trim().toLowerCase();
  const directoryByEmail = await directoryFetchFn([...new Set(candidates.map(emailOf))]);
  // Same snapshot rule as the insert-time hierarchy (fetchDealRecruiterHierarchyByPlacementId):
  // the new recruiter's chain as it stood on/before NEW_HIRE_DATE; Canada / Locums take the
  // current chain (no anchor + on_or_after = each level's most recent snapshot).
  const targetKeyByRow = new Map();
  const targets = [];
  candidates.forEach((row, i) => {
    const externalId = directoryByEmail.get(emailOf(row))?.externalId;
    if (!externalId) return;
    const key = String(i);
    targetKeyByRow.set(row, key);
    const live = usesLiveRecruiterHierarchy(row);
    targets.push({ key, externalId, anchorDate: live ? null : row.NEW_HIRE_DATE ?? null, live });
  });
  if (targets.length === 0) return rows;
  const chainByKey = new Map([
    ...(await chainFetchFn(targets.filter((t) => !t.live), { direction: "on_or_before" })),
    ...(await chainFetchFn(targets.filter((t) => t.live), { direction: "on_or_after" })),
  ]);

  // Directory title per previous-recruiter emp-no, for chain levels whose snapshot title is NULL.
  // fetchAuthoritativeHierarchyColumnByEmpNo reads emp-nos off hierarchy columns, hence the shape.
  const prevEmpRows = candidates
    .map((row) => normalizeHierarchyEmpNo(row.__PREV_RECRUITER_EMP_NO))
    .filter((emp) => emp !== "")
    .map((emp) => ({ [DEAL_RECRUITER_HIERARCHY_TARGETS[0].empNoColumn]: emp }));
  const titleColumnByEmpNo = await titleColumnFetchFn(prevEmpRows, {}, deps);

  let filledCount = 0;
  const out = rows.map((row) => {
    const key = targetKeyByRow.get(row);
    if (key == null) return row;
    const seat = findPreviousRecruiterSeatInChain(row, chainByKey.get(key), titleColumnByEmpNo);
    if (!seat || (seat.name == null && seat.empNo == null)) return row;
    filledCount++;
    return { ...row, [seat.column]: seat.name ?? HIERARCHY_ROLE_VACANT, [seat.empNoColumn]: seat.empNo };
  });

  if (filledCount > 0) {
    logDetail(
      `[enriched sync] [BigQuery insertAll] previous recruiter placed into new recruiter's hierarchy (regular field): ${filledCount}`
    );
  }
  return out;
}

/**
 * Resolve LEVEL_2_CSM/LEVEL_3_CSM/LEVEL_4_CSM (ONSITE_AM's manager chain, hire-date-anchored) for
 * a batch of rows. Unlike the DEAL recruiter hierarchy, this always uses ONSITE_AM_EMAIL (never
 * recruiter email) and picks the LATEST snapshot on/before NEW_HIRE_DATE (falls back to the
 * EARLIEST snapshot if none is before hire date) — the opposite direction from recruiter
 * hierarchy, because this represents "who was already in place when this candidate was hired."
 * @param {object[]} rows - each needs ONSITE_AM_EMAIL and (optionally) NEW_HIRE_DATE
 * @returns {Promise<Map<string, {LEVEL_2_CSM, LEVEL_3_CSM, LEVEL_4_CSM}>>} row index (as string) -> levels
 */
async function fetchOnsiteAmCsmHierarchyByKey(rows, options = {}, deps = {}) {
  const out = new Map();
  if (!rows || rows.length === 0) return out;

  const directoryFetchFn = deps.directoryFetchFn ?? fetchEmployeeDirectoryByEmails;
  const emails = [];
  const emailSeen = new Set();
  for (const row of rows) {
    const email = row?.ONSITE_AM_EMAIL;
    if (email == null) continue;
    const norm = String(email).trim().toLowerCase();
    if (!norm || emailSeen.has(norm)) continue;
    emailSeen.add(norm);
    emails.push(norm);
  }
  if (emails.length === 0) return out;

  // Never forward `options` to the directory/hierarchy lookups — see the same note in
  // fetchDealRecruiterHierarchyByPlacementId; these always target the fixed MISC.directory_*
  // tables, never the caller's destination deal-sheet table/dataset.
  const directoryByEmail = await directoryFetchFn(emails);

  const targets = [];
  const unresolvedEmails = new Set();
  rows.forEach((row, index) => {
    const email = row?.ONSITE_AM_EMAIL;
    const norm = email == null ? "" : String(email).trim().toLowerCase();
    const externalId = norm ? directoryByEmail.get(norm)?.externalId : null;
    // No external_id means no hierarchy chain to walk, so LEVEL_*_CSM stay null. Log it — this
    // skip used to be silent, which is why a whole class of onsite AMs sat with null CSM levels
    // unnoticed.
    if (!externalId) {
      if (norm) unresolvedEmails.add(norm);
      return;
    }
    targets.push({ key: String(index), externalId, anchorDate: row?.NEW_HIRE_DATE ?? null });
  });
  if (unresolvedEmails.size > 0) {
    logDetail(
      `[csm hierarchy] no directory external_id for ${unresolvedEmails.size} onsite AM email(s); `
        + `LEVEL_*_CSM left null: ${[...unresolvedEmails].slice(0, 10).join(", ")}`
    );
  }
  if (targets.length === 0) return out;

  const hierarchyFetchFn = deps.hierarchyFetchFn ?? fetchHierarchyLevelChainsByKey;
  const levelsByKey = await hierarchyFetchFn(targets, { direction: "on_or_before" });

  for (const [key, levelRows] of levelsByKey) {
    out.set(key, resolveCsmLevelsFromChain(levelRows));
  }
  return out;
}

const CSM_LEVEL_COLUMNS = Object.freeze(["LEVEL_2_CSM", "LEVEL_3_CSM", "LEVEL_4_CSM"]);

/** An update-append (has a baseline) of a placement whose status is ENDED / DNS / DNA. */
function isFrozenStatusUpdateRow(row) {
  return row?.__CARRIED_FORWARD_UPDATE === true && isHierarchyFrozenStatus(row.PLACEMENT_STATUS);
}

/**
 * Update-append of an ENDED / ENDED<30 / DID NOT START / DID NOT ACCEPT placement: its hierarchy is
 * final, so LEVEL_2/3/4_CSM keep the stored values instead of being recomputed from ONSITE_AM_EMAIL.
 * (They are not MANUAL_COLUMNS, so nothing else carries them.) Any other row is returned unchanged.
 */
function applyFrozenStatusCsmCarryForward(row, baseline) {
  if (!baseline || !isFrozenStatusUpdateRow(row)) return row;
  const out = { ...row };
  for (const col of CSM_LEVEL_COLUMNS) out[col] = baseline[col] ?? null;
  return out;
}

/**
 * Recomputes LEVEL_2_CSM/LEVEL_3_CSM/LEVEL_4_CSM on every row from the CURRENT ONSITE_AM_EMAIL
 * (unlike the recruiter hierarchy backfill, this is not frozen at hire — it tracks whoever the
 * current onsite AM is, same as ONSITE_AM_EMAIL itself — except on an ENDED / DNS / DNA
 * update-append, which keeps the stored levels). Rows with no ONSITE_AM_EMAIL get all
 * three columns cleared to null.
 */
async function applyOnsiteAmCsmHierarchyForRows(rows, options = {}, deps = {}) {
  if (!rows || rows.length === 0) return rows;

  const fetchFn = deps.fetchFn ?? fetchOnsiteAmCsmHierarchyByKey;
  const levelsByIndex = await fetchFn(rows, options, deps);

  let updatedCount = 0;
  const out = rows.map((row, index) => {
    // ENDED / DNS / DNA update-append: LEVEL_*_CSM were taken from the stored row
    // (applyFrozenStatusCsmCarryForward) and stay as they are.
    if (isFrozenStatusUpdateRow(row)) return row;
    const levels = levelsByIndex.get(String(index)) ?? { LEVEL_2_CSM: null, LEVEL_3_CSM: null, LEVEL_4_CSM: null };
    const changed =
      normalizeForCompare(row.LEVEL_2_CSM) !== normalizeForCompare(levels.LEVEL_2_CSM) ||
      normalizeForCompare(row.LEVEL_3_CSM) !== normalizeForCompare(levels.LEVEL_3_CSM) ||
      normalizeForCompare(row.LEVEL_4_CSM) !== normalizeForCompare(levels.LEVEL_4_CSM);
    if (!changed) return row;
    updatedCount++;
    return { ...row, ...levels };
  });

  if (updatedCount > 0) {
    logDetail(`[enriched sync] [BigQuery insertAll] ONSITE_AM CSM hierarchy: updated=${updatedCount}/${rows.length}`);
  }
  return out;
}

/**
 * DELIVERY_POC priority chain: the first available (non-blank, non-"NA") delivery-side owner above
 * the recruiter. Each entry maps to the deal-sheet name + emp-no columns; the recruiter is the
 * final fallback and carries an email column directly (others resolve email from directory).
 */
const DELIVERY_POC_PRIORITY = [
  { nameCol: "VP", empCol: "VP_EMP_NO" },
  { nameCol: "AVP", empCol: "AVP_EMP_NO" },
  { nameCol: "ASSOCIATE_DELIVERY_DIRECTOR", empCol: "ASSOCIATE_DELIVERY_DIRECTOR_EMP_NO" },
  { nameCol: "DELIVERY_DIRECTOR", empCol: "DELIVERY_DIRECTOR_EMP_NO" },
  { nameCol: "ACCOUNT_MANAGER", empCol: "ACCOUNT_MANAGER_EMP_NO" },
  { nameCol: "SECONDARY_AM", empCol: "SECONDARY_AM_EMP_NO" },
  { nameCol: "ASSOCIATE_AM", empCol: "ASSOCIATE_AM_EMP_NO" },
  { nameCol: "RM", empCol: "RM_EMP_NO" },
  { nameCol: "TEAM_LEAD", empCol: "TEAM_LEAD_EMP_NO" },
  { nameCol: "ATL", empCol: "ATL_EMP_NO" },
  { nameCol: "ASSIGNMENT_RECRUITER", empCol: "RECRUITER_EMP_NO", emailCol: "ASSIGNMENT_RECRUITER_EMAIL", isRecruiter: true },
];

/** A hierarchy slot is "available" when non-null, non-blank, and not the literal "NA". */
function isAvailableHierarchyValue(value) {
  if (value == null) return false;
  const s = String(value).trim();
  return s !== "" && s.toUpperCase() !== "NA";
}

/**
 * INORGANIC_DELIVERY_POC priority over the INORGANIC_* columns of an inorganic_hierarchy_logs row.
 *
 * Deliberately NOT the same shape as the deal-sheet DELIVERY_POC_PRIORITY: the inorganic POC starts
 * at Associate Delivery Director and only ever climbs to VP. Delivery-side ownership of an inorganic
 * placement sits with those four roles — AM / RM / TL / ATL / the recruiter are never the inorganic
 * POC, so when none of the four is present the POC is left null rather than falling through to a
 * junior role (which is what the old recruiter-terminated chain did).
 *
 * Order is nearest-owner-first: ADD -> DD -> AVP -> VP.
 */
const INORGANIC_DELIVERY_POC_PRIORITY = [
  { nameCol: "INORGANIC_ASSOCIATE_GROUP_DIRECTOR", empCol: "INORGANIC_ASSOCIATE_GROUP_DIRECTOR_EMP_NO" },
  { nameCol: "INORGANIC_DELIVERY_DIRECTOR", empCol: "INORGANIC_DELIVERY_DIRECTOR_EMP_NO" },
  { nameCol: "INORGANIC_AVP", empCol: "INORGANIC_AVP_EMP_NO" },
  { nameCol: "INORGANIC_VP_SR_VP", empCol: "INORGANIC_VP_SR_VP_EMP_NO" },
];

/**
 * Pick the delivery-POC owner for a row from a priority chain: first slot with an available name.
 * Returns { nameCol, name, empNo, isRecruiter } or null when the whole chain is empty.
 */
function pickPocForRow(row, priority) {
  if (!row || typeof row !== "object") return null;
  for (const slot of priority) {
    if (!isAvailableHierarchyValue(row[slot.nameCol])) continue;
    const empRaw = row[slot.empCol];
    return {
      nameCol: slot.nameCol,
      name: String(row[slot.nameCol]).trim(),
      empNo: isAvailableHierarchyValue(empRaw) ? String(empRaw).trim() : null,
      isRecruiter: slot.isRecruiter === true,
    };
  }
  return null;
}

/** Deal-sheet DELIVERY_POC pick (see DELIVERY_POC_PRIORITY). */
function pickDeliveryPocForRow(row) {
  return pickPocForRow(row, DELIVERY_POC_PRIORITY);
}

/**
 * Inorganic DELIVERY_POC: restricted priority for inorganic deals (only VP, AVP, DELIVERY_DIRECTOR, ASSOCIATE_DELIVERY_DIRECTOR).
 * Used to populate DELIVERY_POC for inorganic rows — other designations are excluded.
 */
const INORGANIC_RESTRICTED_DELIVERY_POC_PRIORITY = [
  { nameCol: "VP", empCol: "VP_EMP_NO" },
  { nameCol: "AVP", empCol: "AVP_EMP_NO" },
  { nameCol: "DELIVERY_DIRECTOR", empCol: "DELIVERY_DIRECTOR_EMP_NO" },
  { nameCol: "ASSOCIATE_DELIVERY_DIRECTOR", empCol: "ASSOCIATE_DELIVERY_DIRECTOR_EMP_NO" },
];

/** Inorganic deal DELIVERY_POC pick (restricted to VP, AVP, DELIVERY_DIRECTOR, ASSOCIATE_DELIVERY_DIRECTOR only). */
function pickInorganicRestrictedDeliveryPocForRow(row) {
  return pickPocForRow(row, INORGANIC_RESTRICTED_DELIVERY_POC_PRIORITY);
}

/** Hierarchy name+emp-no column pairs whose consistency is enforced (name is master). */
const HIERARCHY_NAME_EMP_PAIRS = [
  ...DEAL_RECRUITER_HIERARCHY_TARGETS.map((t) => ({ column: t.column, empNoColumn: t.empNoColumn })),
  { column: "DELIVERY_POC", empNoColumn: "DELIVERY_POC_EMP_NO" },
];

/**
 * Keep each hierarchy NAME/EMP_NO pair consistent: when the NAME is null/blank/"NA", force its
 * *_EMP_NO to "NA" too (name is master). Prevents the "name = NA but emp-no still populated" state
 * that leaks in from run-rate rows (which carry a real emp-no alongside a "NA" name) via
 * mergeExtensionBackfillFields. A present name is left untouched.
 */
function applyHierarchyNameEmpConsistency(row) {
  if (!row || typeof row !== "object") return row;
  let next = row;
  let changed = false;
  for (const { column, empNoColumn } of HIERARCHY_NAME_EMP_PAIRS) {
    if (isAvailableHierarchyValue(next[column])) continue; // name present -> leave emp-no as-is
    const empRaw = next[empNoColumn];
    if (empRaw == null) continue;
    const emp = String(empRaw).trim();
    if (emp === "" || emp.toUpperCase() === "NA") continue;
    if (!changed) {
      next = { ...row };
      changed = true;
    }
    next[empNoColumn] = "NA";
  }
  return next;
}

/**
 * Resolve emails for DELIVERY_POC owners from directory_employees, by employee_id first and by
 * name_full as a fallback. Returns { byEmp, byName } maps (both keyed lowercased/trimmed for name,
 * trimmed for emp). Prefers status='ACTIVE' then latest updated_at on duplicates.
 */
async function fetchDeliveryPocEmails(empNos, names) {
  const byEmp = new Map();
  const byName = new Map();
  const employeesFqn = `\`${config.projectId}.${config.directoryEmployees.datasetId}.${config.directoryEmployees.tableId}\``;

  const uniqEmp = [...new Set((empNos || []).filter((e) => e != null && String(e).trim() !== "").map((e) => String(e).trim()))];
  for (let i = 0; i < uniqEmp.length; i += 500) {
    const chunk = uniqEmp.slice(i, i + 500);
    const inList = chunk.map((v) => `'${escapeSqlString(v)}'`).join(", ");
    const sql = `
      SELECT employee_id, email
      FROM ${employeesFqn}
      WHERE CAST(employee_id AS STRING) IN (${inList})
        AND email IS NOT NULL AND TRIM(email) != ''
      QUALIFY ROW_NUMBER() OVER (
        PARTITION BY CAST(employee_id AS STRING)
        ORDER BY (status = 'ACTIVE') DESC, updated_at DESC
      ) = 1
    `;
    const rows = await queryObjects(sql, chunk.length);
    for (const r of rows) {
      const emp = r?.employee_id == null ? "" : String(r.employee_id).trim();
      const email = r?.email == null ? "" : String(r.email).trim();
      if (emp && email) byEmp.set(emp, email);
    }
  }

  const uniqName = [...new Set((names || []).filter((n) => n != null && String(n).trim() !== "").map((n) => String(n).trim().toLowerCase()))];
  for (let i = 0; i < uniqName.length; i += 500) {
    const chunk = uniqName.slice(i, i + 500);
    const inList = chunk.map((v) => `'${escapeSqlString(v)}'`).join(", ");
    const sql = `
      SELECT LOWER(TRIM(name_full)) AS name_norm, email
      FROM ${employeesFqn}
      WHERE LOWER(TRIM(name_full)) IN (${inList})
        AND email IS NOT NULL AND TRIM(email) != ''
      QUALIFY ROW_NUMBER() OVER (
        PARTITION BY LOWER(TRIM(name_full))
        ORDER BY (status = 'ACTIVE') DESC, updated_at DESC
      ) = 1
    `;
    const rows = await queryObjects(sql, chunk.length);
    for (const r of rows) {
      const nameNorm = r?.name_norm == null ? "" : String(r.name_norm).trim();
      const email = r?.email == null ? "" : String(r.email).trim();
      if (nameNorm && email) byName.set(nameNorm, email);
    }
  }

  return { byEmp, byName };
}

/**
 * Derive DELIVERY_POC / DELIVERY_POC_EMP_NO / DELIVERY_POC_EMAIL from a row's hierarchy columns,
 * for rows where DELIVERY_POC is currently empty (freeze-on-first-insert: a value already carried
 * forward from baseline or hand-edited is left untouched). Email is the recruiter's own email when
 * the POC is the recruiter, else resolved from directory_employees by emp-no (then name).
 */
async function applyDeliveryPocForInsertRows(rows, options = {}, deps = {}) {
  if (!rows || rows.length === 0) return rows;
  const fetchEmailsFn = deps.fetchEmailsFn ?? fetchDeliveryPocEmails;

  const chosenByIndex = new Map();
  const empNos = [];
  const names = [];
  rows.forEach((row, i) => {
    if (!row || typeof row !== "object") return;
    if (isAvailableHierarchyValue(row.DELIVERY_POC)) return; // frozen — already set
    const picked = pickDeliveryPocForRow(row);
    if (!picked) return;
    chosenByIndex.set(i, picked);
    if (picked.isRecruiter) return;
    if (picked.empNo) empNos.push(picked.empNo);
    else names.push(picked.name);
  });
  if (chosenByIndex.size === 0) return rows;

  const { byEmp, byName } = await fetchEmailsFn(empNos, names);

  let filledCount = 0;
  const out = rows.map((row, i) => {
    const picked = chosenByIndex.get(i);
    if (!picked) return row;
    let email = null;
    if (picked.isRecruiter) {
      email = isAvailableHierarchyValue(row.ASSIGNMENT_RECRUITER_EMAIL) ? String(row.ASSIGNMENT_RECRUITER_EMAIL).trim() : null;
    } else if (picked.empNo && byEmp.has(picked.empNo)) {
      email = byEmp.get(picked.empNo);
    } else if (byName.has(picked.name.toLowerCase())) {
      email = byName.get(picked.name.toLowerCase());
    }
    filledCount++;
    return {
      ...row,
      DELIVERY_POC: picked.name,
      DELIVERY_POC_EMP_NO: picked.empNo ?? null,
      DELIVERY_POC_EMAIL: email,
    };
  });

  logDetail(`[enriched sync] [BigQuery insertAll] DELIVERY_POC derived: filled=${filledCount}/${rows.length}`);
  return out;
}

/**
 * Scans active deal-sheet tables' latest row per placement for a CSM hierarchy divergence: the
 * ONSITE_AM's CURRENT (live, most-recent-snapshot) manager chain differs from what's frozen on
 * the row as LEVEL_2_CSM/LEVEL_3_CSM/LEVEL_4_CSM. Independent of any recruiter change — a
 * placement can surface here even when its recruiter never changed.
 * @returns {Promise<object[]>} candidates: {DEAL_SHEET_ID, PLACEMENT_ID, PLACEMENT_STATUS,
 *   CANDIDATE_NAME, CANDIDATE_ID, csmDivergedLevels: {LEVEL_2_CSM?, LEVEL_3_CSM?, LEVEL_4_CSM?}}
 */
// @deprecated Not used by the sync path anymore (EXTENSION inorganic now comes from run-rate +
// Department_Data via resolveExtensionInorganicLogRows). Kept only for existing unit tests.
async function fetchCsmHierarchyDivergenceCandidates(options = {}, deps = {}) {
  const datasetId =
    typeof options.datasetId === "string" && options.datasetId.trim() !== ""
      ? options.datasetId.trim()
      : config.datasetId;

  const unionParts = ACTIVE_DEAL_SHEET_TABLE_IDS.map((tableId) => {
    const fqn = readableTableSql(config.projectId, datasetId, tableId);
    return `SELECT DEAL_SHEET_ID, PLACEMENT_ID, PLACEMENT_STATUS, CANDIDATE_NAME, CANDIDATE_ID,
                   ONSITE_AM_EMAIL, LEVEL_2_CSM, LEVEL_3_CSM, LEVEL_4_CSM, LAST_UPDATED
            FROM ${fqn}
            WHERE DEAL_SHEET_ID IS NOT NULL AND PLACEMENT_ID IS NOT NULL
              AND TRIM(IFNULL(ONSITE_AM_EMAIL, '')) != ''
              AND (LEVEL_2_CSM IS NOT NULL OR LEVEL_3_CSM IS NOT NULL OR LEVEL_4_CSM IS NOT NULL)`;
  });

  const sql = `WITH all_rows AS (
                 ${unionParts.join("\n                 UNION ALL\n                 ")}
               )
               SELECT * EXCEPT(rn) FROM (
                 SELECT
                   *,
                   ROW_NUMBER() OVER (
                     PARTITION BY CAST(DEAL_SHEET_ID AS STRING), CAST(PLACEMENT_ID AS STRING)
                     ORDER BY LAST_UPDATED DESC NULLS LAST
                   ) AS rn
                 FROM all_rows
               )
               WHERE rn = 1`;

  const rows = await queryObjects(sql, 100000);
  logDetail(`[inorganic hierarchy logs] fetchCsmHierarchyDivergenceCandidates latest rows scanned=${rows.length}`);
  if (rows.length === 0) return [];

  const directoryFetchFn = deps.directoryFetchFn ?? fetchEmployeeDirectoryByEmails;
  const emails = [];
  const emailSeen = new Set();
  for (const row of rows) {
    const norm = String(row.ONSITE_AM_EMAIL).trim().toLowerCase();
    if (!norm || emailSeen.has(norm)) continue;
    emailSeen.add(norm);
    emails.push(norm);
  }
  // Never forward `options` — see the same note in fetchDealRecruiterHierarchyByPlacementId.
  const directoryByEmail = await directoryFetchFn(emails);

  const targets = [];
  rows.forEach((row, index) => {
    const norm = String(row.ONSITE_AM_EMAIL).trim().toLowerCase();
    const externalId = directoryByEmail.get(norm)?.externalId;
    if (!externalId) return;
    targets.push({ key: String(index), externalId, anchorDate: null });
  });

  const hierarchyFetchFn = deps.hierarchyFetchFn ?? fetchHierarchyLevelChainsByKey;
  const currentLevelsByKey =
    targets.length > 0 ? await hierarchyFetchFn(targets, { direction: "on_or_after" }) : new Map();

  const candidates = [];
  rows.forEach((row, index) => {
    const currentLevels = resolveCsmLevelsFromChain(currentLevelsByKey.get(String(index)));
    const diverged = {};
    for (const target of CSM_LEVEL_TARGETS) {
      const col = target.column;
      if (normalizeForCompare(row[col]) !== normalizeForCompare(currentLevels[col])) {
        diverged[col] = currentLevels[col];
      }
    }
    if (Object.keys(diverged).length === 0) return;
    candidates.push({
      DEAL_SHEET_ID: row.DEAL_SHEET_ID,
      PLACEMENT_ID: row.PLACEMENT_ID,
      PLACEMENT_STATUS: row.PLACEMENT_STATUS,
      CANDIDATE_NAME: row.CANDIDATE_NAME,
      CANDIDATE_ID: row.CANDIDATE_ID,
      csmDivergedLevels: diverged,
    });
  });

  logDetail(`[inorganic hierarchy logs] fetchCsmHierarchyDivergenceCandidates diverged=${candidates.length}`);
  return candidates;
}

/**
 * Person-centric (emp-no) reconciliation of every active, non-ended placement's FROZEN regular
 * recruiter-hierarchy fields against the CURRENT recruiter's live manager chain. This is the single
 * scan that drives three outputs (see computeRecruiterHierarchyRoleChanges for the exact rules):
 *   - moves: a person already in a regular field was promoted/re-designated into a DIFFERENT managed
 *     role -> the deal-sheet regular fields are updated (old field vacated, new field filled, same
 *     emp-no) via an appended row, and ownership_change_logs gets a vacate + a fill row.
 *   - newPersons: an emp-no in the live chain that was NOT in the frozen set -> inorganic log only.
 *   - a frozen person who simply vanished from the chain is LEFT frozen (never vacated).
 *
 * Stops at a hierarchy-frozen status (ENDED / ENDED<30 / DID NOT START / DID NOT ACCEPT, see
 * hierarchyFrozenStatus.js): once a placement reaches one, its hierarchy is final.
 * The comparison is stored-frozen-values vs the recruiter's LATEST snapshot, so the anchor date the
 * hierarchy was originally frozen at (NEW_HIRE_DATE for DEAL, START_DATE for EXTENSION) is already
 * baked into the stored values — every change detected here is inherently "after" that freeze.
 * SECONDARY_RECRUITER/SECONDARY_AM are excluded (manual fields).
 *
 * @returns {Promise<object[]>} per-placement reconciliation:
 *   {srcTable, DEAL_SHEET_ID, PLACEMENT_ID, PLACEMENT_STATUS, CANDIDATE_NAME, CANDIDATE_ID,
 *    recruiterEmail, moves, updatedFields, newPersons}
 */
async function fetchRecruiterHierarchyReconciliation(options = {}, deps = {}) {
  const datasetId =
    typeof options.datasetId === "string" && options.datasetId.trim() !== ""
      ? options.datasetId.trim()
      : config.datasetId;

  const checkedDesignations = MANAGED_HIERARCHY_DESIGNATIONS;
  const nonBlankPredicate = checkedDesignations.map((col) => `TRIM(IFNULL(${col}, '')) != ''`).join(" OR ");
  const unionParts = buildActiveChangeScanUnionParts(datasetId, options.domain ?? null);

  const sql = `WITH all_rows AS (
                 ${unionParts.join("\n                 UNION ALL\n                 ")}
               )
               SELECT * EXCEPT(rn) FROM (
                 SELECT *, ROW_NUMBER() OVER (
                   PARTITION BY CAST(DEAL_SHEET_ID AS STRING), CAST(PLACEMENT_ID AS STRING)
                   ORDER BY LAST_UPDATED DESC NULLS LAST
                 ) AS rn
                 FROM all_rows
               )
               WHERE rn = 1
                 AND TRIM(IFNULL(ASSIGNMENT_RECRUITER_EMAIL, '')) != ''
                 AND ${hierarchyOpenStatusSqlPredicate()}
                 AND (${nonBlankPredicate})`;

  const rows = await (deps.queryFn ?? queryObjects)(sql, 100000);
  logDetail(`[inorganic hierarchy logs] fetchRecruiterHierarchyReconciliation latest active rows scanned=${rows.length}`);
  if (rows.length === 0) return [];

  const directoryFetchFn = deps.directoryFetchFn ?? fetchEmployeeDirectoryByEmails;
  const emails = [];
  const emailSeen = new Set();
  for (const row of rows) {
    const norm = String(row.ASSIGNMENT_RECRUITER_EMAIL).trim().toLowerCase();
    if (!norm || emailSeen.has(norm)) continue;
    emailSeen.add(norm);
    emails.push(norm);
  }
  const directoryByEmail = await directoryFetchFn(emails);

  const targets = [];
  rows.forEach((row, index) => {
    const norm = String(row.ASSIGNMENT_RECRUITER_EMAIL).trim().toLowerCase();
    const externalId = directoryByEmail.get(norm)?.externalId;
    if (!externalId) return;
    targets.push({ key: String(index), externalId, anchorDate: null });
  });

  const hierarchyFetchFn = deps.hierarchyFetchFn ?? fetchHierarchyLevelChainsByKey;
  const currentLevelsByKey =
    targets.length > 0 ? await hierarchyFetchFn(targets, { direction: "on_or_after" }) : new Map();

  // The same chain as it was when each placement's hierarchy was frozen (DEAL: NEW_HIRE_DATE, else
  // START_DATE; before the directory's history starts, its earliest snapshot). A person who already
  // held the new designation then was frozen into the wrong seat: the move still corrects the deal
  // sheet, but it is not a promotion, so it is not logged as an ownership change
  // (heldNewRoleAtFreeze). This was ~600 fake VP -> AVP / ASSOCIATE_DELIVERY_DIRECTOR ->
  // DELIVERY_DIRECTOR rows in Aug-Sep 2026.
  const freezeTargets = targets.map((t) => {
    const row = rows[Number(t.key)];
    const isDeal = String(row?.DEAL_TYPE || "").trim().toUpperCase() === "DEAL";
    return { ...t, anchorDate: (isDeal && dateOnly(row?.NEW_HIRE_DATE)) || dateOnly(row?.START_DATE) };
  });
  const freezeLevelsByKey =
    freezeTargets.length > 0 ? await hierarchyFetchFn(freezeTargets, { direction: "on_or_before" }) : new Map();

  const results = [];
  rows.forEach((row, index) => {
    const levelRows = currentLevelsByKey.get(String(index));
    if (!levelRows) return;

    const designationAtFreezeByEmp = new Map();
    for (const levelRow of freezeLevelsByKey.get(String(index)) || []) {
      const designation = resolveHierarchyColumnForTitle(levelRow?.manager_title);
      const emp = normalizeExtensionRunrateBackfillValue(levelRow?.manager_employee_id);
      const empKey = emp == null ? "" : String(emp).trim().toUpperCase();
      if (!designation || empKey === "" || designationAtFreezeByEmp.has(empKey)) continue;
      designationAtFreezeByEmp.set(empKey, designation);
    }

    // Map the CURRENT chain to designation -> {name, empNo}; closest level (first match) wins,
    // same rule as fetchDealRecruiterHierarchyByPlacementId.
    const currentByDesignation = {};
    const filled = new Set();
    for (const levelRow of levelRows) {
      const designation = resolveHierarchyColumnForTitle(levelRow?.manager_title);
      if (!designation || filled.has(designation) || !DESIGNATION_TO_INORGANIC_LOG_COLUMN[designation]) continue;
      filled.add(designation);
      currentByDesignation[designation] = {
        name: normalizeExtensionRunrateBackfillValue(levelRow?.manager_name),
        empNo: normalizeExtensionRunrateBackfillValue(levelRow?.manager_employee_id),
      };
    }

    const analysis = computeRecruiterHierarchyRoleChanges(row, currentByDesignation);
    if (!analysis.changed && analysis.newPersons.length === 0) return;
    for (const mv of analysis.moves) {
      const empKey = mv.empNoRaw == null ? "" : String(mv.empNoRaw).trim().toUpperCase();
      mv.heldNewRoleAtFreeze = empKey !== "" && designationAtFreezeByEmp.get(empKey) === mv.toRole;
    }

    results.push({
      srcTable: row._src ?? null,
      DEAL_SHEET_ID: row.DEAL_SHEET_ID,
      PLACEMENT_ID: row.PLACEMENT_ID,
      PLACEMENT_STATUS: row.PLACEMENT_STATUS,
      CANDIDATE_NAME: row.CANDIDATE_NAME,
      CANDIDATE_ID: row.CANDIDATE_ID,
      recruiterEmail: String(row.ASSIGNMENT_RECRUITER_EMAIL).trim(),
      latestScanRow: stripRateChangeHistoryMetaFields(row),
      moves: analysis.moves,
      updatedFields: analysis.updatedFields,
      newPersons: analysis.newPersons,
    });
  });

  const withMoves = results.filter((r) => r.moves.length > 0).length;
  const withNew = results.filter((r) => r.newPersons.length > 0).length;
  logDetail(
    `[inorganic hierarchy logs] fetchRecruiterHierarchyReconciliation placements=${results.length} withMoves=${withMoves} withNewPersons=${withNew}`
  );
  return results;
}

/**
 * Map a reconciliation result's newPersons to the inorganic-log candidate shape
 * ({..., recruiterHierarchyDiverged: {designation: {name, empNo}}}), or null when there are none.
 */
function buildInorganicCandidateFromReconciliation(reconResult) {
  if (!reconResult || !reconResult.newPersons || reconResult.newPersons.length === 0) return null;
  const diverged = {};
  for (const p of reconResult.newPersons) {
    if (!p || !p.designation || !DESIGNATION_TO_INORGANIC_LOG_COLUMN[p.designation]) continue;
    diverged[p.designation] = { name: p.name ?? null, empNo: p.empNoRaw ?? null };
  }
  if (Object.keys(diverged).length === 0) return null;
  return {
    DEAL_SHEET_ID: reconResult.DEAL_SHEET_ID,
    PLACEMENT_ID: reconResult.PLACEMENT_ID,
    PLACEMENT_STATUS: reconResult.PLACEMENT_STATUS,
    CANDIDATE_NAME: reconResult.CANDIDATE_NAME,
    CANDIDATE_ID: reconResult.CANDIDATE_ID,
    recruiterHierarchyDiverged: diverged,
  };
}

/**
 * Ownership-change-log rows for one reconciliation result's moves. Each move produces two rows:
 *   - a VACATE row for the role the person left  (PREVIOUS_OWNER = the mover, NEW_OWNER = 'NA')
 *   - a FILL   row for the role the person took  (PREVIOUS_OWNER = displaced occupant or 'NA',
 *                                                 NEW_OWNER = the mover)
 * A move whose person already held the new designation when the placement was frozen
 * (heldNewRoleAtFreeze) is a correction of the deal sheet, not a promotion: no rows.
 *
 * The promotion is noticed while the placement runs, so it takes effect after it: END_DATE + 1, else
 * TENTATIVE_END_DATE + 1, anchored on this placement (EFFECTIVE_DATE_PLACEMENT_ID).
 * syncStoredOwnershipChangeLogDates moves it to the next extension's START_DATE once that is booked.
 */
function buildOwnershipChangeLogRowsForHierarchyMoves(reconResult, nowIso) {
  if (!reconResult || !reconResult.moves || reconResult.moves.length === 0) return [];
  const placement = placementFromRow(reconResult.latestScanRow || {});
  const dates = resolveOwnershipEffectiveDate(placement, [placement]);
  const ctx = {
    LAST_UPDATED: nowIso,
    SKU_NO: placement.sku,
    CONTRACT_ID: placement.contractId,
    PLACEMENT_ID: placement.pid,
    CANDIDATE_NAME: placement.candidateName,
    CANDIDATE_EMAIL: placement.candidateEmail,
    START_DATE: placement.start,
    INITIAL_START_DATE: placement.initialStart,
    OWNERSHIP_EFFECTIVE_DATE: dates.effectiveDate,
    END_DATE_PREVIOUS_OWNER: dates.endDatePreviousOwner,
    EFFECTIVE_DATE_SOURCE: dates.source,
    EFFECTIVE_DATE_PLACEMENT_ID: dates.placementId,
    CHANGE_REASON_NOTES: null,
    STATUS_REMARKS: null,
    EDITED_BY: null,
  };
  const rows = [];
  for (const mv of reconResult.moves) {
    if (mv.heldNewRoleAtFreeze) continue;
    rows.push({
      ...ctx,
      OWNERSHIP_ROLE: mv.fromRole,
      NEW_OWNER_NAME: "NA",
      NEW_OWNER_EMP_NO: "NA",
      PREVIOUS_OWNER_NAME: ownershipDisplayValueOrNull(mv.name),
      PREVIOUS_OWNER_EMP_NO: ownershipDisplayValueOrNull(mv.empNoRaw),
    });
    rows.push({
      ...ctx,
      OWNERSHIP_ROLE: mv.toRole,
      NEW_OWNER_NAME: ownershipDisplayValueOrNull(mv.name),
      NEW_OWNER_EMP_NO: ownershipDisplayValueOrNull(mv.empNoRaw),
      PREVIOUS_OWNER_NAME: mv.displacedName ? ownershipDisplayValueOrNull(mv.displacedName) : "NA",
      PREVIOUS_OWNER_EMP_NO: mv.displacedEmpNoRaw ? ownershipDisplayValueOrNull(mv.displacedEmpNoRaw) : "NA",
    });
  }
  return rows;
}

/**
 * Write recruiter-hierarchy MOVES back to the deal sheet. For each placement with moves, fetch its
 * FULL current latest row from the source domain table, apply the moved regular-hierarchy field
 * values (updatedFields — old fields cleared, new fields set), stamp a fresh LAST_UPDATED + ID, and
 * append it (append-only update, exactly like a normal sync-append). Only the hierarchy columns
 * change; every other column is carried forward verbatim from the latest row.
 * @returns {Promise<{appended:number, placements:number}>}
 */
async function applyRecruiterHierarchyMovesToDealSheet(reconResults, options = {}) {
  const withMoves = (reconResults || []).filter((r) => r && r.moves && r.moves.length > 0 && r.srcTable);
  if (withMoves.length === 0) return { appended: 0, placements: 0 };

  const datasetId =
    typeof options.datasetId === "string" && options.datasetId.trim() !== ""
      ? options.datasetId.trim()
      : config.datasetId;

  // Group by source table so each domain table is queried/inserted once.
  const byTable = new Map();
  for (const r of withMoves) {
    const t = String(r.srcTable).trim();
    if (!byTable.has(t)) byTable.set(t, []);
    byTable.get(t).push(r);
  }

  const nowIso = new Date().toISOString();
  let appended = 0;

  for (const [tableId, group] of byTable) {
    // Fetch each placement's FULL latest row (SELECT *) so the appended copy keeps all columns.
    const keyPairs = group
      .map((r) => {
        const ds = r.DEAL_SHEET_ID == null ? "" : String(r.DEAL_SHEET_ID).trim();
        const pid = r.PLACEMENT_ID == null ? "" : String(r.PLACEMENT_ID).trim();
        if (!ds || !pid) return null;
        return `(CAST(DEAL_SHEET_ID AS STRING) = '${escapeSqlString(ds)}' AND CAST(PLACEMENT_ID AS STRING) = '${escapeSqlString(pid)}')`;
      })
      .filter(Boolean);
    if (keyPairs.length === 0) continue;

    const fqn = readableTableSql(config.projectId, datasetId, tableId);
    const sql = `SELECT * EXCEPT(rn) FROM (
                   SELECT *, ROW_NUMBER() OVER (
                     PARTITION BY CAST(DEAL_SHEET_ID AS STRING), CAST(PLACEMENT_ID AS STRING)
                     ORDER BY LAST_UPDATED DESC NULLS LAST
                   ) AS rn
                   FROM ${fqn}
                   WHERE ${keyPairs.join(" OR ")}
                 ) WHERE rn = 1`;
    const fullRows = await queryObjects(sql, group.length * 2);

    const fullByKey = new Map();
    for (const fr of fullRows) {
      const k = buildDealSheetPlacementCompositeKey(fr?.DEAL_SHEET_ID, fr?.PLACEMENT_ID);
      if (k) fullByKey.set(k, fr);
    }

    const rowsToInsert = [];
    for (const r of group) {
      const k = buildDealSheetPlacementCompositeKey(r.DEAL_SHEET_ID, r.PLACEMENT_ID);
      const full = k ? fullByKey.get(k) : null;
      if (!full) {
        logDetail(`[recruiter hierarchy moves] WARN full latest row not found placement=${r.PLACEMENT_ID} table=${tableId}`);
        continue;
      }
      const next = sanitizeRowForBigQueryStreamingInsert(full);
      for (const [col, val] of Object.entries(r.updatedFields)) {
        next[col] = val == null ? null : val;
      }
      next.LAST_UPDATED = nowIso;
      next.ID = randomUUID();
      rowsToInsert.push(next);
    }

    if (rowsToInsert.length === 0) continue;
    const result = await insertAll(rowsToInsert, { insertIdBase: 0, datasetId, tableId });
    appended += result.inserted;
    const hasErrors = result.errors && result.errors.length > 0;
    logDetail(
      `[recruiter hierarchy moves] [BigQuery insertAll] ${hasErrors ? "PARTIAL" : "OK"} table=${tableId} attempted=${result.attempted} inserted=${result.inserted}`
    );
  }

  return { appended, placements: withMoves.length };
}

/**
 * Canada / Locums: write each open placement's CURRENT recruiter chain onto its deal sheet.
 *
 * These domains have no inorganic hierarchy (see usesLiveRecruiterHierarchy): a person is
 * effective as soon as they are in the recruiter's chain. For every placement of `options.domain`
 * whose latest row is not hierarchy-frozen (ENDED / ENDED<30 / DID NOT START / DID NOT ACCEPT, same
 * stop as the health reconciliation), this
 * resolves the chain exactly as a fresh insert would — current directory snapshot, same
 * self-reference / duplicate-person vacate rules — and, when any managed field differs from the
 * stored one, appends a new version of the row with the chain replaced (via
 * applyRecruiterHierarchyMovesToDealSheet, so every other column is carried verbatim).
 *
 * A recruiter the directory cannot resolve yields no chain at all; that placement is skipped
 * rather than having its hierarchy wiped. SECONDARY_RECRUITER / SECONDARY_AM are never touched.
 *
 * @param {object} options - { datasetId, domain: "canada" | "locums" }
 * @param {object} [deps] - { queryFn, resolveFn, appendFn } for tests
 * @returns {Promise<{checked: number, changed: number, appended: number}>}
 */
async function applyLiveRecruiterHierarchyToDealSheet(options = {}, deps = {}) {
  const datasetId =
    typeof options.datasetId === "string" && options.datasetId.trim() !== ""
      ? options.datasetId.trim()
      : config.datasetId;
  const tableId = resolveActiveDealSheetTableIdForDomain(options.domain);
  if (!tableId) return { checked: 0, changed: 0, appended: 0 };

  const queryFn = deps.queryFn ?? queryObjects;
  const resolveFn = deps.resolveFn ?? applyDealRecruiterHierarchyForInsertRows;
  const appendFn = deps.appendFn ?? applyRecruiterHierarchyMovesToDealSheet;

  // Canada has no AVP role, so only fields its table actually has are read or written.
  const missing = resolveDealSheetMissingColumns(tableId);
  const fields = LIVE_MANAGED_HIERARCHY_FIELDS.filter((col) => !missing.has(col));
  const columns = [
    "DEAL_SHEET_ID",
    "PLACEMENT_ID",
    "PLACEMENT_STATUS",
    "DEAL_TYPE",
    "ASSIGNMENT_RECRUITER_EMAIL",
    "RECRUITER_EMP_NO",
    ...fields,
  ];
  const fqn = readableTableSql(config.projectId, datasetId, tableId);
  // Latest row per placement FIRST, then the frozen-status filter — filtering first would pick an
  // older, not-yet-ended version of a placement that has since ended.
  const sql = `SELECT * EXCEPT(rn) FROM (
                 SELECT ${columns.join(", ")},
                   ROW_NUMBER() OVER (
                     PARTITION BY CAST(DEAL_SHEET_ID AS STRING), CAST(PLACEMENT_ID AS STRING)
                     ORDER BY LAST_UPDATED DESC NULLS LAST
                   ) AS rn
                 FROM ${fqn}
                 WHERE DEAL_SHEET_ID IS NOT NULL AND PLACEMENT_ID IS NOT NULL
               )
               WHERE rn = 1
                 AND ${hierarchyOpenStatusSqlPredicate()}
                 AND UPPER(TRIM(IFNULL(DEAL_TYPE, ''))) IN ('DEAL', 'EXTENSION')
                 AND TRIM(IFNULL(ASSIGNMENT_RECRUITER_EMAIL, '')) != ''`;
  const stored = await queryFn(sql, 100000);
  if (!stored || stored.length === 0) return { checked: 0, changed: 0, appended: 0 };

  // Resolve on a copy with the hierarchy blanked, so it is filled exactly like a fresh insert and no
  // stale stored value can survive or trip the duplicate-person rule.
  const blanked = stored.map((row) => {
    const copy = { ...row };
    for (const col of DEAL_RECRUITER_HIERARCHY_FIELDS) copy[col] = null;
    return copy;
  });
  const resolved = await resolveFn(blanked, { currentChain: true }, deps);

  const updates = [];
  for (let i = 0; i < stored.length; i++) {
    const before = stored[i];
    const after = resolved[i] || {};
    // Nothing resolved = recruiter not in the directory. Skip rather than wipe the hierarchy.
    if (!fields.some((col) => !isEmptyDateFieldValue(after[col]))) continue;
    const differs = fields.some(
      (col) => normalizeForCompare(after[col]) !== normalizeForCompare(before[col])
    );
    if (!differs) continue;
    const updatedFields = {};
    for (const col of fields) {
      updatedFields[col] = isEmptyDateFieldValue(after[col]) ? null : after[col];
    }
    updates.push({
      srcTable: tableId,
      DEAL_SHEET_ID: before.DEAL_SHEET_ID,
      PLACEMENT_ID: before.PLACEMENT_ID,
      moves: ["LIVE_RECRUITER_HIERARCHY"],
      updatedFields,
    });
  }

  const appendResult = updates.length > 0
    ? await appendFn(updates, { datasetId })
    : { appended: 0 };
  logDetail(
    `[live recruiter hierarchy] domain=${options.domain} table=${tableId} checked=${stored.length} changed=${updates.length} appended=${appendResult.appended}`
  );
  return { checked: stored.length, changed: updates.length, appended: appendResult.appended };
}

/**
 * Merges recruiter-change, CSM-divergence, and recruiter-hierarchy-divergence candidates by
 * DEAL_SHEET_ID+PLACEMENT_ID so a placement with multiple signals in the same scan produces
 * exactly one log row.
 */
// @deprecated Superseded by resolveExtensionInorganicLogRows (run-rate sourced). Kept for tests.
function mergeInorganicHierarchyLogCandidates(recruiterCandidates, csmCandidates, recruiterHierarchyCandidates) {
  const byKey = new Map();
  const keyOf = (c) => buildDealSheetPlacementCompositeKey(c.DEAL_SHEET_ID, c.PLACEMENT_ID);

  for (const c of recruiterCandidates || []) {
    const key = keyOf(c);
    if (!key) continue;
    byKey.set(key, { ...c });
  }
  for (const c of csmCandidates || []) {
    const key = keyOf(c);
    if (!key) continue;
    const existing = byKey.get(key);
    if (existing) {
      byKey.set(key, { ...existing, csmDivergedLevels: c.csmDivergedLevels });
    } else {
      byKey.set(key, { ...c });
    }
  }
  for (const c of recruiterHierarchyCandidates || []) {
    const key = keyOf(c);
    if (!key) continue;
    const existing = byKey.get(key);
    if (existing) {
      byKey.set(key, { ...existing, recruiterHierarchyDiverged: c.recruiterHierarchyDiverged });
    } else {
      byKey.set(key, { ...c });
    }
  }
  return [...byKey.values()];
}

/**
 * Returns Map<"DEAL_SHEET_ID|PLACEMENT_ID", { latest, previous }> for placements whose latest
 * row's ASSIGNMENT_RECRUITER_EMAIL differs from the row before it (a recruiter reassignment).
 * Scans all active domain deal sheet tables (DEAL + EXTENSION). Feeds inorganic_hierarchy_logs
 * via buildInorganicHierarchyLogCandidate + resolveInorganicHierarchyLogRows.
 */
async function fetchDealSheetRecruiterChangePairsFromActive(options = {}) {
  const out = new Map();
  const datasetId =
    typeof options.datasetId === "string" && options.datasetId.trim() !== ""
      ? options.datasetId.trim()
      : config.datasetId;

  const unionParts = buildActiveChangeScanUnionParts(datasetId, options.domain ?? null);

  const sql = `WITH all_rows AS (
                 ${unionParts.join("\n                 UNION ALL\n                 ")}
               ),
               ranked AS (
                 SELECT
                   *,
                   ROW_NUMBER() OVER (
                     PARTITION BY CAST(DEAL_SHEET_ID AS STRING), CAST(PLACEMENT_ID AS STRING)
                     ORDER BY LAST_UPDATED DESC NULLS LAST
                   ) AS rn
                 FROM all_rows
               ),
               latest AS (SELECT * FROM ranked WHERE rn = 1),
               previous AS (SELECT * FROM ranked WHERE rn = 2),
               changed_keys AS (
                 SELECT DISTINCT
                   CAST(l.DEAL_SHEET_ID AS STRING) AS deal_sheet_id,
                   CAST(l.PLACEMENT_ID AS STRING) AS placement_id
                 FROM latest l
                 JOIN previous p
                   ON CAST(l.DEAL_SHEET_ID AS STRING) = CAST(p.DEAL_SHEET_ID AS STRING)
                  AND CAST(l.PLACEMENT_ID AS STRING) = CAST(p.PLACEMENT_ID AS STRING)
                 WHERE TRIM(IFNULL(l.ASSIGNMENT_RECRUITER_EMAIL, '')) != ''
                   AND LOWER(TRIM(IFNULL(l.ASSIGNMENT_RECRUITER_EMAIL, ''))) !=
                       LOWER(TRIM(IFNULL(p.ASSIGNMENT_RECRUITER_EMAIL, '')))
                   -- hierarchy is final once the latest row is ENDED / DNS / DNA (hierarchyFrozenStatus.js)
                   AND ${hierarchyOpenStatusSqlPredicate("l.PLACEMENT_STATUS")}
               )
               SELECT * FROM ranked
               WHERE rn <= 2
                 AND CAST(DEAL_SHEET_ID AS STRING) IN (SELECT deal_sheet_id FROM changed_keys)
                 AND CAST(PLACEMENT_ID AS STRING) IN (SELECT placement_id FROM changed_keys)`;

  const rows = await queryObjects(sql, 100000);
  for (const raw of rows) {
    const key = buildDealSheetPlacementCompositeKey(raw?.DEAL_SHEET_ID, raw?.PLACEMENT_ID);
    if (!key) continue;
    const rn = Number(raw.rn);
    const cleaned = stripRateChangeHistoryMetaFields(raw);
    if (!out.has(key)) out.set(key, { latest: null, previous: null });
    const slot = out.get(key);
    if (rn === 1) slot.latest = cleaned;
    else if (rn === 2) slot.previous = cleaned;
  }

  for (const [key, pair] of [...out.entries()]) {
    if (!pair.latest || !pair.previous) out.delete(key);
  }

  logDetail(
    `[inorganic hierarchy logs] fetchDealSheetRecruiterChangePairsFromActive dataset=${datasetId} pairs=${out.size}`
  );
  return out;
}

/**
 * Pure candidate extraction from a recruiter-change pair. Returns null when the pair doesn't
 * actually represent a recruiter change (defensive re-check; callers normally already filtered).
 * Used by syncInorganicHierarchyLogsFromBigQuery for DEAL and EXTENSION recruiter reassignments.
 */
function buildInorganicHierarchyLogCandidate(latestRow, previousRow) {
  if (!latestRow || !previousRow) return null;
  const newEmail = latestRow.ASSIGNMENT_RECRUITER_EMAIL == null
    ? ""
    : String(latestRow.ASSIGNMENT_RECRUITER_EMAIL).trim();
  const oldEmailNorm = previousRow.ASSIGNMENT_RECRUITER_EMAIL == null
    ? ""
    : String(previousRow.ASSIGNMENT_RECRUITER_EMAIL).trim().toLowerCase();
  if (!newEmail || newEmail.toLowerCase() === oldEmailNorm) return null;

  const dealType = normalizeDealTypeKey(latestRow.DEAL_TYPE);
  // The new recruiter's chain is read as of the day the recruiter CHANGED — the latest row is the
  // first one carrying the new recruiter. Not NEW_HIRE_DATE / EXTENSION_DATE: those are when the
  // placement was booked, and the recruiter's team can have changed since. Placement 1455552
  // (2026-09): Robin Kumar -> Vance Tyson on 09-14, both under RM Ajay Kumar, but read at the
  // EXTENSION_DATE (04-22) Vance was still under Nitish Sharma, which logged a fake inorganic RM.
  const changedAt = latestRow.LAST_UPDATED;
  return {
    DEAL_SHEET_ID: latestRow.DEAL_SHEET_ID ?? null,
    PLACEMENT_ID: latestRow.PLACEMENT_ID ?? null,
    PLACEMENT_STATUS: latestRow.PLACEMENT_STATUS ?? null,
    CANDIDATE_NAME: latestRow.CANDIDATE_NAME ?? null,
    CANDIDATE_ID: latestRow.CANDIDATE_ID ?? null,
    DEAL_TYPE: dealType,
    anchorDate:
      changedAt != null && typeof changedAt === "object" && "value" in changedAt ? changedAt.value : changedAt ?? null,
    newRecruiterEmail: newEmail,
  };
}

/**
 * After resolving a new recruiter's live chain into INORGANIC_* columns, drop any slot that already
 * matches the frozen organic hierarchy on the deal sheet (same role, same emp-no or same name).
 * If no divergent hierarchy slots remain, hasDivergence=false → caller should skip the insert
 * (same hierarchy = no inorganic change; INORGANIC_RECRUITER alone is not enough).
 *
 * @param {object} inorganicRow - row shaped like inorganic_hierarchy_logs
 * @param {object|null|undefined} frozenDealSheetRow - latest deal-sheet row (organic TL/RM/AM/…)
 * @returns {{ row: object, hasDivergence: boolean }}
 */
function filterInorganicHierarchyAgainstFrozenOrganic(inorganicRow, frozenDealSheetRow) {
  if (!inorganicRow || typeof inorganicRow !== "object") {
    return { row: inorganicRow, hasDivergence: false };
  }
  const frozen = frozenDealSheetRow && typeof frozenDealSheetRow === "object" ? frozenDealSheetRow : {};
  const next = { ...inorganicRow };
  let hasDivergence = false;

  const normEmp = (v) => {
    if (v == null) return "";
    const s = String(v).trim().toUpperCase();
    return s === "" || s === "NA" ? "" : s;
  };
  const normName = (v) => {
    if (v == null) return "";
    const s = String(v).trim().toLowerCase().replace(/\s+/g, " ");
    return s === "" || s === "na" ? "" : s;
  };

  for (const designation of Object.keys(DESIGNATION_TO_INORGANIC_LOG_COLUMN)) {
    const inorganicTarget = DESIGNATION_TO_INORGANIC_LOG_COLUMN[designation];
    const organicTarget = DEAL_RECRUITER_HIERARCHY_TARGETS.find((t) => t.column === designation);
    if (!inorganicTarget || !organicTarget) continue;

    const inorgEmp = normEmp(next[inorganicTarget.empNoColumn]);
    const inorgName = normName(next[inorganicTarget.column]);
    // Empty inorganic slot — nothing to keep or clear.
    if (!inorgEmp && !inorgName) continue;

    const orgEmp = normEmp(frozen[organicTarget.empNoColumn]);
    const orgName = normName(frozen[organicTarget.column]);

    const sameByEmp = inorgEmp !== "" && orgEmp !== "" && inorgEmp === orgEmp;
    const sameByName = !sameByEmp && inorgName !== "" && orgName !== "" && inorgName === orgName;
    if (sameByEmp || sameByName) {
      next[inorganicTarget.column] = null;
      next[inorganicTarget.empNoColumn] = null;
      continue;
    }
    hasDivergence = true;
  }

  // POC was derived from the full live chain; recompute from remaining divergent slots only.
  if (hasDivergence) {
    const prevPocEmp = next.INORGANIC_DELIVERY_POC_EMP_NO;
    const picked = pickPocForRow(next, INORGANIC_DELIVERY_POC_PRIORITY);
    if (picked) {
      next.INORGANIC_DELIVERY_POC = picked.name;
      next.INORGANIC_DELIVERY_POC_EMP_NO = picked.empNo;
      if (picked.isRecruiter) {
        next.INORGANIC_DELIVERY_POC_EMAIL = next.RECRUITER_EMAIL_ID ?? null;
      } else if (
        prevPocEmp != null &&
        String(prevPocEmp).trim() === String(picked.empNo ?? "").trim()
      ) {
        // Non-recruiter: keep previously resolved email when the same emp remains POC.
      } else {
        next.INORGANIC_DELIVERY_POC_EMAIL = null;
      }
    } else {
      next.INORGANIC_DELIVERY_POC = null;
      next.INORGANIC_DELIVERY_POC_EMP_NO = null;
      next.INORGANIC_DELIVERY_POC_EMAIL = null;
    }
  } else {
    next.INORGANIC_DELIVERY_POC = null;
    next.INORGANIC_DELIVERY_POC_EMP_NO = null;
    next.INORGANIC_DELIVERY_POC_EMAIL = null;
  }

  return { row: next, hasDivergence };
}

/**
 * Person columns that make someone an ORGANIC owner of a contract: the recruiter, every managed /
 * secondary hierarchy role, and the delivery POC. Read off every deal-sheet and run-rate row of the
 * contract (see fetchContractOrganicOwnersForInorganicRows).
 */
const CONTRACT_ORGANIC_OWNER_COLUMNS = Object.freeze([
  { column: "ASSIGNMENT_RECRUITER", empNoColumn: "RECRUITER_EMP_NO" },
  ...DEAL_RECRUITER_HIERARCHY_TARGETS,
  { column: "DELIVERY_POC", empNoColumn: "DELIVERY_POC_EMP_NO" },
]);

/** Every INORGANIC_* person slot of a log row, recruiter included. */
const INORGANIC_LOG_PERSON_SLOTS = Object.freeze([
  { column: "INORGANIC_RECRUITER", empNoColumn: "INORGANIC_RECRUITER_EMP_NO" },
  ...Object.values(DESIGNATION_TO_INORGANIC_LOG_COLUMN),
]);

/** A person's name as a match key: cluster suffix off, whitespace collapsed, lowercased; "" for NA. */
function contractOwnerNameKey(value) {
  const s = normalizeHierarchyPersonName(value).replace(/\s+/g, " ");
  return s === "na" ? "" : s;
}

/** A person's emp-no as a match key; "" for blank / NA. */
function contractOwnerEmpKey(value) {
  const s = normalizeHierarchyEmpNo(value);
  return s === "NA" ? "" : s;
}

/**
 * Everyone who ever held an organic role on the CONTRACT behind each inorganic log row.
 *
 * Inorganic means "joined the placement's chain after its hierarchy was frozen". A person who
 * already owned the contract organically — in any role, on any of its placements — is not that, even
 * when they now sit in a different role. Live case (Tobin Jacob, PLACEMENT_ID 1465523, CHC22164,
 * Aug 2026): Anup Bhel was the contract's recruiter, was promoted to Director, and the new
 * recruiter's live chain then put him in INORGANIC_ASSOCIATE_GROUP_DIRECTOR / INORGANIC_DELIVERY_POC.
 * The deal sheet carries only the CURRENT recruiter from Nexus, so the frozen-organic filter (same
 * role, same person) could not see that he had owned the contract all along.
 *
 * Keyed by CONTRACT_ID, not placement: every placement of the contract (DEAL + EXTENSIONs, the
 * active deal sheet and the run-rate, which holds the pre-deal-sheet history) contributes.
 * A row whose placement has no CONTRACT_ID gets no entry, so nothing is dropped for it.
 *
 * @param {object[]} logRows - inorganic_hierarchy_logs-shaped rows (need DEAL_SHEET_ID, PLACEMENT_ID)
 * @param {object} [options] - { datasetId, domain }
 * @param {object} [deps] - { queryFn }
 * @returns {Promise<Map<string, {empNos: Set<string>, names: Set<string>}>>} "<dsid>|<pid>" -> owners
 */
async function fetchContractOrganicOwnersForInorganicRows(logRows, options = {}, deps = {}) {
  const out = new Map();
  if (!logRows || logRows.length === 0) return out;

  const datasetId =
    typeof options.datasetId === "string" && options.datasetId.trim() !== ""
      ? options.datasetId.trim()
      : config.datasetId;
  const activeTableId = resolveActiveDealSheetTableIdForDomain(options.domain ?? "health");
  const runrateTableId = resolveRunrateTableIdForDealSheetTable(activeTableId);
  const activeFqn = readableTableSql(config.projectId, datasetId, activeTableId);
  const runrateFqn = readableTableSql(config.projectId, datasetId, runrateTableId);
  const queryFn = deps.queryFn ?? queryObjects;

  const pairs = new Map();
  for (const row of logRows) {
    const ds = row?.DEAL_SHEET_ID == null ? "" : String(row.DEAL_SHEET_ID).trim();
    const pid = row?.PLACEMENT_ID == null ? "" : String(row.PLACEMENT_ID).trim();
    if (ds && pid) pairs.set(`${ds}|${pid}`, { ds, pid });
  }
  if (pairs.size === 0) return out;

  // Placement -> contract. Any row of the placement carrying an id will do: CONTRACT_ID is
  // immutable once assigned (applyContractIdCarryForward).
  const contractByPair = new Map();
  const pairList = [...pairs.values()];
  const chunkSize = 500;
  for (let i = 0; i < pairList.length; i += chunkSize) {
    const structs = pairList
      .slice(i, i + chunkSize)
      .map(({ ds, pid }) => `STRUCT('${escapeSqlString(ds)}' AS ds, '${escapeSqlString(pid)}' AS pid)`);
    const sql = `
      WITH wanted AS (SELECT * FROM UNNEST([${structs.join(", ")}]))
      SELECT w.ds, w.pid, ANY_VALUE(TRIM(d.CONTRACT_ID)) AS contract_id
      FROM wanted w
      JOIN ${activeFqn} d
        ON CAST(d.DEAL_SHEET_ID AS STRING) = w.ds AND CAST(d.PLACEMENT_ID AS STRING) = w.pid
      WHERE d.CONTRACT_ID IS NOT NULL AND TRIM(d.CONTRACT_ID) != ''
      GROUP BY w.ds, w.pid
    `;
    for (const r of (await queryFn(sql)) || []) {
      const contractId = r?.contract_id == null ? "" : String(r.contract_id).trim();
      if (contractId) contractByPair.set(`${r.ds}|${r.pid}`, contractId);
    }
  }
  if (contractByPair.size === 0) return out;

  // Contract -> every organic owner, from the deal sheet and the run-rate alike.
  const ownerCols = CONTRACT_ORGANIC_OWNER_COLUMNS.flatMap(({ column, empNoColumn }) => [
    `CAST(${column} AS STRING) AS ${column}`,
    `CAST(${empNoColumn} AS STRING) AS ${empNoColumn}`,
  ]).join(", ");
  const ownersByContract = new Map();
  const contractList = [...new Set(contractByPair.values())];
  for (let i = 0; i < contractList.length; i += chunkSize) {
    const inList = contractList
      .slice(i, i + chunkSize)
      .map((c) => `'${escapeSqlString(c)}'`)
      .join(", ");
    const sql = `
      SELECT TRIM(CONTRACT_ID) AS contract_id, ${ownerCols} FROM ${activeFqn} WHERE TRIM(CONTRACT_ID) IN (${inList})
      UNION ALL
      SELECT TRIM(CONTRACT_ID) AS contract_id, ${ownerCols} FROM ${runrateFqn} WHERE TRIM(CONTRACT_ID) IN (${inList})
    `;
    for (const r of (await queryFn(sql)) || []) {
      const contractId = r?.contract_id == null ? "" : String(r.contract_id).trim();
      if (!contractId) continue;
      let owners = ownersByContract.get(contractId);
      if (!owners) {
        owners = { empNos: new Set(), names: new Set() };
        ownersByContract.set(contractId, owners);
      }
      for (const { column, empNoColumn } of CONTRACT_ORGANIC_OWNER_COLUMNS) {
        const emp = contractOwnerEmpKey(r[empNoColumn]);
        const name = contractOwnerNameKey(r[column]);
        if (emp) owners.empNos.add(emp);
        if (name) owners.names.add(name);
      }
    }
  }

  for (const [pairKey, contractId] of contractByPair) {
    const owners = ownersByContract.get(contractId);
    if (owners) out.set(pairKey, owners);
  }
  return out;
}

/**
 * Clear every INORGANIC_* slot held by one of the contract's organic owners, then re-pick the
 * INORGANIC_DELIVERY_POC from what is left. Emp-no matches first; the name is the fallback because
 * the run-rate's recruiter column often has a name and no emp-no.
 *
 * keep=false when the row no longer carries a hierarchy signal: every hierarchy slot it had was an
 * organic owner. A row that never had a hierarchy slot (run-rate INORGANIC_RECRUITER only) keeps
 * the recruiter rule it had before — kept while that recruiter is not an organic owner.
 *
 * @param {object} row - inorganic_hierarchy_logs-shaped row
 * @param {{empNos: Set<string>, names: Set<string>}|null|undefined} owners
 * @returns {{row: object, keep: boolean, dropped: number}}
 */
function dropContractOrganicOwnersFromInorganicRow(row, owners) {
  if (!row || typeof row !== "object" || !owners) return { row, keep: true, dropped: 0 };

  const isOwner = (slot, source) => {
    const emp = contractOwnerEmpKey(source[slot.empNoColumn]);
    if (emp && owners.empNos.has(emp)) return true;
    const name = contractOwnerNameKey(source[slot.column]);
    return name !== "" && owners.names.has(name);
  };
  const hasPerson = (slot, source) =>
    contractOwnerEmpKey(source[slot.empNoColumn]) !== "" || contractOwnerNameKey(source[slot.column]) !== "";
  const hierarchySlots = Object.values(DESIGNATION_TO_INORGANIC_LOG_COLUMN);

  const next = { ...row };
  let dropped = 0;
  for (const slot of INORGANIC_LOG_PERSON_SLOTS) {
    if (!hasPerson(slot, next) || !isOwner(slot, next)) continue;
    next[slot.column] = null;
    next[slot.empNoColumn] = null;
    dropped++;
  }
  if (dropped === 0) return { row, keep: true, dropped: 0 };

  const pocSlot = { column: "INORGANIC_DELIVERY_POC", empNoColumn: "INORGANIC_DELIVERY_POC_EMP_NO" };
  if (hasPerson(pocSlot, next) && isOwner(pocSlot, next)) {
    const picked = pickPocForRow(next, INORGANIC_DELIVERY_POC_PRIORITY);
    next.INORGANIC_DELIVERY_POC = picked ? picked.name : null;
    next.INORGANIC_DELIVERY_POC_EMP_NO = picked ? picked.empNo : null;
    // The email belonged to the dropped POC; a new pick's email is not resolved here.
    next.INORGANIC_DELIVERY_POC_EMAIL = null;
  }

  const hadHierarchy = hierarchySlots.some((slot) => hasPerson(slot, row));
  const keep = hadHierarchy
    ? hierarchySlots.some((slot) => hasPerson(slot, next))
    : hasPerson(INORGANIC_LOG_PERSON_SLOTS[0], next);
  return { row: next, keep, dropped };
}

/**
 * Last gate before inorganic_hierarchy_logs is written: strip the contract's organic owners from
 * every candidate row (see fetchContractOrganicOwnersForInorganicRows) and drop the rows left with
 * no signal. A POC re-picked here gets its email from the directory, as the row builders do.
 *
 * @param {object[]} rows
 * @param {object} [options] - { datasetId, domain }
 * @param {object} [deps] - { ownersFetchFn, fetchEmailsFn, queryFn }
 * @returns {Promise<{rows: object[], droppedRows: number, droppedSlots: number}>}
 */
async function applyContractOrganicOwnerFilterToInorganicRows(rows, options = {}, deps = {}) {
  if (!rows || rows.length === 0) return { rows: rows || [], droppedRows: 0, droppedSlots: 0 };

  const ownersFetchFn = deps.ownersFetchFn ?? fetchContractOrganicOwnersForInorganicRows;
  const ownersByPair = await ownersFetchFn(rows, options, { queryFn: deps.queryFn });

  const kept = [];
  const needsEmail = [];
  let droppedRows = 0;
  let droppedSlots = 0;
  for (const row of rows) {
    const pairKey = `${String(row?.DEAL_SHEET_ID ?? "").trim()}|${String(row?.PLACEMENT_ID ?? "").trim()}`;
    const result = dropContractOrganicOwnersFromInorganicRow(row, ownersByPair.get(pairKey));
    droppedSlots += result.dropped;
    if (!result.keep) {
      droppedRows++;
      continue;
    }
    kept.push(result.row);
    if (result.dropped > 0 && result.row.INORGANIC_DELIVERY_POC_EMP_NO && !result.row.INORGANIC_DELIVERY_POC_EMAIL) {
      needsEmail.push(result.row);
    }
  }

  if (needsEmail.length > 0) {
    const fetchEmailsFn = deps.fetchEmailsFn ?? fetchDeliveryPocEmails;
    const { byEmp } = await fetchEmailsFn(
      needsEmail.map((r) => String(r.INORGANIC_DELIVERY_POC_EMP_NO).trim()),
      []
    );
    for (const row of needsEmail) {
      const emp = String(row.INORGANIC_DELIVERY_POC_EMP_NO).trim();
      if (byEmp.has(emp)) row.INORGANIC_DELIVERY_POC_EMAIL = byEmp.get(emp);
    }
  }

  return { rows: kept, droppedRows, droppedSlots };
}

/** INORGANIC_* name columns for the 8 recruiter-hierarchy designations, used in the dedupe key. */
const INORGANIC_HIERARCHY_DEDUPE_COLUMNS = [
  "INORGANIC_ACCOUNT_MANAGER",
  "INORGANIC_ASSOCIATE_AM",
  "INORGANIC_RM",
  "INORGANIC_TL",
  "INORGANIC_ATL",
  "INORGANIC_ASSOCIATE_GROUP_DIRECTOR",
  "INORGANIC_DELIVERY_DIRECTOR",
  "INORGANIC_AVP",
  "INORGANIC_VP_SR_VP",
];
const INORGANIC_HIERARCHY_DEDUPE_ALL_BLANK = INORGANIC_HIERARCHY_DEDUPE_COLUMNS.map(() => "").join(",");

/** Dedupe key for the inorganic hierarchy log: same placement + same signal values never logged twice. */
function buildInorganicHierarchyLogDedupeKey(row) {
  const dsid = row?.DEAL_SHEET_ID == null ? "" : String(row.DEAL_SHEET_ID).trim();
  const pid = row?.PLACEMENT_ID == null ? "" : String(row.PLACEMENT_ID).trim();
  if (!dsid || !pid) return "";
  const email = row?.RECRUITER_EMAIL_ID == null ? "" : String(row.RECRUITER_EMAIL_ID).trim().toLowerCase();
  const csmPart = ["INORGANIC_LEVEL_2_CSM", "INORGANIC_LEVEL_3_CSM", "INORGANIC_LEVEL_4_CSM"]
    .map((col) => (row?.[col] == null ? "" : String(row[col]).trim().toLowerCase()))
    .join(",");
  const hierarchyPart = INORGANIC_HIERARCHY_DEDUPE_COLUMNS
    .map((col) => (row?.[col] == null ? "" : String(row[col]).trim().toLowerCase()))
    .join(",");
  // A row with no signal at all (no recruiter change, no CSM divergence, no hierarchy divergence)
  // has nothing worth deduping on its own identity — fall back to empty so callers skip it rather
  // than colliding on an ambiguous key shared by every no-signal row.
  if (!email && csmPart === ",," && hierarchyPart === INORGANIC_HIERARCHY_DEDUPE_ALL_BLANK) return "";
  return `${dsid}|${pid}|${email}|${csmPart}|${hierarchyPart}`;
}

/**
 * One recruiter change of one placement: "rc|<PLACEMENT_ID>|<new recruiter email>", or "" for a row
 * that is not a recruiter change (no RECRUITER_EMAIL_ID). PLACEMENT_ID only, because the RR
 * dashboard keeps one row per placement and may not carry DEAL_SHEET_ID.
 */
function buildInorganicRecruiterChangeKey(row) {
  const pid = row?.PLACEMENT_ID == null ? "" : String(row.PLACEMENT_ID).trim();
  const email = row?.RECRUITER_EMAIL_ID == null ? "" : String(row.RECRUITER_EMAIL_ID).trim().toLowerCase();
  return pid && email ? `rc|${pid}|${email}` : "";
}

/**
 * Returns Set of dedupe keys ("<DEAL_SHEET_ID>|<PLACEMENT_ID>|<recruiter email>|<csm levels>|
 * <hierarchy designations>") already present in the log table, plus one recruiter-change key
 * (buildInorganicRecruiterChangeKey) per row that records a recruiter change.
 */
async function fetchExistingInorganicHierarchyLogKeysSet(candidates, options = {}, deps = {}) {
  const out = new Set();
  if (!candidates || candidates.length === 0) return out;

  const { datasetId, tableId } = resolveBqDatasetTable(options);
  const placementIds = [];
  const seen = new Set();
  for (const c of candidates) {
    const pid = c?.PLACEMENT_ID == null ? "" : String(c.PLACEMENT_ID).trim();
    if (!pid || seen.has(pid)) continue;
    seen.add(pid);
    placementIds.push(pid);
  }
  if (placementIds.length === 0) return out;

  const chunkSize = 500;
  for (let i = 0; i < placementIds.length; i += chunkSize) {
    const chunk = placementIds.slice(i, i + chunkSize);
    const inList = chunk.map((v) => `'${escapeSqlString(v)}'`).join(", ");
    const sql = `SELECT DEAL_SHEET_ID, PLACEMENT_ID, RECRUITER_EMAIL_ID,
                        INORGANIC_LEVEL_2_CSM, INORGANIC_LEVEL_3_CSM, INORGANIC_LEVEL_4_CSM,
                        ${INORGANIC_HIERARCHY_DEDUPE_COLUMNS.join(", ")}
                 FROM ${readableTableSql(config.projectId, datasetId, tableId)}
                 WHERE CAST(PLACEMENT_ID AS STRING) IN (${inList})`;
    const rows = await (deps.queryFn ?? queryObjects)(sql, chunk.length * 5);
    for (const row of rows) {
      const key = buildInorganicHierarchyLogDedupeKey(row);
      if (key) out.add(key);
      const changeKey = buildInorganicRecruiterChangeKey(row);
      if (changeKey) out.add(changeKey);
    }
  }
  return out;
}

/**
 * Resolves full inorganic_hierarchy_logs rows for a batch of recruiter-change candidates (see
 * buildInorganicHierarchyLogCandidate). For each candidate: looks up the new recruiter in
 * directory_employees (RECRUITER_NAME), then their manager chain in directory_employee_hierarchy
 * (snapshot on/after the candidate's anchor date — the day the recruiter changed — else latest
 * available), matching each level's title to a known designation (see
 * DESIGNATION_TO_INORGANIC_LOG_COLUMN). The recruiter is never written to INORGANIC_RECRUITER: they
 * are the assignment recruiter, and the change is logged in ownership_change_logs.
 * Callers should then filter against frozen organic hierarchy via
 * filterInorganicHierarchyAgainstFrozenOrganic before insert.
 * @param {object[]} candidates
 * @returns {Promise<object[]>}
 */
async function resolveInorganicHierarchyLogRows(candidates, options = {}, deps = {}) {
  if (!candidates || candidates.length === 0) return [];

  const directoryFetchFn = deps.directoryFetchFn ?? fetchEmployeeDirectoryByEmails;
  const hierarchyFetchFn = deps.hierarchyFetchFn ?? fetchHierarchyLevelChainsByKey;

  const recruiterCandidateIndexes = [];
  const emails = [];
  const emailSeen = new Set();
  candidates.forEach((c, index) => {
    if (!c.newRecruiterEmail) return;
    recruiterCandidateIndexes.push(index);
    const norm = c.newRecruiterEmail.toLowerCase();
    if (emailSeen.has(norm)) return;
    emailSeen.add(norm);
    emails.push(norm);
  });
  // Never forward `options` — see the same note in fetchDealRecruiterHierarchyByPlacementId.
  const directoryByEmail = emails.length > 0 ? await directoryFetchFn(emails) : new Map();

  const targets = [];
  for (const index of recruiterCandidateIndexes) {
    const c = candidates[index];
    const directoryEntry = directoryByEmail.get(c.newRecruiterEmail.toLowerCase());
    if (!directoryEntry?.externalId) continue;
    targets.push({ key: String(index), externalId: directoryEntry.externalId, anchorDate: c.anchorDate });
  }
  const levelsByKey = targets.length > 0 ? await hierarchyFetchFn(targets) : new Map();

  const nowIso = new Date().toISOString();
  const todayDate = nowIso.slice(0, 10);

  const rows = candidates.map((c, index) => {
    const directoryEntry = c.newRecruiterEmail
      ? directoryByEmail.get(c.newRecruiterEmail.toLowerCase())
      : null;
    const row = {
      LAST_UPDATED: nowIso,
      PLACEMENT_ID: c.PLACEMENT_ID,
      PLACEMENT_STATUS: c.PLACEMENT_STATUS,
      DEAL_SHEET_ID: c.DEAL_SHEET_ID,
      CANDIDATE_NAME: c.CANDIDATE_NAME,
      CANDIDATE_ID: c.CANDIDATE_ID,
      OWNERSHIP_EFFECTIVE_DATE: todayDate,
      RECRUITER_EMAIL_ID: c.newRecruiterEmail ?? null,
      RECRUITER_NAME: directoryEntry?.nameFull ?? null,
      INORGANIC_RECRUITER: null,
      INORGANIC_RECRUITER_EMP_NO: null,
    };

    const levelRows = levelsByKey.get(String(index));
    if (levelRows) {
      const filledColumns = new Set();
      for (const levelRow of levelRows) {
        const designation = resolveHierarchyColumnForTitle(levelRow?.manager_title);
        if (!designation || filledColumns.has(designation)) continue;
        const target = DESIGNATION_TO_INORGANIC_LOG_COLUMN[designation];
        if (!target) continue;
        const name = normalizeExtensionRunrateBackfillValue(levelRow?.manager_name);
        const empNo = normalizeExtensionRunrateBackfillValue(levelRow?.manager_employee_id);
        if (name == null && empNo == null) continue;
        filledColumns.add(designation);
        row[target.column] = name;
        row[target.empNoColumn] = empNo;
      }
    }

    if (c.csmDivergedLevels) {
      for (const [levelColumn, value] of Object.entries(c.csmDivergedLevels)) {
        const inorganicColumn = CSM_LEVEL_TO_INORGANIC_COLUMN[levelColumn];
        if (inorganicColumn) row[inorganicColumn] = value ?? null;
      }
    }

    if (c.recruiterHierarchyDiverged) {
      for (const [designation, divergedValue] of Object.entries(c.recruiterHierarchyDiverged)) {
        const target = DESIGNATION_TO_INORGANIC_LOG_COLUMN[designation];
        if (!target) continue;
        row[target.column] = divergedValue?.name ?? null;
        row[target.empNoColumn] = divergedValue?.empNo ?? null;
      }
    }

    return row;
  });

  // INORGANIC_DELIVERY_POC = highest-seniority person present in the recruiter's live chain (same
  // priority as the deal-sheet DELIVERY_POC). Name + emp-no picked synchronously; email resolved from
  // directory by emp-no (recruiter POC uses its own RECRUITER_EMAIL_ID).
  const pocByRowIndex = new Map();
  const pocEmpNos = [];
  rows.forEach((row, i) => {
    const picked = pickPocForRow(row, INORGANIC_DELIVERY_POC_PRIORITY);
    if (!picked) return;
    pocByRowIndex.set(i, picked);
    row.INORGANIC_DELIVERY_POC = picked.name;
    row.INORGANIC_DELIVERY_POC_EMP_NO = picked.empNo;
    if (!picked.isRecruiter && picked.empNo) pocEmpNos.push(picked.empNo);
  });
  if (pocByRowIndex.size > 0) {
    const fetchEmailsFn = deps.fetchEmailsFn ?? fetchDeliveryPocEmails;
    const { byEmp } = await fetchEmailsFn(pocEmpNos, []);
    rows.forEach((row, i) => {
      const picked = pocByRowIndex.get(i);
      if (!picked) return;
      if (picked.isRecruiter) {
        row.INORGANIC_DELIVERY_POC_EMAIL = row.RECRUITER_EMAIL_ID ?? null;
      } else if (picked.empNo && byEmp.has(picked.empNo)) {
        row.INORGANIC_DELIVERY_POC_EMAIL = byEmp.get(picked.empNo);
      } else {
        row.INORGANIC_DELIVERY_POC_EMAIL = null;
      }
    });
  }

  return rows;
}

/**
 * Latest active-table row per placement for DEAL_TYPE = EXTENSION (fields needed to seed inorganic
 * from run-rate). One row per DEAL_SHEET_ID + PLACEMENT_ID (newest LAST_UPDATED).
 * @param {object} [options] - { datasetId, domain } — `domain` scopes the scan to one domain's table
 *   (see buildActiveChangeScanUnionParts); omit for all three.
 * @param {object} [deps] - { queryFn }
 * @returns {Promise<object[]>}
 */
async function fetchActiveExtensionRowsForInorganic(options = {}, deps = {}) {
  const datasetId =
    typeof options.datasetId === "string" && options.datasetId.trim() !== ""
      ? options.datasetId.trim()
      : config.datasetId;
  const queryFn = deps.queryFn ?? queryObjects;
  const tableIds = options.domain
    ? [resolveActiveDealSheetTableIdForDomain(options.domain)]
    : ACTIVE_DEAL_SHEET_TABLE_IDS;

  const cols = [
    "DEAL_SHEET_ID",
    "PLACEMENT_ID",
    "LAST_UPDATED",
    "DEAL_TYPE",
    "PLACEMENT_STATUS",
    "CANDIDATE_NAME",
    "CANDIDATE_ID",
    "SKU_NUMBER",
    "CONTRACT_ID",
  ];
  const columnList = cols.join(", ");
  const unionParts = tableIds.map((tableId) => {
    const fqn = readableTableSql(config.projectId, datasetId, tableId);
    return `SELECT ${columnList} FROM ${fqn}
            WHERE DEAL_SHEET_ID IS NOT NULL AND PLACEMENT_ID IS NOT NULL
              AND UPPER(TRIM(IFNULL(DEAL_TYPE, ''))) = 'EXTENSION'`;
  });

  // Latest row per placement first, then the frozen-status filter (ENDED / DNS / DNA: no new
  // inorganic rows), so an older not-yet-ended version is never picked instead.
  const sql = `WITH all_rows AS (
                 ${unionParts.join("\n                 UNION ALL\n                 ")}
               )
               SELECT * EXCEPT(rn) FROM (
                 SELECT *, ROW_NUMBER() OVER (
                   PARTITION BY CAST(DEAL_SHEET_ID AS STRING), CAST(PLACEMENT_ID AS STRING)
                   ORDER BY LAST_UPDATED DESC NULLS LAST
                 ) AS rn
                 FROM all_rows
               )
               WHERE rn = 1
                 AND ${hierarchyOpenStatusSqlPredicate()}`;
  return await queryFn(sql, 100000);
}

/**
 * Runrate INORGANIC_* name columns -> the designation key used to resolve status/remap.
 * `designation` is a DESIGNATION_TO_INORGANIC_LOG_COLUMN key.
 *
 * INORGANIC_RECRUITER is deliberately NOT read, even when the RR team fills it on the run-rate: the
 * recruiter is the placement's assignment recruiter, never an inorganic person, and a recruiter
 * change is recorded in ownership_change_logs (business rule, 2026-10-02).
 */
const RUNRATE_INORGANIC_SOURCE_COLUMNS = [
  { runrateCol: "INORGANIC_ACCOUNT_MANAGER", designation: "ACCOUNT_MANAGER" },
  { runrateCol: "INORGANIC_ASSOCIATE_AM", designation: "ASSOCIATE_AM" },
  { runrateCol: "INORGANIC_RM", designation: "RM" },
  { runrateCol: "INORGANIC_TL", designation: "TEAM_LEAD" },
  { runrateCol: "INORGANIC_ATL", designation: "ATL" },
  { runrateCol: "INORGANIC_ASSOCIATE_GROUP_DIRECTOR", designation: "ASSOCIATE_DELIVERY_DIRECTOR" },
  { runrateCol: "INORGANIC_DELIVERY_DIRECTOR", designation: "DELIVERY_DIRECTOR" },
  { runrateCol: "INORGANIC_VP_SR_VP", designation: "VP" },
];

/** Treat null / blank / "NA" runrate inorganic values as absent. */
function realInorganicName(value) {
  const v = normalizeExtensionRunrateBackfillValue(value);
  if (v == null) return null;
  return String(v).trim().toUpperCase() === "NA" ? null : String(v).trim();
}

/**
 * Read the INORGANIC_* names from the domain run-rate table for a batch of EXTENSION rows, matched by
 * CANDIDATE_ID + SKU_NUMBER. For each placement the latest matching runrate row (by
 * EXTENSION_START_DATE, then START_DATE) that carries any inorganic value wins.
 * @param {object[]} extRows - active EXTENSION deal-sheet rows (need PLACEMENT_ID, CANDIDATE_ID, SKU_NUMBER)
 * @param {object} [options] - { datasetId, tableId/runrateTableId }
 * @param {object} [deps] - { queryFn }
 * @returns {Promise<Map<string, object>>} PLACEMENT_ID string -> { <runrateCol>: name }
 */
async function fetchRunrateInorganicForExtensions(extRows, options = {}, deps = {}) {
  const out = new Map();
  if (!extRows || extRows.length === 0) return out;

  const eligible = extRows.filter((r) => {
    const pid = r?.PLACEMENT_ID;
    const nexus = r?.CANDIDATE_ID;
    const sku = r?.SKU_NUMBER;
    return (
      pid != null && String(pid).trim() !== "" &&
      nexus != null && String(nexus).trim() !== "" &&
      sku != null && String(sku).trim() !== ""
    );
  });
  if (eligible.length === 0) return out;

  const datasetId =
    typeof options.datasetId === "string" && options.datasetId.trim() !== ""
      ? options.datasetId.trim()
      : config.datasetId;
  const runrateTableId =
    typeof options.runrateTableId === "string" && options.runrateTableId.trim() !== ""
      ? options.runrateTableId.trim()
      : resolveRunrateTableIdForDealSheetTable(options.tableId);
  const runrateFqn = readableTableSql(config.projectId, datasetId, runrateTableId);
  const queryFn = deps.queryFn ?? queryObjects;

  const nameCols = RUNRATE_INORGANIC_SOURCE_COLUMNS.map((c) => c.runrateCol);
  const nonNullPredicate = nameCols.map((c) => `${c} IS NOT NULL`).join(" OR ");
  const selectCols = [
    "CAST(CANDIDATE_ID AS STRING) AS nexus",
    "CAST(SKU_NUMBER AS STRING) AS sku",
    "CAST(EXTENSION_START_DATE AS STRING) AS ext_start",
    "CAST(START_DATE AS STRING) AS start_date",
    ...nameCols,
  ].join(", ");

  // key = nexus||sku -> chosen runrate row (latest by ext_start/start_date with any inorganic)
  const chosenByKey = new Map();
  const upsertChosen = (r) => {
    const nexus = r?.nexus == null ? "" : String(r.nexus).trim();
    const sku = r?.sku == null ? "" : String(r.sku).trim();
    if (!nexus || !sku) return;
    const hasAny = nameCols.some((c) => realInorganicName(r[c]) != null);
    if (!hasAny) return;
    const key = `${nexus}||${sku}`;
    const orderTs = String(r?.ext_start ?? "") + "|" + String(r?.start_date ?? "");
    const prev = chosenByKey.get(key);
    if (!prev || orderTs > prev.__orderTs) {
      chosenByKey.set(key, { ...r, __orderTs: orderTs });
    }
  };

  const nexusSet = [];
  const seenNexus = new Set();
  for (const r of eligible) {
    const nx = String(r.CANDIDATE_ID).trim();
    if (!seenNexus.has(nx)) {
      seenNexus.add(nx);
      nexusSet.push(nx);
    }
  }

  const chunkSize = 200;
  for (let i = 0; i < nexusSet.length; i += chunkSize) {
    const chunk = nexusSet.slice(i, i + chunkSize);
    const inList = chunk.map((n) => `'${escapeSqlString(n)}'`).join(", ");
    const sql = `
      SELECT ${selectCols}
      FROM ${runrateFqn}
      WHERE CAST(CANDIDATE_ID AS STRING) IN (${inList})
        AND (${nonNullPredicate})
    `;
    const rows = await queryFn(sql);
    for (const r of rows || []) upsertChosen(r);
  }

  for (const r of eligible) {
    const nexus = String(r.CANDIDATE_ID).trim();
    const sku = String(r.SKU_NUMBER).trim();
    const chosen = chosenByKey.get(`${nexus}||${sku}`);
    if (!chosen) continue;
    const inorganic = {};
    for (const col of nameCols) {
      const name = realInorganicName(chosen[col]);
      if (name != null) inorganic[col] = name;
    }
    if (Object.keys(inorganic).length > 0) {
      out.set(String(r.PLACEMENT_ID).trim(), inorganic);
    }
  }
  return out;
}

/**
 * Build inorganic_hierarchy_logs rows for EXTENSION placements from the run-rate INORGANIC_* columns,
 * validated against Department_Data."Ph and India": each inorganic person is looked up by name (+
 * designation); Active -> kept with emp-no; Inactive -> replaced by the first Active IMMEDIATE_MANAGER
 * up the chain (placed in the column their designation maps to); nobody active -> dropped (NA).
 * @param {object[]} extRows - active EXTENSION deal-sheet rows
 * @param {object} [options] - { datasetId, tableId }
 * @param {object} [deps] - { queryFn, runrateFetchFn, departmentFetchFn, fetchEmailsFn }
 * @returns {Promise<object[]>}
 */
async function resolveExtensionInorganicLogRows(extRows, options = {}, deps = {}) {
  if (!extRows || extRows.length === 0) return [];

  const runrateFetchFn = deps.runrateFetchFn ?? fetchRunrateInorganicForExtensions;
  const departmentFetchFn = deps.departmentFetchFn ?? fetchDepartmentEmployeesByNames;
  const queryFn = deps.queryFn ?? queryObjects;

  const runrateByPlacement = await runrateFetchFn(extRows, options, { queryFn });
  if (runrateByPlacement.size === 0) return [];

  // Collect every inorganic name so Department_Data is queried once.
  const allNames = new Set();
  for (const inorganic of runrateByPlacement.values()) {
    for (const name of Object.values(inorganic)) {
      if (name) allNames.add(name);
    }
  }
  const byName = await departmentFetchFn([...allNames], { queryFn });

  const nowIso = new Date().toISOString();
  const todayDate = nowIso.slice(0, 10);
  const rows = [];

  for (const extRow of extRows) {
    const pid = extRow?.PLACEMENT_ID == null ? "" : String(extRow.PLACEMENT_ID).trim();
    if (!pid) continue;
    const inorganic = runrateByPlacement.get(pid);
    if (!inorganic) continue;

    const row = {
      LAST_UPDATED: nowIso,
      PLACEMENT_ID: extRow.PLACEMENT_ID,
      PLACEMENT_STATUS: extRow.PLACEMENT_STATUS ?? null,
      DEAL_SHEET_ID: extRow.DEAL_SHEET_ID ?? null,
      CANDIDATE_NAME: extRow.CANDIDATE_NAME ?? null,
      CANDIDATE_ID: extRow.CANDIDATE_ID ?? null,
      OWNERSHIP_EFFECTIVE_DATE: todayDate,
    };

    let filled = 0;
    for (const source of RUNRATE_INORGANIC_SOURCE_COLUMNS) {
      const name = inorganic[source.runrateCol];
      if (!name) continue;

      const resolved = resolveActiveOrManager(name, source.designation, byName);
      if (!resolved) continue; // inactive with no active manager -> NA
      const target = DESIGNATION_TO_INORGANIC_LOG_COLUMN[resolved.column];
      if (!target) continue;
      row[target.column] = resolved.name;
      row[target.empNoColumn] = resolved.empNo ?? null;
      filled++;
    }

    if (filled === 0) continue;

    // INORGANIC_DELIVERY_POC = highest-seniority present inorganic person (same priority chain).
    const picked = pickPocForRow(row, INORGANIC_DELIVERY_POC_PRIORITY);
    if (picked) {
      row.INORGANIC_DELIVERY_POC = picked.name;
      row.INORGANIC_DELIVERY_POC_EMP_NO = picked.empNo;
    }
    rows.push(row);
  }

  // Resolve INORGANIC_DELIVERY_POC_EMAIL from directory by emp-no (recruiter POC uses its own email).
  const fetchEmailsFn = deps.fetchEmailsFn ?? fetchDeliveryPocEmails;
  const pocEmpNos = [];
  for (const row of rows) {
    if (row.INORGANIC_DELIVERY_POC_EMP_NO) pocEmpNos.push(String(row.INORGANIC_DELIVERY_POC_EMP_NO).trim());
  }
  if (pocEmpNos.length > 0) {
    const { byEmp } = await fetchEmailsFn(pocEmpNos, []);
    for (const row of rows) {
      const emp = row.INORGANIC_DELIVERY_POC_EMP_NO ? String(row.INORGANIC_DELIVERY_POC_EMP_NO).trim() : null;
      row.INORGANIC_DELIVERY_POC_EMAIL = emp && byEmp.has(emp) ? byEmp.get(emp) : null;
    }
  }

  return rows;
}

/**
 * Insert recruiter-reassignment audit logs (append-only; one row per detected change).
 */
async function insertInorganicHierarchyLogBatch(logRows, insertIdBase, options = {}, deps = {}) {
  if (!logRows || logRows.length === 0) {
    logDetail(`[inorganic hierarchy logs] [BigQuery insertAll] SKIP: no rows to insert`);
    return { inserted: 0, attempted: 0, errorBatches: 0 };
  }

  const generatedUuidField =
    typeof options.generatedUuidField === "string" && options.generatedUuidField.trim() !== ""
      ? options.generatedUuidField.trim()
      : "ID";
  let rowsToInsert = logRows.map((row) => {
    const next = { ...row };
    const raw = next[generatedUuidField];
    const existing = raw == null ? "" : String(raw).trim();
    if (!existing) next[generatedUuidField] = randomUUID();
    return next;
  });

  const seenKeys = new Set();
  let deduped = [];
  let droppedDupBatch = 0;
  for (const row of rowsToInsert) {
    const dedupeKey = buildInorganicHierarchyLogDedupeKey(row);
    const changeKey = buildInorganicRecruiterChangeKey(row);
    if ((dedupeKey !== "" && seenKeys.has(dedupeKey)) || (changeKey !== "" && seenKeys.has(changeKey))) {
      droppedDupBatch++;
      continue;
    }
    if (dedupeKey !== "") seenKeys.add(dedupeKey);
    if (changeKey !== "") seenKeys.add(changeKey);
    deduped.push(row);
  }
  if (droppedDupBatch > 0) {
    logDetail(
      `[inorganic hierarchy logs] dedupe(same batch DEAL_SHEET_ID+PLACEMENT_ID+RECRUITER_EMAIL_ID): dropped=${droppedDupBatch} remaining=${deduped.length}`
    );
  }

  const skipExisting = options.skipExistingInorganicHierarchyLogs !== false;
  if (skipExisting && deduped.length > 0) {
    const existingKeys = await fetchExistingInorganicHierarchyLogKeysSet(
      deduped,
      { datasetId: options.datasetId, tableId: options.tableId },
      deps
    );
    if (existingKeys.size > 0) {
      const filtered = [];
      let skipped = 0;
      for (const row of deduped) {
        const key = buildInorganicHierarchyLogDedupeKey(row);
        // The same recruiter change already has a row — including one the RR dashboard edited or
        // cleared by hand. Appending again would undo that edit (placement 1455552, 2026-09-15).
        const changeKey = buildInorganicRecruiterChangeKey(row);
        if ((key !== "" && existingKeys.has(key)) || (changeKey !== "" && existingKeys.has(changeKey))) {
          skipped++;
          continue;
        }
        filtered.push(row);
      }
      deduped = filtered;
      logDetail(
        `[inorganic hierarchy logs] [BigQuery insertAll] dedupe(existing in log table): skipped=${skipped} remaining=${deduped.length}`
      );
    }
  }

  if (!deduped.length) {
    logDetail(`[inorganic hierarchy logs] [BigQuery insertAll] SKIP: nothing left after dedupe`);
    return { inserted: 0, attempted: 0, errorBatches: 0 };
  }

  const rowsForInsert = deduped.map((row) => {
    const dedupeKey = buildInorganicHierarchyLogDedupeKey(row);
    return dedupeKey ? { ...row, _INSERT_ID: dedupeKey } : row;
  });

  const result = await (deps.insertAllFn ?? insertAll)(rowsForInsert, {
    insertIdBase,
    datasetId: options.datasetId,
    tableId: options.tableId,
    insertIdField: "_INSERT_ID",
  });
  const hasErrors = result.errors && result.errors.length > 0;

  logDetail(
    `[inorganic hierarchy logs] [BigQuery insertAll] ${hasErrors ? "PARTIAL" : "OK"} attempted=${result.attempted} inserted=${result.inserted}`
  );
  return { inserted: result.inserted, attempted: result.attempted, errorBatches: hasErrors ? 1 : 0 };
}

// ===========================================================================================
// ownership_change_logs — per-role ownership handover audit (recruiter / onsite AM / CSM levels)
// ===========================================================================================

/**
 * Rate fields compared across consecutive placements under the same CONTRACT_ID. Aligns with the
 * snapshot columns buildRateChangeLogRow / extractRateSnapshotFields read from deal sheets.
 */
const CONTRACT_SEGMENT_RATE_COMPARE_FIELDS = Object.freeze([
  "PROJECT_DURATION",
  "NBO_HOURS",
  "BILLABLE_ORIENTATION_HRS",
  "BILLABLE_ORIENTATION",
  "ADDITIONAL_BONUS",
  "PAY_RATE",
  "WEEKLY_PER_DIEM_NON_TAXED",
  "W2_PAY_RATE",
  "FINAL_PAY_RATE",
  "FINAL_COST",
  "BILL_RATE",
  "FINAL_BILL_RATE",
  "NET_MARGIN",
  "MARGIN",
  "CLIENT_MSP_FEE",
]);

/**
 * Rate columns added to the rate-change log in Oct 2026. A change in any of them creates a log too,
 * but only when BOTH sides hold a value: older deal-sheet versions often never had these computed, so
 * empty -> value is a backfill, not a rate change.
 */
const RATE_LOG_ADDED_COMPARE_FIELDS = Object.freeze([
  // Guaranteed weekly hours (replaced GUARANTEED_HOURS, which no deal sheet ever had).
  "SCHEDULE_HOURS_1",
  "OT_RATE",
  "HOLIDAY_RATE",
  "CALL_BACK_RATE",
  "ON_CALL_RATE",
  "CLIENT_OT_RATE",
  "CLIENT_HOLIDAY_RATE",
  "CLIENT_CALL_BACK_RATE",
  "CLIENT_ON_CALL_RATE",
  "W2_PAY_RATE_NEW",
  "FINAL_PAY_RATE_NEW",
  "FINAL_BILL_RATE_NEW",
  "FINAL_COST_NEW",
  "CALCULATED_MARGIN",
  "GM_OT",
  "GP_PERCENTAGE",
  "TOTAL_BONUS_TAXABLE",
  "TOTAL_BONUS_NON_TAXABLE",
  "WEEKLY_WALLET_MONEY",
]);

/** Every rate column whose change creates a rate-change log row. */
const RATE_LOG_ALL_COMPARE_FIELDS = Object.freeze([
  ...CONTRACT_SEGMENT_RATE_COMPARE_FIELDS,
  ...RATE_LOG_ADDED_COMPARE_FIELDS,
]);

/** Lowercase/trim a value for change comparison; null/blank -> "". */
function normalizeOwnershipValueForCompare(value) {
  if (value == null) return "";
  const unwrapped = value != null && typeof value === "object" && "value" in value ? value.value : value;
  if (unwrapped == null) return "";
  return String(unwrapped).trim().toLowerCase();
}

/** Trim a display value to a non-empty string, else null. */
function ownershipDisplayValueOrNull(value) {
  const s = normalizeExtensionRunrateBackfillValue(value);
  return s == null ? null : s;
}

/** Format a DATE-ish value to YYYY-MM-DD (UTC), else null. */
function ownershipDateOnlyOrNull(value) {
  return formatDateOnlyForSql(value);
}

/** Add one calendar day (UTC) to a DATE-ish value; returns YYYY-MM-DD or null. */
function addOneDayToDateOnly(value) {
  const ymd = formatDateOnlyForSql(value);
  if (ymd == null) return null;
  const ms = Date.parse(`${ymd}T00:00:00Z`);
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms + 86400000);
  return d.toISOString().slice(0, 10);
}

/**
 * Recruiter-hierarchy seats Cynet Health Canada logs in ownership_change_logs, on top of the
 * OWNERSHIP_CHANGE_DIFF_ROLES every domain logs.
 *
 * Canada has no inorganic hierarchy (see usesLiveRecruiterHierarchy): a person joining, leaving or
 * moving within the recruiter's chain lands on the deal sheet straight away, so ownership_change_logs
 * is the only record of it. Health keeps its own path (inorganic_hierarchy_logs + the move scan).
 * Managed seats only — SECONDARY_RECRUITER / SECONDARY_AM are manual — and no AVP (Canada has none).
 */
const CANADA_OWNERSHIP_HIERARCHY_TARGETS = Object.freeze(
  DEAL_RECRUITER_HIERARCHY_TARGETS.filter(
    (t) =>
      MANAGED_HIERARCHY_DESIGNATIONS.includes(t.column) &&
      !DEAL_SHEET_MISSING_COLUMNS_BY_TABLE.get("cynet_health_canada_deal_sheet").has(t.column)
  )
);

/** Normalize a rate-snapshot cell for equality (floats rounded; strings trimmed lower). */
function normalizeRateCompareValue(value) {
  if (value == null) return "";
  const unwrapped = value != null && typeof value === "object" && "value" in value ? value.value : value;
  if (unwrapped == null) return "";
  if (typeof unwrapped === "number" && Number.isFinite(unwrapped)) {
    return String(Math.round(unwrapped * 1e6) / 1e6);
  }
  const s = String(unwrapped).trim();
  if (s === "") return "";
  const n = Number(s);
  if (Number.isFinite(n) && /^-?\d+(\.\d+)?$/.test(s)) {
    return String(Math.round(n * 1e6) / 1e6);
  }
  return s.toLowerCase();
}

/** True when both rows hold a value for `field` and the values differ. */
function filledRateFieldChanged(field, nextRow, previousRow) {
  const next = normalizeRateCompareValue(nextRow[field]);
  const prev = normalizeRateCompareValue(previousRow[field]);
  return next !== "" && prev !== "" && next !== prev;
}

/**
 * True when any CONTRACT_SEGMENT_RATE_COMPARE_FIELDS value differs, any RATE_LOG_ADDED_COMPARE_FIELDS
 * value changed (both sides filled), or next has RATE_CHANGE=YES.
 */
function contractSegmentRateFieldsDiffer(nextRow, previousRow) {
  if (!nextRow || !previousRow) return false;
  if (String(nextRow.RATE_CHANGE || "").trim().toUpperCase() === "YES") return true;
  for (const field of CONTRACT_SEGMENT_RATE_COMPARE_FIELDS) {
    if (normalizeRateCompareValue(nextRow[field]) !== normalizeRateCompareValue(previousRow[field])) {
      return true;
    }
  }
  return RATE_LOG_ADDED_COMPARE_FIELDS.some((field) => filledRateFieldChanged(field, nextRow, previousRow));
}

/**
 * True when a placement's latest deal-sheet version changed any tracked rate column against its
 * previous version (both sides filled — a first fill is not a rate change).
 */
function placementVersionRateFieldsDiffer(nextRow, previousRow) {
  if (!nextRow || !previousRow) return false;
  return RATE_LOG_ALL_COMPARE_FIELDS.some((field) => filledRateFieldChanged(field, nextRow, previousRow));
}

function compareContractPlacementSegmentOrder(a, b) {
  const sa = ownershipDateOnlyOrNull(a?.START_DATE) || "";
  const sb = ownershipDateOnlyOrNull(b?.START_DATE) || "";
  if (sa !== sb) return sa < sb ? -1 : 1;
  const pa = a?.PLACEMENT_ID == null ? "" : String(a.PLACEMENT_ID).trim();
  const pb = b?.PLACEMENT_ID == null ? "" : String(b.PLACEMENT_ID).trim();
  return pa < pb ? -1 : pa > pb ? 1 : 0;
}

/**
 * Group latest-per-placement rows by CONTRACT_ID, sort by START_DATE, emit consecutive pairs that
 * pass `shouldPair(prev, next)`.
 * @returns {Map<string, { latest: object, previous: object }>}
 */
function buildConsecutiveContractPlacementPairs(latestPerPlacementRows, shouldPair) {
  const out = new Map();
  if (!latestPerPlacementRows || latestPerPlacementRows.length === 0) return out;

  const byContract = new Map();
  for (const row of latestPerPlacementRows) {
    const cid = row?.CONTRACT_ID == null ? "" : String(row.CONTRACT_ID).trim().toUpperCase();
    if (!cid) continue;
    const pid = row?.PLACEMENT_ID == null ? "" : String(row.PLACEMENT_ID).trim();
    if (!pid) continue;
    if (!byContract.has(cid)) byContract.set(cid, []);
    byContract.get(cid).push(row);
  }

  for (const [cid, rows] of byContract) {
    rows.sort(compareContractPlacementSegmentOrder);
    for (let i = 1; i < rows.length; i++) {
      const previous = rows[i - 1];
      const latest = rows[i];
      if (!shouldPair(latest, previous)) continue;
      const prevPid = String(previous.PLACEMENT_ID).trim();
      const nextPid = String(latest.PLACEMENT_ID).trim();
      out.set(`${cid}|${prevPid}|${nextPid}`, { latest, previous });
    }
  }
  return out;
}

/**
 * Consecutive placements under the same CONTRACT_ID whose rate snapshot differs (or next has
 * RATE_CHANGE=YES). Uses schema-safe union so rate columns exist across domains.
 * Map key: "CONTRACT_ID|prevPlacementId|nextPlacementId" -> { latest: next, previous: prev }.
 */
async function fetchContractSegmentRateChangePairsFromActive(options = {}) {
  const datasetId =
    typeof options.datasetId === "string" && options.datasetId.trim() !== ""
      ? options.datasetId.trim()
      : config.datasetId;

  const unionParts = await buildActiveDealSheetSchemaSafeUnionParts(
    datasetId,
    "CONTRACT_ID IS NOT NULL",
    // Canada is excluded while it is being validated — no ch_rate_change_logs row should be
    // keyed on a placement that is about to be deleted and re-synced.
    { excludeTableIds: RATE_CHANGE_LOG_EXCLUDED_TABLE_IDS }
  );
  const sql = `WITH all_rows AS (
                 ${unionParts.join("\n                 UNION ALL\n                 ")}
               ),
               ranked AS (
                 SELECT
                   *,
                   ROW_NUMBER() OVER (
                     PARTITION BY UPPER(TRIM(CAST(CONTRACT_ID AS STRING))), CAST(PLACEMENT_ID AS STRING)
                     ORDER BY LAST_UPDATED DESC NULLS LAST
                   ) AS rn
                 FROM all_rows
                 WHERE PLACEMENT_ID IS NOT NULL
               )
               SELECT * EXCEPT(rn) FROM ranked WHERE rn = 1`;
  const rows = (await queryObjects(sql, 500000)).map((raw) => stripRateChangeHistoryMetaFields(raw));
  const out = buildConsecutiveContractPlacementPairs(rows, contractSegmentRateFieldsDiffer);
  logDetail(
    `[rate-change logs] fetchContractSegmentRateChangePairsFromActive dataset=${datasetId} pairs=${out.size}`
  );
  return out;
}

/**
 * Placements whose latest deal-sheet version changed a tracked rate against the version before it,
 * whether or not Nexus flagged RATE_CHANGE=YES (business rule, Oct 2026: any rate update is logged).
 * Only the latest pair per placement is read, same as fetchContractRateChangePairsFromActive.
 * Map key: "CONTRACT_ID|PLACEMENT_ID" -> { latest, previous }.
 */
async function fetchPlacementVersionRateChangePairsFromActive(options = {}, deps = {}) {
  const queryFn = deps.queryFn ?? queryObjects;
  const datasetId =
    typeof options.datasetId === "string" && options.datasetId.trim() !== ""
      ? options.datasetId.trim()
      : config.datasetId;

  const unionParts = await (deps.buildUnionParts ?? buildActiveDealSheetSchemaSafeUnionParts)(
    datasetId,
    "CONTRACT_ID IS NOT NULL AND PLACEMENT_ID IS NOT NULL",
    { excludeTableIds: RATE_CHANGE_LOG_EXCLUDED_TABLE_IDS }
  );
  if (unionParts.length === 0) return new Map();
  const sql = `WITH all_rows AS (
                 ${unionParts.join("\n                 UNION ALL\n                 ")}
               ),
               ranked AS (
                 SELECT
                   *,
                   ROW_NUMBER() OVER (
                     PARTITION BY UPPER(TRIM(CAST(CONTRACT_ID AS STRING))), CAST(PLACEMENT_ID AS STRING)
                     ORDER BY LAST_UPDATED DESC NULLS LAST
                   ) AS rn
                 FROM all_rows
               )
               SELECT * FROM ranked WHERE rn <= 2`;
  const rows = await queryFn(sql, 500000);

  const slots = new Map();
  for (const raw of rows || []) {
    const cid = raw?.CONTRACT_ID == null ? "" : String(raw.CONTRACT_ID).trim().toUpperCase();
    const pid = raw?.PLACEMENT_ID == null ? "" : String(raw.PLACEMENT_ID).trim();
    if (!cid || !pid) continue;
    const key = `${cid}|${pid}`;
    if (!slots.has(key)) slots.set(key, { latest: null, previous: null });
    const rn = Number(raw.rn);
    if (rn === 1) slots.get(key).latest = stripRateChangeHistoryMetaFields(raw);
    else if (rn === 2) slots.get(key).previous = stripRateChangeHistoryMetaFields(raw);
  }

  const out = new Map();
  for (const [key, pair] of slots) {
    if (placementVersionRateFieldsDiffer(pair.latest, pair.previous)) out.set(key, pair);
  }
  logDetail(
    `[rate-change logs] fetchPlacementVersionRateChangePairsFromActive dataset=${datasetId} placements=${slots.size} pairs=${out.size}`
  );
  return out;
}

/** True when ownership_change_logs writes are switched on (env OWNERSHIP_LOG_WRITES_ENABLED=true). */
function ownershipLogWritesEnabled() {
  return config.ownershipLogWritesEnabled === true;
}

/** The ownership_change_logs table, with explicit options winning over config. */
function resolveOwnershipLogTable(options = {}) {
  const pick = (v, fallback) => (typeof v === "string" && v.trim() !== "" ? v.trim() : fallback);
  return {
    datasetId: pick(options.datasetId, config.ownershipChangeLogDatasetId),
    tableId: pick(options.tableId, config.ownershipChangeLogTableId),
  };
}

/** Roles every domain logs (recruiter, onsite AM, CSM levels). */
const OWNERSHIP_CHANGE_FIELD_ROLE_SPECS = Object.freeze(OWNERSHIP_CHANGE_DIFF_ROLES.map(changeFieldRoleSpec));

/** Canada's hierarchy seats, logged as their own roles there. */
const CANADA_OWNERSHIP_SEAT_ROLE_SPECS = Object.freeze(
  CANADA_OWNERSHIP_HIERARCHY_TARGETS.map(hierarchySeatRoleSpec)
);

/** Role specs for one contract (see ownershipChangeLogRules.buildOwnershipChangeLogRowsFromIndex). */
function ownershipRoleSpecsForContract(placements) {
  const latest = placements[placements.length - 1]?.latest;
  return isCanadaDealSheetRow(latest)
    ? [...OWNERSHIP_CHANGE_FIELD_ROLE_SPECS, ...CANADA_OWNERSHIP_SEAT_ROLE_SPECS]
    : OWNERSHIP_CHANGE_FIELD_ROLE_SPECS;
}

/** Seats a new recruiter vacates when they came from the hierarchy — not Canada (seats are roles there). */
function ownershipRecruiterVacateTargetsForContract(placements) {
  const latest = placements[placements.length - 1]?.latest;
  return isCanadaDealSheetRow(latest) ? [] : DEAL_RECRUITER_HIERARCHY_TARGETS;
}

/**
 * Every deal-sheet version the ownership timeline reads: one domain's active table (or all three),
 * optionally only the placements of some contracts. The tables are small (health ~8k rows), so the
 * whole history is read on each run.
 *
 * With `contractIds`, a placement is included when ANY of its versions carries one of them: its
 * contract is decided by its latest version (ownershipChangeLogRules.buildOwnershipPlacementIndex),
 * so older versions under a re-minted id must still come along.
 *
 * @param {object} [options] - { datasetId, domain, contractIds }
 * @param {object} [deps] - { queryFn }
 * @returns {Promise<object[]>}
 */
async function fetchOwnershipScanVersions(options = {}, deps = {}) {
  const queryFn = deps.queryFn ?? queryObjects;
  const datasetId =
    typeof options.datasetId === "string" && options.datasetId.trim() !== ""
      ? options.datasetId.trim()
      : config.datasetId;
  const union = buildActiveChangeScanUnionParts(datasetId, options.domain ?? null).join("\nUNION ALL\n");

  let sql = union;
  if (Array.isArray(options.contractIds)) {
    const ids = [
      ...new Set(
        options.contractIds
          .map((c) => (c == null ? "" : String(c).trim().toUpperCase()))
          .filter((c) => c !== "")
      ),
    ];
    if (ids.length === 0) return [];
    const inList = ids.map((c) => `'${escapeSqlString(c)}'`).join(", ");
    sql = `WITH v AS (${union})
           SELECT * FROM v
           WHERE CAST(PLACEMENT_ID AS STRING) IN (
             SELECT CAST(PLACEMENT_ID AS STRING) FROM v
             WHERE UPPER(TRIM(CAST(CONTRACT_ID AS STRING))) IN (${inList})
           )`;
  }
  const rows = await queryFn(sql, 500000);
  return (rows || []).map((raw) => stripRateChangeHistoryMetaFields(raw));
}

/**
 * ownership_change_logs rows for a set of deal-sheet versions — every rule is in
 * ownershipChangeLogRules (one change per contract, anchor placement, effective date).
 * @param {object[]} versions - fetchOwnershipScanVersions
 * @param {object} [options] - { nowIso, observedPlacementIds: Set<string>, seenAfterMs: number|null }
 *   seenAfterMs defaults to config.ownershipLogDataTeamCutoff; pass null for no cutoff. It applies
 *   to Cynet Health contracts only: the data team history has no Canada (6 of 8,151 rows), so the
 *   sync is Canada's only record and keeps every change it sees there.
 */
function buildOwnershipChangeLogRowsFromVersions(versions, options = {}) {
  return buildOwnershipChangeLogRowsFromIndex(buildOwnershipPlacementIndex(versions), {
    roleSpecsForContract: ownershipRoleSpecsForContract,
    recruiterVacateTargetsForContract: ownershipRecruiterVacateTargetsForContract,
    observedPlacementIds: options.observedPlacementIds ?? null,
    seenAfterMsForContract: (placements) => {
      if (isCanadaDealSheetRow(placements[placements.length - 1]?.latest)) return null;
      return options.seenAfterMs !== undefined ? options.seenAfterMs : Date.parse(config.ownershipLogDataTeamCutoff);
    },
    nowIso: options.nowIso ?? new Date().toISOString(),
  });
}

/**
 * Ownership logs for rows that were JUST inserted, in the same run instead of on the next scheduled
 * scan (a new extension's handover would otherwise be missing for up to an hour).
 *
 * Reads the full history of the inserted rows' contracts and logs only changes first seen on one of
 * the inserted placements; anything older on the same contract is the scheduled scan's job.
 * insertOwnershipChangeLogBatch dedupes per contract, so whichever path runs second inserts nothing.
 *
 * @param {object[]} insertedRows - rows exactly as written (insertResult.finalRows)
 * @param {object} [options] - { dealSheetDatasetId, logDatasetId, logTableId }
 * @param {object} [deps] - { fetchOwnershipScanVersions, insertOwnershipChangeLogBatch }
 * @returns {Promise<{built:number, inserted:number, contractIds:number, errorBatches:number}>}
 */
async function insertContractChainOwnershipLogsForInsertedRows(insertedRows, options = {}, deps = {}) {
  const fetchVersions = deps.fetchOwnershipScanVersions ?? fetchOwnershipScanVersions;
  const insertLogBatch = deps.insertOwnershipChangeLogBatch ?? insertOwnershipChangeLogBatch;

  const empty = { built: 0, inserted: 0, contractIds: 0, errorBatches: 0 };
  if (!insertedRows || insertedRows.length === 0) return empty;

  const contractIds = new Set();
  const placementIds = new Set();
  for (const row of insertedRows) {
    const cid = row?.CONTRACT_ID == null ? "" : String(row.CONTRACT_ID).trim().toUpperCase();
    const pid = row?.PLACEMENT_ID == null ? "" : String(row.PLACEMENT_ID).trim();
    if (cid === "" || pid === "") continue;
    contractIds.add(cid);
    placementIds.add(pid);
  }
  if (contractIds.size === 0) return empty;

  const versions = await fetchVersions({
    datasetId: options.dealSheetDatasetId,
    contractIds: [...contractIds],
  });
  const logRows = buildOwnershipChangeLogRowsFromVersions(versions, { observedPlacementIds: placementIds });
  if (logRows.length === 0) {
    logDetail(`[ownership change logs] insert-time: contracts=${contractIds.size} builtRows=0`);
    return { ...empty, contractIds: contractIds.size };
  }

  const result = await insertLogBatch(logRows, 0, {
    datasetId: options.logDatasetId,
    tableId: options.logTableId,
  });
  logDetail(
    `[ownership change logs] insert-time: contracts=${contractIds.size} builtRows=${logRows.length} inserted=${result.inserted}`
  );
  return {
    built: logRows.length,
    inserted: result.inserted,
    contractIds: contractIds.size,
    errorBatches: result.errorBatches,
  };
}

/**
 * Log rows already in ownership_change_logs for the contracts / SKUs of `logRows` — data team rows
 * (SKU only) included, deleted rows included (a row someone deleted on purpose is not re-created).
 */
async function fetchExistingOwnershipLogRowsForScopes(logRows, target, deps = {}) {
  const queryFn = deps.queryFn ?? queryObjects;
  const uniq = (field) => [
    ...new Set(
      (logRows || [])
        .map((r) => (r?.[field] == null ? "" : String(r[field]).trim().toUpperCase()))
        .filter((v) => v !== "")
    ),
  ];
  const fqn = `\`${config.projectId}.${target.datasetId}.${target.tableId}\``;
  const select = `SELECT CONTRACT_ID, SKU_NO, OWNERSHIP_ROLE, NEW_OWNER_NAME, NEW_OWNER_EMP_NO,
                         PREVIOUS_OWNER_NAME, PREVIOUS_OWNER_EMP_NO, OWNERSHIP_EFFECTIVE_DATE
                  FROM ${fqn}`;
  const out = [];
  for (const [column, values] of [["CONTRACT_ID", uniq("CONTRACT_ID")], ["SKU_NO", uniq("SKU_NO")]]) {
    for (let i = 0; i < values.length; i += 500) {
      const inList = values.slice(i, i + 500).map((v) => `'${escapeSqlString(v)}'`).join(", ");
      const rows = await queryFn(`${select} WHERE UPPER(TRIM(${column})) IN (${inList})`, 500000);
      out.push(...(rows || []));
    }
  }
  return out;
}

/**
 * Insert ownership_change_logs rows (load job, append-only), skipping changes the table already
 * holds for the same contract or SKU and repeats within the batch (ownershipChangeLogRules rule 2).
 * Pass rows earliest-first: the first sighting of a change wins.
 *
 * Does nothing while OWNERSHIP_LOG_WRITES_ENABLED is not "true".
 * @param {object} [deps] - { queryFn, insertAllFn } (tests)
 */
async function insertOwnershipChangeLogBatch(logRows, insertIdBase, options = {}, deps = {}) {
  const empty = { inserted: 0, attempted: 0, errorBatches: 0, skippedExisting: 0, skippedBatch: 0 };
  if (!logRows || logRows.length === 0) {
    logDetail(`[ownership change logs] [BigQuery insertAll] SKIP: no rows to insert`);
    return empty;
  }
  if (!ownershipLogWritesEnabled()) {
    logDetail(
      `[ownership change logs] [BigQuery insertAll] SKIP: OWNERSHIP_LOG_WRITES_ENABLED is off, dropped=${logRows.length}`
    );
    return { ...empty, disabled: true };
  }

  const target = resolveOwnershipLogTable(options);
  const existing =
    options.skipExistingOwnershipChangeLogs === false
      ? []
      : await fetchExistingOwnershipLogRowsForScopes(logRows, target, deps);
  const { fresh, skippedExisting, skippedBatch } = filterNewOwnershipLogRows(logRows, existing);
  logDetail(
    `[ownership change logs] dedupe: candidates=${logRows.length} alreadyLogged=${skippedExisting} repeatedInBatch=${skippedBatch} new=${fresh.length}`
  );
  if (fresh.length === 0) return { ...empty, skippedExisting, skippedBatch };

  const rowsForInsert = fresh.map((row) => ({
    ...row,
    ID: row.ID == null || String(row.ID).trim() === "" ? randomUUID() : row.ID,
  }));
  const insertFn = deps.insertAllFn ?? insertAll;
  const result = await insertFn(rowsForInsert, {
    insertIdBase,
    datasetId: target.datasetId,
    tableId: target.tableId,
  });
  const hasErrors = result.errors && result.errors.length > 0;
  logDetail(
    `[ownership change logs] [BigQuery insertAll] ${hasErrors ? "PARTIAL" : "OK"} attempted=${result.attempted} inserted=${result.inserted}`
  );
  return {
    inserted: result.inserted,
    attempted: result.attempted,
    errorBatches: hasErrors ? 1 : 0,
    skippedExisting,
    skippedBatch,
  };
}

/**
 * Sync CANDIDATE_NAME / CANDIDATE_EMAIL onto ownership_change_logs from the LATEST deal-sheet row of
 * each placement. The deal sheet appends a new row when a candidate's name/email changes, but the
 * ownership log must keep ONE row per (placement, role) — so this OVERWRITES the existing log rows in
 * place (matched by PLACEMENT_ID), rather than adding new ones. Only touches rows whose stored name/
 * email actually differs (no no-op DML).
 */
async function overwriteOwnershipChangeLogCandidateInfoFromDealSheet(options = {}) {
  if (!ownershipLogWritesEnabled()) {
    logDetail(`[ownership change logs] candidate name/email overwrite SKIP: OWNERSHIP_LOG_WRITES_ENABLED is off`);
    return { updated: 0, disabled: true };
  }
  const dealSheetDatasetId =
    typeof options.dealSheetDatasetId === "string" && options.dealSheetDatasetId.trim() !== ""
      ? options.dealSheetDatasetId.trim()
      : config.datasetId;
  const logDatasetId =
    typeof options.datasetId === "string" && options.datasetId.trim() !== ""
      ? options.datasetId.trim()
      : config.ownershipChangeLogDatasetId;
  const logTableId =
    typeof options.tableId === "string" && options.tableId.trim() !== ""
      ? options.tableId.trim()
      : config.ownershipChangeLogTableId;

  // Base union lacks CANDIDATE_NAME / LAST_UPDATED — project them so we can pick the latest row.
  // `domain` scopes the source to that domain's table, so a health run never rewrites another
  // domain's log rows (see buildActiveChangeScanUnionParts).
  const unionSql = buildActiveDealSheetsUnionSql(
    dealSheetDatasetId,
    options.domain ? resolveActiveDealSheetTableIdForDomain(options.domain) : undefined,
    ["CANDIDATE_NAME", "LAST_UPDATED"]
  );

  const sql = `
    UPDATE \`${config.projectId}.${logDatasetId}.${logTableId}\` o
    SET o.CANDIDATE_NAME = latest.CANDIDATE_NAME, o.CANDIDATE_EMAIL = latest.CANDIDATE_EMAIL
    FROM (
      SELECT placement_id_norm, CANDIDATE_NAME, CANDIDATE_EMAIL FROM (
        SELECT
          TRIM(CAST(PLACEMENT_ID AS STRING)) AS placement_id_norm,
          CANDIDATE_NAME,
          CANDIDATE_EMAIL,
          ROW_NUMBER() OVER (
            PARTITION BY TRIM(CAST(PLACEMENT_ID AS STRING))
            ORDER BY LAST_UPDATED DESC NULLS LAST
          ) AS rn
        FROM (${unionSql})
        WHERE PLACEMENT_ID IS NOT NULL AND TRIM(CAST(PLACEMENT_ID AS STRING)) != ''
      )
      WHERE rn = 1
    ) latest
    WHERE o.PLACEMENT_ID IS NOT NULL
      AND o.EDITED_BY IS DISTINCT FROM '${DATA_TEAM_EDITED_BY}'
      AND TRIM(CAST(o.PLACEMENT_ID AS STRING)) = latest.placement_id_norm
      AND (
        IFNULL(o.CANDIDATE_NAME, '') != IFNULL(latest.CANDIDATE_NAME, '')
        OR IFNULL(o.CANDIDATE_EMAIL, '') != IFNULL(latest.CANDIDATE_EMAIL, '')
      )
  `;

  const [job] = await bigquery.createQueryJob({ query: sql });
  await job.getQueryResults();
  const meta = job.metadata?.statistics?.query;
  const updated = meta?.dmlStats?.updatedRowCount ?? null;
  logDetail(
    `[ownership change logs] candidate name/email overwrite from deal sheet: updatedRows=${updated == null ? "n/a" : updated}`
  );
  return { updated: updated == null ? null : Number(updated) };
}

/**
 * Keep deal-sheet OWNERSHIP_EFFECTIVE_DATE aligned with ownership_change_logs for recruiter-change rows:
 * OWNERSHIP_EFFECTIVE_DATE = TENTATIVE_END_DATE + 1 day. Only touches rows that already carry an OWNERSHIP_EFFECTIVE_DATE
 * (stamped on recruiter change), so ordinary rows stay null. Idempotent — repairs rows previously
 * overwritten to a wrong CONTRACT_ID MIN(extension START_DATE). Deliberate in-place UPDATE of the
 * otherwise append-only deal sheet.
 */
async function overwriteDealSheetEffectiveDatesFromTentative(options = {}) {
  const datasetId =
    typeof options.datasetId === "string" && options.datasetId.trim() !== ""
      ? options.datasetId.trim()
      : config.datasetId;
  let totalUpdated = 0;

  for (const tableId of ACTIVE_DEAL_SHEET_TABLE_IDS) {
    const sql = `
      UPDATE \`${config.projectId}.${datasetId}.${tableId}\` d
      SET OWNERSHIP_EFFECTIVE_DATE = DATE_ADD(d.TENTATIVE_END_DATE, INTERVAL 1 DAY)
      WHERE d.OWNERSHIP_EFFECTIVE_DATE IS NOT NULL
        AND d.TENTATIVE_END_DATE IS NOT NULL
        AND d.OWNERSHIP_EFFECTIVE_DATE IS DISTINCT FROM DATE_ADD(d.TENTATIVE_END_DATE, INTERVAL 1 DAY)
    `;
    const [job] = await bigquery.createQueryJob({ query: sql });
    await job.getQueryResults();
    totalUpdated += Number(job.metadata?.statistics?.query?.dmlStats?.updatedRowCount ?? 0);
  }

  logDetail(`[deal sheet] OWNERSHIP_EFFECTIVE_DATE overwrite from tentative+1: updatedRows=${totalUpdated}`);
  return { updated: totalUpdated };
}

/** @deprecated Use overwriteDealSheetEffectiveDatesFromTentative — extension MIN START overwrite removed. */
async function overwriteDealSheetEffectiveDatesFromExtensions(options = {}) {
  return overwriteDealSheetEffectiveDatesFromTentative(options);
}

/**
 * Pure expected deal-sheet / ownership OWNERSHIP_EFFECTIVE_DATE for a recruiter-change row:
 * TENTATIVE_END_DATE + 1 calendar day (YYYY-MM-DD), else null. Never extension START_DATE.
 */
function dealSheetEffectiveDateFromTentative(tentativeDate) {
  return addOneDayToDateOnly(tentativeDate);
}

/**
 * One-time backfill: enforce hierarchy NAME/EMP_NO consistency on existing active rows. Wherever a
 * hierarchy NAME is null/blank/"NA" but its *_EMP_NO still holds a real value, set the emp-no to "NA"
 * (name is master — mirrors applyHierarchyNameEmpConsistency). Idempotent: steady state updates 0 rows.
 * @param {object} [options] - { datasetId }
 * @returns {Promise<{updated:number}>}
 */
async function backfillHierarchyEmpNoNaForActive(options = {}) {
  const datasetId =
    typeof options.datasetId === "string" && options.datasetId.trim() !== ""
      ? options.datasetId.trim()
      : config.datasetId;

  const nameIsBlankOrNa = (nameCol) =>
    `(${nameCol} IS NULL OR TRIM(CAST(${nameCol} AS STRING)) = '' OR UPPER(TRIM(CAST(${nameCol} AS STRING))) = 'NA')`;
  const empIsPopulated = (empCol) =>
    `${empCol} IS NOT NULL AND UPPER(TRIM(CAST(${empCol} AS STRING))) NOT IN ('', 'NA')`;

  const setClauses = HIERARCHY_NAME_EMP_PAIRS.map(
    ({ column, empNoColumn }) =>
      `${empNoColumn} = CASE WHEN ${nameIsBlankOrNa(column)} AND (${empIsPopulated(empNoColumn)}) THEN 'NA' ELSE ${empNoColumn} END`
  );
  const whereClauses = HIERARCHY_NAME_EMP_PAIRS.map(
    ({ column, empNoColumn }) => `(${nameIsBlankOrNa(column)} AND (${empIsPopulated(empNoColumn)}))`
  );

  let totalUpdated = 0;
  for (const tableId of ACTIVE_DEAL_SHEET_TABLE_IDS) {
    const sql = `
      UPDATE \`${config.projectId}.${datasetId}.${tableId}\`
      SET ${setClauses.join(",\n          ")}
      WHERE ${whereClauses.join("\n         OR ")}
    `;
    const [job] = await bigquery.createQueryJob({ query: sql });
    await job.getQueryResults();
    totalUpdated += Number(job.metadata?.statistics?.query?.dmlStats?.updatedRowCount ?? 0);
  }
  logDetail(`[deal sheet] hierarchy emp-no NA consistency backfill: updatedRows=${totalUpdated}`);
  return { updated: totalUpdated };
}

/**
 * One-time backfill: recompute DELIVERY_POC on existing active rows using the corrected priority
 * (which now includes AVP and DELIVERY_DIRECTOR). Only rows where AVP or DELIVERY_DIRECTOR is present
 * can change, so those are the only candidates fetched. For each changed row DELIVERY_POC /
 * DELIVERY_POC_EMP_NO / DELIVERY_POC_EMAIL are overwritten (a one-time correction to the frozen POC).
 * @param {object} [options] - { datasetId }
 * @param {object} [deps] - { fetchEmailsFn }
 * @returns {Promise<{updated:number}>}
 */
async function backfillDeliveryPocForActive(options = {}, deps = {}) {
  const datasetId =
    typeof options.datasetId === "string" && options.datasetId.trim() !== ""
      ? options.datasetId.trim()
      : config.datasetId;
  const fetchEmailsFn = deps.fetchEmailsFn ?? fetchDeliveryPocEmails;

  const available = (c) =>
    `(${c} IS NOT NULL AND TRIM(CAST(${c} AS STRING)) != '' AND UPPER(TRIM(CAST(${c} AS STRING))) != 'NA')`;

  let totalUpdated = 0;
  for (const tableId of ACTIVE_DEAL_SHEET_TABLE_IDS) {
    // Column set is per table: Canada has no AVP / AVP_EMP_NO (its hierarchy tops out at VP), so
    // naming them here failed the whole run with "Unrecognized name: AVP". Health and locums keep
    // the full priority list. See DEAL_SHEET_MISSING_COLUMNS_BY_TABLE.
    const missing = DEAL_SHEET_MISSING_COLUMNS_BY_TABLE.get(tableId) ?? new Set();
    const pocCols = [];
    for (const slot of DELIVERY_POC_PRIORITY) {
      if (missing.has(slot.nameCol)) continue;
      pocCols.push(slot.nameCol, slot.empCol);
    }
    const selectCols = [
      ...new Set([
        "ID",
        "DELIVERY_POC",
        "DELIVERY_POC_EMP_NO",
        "DELIVERY_POC_EMAIL",
        "ASSIGNMENT_RECRUITER_EMAIL",
        ...pocCols,
      ]),
    ].join(", ");
    // The WHERE mirrors the same rule: a table without AVP filters on DELIVERY_DIRECTOR alone.
    const whereParts = [];
    if (!missing.has("AVP")) whereParts.push(available("AVP"));
    whereParts.push(available("DELIVERY_DIRECTOR"));

    const fqn = `\`${config.projectId}.${datasetId}.${tableId}\``;
    const rows = await queryObjects(
      `SELECT ${selectCols} FROM ${fqn} WHERE ${whereParts.join(" OR ")}`,
      1000000
    );

    const updates = [];
    const empNos = [];
    const names = [];
    for (const row of rows || []) {
      const picked = pickDeliveryPocForRow(row);
      if (!picked) continue;
      const curName = row.DELIVERY_POC == null ? "" : String(row.DELIVERY_POC).trim();
      const curEmp = row.DELIVERY_POC_EMP_NO == null ? "" : String(row.DELIVERY_POC_EMP_NO).trim();
      if (curName === picked.name && curEmp === (picked.empNo ?? "")) continue; // unchanged
      updates.push({ id: row.ID, picked, recruiterEmail: row.ASSIGNMENT_RECRUITER_EMAIL, email: null });
      if (!picked.isRecruiter) {
        if (picked.empNo) empNos.push(picked.empNo);
        else names.push(picked.name);
      }
    }
    if (updates.length === 0) continue;

    const { byEmp, byName } = await fetchEmailsFn(empNos, names);
    for (const u of updates) {
      const p = u.picked;
      if (p.isRecruiter) {
        u.email = isAvailableHierarchyValue(u.recruiterEmail) ? String(u.recruiterEmail).trim() : null;
      } else if (p.empNo && byEmp.has(p.empNo)) {
        u.email = byEmp.get(p.empNo);
      } else if (byName.has(p.name.toLowerCase())) {
        u.email = byName.get(p.name.toLowerCase());
      } else {
        u.email = null;
      }
    }

    const sqlLit = (v) => (v == null ? "NULL" : `'${escapeSqlString(String(v))}'`);
    const chunkSize = 500;
    for (let i = 0; i < updates.length; i += chunkSize) {
      const chunk = updates.slice(i, i + chunkSize);
      const structs = chunk.map(
        (u) =>
          `STRUCT(${sqlLit(u.id)} AS id, ${sqlLit(u.picked.name)} AS poc, ` +
          `${sqlLit(u.picked.empNo)} AS emp, ${sqlLit(u.email)} AS email)`
      );
      const sqlU = `
        UPDATE ${fqn} d
        SET DELIVERY_POC = s.poc, DELIVERY_POC_EMP_NO = s.emp, DELIVERY_POC_EMAIL = s.email
        FROM UNNEST([${structs.join(", ")}]) s
        WHERE CAST(d.ID AS STRING) = s.id
      `;
      const [job] = await bigquery.createQueryJob({ query: sqlU });
      await job.getQueryResults();
      totalUpdated += Number(job.metadata?.statistics?.query?.dmlStats?.updatedRowCount ?? 0);
    }
  }
  logDetail(`[deal sheet] DELIVERY_POC recompute backfill (AVP/DELIVERY_DIRECTOR): updatedRows=${totalUpdated}`);
  return { updated: totalUpdated };
}

/**
 * Recompute the derived EXT_OR_REHIRE_BY_RMG ("Extension/Rehire") column on every row of all 6 domain
 * deal sheet tables (active + ended). Must run as a post-sync pass, not at insert time: a brand-new
 * EXTENSION has to flip its PARENT DEAL row from blank to 'EXTENSION', and an extension's own value
 * moves REOFFERED -> REBOOKED when it starts. Idempotent — steady state updates 0 rows.
 * See extensionRehire.js for the full rule set.
 * @param {object} [options] - { datasetId }
 * @returns {Promise<{updated:number, byTable:Object<string,number>, runrateTableIds:string[]}>}
 */
async function backfillExtensionRehireForDealSheets(options = {}) {
  const datasetId =
    typeof options.datasetId === "string" && options.datasetId.trim() !== ""
      ? options.datasetId.trim()
      : config.datasetId;

  const result = await backfillExtensionRehire(
    { projectId: config.projectId, datasetId },
    // Multi-statement script: bigquery.query returns the rows of the final SELECT (per-table counts).
    { queryFn: (sql) => queryObjects(sql, 100) }
  );

  const byTableStr = Object.entries(result.byTable)
    .map(([t, n]) => `${t}=${n}`)
    .join(" ");
  logDetail(
    `[deal sheet] EXT_OR_REHIRE_BY_RMG recompute: updatedRows=${result.updated} ${byTableStr} runrateHistory=${result.runrateTableIds.join(",") || "none"}`
  );
  return result;
}

/**
 * Recompute EXT_OR_REHIRE_BY_RMG_NEW (EXT_OR_REHIRE_BY_RMG with the 365-day gap rule) on the Health
 * deal sheet + CH run-rate. Must run AFTER backfillExtensionRehireForDealSheets — it reads that column.
 * Idempotent — steady state updates 0 rows. See extensionRehireNew.js.
 * @param {object} [options] - { datasetId }
 * @returns {Promise<{updated:number|null, byTable:Object<string,number>}>}
 */
async function backfillExtensionRehireNewForDealSheets(options = {}) {
  const datasetId =
    typeof options.datasetId === "string" && options.datasetId.trim() !== ""
      ? options.datasetId.trim()
      : config.datasetId;

  const result = await backfillExtensionRehireNew(
    { projectId: config.projectId, datasetId },
    { queryFn: (sql) => queryObjects(sql, 100) }
  );
  const byTableStr = Object.entries(result.byTable)
    .map(([t, n]) => `${t}=${n}`)
    .join(" ");
  logDetail(`[deal sheet] ${EXT_OR_REHIRE_NEW_COLUMN} recompute: updatedRows=${result.updated} ${byTableStr}`);
  return result;
}

/**
 * Fill inherited fields on EXTENSION rows whose parent DEAL was synced AFTER them.
 *
 * applyExtensionInheritForInsertRows only looks for the parent at insert time, so an extension that
 * arrives first is written with CONTRACT_ID / SKU_NUMBER / hierarchy / ops all null and nothing ever
 * goes back for it. Fill-if-empty, UPDATE-only, idempotent — see extensionParentBackfill.js.
 * @param {object} [options] - { datasetId }
 * @returns {Promise<{updated:number|null, byTable:Object<string,number>}>}
 */
async function backfillExtensionParentInheritForDealSheets(options = {}) {
  const datasetId =
    typeof options.datasetId === "string" && options.datasetId.trim() !== ""
      ? options.datasetId.trim()
      : config.datasetId;

  if (backfillExtensionParentInherit == null) {
    ({ backfillExtensionParentInherit } = require("./extensionParentBackfill"));
  }

  const result = await backfillExtensionParentInherit(
    { projectId: config.projectId, datasetId },
    // Multi-statement script: bigquery.query returns the rows of the final SELECT (per-table counts).
    { queryFn: (sql) => queryObjects(sql, 100) }
  );

  const byTableStr = Object.entries(result.byTable)
    .map(([t, n]) => `${t}=${n}`)
    .join(" ");
  logDetail(
    `[deal sheet] EXTENSION parent-deal late-arrival backfill: filledRows=${result.updated == null ? "n/a" : result.updated} ${byTableStr}`
  );
  return result;
}

/**
 * A table's last-modified time from its metadata (a free API call, no query bytes).
 * @returns {Promise<{ lastModifiedMs: number|null, missing: boolean }>}
 */
async function fetchTableLastModifiedMs(datasetId, tableId) {
  try {
    const [meta] = await bigquery.dataset(datasetId).table(tableId).getMetadata();
    const ms = Number(meta?.lastModifiedTime);
    return { lastModifiedMs: Number.isFinite(ms) ? ms : null, missing: false };
  } catch (err) {
    if (err?.code === 404) return { lastModifiedMs: null, missing: true };
    logDetail(`[deal sheet] table metadata read failed ${datasetId}.${tableId}: ${String(err?.message || err).slice(0, 160)}`);
    return { lastModifiedMs: null, missing: false };
  }
}

/**
 * Fill RECRUITER_CLUSTER_REGION / CLIENT_CLUSTER_REGION / CLUSTER_TYPE (+ PLACEMENT_TARGET /
 * RECRUITER_TARGET, recomputed every run) on the cynet health deal sheet
 * (active + ended) with where each side sat AT THE TIME OF THE PLACEMENT, then rebuild the trace table
 * holding the full per-row reasoning. See clusterRegionResolver.js for the rules.
 *
 * FILL-IF-EMPTY: all three stay in MANUAL_COLUMNS and a hand-edited value is never overwritten, so
 * this is safe to re-run. Post-sync rather than insert-time, because the recruiter history and the
 * client cluster tables move independently of any one placement — a recruiter's region change has to
 * be picked up by rows that were inserted before it was recorded.
 * @param {object} [options] - { datasetId, skipTrace, traceMaxAgeMs }
 * @returns {Promise<{updated:number|null, byTable:Object<string,number>, traceTableId:string|null}>}
 */
async function backfillClusterRegionsForDealSheets(options = {}) {
  const datasetId =
    typeof options.datasetId === "string" && options.datasetId.trim() !== ""
      ? options.datasetId.trim()
      : config.datasetId;

  // Trace rebuild is diagnostics only and costs about as much as the fill itself, so an hourly caller
  // passes traceMaxAgeMs and the trace is rebuilt only when the table is older than that
  // (clusterFillSchedule.decideTraceRebuild). An explicit skipTrace still wins.
  let skipTrace = options.skipTrace === true;
  if (!skipTrace && Number.isFinite(options.traceMaxAgeMs)) {
    const meta = await fetchTableLastModifiedMs(datasetId, CLUSTER_TRACE_TABLE_ID);
    const decision = decideTraceRebuild({
      nowMs: Date.now(),
      traceLastModifiedMs: meta.lastModifiedMs,
      traceMissing: meta.missing,
      maxAgeMs: options.traceMaxAgeMs,
    });
    skipTrace = !decision.rebuild;
    logDetail(`[deal sheet] cluster trace ${decision.rebuild ? "REBUILD" : "skip"} (${decision.reason})`);
  }

  const result = await backfillClusterRegions(
    { projectId: config.projectId, datasetId, skipTrace },
    // Multi-statement script: bigquery.query returns the rows of the final SELECT (per-table counts).
    { queryFn: (sql) => queryObjects(sql, 100) }
  );

  const byTableStr = Object.entries(result.byTable)
    .map(([t, n]) => `${t}=${n}`)
    .join(" ");
  logDetail(
    `[deal sheet] cluster/region fill: updatedRows=${result.updated == null ? "n/a" : result.updated} ${byTableStr} trace=${result.traceTableId || "skipped"}`
  );
  return result;
}

/** One MERGE re-dating a chunk of system ownership rows; never matches a data team row. */
function buildOwnershipLogDateMergeSql(target, changes) {
  const str = (v) => (v == null ? "CAST(NULL AS STRING)" : `'${escapeSqlString(String(v))}'`);
  const date = (v) => (v == null ? "CAST(NULL AS DATE)" : `DATE '${escapeSqlString(String(v))}'`);
  const tuples = changes.map(
    (c) =>
      `(${str(c.ID)}, ${date(c.START_DATE)}, ${date(c.EXTENSION_START_DATE)}, ${date(c.INITIAL_START_DATE)}, ${date(c.OWNERSHIP_EFFECTIVE_DATE)}, ` +
      `${date(c.END_DATE_PREVIOUS_OWNER)}, ${str(c.EFFECTIVE_DATE_SOURCE)}, ${str(c.EFFECTIVE_DATE_PLACEMENT_ID)})`
  );
  const setClause = SYNCED_DATE_COLUMNS.map((col) => `${col} = u.${col}`).join(", ");
  return `MERGE \`${config.projectId}.${target.datasetId}.${target.tableId}\` o
USING (
  SELECT * FROM UNNEST(ARRAY<STRUCT<ID STRING, START_DATE DATE, EXTENSION_START_DATE DATE, INITIAL_START_DATE DATE,
    OWNERSHIP_EFFECTIVE_DATE DATE, END_DATE_PREVIOUS_OWNER DATE, EFFECTIVE_DATE_SOURCE STRING,
    EFFECTIVE_DATE_PLACEMENT_ID STRING>>[
    ${tuples.join(",\n    ")}
  ])
) u
ON o.ID = u.ID AND o.EDITED_BY IS DISTINCT FROM '${DATA_TEAM_EDITED_BY}'
WHEN MATCHED THEN UPDATE SET ${setClause}`;
}

async function runOwnershipLogDml(sql) {
  const [job] = await bigquery.createQueryJob({ query: sql });
  await job.getQueryResults();
  return Number(job.metadata?.statistics?.query?.dmlStats?.updatedRowCount ?? 0);
}

/**
 * Re-date the system's ownership_change_logs rows against the CURRENT deal sheet
 * (ownershipChangeLogRules.resolveStoredOwnershipLogDates): a provisional END_DATE + 1 /
 * TENTATIVE_END_DATE + 1 follows its anchor placement and becomes the next extension's START_DATE once
 * that extension is booked; START_DATE / INITIAL_START_DATE follow the row's placement.
 *
 * Data team rows are never read or written. Only rows whose values change are written, so a steady
 * state issues no DML. Rows of placements outside `domain` are left alone.
 *
 * @param {object} [options] - { dealSheetDatasetId, datasetId, tableId, domain, versions }
 *   `versions`: deal-sheet versions already fetched by the caller (fetchOwnershipScanVersions)
 * @param {object} [deps] - { queryFn, runDmlFn } (tests)
 * @returns {Promise<{updated:number, checked:number, disabled?:boolean}>}
 */
async function syncStoredOwnershipChangeLogDates(options = {}, deps = {}) {
  if (!ownershipLogWritesEnabled()) {
    logDetail(`[ownership change logs] date sync SKIP: OWNERSHIP_LOG_WRITES_ENABLED is off`);
    return { updated: 0, checked: 0, disabled: true };
  }
  const queryFn = deps.queryFn ?? queryObjects;
  const runDml = deps.runDmlFn ?? runOwnershipLogDml;
  const versions =
    options.versions ??
    (await fetchOwnershipScanVersions(
      { datasetId: options.dealSheetDatasetId, domain: options.domain ?? null },
      deps
    ));
  const index = buildOwnershipPlacementIndex(versions);
  if (index.byPid.size === 0) return { updated: 0, checked: 0 };

  const target = resolveOwnershipLogTable(options);
  const stored = await queryFn(
    `SELECT ID, CONTRACT_ID, PLACEMENT_ID, EDITED_BY, START_DATE, EXTENSION_START_DATE, INITIAL_START_DATE,
            OWNERSHIP_EFFECTIVE_DATE, END_DATE_PREVIOUS_OWNER, EFFECTIVE_DATE_SOURCE,
            EFFECTIVE_DATE_PLACEMENT_ID
     FROM \`${config.projectId}.${target.datasetId}.${target.tableId}\`
     WHERE PLACEMENT_ID IS NOT NULL AND EDITED_BY IS DISTINCT FROM '${DATA_TEAM_EDITED_BY}'`,
    500000
  );
  const changes = (stored || []).map((row) => resolveStoredOwnershipLogDates(row, index)).filter(Boolean);

  let updated = 0;
  for (let i = 0; i < changes.length; i += 500) {
    updated += await runDml(buildOwnershipLogDateMergeSql(target, changes.slice(i, i + 500)));
  }
  logDetail(
    `[ownership change logs] date sync: checked=${(stored || []).length} changed=${changes.length} updatedRows=${updated}`
  );
  return { updated, checked: (stored || []).length };
}

/**
 * Produce the fully-derived deal-sheet row for an API response (e.g. refreshDealSheetByPlacementId's
 * `data`) WITHOUT writing to BigQuery — mirrors the field-derivation insertEnrichedDealSheetBatch
 * applies, so the response shows the same values the table would hold. When a baseline exists
 * (existing placement), manual columns are carried forward + frozen exactly like the update-append
 * path (so hierarchy/DELIVERY_POC/SKU reflect the stored frozen values, not a re-derivation);
 * always then runs the insert-time fill steps for any still-empty derived fields.
 * @param {object} row - enriched row (from buildEnrichedRowsFromDealSheetCandidates)
 * @param {object|null} baseline - latest existing BigQuery row for this placement, or null
 * @param {object} [options] - { datasetId, tableId } of the destination deal-sheet table
 */
async function finalizeDealSheetRowForResponse(row, baseline, options = {}) {
  if (!row || typeof row !== "object") return row;
  let current = row;
  if (baseline && typeof baseline === "object") {
    current = applyDidNotAcceptStartEndFreeze(current, baseline).row;
    current = applyManualColumnsCarryForward(current, baseline).row;
    current = applyPreviousRecruiterOnRecruiterChange(current, baseline).row;
    current = applyTentativeDateFreeze(current, baseline).row;
    current = applyNewHireDateFreeze(current, baseline).row;
    current = applySubmissionDateFreeze(current, baseline).row;
    current = applyExtensionDateFreeze(current, baseline).row;
    current = applyOfferTimeStartDateFreeze(current, baseline).row;
    // Match the update-append path: hierarchy is frozen/carried-forward, not re-derived.
    current = applyFrozenStatusCsmCarryForward({ ...current, __CARRIED_FORWARD_UPDATE: true }, baseline);
  }
  let arr = [current];
  // FT DEAL with no baseline: preview the NEW_HIRE_DATE the first insert will stamp.
  arr = arr.map((r) => applyFtNewHireDateOnFirstInsert(r, new Date().toISOString()));
  arr = await applyExtensionInheritForInsertRows(arr, options);
  arr = await applyPreviousRecruiterIntoNewRecruiterHierarchyForRows(arr);
  arr = await applyDealRecruiterHierarchyForInsertRows(arr, options);
  arr = applyExtensionStartDatesForInsertRows(arr);
  arr = applyOriginalStartDateForDealRows(arr);
  arr = arr.map((r) => applyEndedPlacementStatusByInitialStart(r));
  arr = applyDidNotAcceptDateOverrides(arr);
  // Prior-ended-placement date override intentionally not applied — see insertEnrichedDealSheetBatch.
  arr = await applyOnsiteAmCsmHierarchyForRows(arr, options);
  arr = arr.map((row) => applyHierarchyNameEmpConsistency(row));
  arr = await applyDeliveryPocForInsertRows(arr, options);
  arr = arr.map((row) => applyHealthDefaultEntity(row));
  arr = arr.map((row) => applyFtPaymentTerms(row));
  const finalized = arr[0];
  if (finalized && typeof finalized === "object" && "__CARRIED_FORWARD_UPDATE" in finalized) {
    delete finalized.__CARRIED_FORWARD_UPDATE;
  }
  return finalized;
}

/** The shared BigQuery client (same auth as every write here), for modules with their own tables. */
function getBigQueryClient() {
  return bigquery;
}

module.exports = {
  getBigQueryClient,
  escapeSqlString,
  HIERARCHY_FROZEN_STATUS_PREFIXES,
  isHierarchyFrozenStatus,
  hierarchyOpenStatusSqlPredicate,
  queryObjects,
  runDml,
  fetchExistingDealSheetIdsSet,
  fetchExistingPlacementIdsSet,
  fetchExistingRateChangeLogContractKeysSet,
  fetchExistingRateChangeLogIndex,
  rateChangeLogTransitionsMatch,
  refreshRateChangeLogPlacementStatus,
  RATE_CHANGE_LOG_TRANSITION_COLUMNS,
  fetchContractRateChangePairsFromActive,
  buildRateChangeLogDedupeKey,
  fetchExistingDealSheetIdsSetAnyActiveTable,
  fetchExistingPlacementIdsSetAnyActiveTable,
  fetchPlacementStatusesByPlacementIds,
  fetchLatestRowsByDealSheetIds,
  fetchLatestTwoRowsByDealSheetIdsAcrossActive,
  fetchLatestRowsByDealSheetPlacementPairs,
  fetchLatestAdditionalCostLogRowsByKeys,
  buildTerminationReasonLogCompositeKey,
  fetchLatestTerminationReasonLogRowsByKeys,
  insertTerminationReasonLogBatch,
  insertAll,
  insertEnrichedDealSheetBatch,
  insertEnrichedDealSheetBatchRouted,
  insertRateChangeLogBatch,
  insertAdditionalCostLogBatch,
  getDealSheetRowCount,
  getActiveDealSheetTotalRowCount,
  fetchActiveDealSheetUpdateTargets,
  fetchLatestActiveDealSheetPlacementPairs,
  computeInsertId,
  buildLoadJobPayload,
  resolveBqDatasetTable,
  fetchDistinctPlacementIdsFromTable,
  fetchLatestRowsByPlacementIds,
  upsertEndedRecordsByPlacementId,
  deleteActiveRowsMatchedInEnded,
  normalizeForCompare,
  hasBusinessColumnChanges,
  compareValueForApiOwnedColumn,
  resolveFirstInsertPlacementAllowlist,
  placementStatusAllowsFirstInsert,
  buildDealSheetPlacementCompositeKey,
  buildAdditionalCostLogCompositeKey,
  normalizeMoveRunrate,
  applyMoveRunrateAppendOverride,
  applyIsRejectedResetForChangedUpdate,
  applyContractIdCarryForward,
  revalidateDealContractIdAgainstRunrate,
  isEarlierLinkOfSameChain,
  repairStoredContractIdForPlacement,
  fetchRunrateWindowForContractId,
  allocateContractIdForRepair,
  buildRunrateWindowForContractIdSql,
  legacyInheritedColumnsForDealRow,
  vacateSelfReferencedHierarchyRoles,
  normalizeHierarchyPersonName,
  applyManualColumnsCarryForward,
  legacyWindowCoversAnyOwnDate,
  applyTentativeDateFreeze,
  hasLiveTentativeEndDateChange,
  applyHealthDefaultEntity,
  HEALTH_DEFAULT_ENTITY,
  applyNewHireDateFreeze,
  applySubmissionDateFreeze,
  applyOfferTimeStartDateFreeze,
  applyExtensionDateFreeze,
  applyExtensionStartDateForRow,
  applyExtensionStartDatesForInsertRows,
  applyOriginalStartDateForDealRows,
  applyDidNotAcceptDateOverrides,
  applyDidNotAcceptDateOverridesForRow,
  applyDidNotAcceptStartEndFreeze,
  rowNeedsOfferRejectedExtensionEndedDates,
  fetchOfferRejectedExtensionEndedDatesByPlacementId,
  applyOfferRejectedExtensionEndedDatesForInsertRows,
  fetchNewHireDatesFromActiveTable,
  resolveNewHireDatesForEndedRows,
  computeDealSheetFirstInsertDateStamps,
  fetchContractIdsByDealSheetIds,
  fetchMaxContractIdSeqForTable,
  fetchContractIdsForExtensions,
  fetchLegacyContractIdentityForDealRows,
  legacyRunrateWindowStartSql,
  fetchLocumsRunrateIdentityForDealRows,
  buildLegacyContractLookupKey,
  runrateEntryForResolvedContract,
  normalizeClientIdKeyPart,
  skuAllowedForPlacementStatus,
  legacyDealManualColumns,
  legacyCarryColumns,
  legacyExtensionHierarchyColumns,
  fetchEmployeeDirectoryByEmails,
  buildActiveDealSheetsUnionSql,
  formatDateOnlyForSql,
  EXTENSION_RUNRATE_HIERARCHY_COLUMNS,
  EXTENSION_RUNRATE_MANUAL_COLUMNS,
  RUNRATE_LOCATION_SCOPED_MANUAL_COLUMNS,
  buildExtensionSameLocationSql,
  usesLiveRecruiterHierarchy,
  LIVE_MANAGED_HIERARCHY_FIELDS,
  applyLiveRecruiterHierarchyToDealSheet,
  DEAL_SHEET_MISSING_COLUMNS_BY_TABLE,
  resolveDealSheetMissingColumns,
  RATE_CHANGE_LOG_EXCLUDED_TABLE_IDS,
  buildActiveDealSheetSchemaSafeUnionParts,
  DELIVERY_POC_PRIORITY,
  RUNRATE_HIERARCHY_MISSING_COLUMNS_BY_TABLE,
  ACTIVE_CHANGE_SCAN_MISSING_COLUMNS_BY_TABLE,
  buildActiveChangeScanColumnList,
  buildActiveChangeScanUnionParts,
  RUNRATE_EXTRA_MANUAL_COLUMNS_BY_TABLE,
  RUNRATE_MANUAL_MISSING_COLUMNS_BY_TABLE,
  resolveExtensionRunrateHierarchyColumns,
  EXTENSION_RUNRATE_ELIGIBLE_PLACEMENT_STATUSES,
  isExtensionRunrateEligiblePlacementStatus,
  buildRunrateEligiblePlacementStatusSqlPredicate,
  EXTENSION_PARENT_DEAL_INHERIT_COLUMNS,
  PARENT_DEAL_INHERIT_MISSING_COLUMNS_BY_TABLE,
  PARENT_DEAL_INHERIT_EXTRA_COLUMNS_BY_TABLE,
  resolveExtensionParentDealInheritColumns,
  SQL_CANDIDATE_EMAIL_NORM,
  SQL_PHONE_NUMBER_NORM,
  rowNeedsExtensionInsertBackfill,
  rowNeedsExtensionRunrateBackfill,
  fetchExtensionParentDealInheritByPlacementId,
  fetchExtensionPriorExtensionInheritByPlacementId,
  fetchExtensionRunrateBackfillByPlacementId,
  resolveContractIdsForRunrateMatchedExtensions,
  applyExtensionInheritForInsertRows,
  applyExtensionRunrateBackfillForInsertRows,
  rowNeedsDealRecruiterHierarchyBackfill,
  fetchDealRecruiterHierarchyByPlacementId,
  applyDealRecruiterHierarchyForInsertRows,
  findPreviousRecruiterSeatInChain,
  applyPreviousRecruiterIntoNewRecruiterHierarchyForRows,
  fetchHierarchyLevelChainsByKey,
  fetchDealSheetRecruiterChangePairsFromActive,
  buildInorganicHierarchyLogCandidate,
  filterInorganicHierarchyAgainstFrozenOrganic,
  fetchContractOrganicOwnersForInorganicRows,
  dropContractOrganicOwnersFromInorganicRow,
  applyContractOrganicOwnerFilterToInorganicRows,
  buildInorganicHierarchyLogDedupeKey,
  buildInorganicRecruiterChangeKey,
  fetchExistingInorganicHierarchyLogKeysSet,
  resolveInorganicHierarchyLogRows,
  fetchActiveExtensionRowsForInorganic,
  fetchRunrateInorganicForExtensions,
  resolveExtensionInorganicLogRows,
  insertInorganicHierarchyLogBatch,
  fetchOnsiteAmCsmHierarchyByKey,
  applyOnsiteAmCsmHierarchyForRows,
  applyFrozenStatusCsmCarryForward,
  pickDeliveryPocForRow,
  pickInorganicRestrictedDeliveryPocForRow,
  applyDeliveryPocForInsertRows,
  fetchCsmHierarchyDivergenceCandidates,
  fetchRecruiterHierarchyReconciliation,
  buildInorganicCandidateFromReconciliation,
  buildOwnershipChangeLogRowsForHierarchyMoves,
  applyRecruiterHierarchyMovesToDealSheet,
  mergeInorganicHierarchyLogCandidates,
  CANADA_OWNERSHIP_HIERARCHY_TARGETS,
  OWNERSHIP_LOG_WRITES_ENABLED_FOR_CANADA,
  fetchContractSegmentRateChangePairsFromActive,
  vacateDuplicatePersonHierarchyRoles,
  fetchAuthoritativeHierarchyColumnByEmpNo,
  ownershipLogWritesEnabled,
  fetchOwnershipScanVersions,
  buildOwnershipChangeLogRowsFromVersions,
  insertContractChainOwnershipLogsForInsertedRows,
  buildConsecutiveContractPlacementPairs,
  contractSegmentRateFieldsDiffer,
  placementVersionRateFieldsDiffer,
  fetchPlacementVersionRateChangePairsFromActive,
  RATE_LOG_ADDED_COMPARE_FIELDS,
  insertOwnershipChangeLogBatch,
  buildOwnershipLogDateMergeSql,
  syncStoredOwnershipChangeLogDates,
  overwriteOwnershipChangeLogCandidateInfoFromDealSheet,
  overwriteDealSheetEffectiveDatesFromTentative,
  overwriteDealSheetEffectiveDatesFromExtensions,
  dealSheetEffectiveDateFromTentative,
  addOneDayToDateOnly,
  applyHierarchyNameEmpConsistency,
  backfillHierarchyEmpNoNaForActive,
  backfillDeliveryPocForActive,
  backfillExtensionRehireForDealSheets,
  backfillExtensionRehireNewForDealSheets,
  backfillClusterRegionsForDealSheets,
  fetchTableLastModifiedMs,
  backfillExtensionParentInheritForDealSheets,
  applyPreviousRecruiterOnRecruiterChange,
  finalizeDealSheetRowForResponse,
};
