/**
 * EXT_OR_REHIRE_BY_RMG_NEW — helper "Extension/Rehire" column with the 12-month gap rule
 * (business rule, 2026-12-02). Cynet Health deal sheet + all_CH_data_runrate ONLY; Canada, Locums
 * and Systems do not carry it.
 *
 * It starts from the stored EXT_OR_REHIRE_BY_RMG value on the same row (which this job never
 * touches) and changes only the rebook values:
 *
 *   gap from the previous contract's END to this contract's START > 365 days:
 *     REBOOKED              -> blank      (a return after 12+ months is a fresh start, not a rebook)
 *     REBOOKED / EXTENSION  -> EXTENSION  (extension of that fresh start)
 *   everything else (gap <= 365, no previous contract found, REOFFERED, EXTENSION, blank):
 *     same value as EXT_OR_REHIRE_BY_RMG
 *
 * "This contract's START" (the anchor) per row:
 *   - DEAL row (deal sheet / run-rate pipeline)  : its own start.
 *   - EXTENSION row                               : the own start of the DEAL it hangs off — same
 *     chain rule as extensionRehire.js (candidate + client + VMS job, newest DEAL starting at or
 *     before the extension). No such DEAL in the Health tables (it lives in data-team run-rate) ->
 *     the extension's INITIAL_START_DATE (the contract's original start), else its own start.
 *   - data-team run-rate row (no PLACEMENT_ID)   : its START_DATE (one row = one contract).
 *
 * "Previous contract's END": among the candidate's contracts that STARTED (STARTED / ACTIVE /
 * ENDED / ENDED<30), any client, starting strictly before the anchor, the latest
 * COALESCE(END_DATE, TENTATIVE_END_DATE). If one of those started contracts has no end date at all
 * the gap cannot be measured and the row keeps its old value.
 *
 * History is read from cynet_health_deal_sheet, cynet_health_ended_deal_sheet and
 * all_CH_data_runrate (pipeline + data-team rows). Only the first and last are written.
 *
 * Runs in the post-sync pass right AFTER the EXT_OR_REHIRE_BY_RMG recompute, because it reads that
 * column. One idempotent multi-statement job: steady state updates 0 rows. A backfill is the same
 * job run once (see sql/ext_or_rehire_new_backfill_20261202.sql), so after the backfill the sync has
 * nothing left to change.
 */

const config = require("./config");
const { readableTableSql } = require("./startDateSwap");
const {
  STARTED_PLACEMENT_STATUSES,
  CANDIDATE_KEY_SQL,
  buildUnitKeySql,
  filterExistingTableIds,
} = require("./extensionRehire");

const EXT_OR_REHIRE_NEW_COLUMN = "EXT_OR_REHIRE_BY_RMG_NEW";
const EXT_OR_REHIRE_OLD_COLUMN = "EXT_OR_REHIRE_BY_RMG";

/** A gap of MORE than this many days (previous END -> this START) is not a rebook. */
const REBOOK_MAX_GAP_DAYS = 365;

const HEALTH_DEAL_SHEET_TABLE_ID = "cynet_health_deal_sheet";
const HEALTH_ENDED_DEAL_SHEET_TABLE_ID = "cynet_health_ended_deal_sheet";

/** Tables that carry (and get written with) the new column. */
function writeTableIds() {
  return [HEALTH_DEAL_SHEET_TABLE_ID, config.runrateTableId];
}

function compactUpper(value) {
  if (value == null) return "";
  return String(value).toUpperCase().replace(/\s+/g, "");
}

/**
 * JS twin of the SQL value mapping.
 * @param {string|null} oldValue - stored EXT_OR_REHIRE_BY_RMG
 * @param {boolean} gapOver365 - the row's contract starts more than 365 days after the previous END
 * @returns {string|null}
 */
function computeExtOrRehireNew(oldValue, gapOver365) {
  const old = oldValue == null || String(oldValue).trim() === "" ? null : oldValue;
  if (gapOver365 !== true || old == null) return old;
  const key = compactUpper(old);
  if (key === "REBOOKED") return null;
  if (key === "REBOOKED/EXTENSION") return "EXTENSION";
  return old;
}

/**
 * JS twin of the SQL gap test.
 * @param {string|null} anchorDate - YYYY-MM-DD
 * @param {string|null} previousEndDate - YYYY-MM-DD, latest END of an earlier started contract
 * @param {boolean} [openPrior] - an earlier started contract has no end date
 */
