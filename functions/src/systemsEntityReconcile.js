/**
 * Keep ENTITY right on rows already in the Cynet Systems tables (2026-12-14): when a super admin
 * adds or changes an entity rule in the RR dashboard, every stored row of cynet_systems_deal_sheet
 * and all_CS_data_runrate is re-checked against the rules, and a row whose ENTITY is now wrong is
 * updated in place, with its CALCULATED_MARGIN recomputed for the new entity.
 *
 * Runs after every dealSheetSyncTriggerSystems run, and from systemsEntityRulesWatcher within a few
 * minutes of a rule change (index.js).
 *
 * Which rows are touched:
 *   - CANADA rows never are: CANADA comes from CAD rates (built in, first in the order), which the
 *     stored row no longer shows, so a rule cannot overrule it.
 *   - Rows whose ENTITY is not one the rules manage (e.g. the data team's "Internal") are left alone.
 *   - Everything else gets the entity its Client Name / SKU rules give, else SYSTEMS.
 *
 * CALCULATED_MARGIN for the new entity, from the row's own stored rates (the user's choice: ENTITY
 * and the margins change together):
 *   HEALTH        -> Cynet Health's formula (healthCalculatedMargin)
 *   CANADA        -> unchanged (Canada's formula needs CEIPAL's Loaded Cost, which is not stored)
 *   anything else -> FINAL_BILL_RATE - FINAL_PAY_RATE
 *   Full Time rows and rows without the rates keep the value they have.
 * The other rate columns do not depend on the entity outside Canada, so they stay as they are.
 */

const config = require("./config");
const { DEFAULT_ENTITY, normalizeEntity, resolveEntity } = require("./systemsEntityRules");
const { healthCalculatedMargin, DEFAULT_PROJECT_DURATION_WEEKS } = require("./systemsCeipalMapping");

