const test = require("node:test");
const assert = require("node:assert/strict");

const {
  EXT_OR_REHIRE_NEW_COLUMN,
  REBOOK_MAX_GAP_DAYS,
  computeExtOrRehireNew,
  isGapOverRebookLimit,
  buildExtensionRehireNewSql,
  backfillExtensionRehireNew,
} = require("./extensionRehireNew");
const { MANUAL_COLUMNS } = require("./columnMappings");

const P = "proj";
const D = "ds";

test("column name follows the *_NEW pattern and the limit is 365 days", () => {
  assert.equal(EXT_OR_REHIRE_NEW_COLUMN, "EXT_OR_REHIRE_BY_RMG_NEW");
  assert.equal(REBOOK_MAX_GAP_DAYS, 365);
});

test("gap > 365: REBOOKED -> blank, REBOOKED / EXTENSION -> EXTENSION", () => {
  assert.equal(computeExtOrRehireNew("REBOOKED", true), null);
  assert.equal(computeExtOrRehireNew("REBOOKED / EXTENSION", true), "EXTENSION");
  assert.equal(computeExtOrRehireNew("rebooked/extension", true), "EXTENSION");
});

test("gap > 365 leaves every other value alone", () => {
  assert.equal(computeExtOrRehireNew("REOFFERED", true), "REOFFERED");
  assert.equal(computeExtOrRehireNew("EXTENSION", true), "EXTENSION");
  assert.equal(computeExtOrRehireNew(null, true), null);
  assert.equal(computeExtOrRehireNew("", true), null);
});

test("gap <= 365 (or unknown) copies EXT_OR_REHIRE_BY_RMG as is", () => {
  for (const v of ["REBOOKED", "REBOOKED / EXTENSION", "REOFFERED", "EXTENSION", null]) {
    assert.equal(computeExtOrRehireNew(v, false), v);
  }
});

test("gap test: strictly more than 365 days from previous END to this START", () => {
  assert.equal(isGapOverRebookLimit("2026-07-12", "2025-07-12"), false); // 365
  assert.equal(isGapOverRebookLimit("2026-07-13", "2025-07-12"), true); // 366
  assert.equal(isGapOverRebookLimit("2026-04-01", "2026-03-31"), false); // Apr-1 rebook
  assert.equal(isGapOverRebookLimit("2026-07-13", "2025-07-12", true), false); // open earlier contract
  assert.equal(isGapOverRebookLimit("2026-07-13", null), false); // no previous contract
  assert.equal(isGapOverRebookLimit(null, "2025-07-12"), false);
});

test("SQL writes only the Health deal sheet and CH run-rate", () => {
  const { sql, writeTableIds } = buildExtensionRehireNewSql({ projectId: P, datasetId: D });
  assert.deepEqual(writeTableIds, ["cynet_health_deal_sheet", "all_CH_data_runrate"]);
  const updated = [...sql.matchAll(/UPDATE `[^`]+\.([^`.]+)`/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(updated)].sort(), ["all_CH_data_runrate", "cynet_health_deal_sheet"]);
  for (const t of ["canada", "locums", "systems", "all_CS_data_runrate"]) {
    assert.ok(!sql.toLowerCase().includes(t.toLowerCase()), `must not touch ${t}`);
  }
});

test("SQL reads the Health ended table as history only, without the new column", () => {
  const { sql, readTableIds } = buildExtensionRehireNewSql({ projectId: P, datasetId: D });
  assert.ok(readTableIds.includes("cynet_health_ended_deal_sheet"));
  const endedBranch = sql.slice(sql.indexOf("'cynet_health_ended_deal_sheet' AS table_id"));
  const branch = endedBranch.slice(0, endedBranch.indexOf("FROM "));
  assert.match(branch, /FALSE AS is_write/);
  assert.match(branch, /CAST\(NULL AS STRING\) AS current_new_value/);
  assert.match(branch, /CAST\(NULL AS DATE\) AS initial_start/);
});

test("ended table can be dropped from the read list", () => {
  const { readTableIds, sql } = buildExtensionRehireNewSql({ projectId: P, datasetId: D, readTableIds: [] });
  assert.deepEqual(readTableIds, ["cynet_health_deal_sheet", "all_CH_data_runrate"]);
  assert.ok(!sql.includes("cynet_health_ended_deal_sheet"));
});

test("SQL never writes EXT_OR_REHIRE_BY_RMG itself", () => {
  const { sql } = buildExtensionRehireNewSql({ projectId: P, datasetId: D });
  assert.ok(!/SET\s+EXT_OR_REHIRE_BY_RMG\s*=/.test(sql));
  assert.match(sql, /SET EXT_OR_REHIRE_BY_RMG_NEW = /);
});

test("SQL uses the 365-day rule and the START_DATE read shim", () => {
  const { sql } = buildExtensionRehireNewSql({ projectId: P, datasetId: D });
  assert.match(sql, /DATE_DIFF\(anchor, prev_end, DAY\) > 365/);
  assert.match(sql, /FROM \(SELECT \* REPLACE \(/); // readableTableSql for the swap tables
  // data-team run-rate rows are keyed by candidate + START_DATE
  assert.match(sql, /PLACEMENT_ID IS NULL AND t\.DEAL_SHEET_ID IS NULL/);
  assert.match(sql, /CONCAT\('dt:'/);
});

test("every UPDATE is guarded with IS DISTINCT FROM (idempotent)", () => {
  const { sql } = buildExtensionRehireNewSql({ projectId: P, datasetId: D });
  const updates = sql.split(/\n(?=UPDATE )/).filter((s) => s.startsWith("UPDATE "));
  assert.equal(updates.length, 4);
  for (const u of updates) assert.match(u, /IS DISTINCT FROM/);
});

test("preview writes nothing", () => {
  const { sql } = buildExtensionRehireNewSql({ projectId: P, datasetId: D, previewOnly: true });
  assert.ok(!/\bUPDATE\b/.test(sql));
  assert.match(sql, /rows_changing/);
});

test("backfill sums per-table counts and skips a missing ended table", async () => {
  const seen = [];
  const queryFn = async (sql) => {
    seen.push(sql);
    if (sql.includes("INFORMATION_SCHEMA.TABLES")) return []; // ended table missing
    return [
      { table_id: "all_CH_data_runrate", changed_rows: 3 },
      { table_id: "cynet_health_deal_sheet", changed_rows: 2 },
    ];
  };
  const res = await backfillExtensionRehireNew({ projectId: P, datasetId: D }, { queryFn });
  assert.equal(res.updated, 5);
  assert.deepEqual(res.byTable, { cynet_health_deal_sheet: 2, all_CH_data_runrate: 3 });
  assert.ok(!seen[1].includes("cynet_health_ended_deal_sheet"));
});

test("backfill: empty result means counts unknown", async () => {
  const queryFn = async (sql) =>
    sql.includes("INFORMATION_SCHEMA.TABLES") ? [{ table_name: "cynet_health_ended_deal_sheet" }] : [];
  const res = await backfillExtensionRehireNew({ projectId: P, datasetId: D }, { queryFn });
  assert.equal(res.updated, null);
});

test("update-append carries the new column forward like EXT_OR_REHIRE_BY_RMG", () => {
  assert.ok(MANUAL_COLUMNS.has("EXT_OR_REHIRE_BY_RMG"));
  assert.ok(MANUAL_COLUMNS.has("EXT_OR_REHIRE_BY_RMG_NEW"));
});