function isGapOverRebookLimit(anchorDate, previousEndDate, openPrior = false) {
  if (openPrior || !anchorDate || !previousEndDate) return false;
  const a = Date.parse(`${anchorDate}T00:00:00Z`);
  const p = Date.parse(`${previousEndDate}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(p)) return false;
  return Math.round((a - p) / 86400000) > REBOOK_MAX_GAP_DAYS;
}

function sqlStringList(values) {
  return values.map((v) => `'${String(v).replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`).join(", ");
}

/** SQL mapping old value -> new value for a flagged row (`col` = the old column reference). */
function flaggedValueSql(col) {
  const key = `REGEXP_REPLACE(UPPER(${col}), r'\\s', '')`;
  return `CASE
      WHEN ${key} = 'REBOOKED' THEN CAST(NULL AS STRING)
      WHEN ${key} = 'REBOOKED/EXTENSION' THEN 'EXTENSION'
      ELSE ${col}
    END`;
}

/**
 * Row key shared by the read side and the UPDATE: the deal sheet unit key for pipeline rows,
 * candidate + START_DATE for data-team run-rate rows (they have no id; one row = one contract).
 * Never NULL, so NOT IN against the flagged keys behaves.
 */
function buildRowKeySql(alias, isRunrate) {
  const p = alias ? `${alias}.` : "";
  const unitKey = buildUnitKeySql(alias);
  if (!isRunrate) return `IFNULL(${unitKey}, '')`;
  const candidateKey = CANDIDATE_KEY_SQL.replace(/\b(CANDIDATE_ID|CANDIDATE_EMAIL)\b/g, `${p}$1`);
  return `IF(
        ${p}PLACEMENT_ID IS NULL AND ${p}DEAL_SHEET_ID IS NULL,
        CONCAT('dt:', IFNULL(${candidateKey}, '?'), '|', IFNULL(CAST(${p}START_DATE AS STRING), '?')),
        IFNULL(${unitKey}, '')
      )`;
}

/**
 * Build the idempotent job. `previewOnly` writes nothing and returns table / old new value / new
 * new value counts.
 * @param {object} [options] - { projectId, datasetId, readTableIds, previewOnly }
 * @returns {{sql: string, writeTableIds: string[], readTableIds: string[]}}
 */
function buildExtensionRehireNewSql(options = {}) {
  const projectId = options.projectId || config.projectId;
  const datasetId = options.datasetId || config.datasetId;
  const writes = writeTableIds();
  const runrateTableId = config.runrateTableId;
  // History-only tables (default: the Health ended table). The write tables are always read.
  const readTableIds = Array.isArray(options.readTableIds)
    ? [...new Set([...writes, ...options.readTableIds])]
    : [...writes, HEALTH_ENDED_DEAL_SHEET_TABLE_ID];
  const previewOnly = options.previewOnly === true;
  const started = sqlStringList(STARTED_PLACEMENT_STATUSES);

  const union = readTableIds
    .map((tableId) => {
      const isRunrate = tableId === runrateTableId;
      const isWrite = writes.includes(tableId);
      return `    SELECT
      '${tableId}' AS table_id,
      ${isRunrate ? "TRUE" : "FALSE"} AS is_runrate,
      ${isRunrate ? "PLACEMENT_ID IS NULL AND DEAL_SHEET_ID IS NULL" : "FALSE"} AS is_datateam,
      ${buildRowKeySql("", isRunrate)} AS row_key,
      ${buildUnitKeySql()} AS unit_key,
      UPPER(TRIM(CAST(DEAL_TYPE AS STRING))) AS deal_type,
      IFNULL(UPPER(TRIM(CAST(PLACEMENT_STATUS AS STRING))) IN (${started}), FALSE) AS status_started,
      ${CANDIDATE_KEY_SQL} AS candidate_key,
      CASE
        WHEN CLIENT_ID IS NOT NULL THEN CONCAT('cid:', CAST(CLIENT_ID AS STRING))
        WHEN NULLIF(LOWER(TRIM(CAST(PARENT_CLIENT_NAME AS STRING))), '') IS NOT NULL
          THEN CONCAT('pc:', LOWER(TRIM(CAST(PARENT_CLIENT_NAME AS STRING))))
      END AS client_key,
      NULLIF(TRIM(CAST(VMS_JOB_ID AS STRING)), '') AS vms_job_key,
      START_DATE AS own_start,
      ${isWrite ? "INITIAL_START_DATE" : "CAST(NULL AS DATE)"} AS initial_start,
      COALESCE(END_DATE, TENTATIVE_END_DATE) AS end_key,
      LAST_UPDATED AS date_and_time,
      ${isWrite ? "TRUE" : "FALSE"} AS is_write,
      ${EXT_OR_REHIRE_OLD_COLUMN} AS old_value,
      ${isWrite ? EXT_OR_REHIRE_NEW_COLUMN : "CAST(NULL AS STRING)"} AS current_new_value
    FROM ${readableTableSql(projectId, datasetId, tableId)}`;
    })
    .join("\n    UNION ALL\n");

  const updates = writes
    .map((tableId) => {
      const isRunrate = tableId === runrateTableId;
      const fqn = `\`${projectId}.${datasetId}.${tableId}\``;
      const key = buildRowKeySql("t", isRunrate);
      const flagged = flaggedValueSql(`t.${EXT_OR_REHIRE_OLD_COLUMN}`);
      return `UPDATE ${fqn} t
SET ${EXT_OR_REHIRE_NEW_COLUMN} = ${flagged}
WHERE ${key} IN (SELECT row_key FROM xr_flagged)
  AND t.${EXT_OR_REHIRE_NEW_COLUMN} IS DISTINCT FROM ${flagged};

UPDATE ${fqn} t
SET ${EXT_OR_REHIRE_NEW_COLUMN} = t.${EXT_OR_REHIRE_OLD_COLUMN}
WHERE ${key} NOT IN (SELECT row_key FROM xr_flagged)
  AND t.${EXT_OR_REHIRE_NEW_COLUMN} IS DISTINCT FROM t.${EXT_OR_REHIRE_OLD_COLUMN};`;
    })
    .join("\n\n");

  const sql = `-- ${EXT_OR_REHIRE_NEW_COLUMN}: EXT_OR_REHIRE_BY_RMG with the ${REBOOK_MAX_GAP_DAYS}-day gap rule (idempotent; see extensionRehireNew.js).
CREATE TEMP TABLE xr_rows AS
  SELECT * FROM (
${union}
  );

CREATE TEMP TABLE xr_flagged AS
  WITH units AS (
    -- Pipeline units (one DEAL_SHEET_ID / PLACEMENT_ID). Shape from the deal sheet's latest row,
    -- run-rate only when the deal sheet has none. Started is sticky.
    SELECT
      unit_key,
      IFNULL(LOGICAL_OR(status_started), FALSE) AS ever_started,
      ARRAY_AGG(
        STRUCT(deal_type, candidate_key, client_key, vms_job_key, own_start, initial_start, end_key)
        ORDER BY is_runrate ASC, date_and_time DESC NULLS LAST, table_id ASC
        LIMIT 1
      )[SAFE_OFFSET(0)] AS latest
    FROM xr_rows
    WHERE NOT is_datateam AND unit_key IS NOT NULL
    GROUP BY unit_key
  ),
  units_flat AS (
    SELECT
      unit_key,
      ever_started,
      latest.deal_type AS deal_type,
      latest.candidate_key AS candidate_key,
      latest.own_start AS own_start,
      latest.initial_start AS initial_start,
      latest.end_key AS end_key,
      IF(
        latest.candidate_key IS NULL OR latest.client_key IS NULL,
        NULL,
        CONCAT(
          latest.candidate_key, '|', latest.client_key,
          IF(latest.vms_job_key IS NULL, '', CONCAT('|vms:', latest.vms_job_key))
        )
      ) AS chain_key
    FROM units
  ),
  spans AS (
    -- Every contract the candidate STARTED: pipeline units + data-team run-rate rows.
    SELECT candidate_key, own_start AS span_start, end_key AS span_end
    FROM units_flat
    WHERE ever_started AND candidate_key IS NOT NULL AND own_start IS NOT NULL
    UNION ALL
    SELECT candidate_key, own_start, end_key
    FROM xr_rows
    WHERE is_datateam AND status_started AND candidate_key IS NOT NULL AND own_start IS NOT NULL
  ),
  extension_parents AS (
    -- Same parent rule as extensionRehire.js: newest DEAL of the chain starting at or before it.
    SELECT
      e.unit_key,
      ARRAY_AGG(d.own_start ORDER BY d.own_start DESC NULLS LAST, d.unit_key DESC LIMIT 1)[SAFE_OFFSET(0)]
        AS parent_start
    FROM units_flat e
    JOIN units_flat d
      ON d.chain_key = e.chain_key
     AND d.deal_type = 'DEAL'
     AND (e.own_start IS NULL OR d.own_start IS NULL OR d.own_start <= e.own_start)
    WHERE e.deal_type = 'EXTENSION' AND e.chain_key IS NOT NULL
    GROUP BY e.unit_key
  ),
  anchors AS (
    SELECT
      u.unit_key AS row_key,
      u.candidate_key,
      CASE
        WHEN u.deal_type = 'EXTENSION' AND ep.unit_key IS NOT NULL THEN ep.parent_start
        WHEN u.deal_type = 'EXTENSION' THEN COALESCE(u.initial_start, u.own_start)
        ELSE u.own_start
      END AS anchor
    FROM units_flat u
    LEFT JOIN extension_parents ep USING (unit_key)
    UNION ALL
    SELECT DISTINCT row_key, candidate_key, own_start
    FROM xr_rows
    WHERE is_datateam
  ),
  gaps AS (
    SELECT
      a.row_key,
      ANY_VALUE(a.anchor) AS anchor,
      MAX(s.span_end) AS prev_end,
      LOGICAL_OR(s.span_start IS NOT NULL AND s.span_end IS NULL) AS open_prior
    FROM anchors a
    LEFT JOIN spans s
      ON s.candidate_key = a.candidate_key
     AND s.span_start < a.anchor
    WHERE a.candidate_key IS NOT NULL AND a.anchor IS NOT NULL AND a.row_key IS NOT NULL
    GROUP BY a.row_key
  )
  SELECT row_key, anchor, prev_end, DATE_DIFF(anchor, prev_end, DAY) AS gap_days
  FROM gaps
  WHERE prev_end IS NOT NULL
    AND NOT IFNULL(open_prior, FALSE)
    AND DATE_DIFF(anchor, prev_end, DAY) > ${REBOOK_MAX_GAP_DAYS};

CREATE TEMP TABLE xr_target AS
  SELECT
    r.table_id,
    r.is_datateam,
    r.old_value,
    r.current_new_value,
    IF(f.row_key IS NOT NULL, ${flaggedValueSql("r.old_value")}, r.old_value) AS new_value
  FROM xr_rows r
  LEFT JOIN xr_flagged f USING (row_key)
  WHERE r.is_write;

${
    previewOnly
      ? `-- Preview only: nothing is written. Per table: EXT_OR_REHIRE_BY_RMG -> new value, all rows, and how
-- many of them the job would write now.
SELECT
  table_id,
  IF(is_datateam, 'data-team', 'pipeline') AS row_source,
  IFNULL(old_value, '(blank)') AS ext_or_rehire_by_rmg,
  IFNULL(new_value, '(blank)') AS new_value,
  COUNT(*) AS row_count,
  COUNTIF(current_new_value IS DISTINCT FROM new_value) AS rows_changing
FROM xr_target
GROUP BY 1, 2, 3, 4
ORDER BY 1, 2, 3, 4;`
      : `CREATE TEMP TABLE xr_pending AS
  SELECT t AS table_id, IFNULL(c.changed_rows, 0) AS changed_rows
  FROM UNNEST([${sqlStringList(writes)}]) AS t
  LEFT JOIN (
    SELECT table_id, COUNT(*) AS changed_rows
    FROM xr_target
    WHERE current_new_value IS DISTINCT FROM new_value
    GROUP BY table_id
  ) c ON c.table_id = t;

${updates}

SELECT table_id, changed_rows FROM xr_pending ORDER BY table_id;`
  }
`;

  return { sql, writeTableIds: writes, readTableIds };
}

/**
 * Recompute EXT_OR_REHIRE_BY_RMG_NEW on the Health deal sheet + CH run-rate. Idempotent.
 * @param {object} [options] - { projectId, datasetId }
 * @param {object} deps - { queryFn(sql): Promise<object[]> }
 * @returns {Promise<{updated:number|null, byTable:Object<string,number>}>}
 */
async function backfillExtensionRehireNew(options = {}, deps = {}) {
  const queryFn = deps.queryFn;
  if (typeof queryFn !== "function") throw new Error("backfillExtensionRehireNew requires deps.queryFn");

  // The ended table is history only; skip it if it is missing rather than fail the whole job.
  const ended = await filterExistingTableIds([HEALTH_ENDED_DEAL_SHEET_TABLE_ID], options, deps);
  const { sql, writeTableIds: writes } = buildExtensionRehireNewSql({ ...options, readTableIds: ended });
  const rows = (await queryFn(sql)) || [];
  if (rows.length === 0) return { updated: null, byTable: {} };

  const byTable = {};
  for (const tableId of writes) byTable[tableId] = 0;
  let updated = 0;
  for (const row of rows) {
    const tableId = row?.table_id == null ? "" : String(row.table_id).trim();
    const count = Number(row?.changed_rows ?? 0);
    if (!tableId || !Number.isFinite(count)) continue;
    byTable[tableId] = count;
    updated += count;
  }
  return { updated, byTable };
}

module.exports = {
  EXT_OR_REHIRE_NEW_COLUMN,
  REBOOK_MAX_GAP_DAYS,
  computeExtOrRehireNew,
  isGapOverRebookLimit,
  buildExtensionRehireNewSql,
  backfillExtensionRehireNew,
};