/** BigQuery FLOAT64 columns may come back as numbers or numeric strings. */
function num(v) {
  if (v == null || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function round(n, digits) {
  if (n == null || !Number.isFinite(n)) return null;
  const f = 10 ** digits;
  return Math.round((n + Number.EPSILON) * f) / f;
}

function isFullTime(row) {
  return [row.PLACEMENT_TYPE, row.TYPE].some((v) => String(v ?? "").trim().toUpperCase() === "FT");
}

/**
 * CALCULATED_MARGIN for `row` once it belongs to `entity`; `undefined` means keep the stored value.
 * @param {object} row stored row (BigQuery column names)
 * @param {string} entity
 * @param {number} digits rounding of the stored value (deal sheet 6, runrate 2)
 */
function calculatedMarginFor(row, entity, digits) {
  if (entity === "CANADA" || isFullTime(row)) return undefined;
  if (entity === "HEALTH") {
    const payRate = num(row.PAY_RATE);
    const billRate = num(row.BILL_RATE);
    if (payRate == null || billRate == null) return undefined;
    const v = healthCalculatedMargin({
      type: row.TYPE == null ? null : String(row.TYPE).trim(),
      payRate,
      perDiem: num(row.PER_DIEM_HOURLY),
      billRate,
      mspFee: num(row.CLIENT_MSP_FEE),
      scheduleHours: num(row.SCHEDULE_HOURS_1),
      projectDurationWeeks: num(row.PROJECT_DURATION) ?? DEFAULT_PROJECT_DURATION_WEEKS,
    });
    return v == null ? undefined : round(v, digits);
  }
  const fbr = num(row.FINAL_BILL_RATE);
  const fpr = num(row.FINAL_PAY_RATE);
  if (fbr == null || fpr == null) return undefined;
  return round(fbr - fpr, digits);
}

/**
 * The ENTITY / CALCULATED_MARGIN updates the rules call for, one per stored row that changes.
 * @param {object[]} rows stored rows: ID, ENTITY, PARENT_CLIENT_NAME, SKU_NUMBER, CLIENT_STATE and the rate columns
 * @param {object} rules normalizeEntityRules() output
 * @param {{ digits?: number }} [opts]
 * @returns {{ ID: string, FROM_ENTITY: string, ENTITY: string, CALCULATED_MARGIN: number|null, KEEP_MARGIN: boolean }[]}
 */
function planEntityChanges(rows, rules, { digits = 6 } = {}) {
  const managed = new Set([DEFAULT_ENTITY, ...rules.entities]);
  const changes = [];
  for (const row of rows) {
    if (row?.ID == null || String(row.ID).trim() === "") continue;
    const current = normalizeEntity(row.ENTITY) ?? "";
    if (current === "CANADA") continue;
    if (current !== "" && !managed.has(current)) continue;
    const target =
      resolveEntity({ client: row.PARENT_CLIENT_NAME, sku: row.SKU_NUMBER, state: row.CLIENT_STATE }, rules) ?? DEFAULT_ENTITY;
    if (target === current) continue;
    const cm = calculatedMarginFor(row, target, digits);
    changes.push({
      ID: String(row.ID),
      FROM_ENTITY: current,
      ENTITY: target,
      CALCULATED_MARGIN: cm === undefined ? null : cm,
      KEEP_MARGIN: cm === undefined,
    });
  }
  return changes;
}

function sqlString(v) {
  return `'${String(v).replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

function sqlFloat(v) {
  return v == null || !Number.isFinite(v) ? "NULL" : String(v);
}

/**
 * One UPDATE for a batch of changes. A row is only updated while it still has the ENTITY the plan
 * saw, so a change made in between (an RR edit) is not overwritten.
 */
function buildUpdateSql(tableRef, changes) {
  const structs = changes
    .map((c) => `(${sqlString(c.ID)}, ${sqlString(c.FROM_ENTITY)}, ${sqlString(c.ENTITY)}, ${sqlFloat(c.CALCULATED_MARGIN)}, ${c.KEEP_MARGIN ? "TRUE" : "FALSE"})`)
    .join(",\n  ");
  return `UPDATE ${tableRef} t
SET ENTITY = c.ENTITY,
    CALCULATED_MARGIN = IF(c.KEEP_MARGIN, t.CALCULATED_MARGIN, c.CALCULATED_MARGIN)
FROM UNNEST(ARRAY<STRUCT<ID STRING, FROM_ENTITY STRING, ENTITY STRING, CALCULATED_MARGIN FLOAT64, KEEP_MARGIN BOOL>>[
  ${structs}
]) c
WHERE t.ID = c.ID
  AND IFNULL(UPPER(TRIM(REGEXP_REPLACE(t.ENTITY, r'\\s+', ' '))), '') = c.FROM_ENTITY`;
}

const READ_COLUMNS = [
  "ID", "ENTITY", "PARENT_CLIENT_NAME", "SKU_NUMBER", "CLIENT_STATE", "PLACEMENT_TYPE", "TYPE", "PAY_RATE",
  "PER_DIEM_HOURLY", "BILL_RATE", "CLIENT_MSP_FEE", "SCHEDULE_HOURS_1", "PROJECT_DURATION",
  "FINAL_BILL_RATE", "FINAL_PAY_RATE",
];

const BATCH_SIZE = 2000;

function defaultTables() {
  return [
    { key: "dealSheet", tableId: config.systems.dealSheetTableId, digits: 6 },
    // The runrate keeps its margins to 2 decimals (2026-12-10).
    { key: "runrate", tableId: config.systems.runrateTableId, digits: 2 },
  ];
}

function isConcurrentUpdateError(err) {
  return /concurrent update|serialize access/i.test(String(err?.message ?? err));
}

/**
 * Re-check every stored row of both Systems tables against the rules and fix the ones that are wrong.
 * @param {{ rules: object, dryRun?: boolean, tables?: object[] }} opts
 * @param {{ queryObjects: Function, runDml: Function, sleep?: Function }} deps
 */
async function reconcileSystemsEntities({ rules, dryRun = false, tables } = {}, deps = {}) {
  const bq = deps.queryObjects && deps.runDml ? null : require("./bigQueryClient");
  const queryObjects = deps.queryObjects ?? bq.queryObjects;
  const runDml = deps.runDml ?? bq.runDml;
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const summary = { dryRun, rulesUpdatedAt: rules?.updatedAt ?? null, tables: {} };

  for (const t of tables ?? defaultTables()) {
    const ref = `\`${config.projectId}.${config.datasetId}.${t.tableId}\``;
    const rows = await queryObjects(`SELECT ${READ_COLUMNS.join(", ")} FROM ${ref}`);
    const changes = planEntityChanges(rows, rules, { digits: t.digits });
    const moves = {};
    for (const c of changes) {
      const k = `${c.FROM_ENTITY || "(blank)"} -> ${c.ENTITY}`;
      moves[k] = (moves[k] ?? 0) + 1;
    }
    let updated = 0;
    if (!dryRun) {
      for (let i = 0; i < changes.length; i += BATCH_SIZE) {
        const sql = buildUpdateSql(ref, changes.slice(i, i + BATCH_SIZE));
        for (let attempt = 1; ; attempt++) {
          try {
            updated += await runDml(sql);
            break;
          } catch (err) {
            // An RR edit or another DML on the same table at the same moment: wait and retry.
            if (attempt >= 4 || !isConcurrentUpdateError(err)) throw err;
            await sleep(5000 * attempt);
          }
        }
      }
    }
    summary.tables[t.key] = {
      scanned: rows.length,
      toChange: changes.length,
      updated,
      moves,
      sampleIds: changes.slice(0, 5).map((c) => c.ID),
    };
  }
  return summary;
}

module.exports = {
  planEntityChanges,
  calculatedMarginFor,
  buildUpdateSql,
  reconcileSystemsEntities,
};
