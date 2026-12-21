/**
 * Sync Service
 * Main orchestration logic for syncing deal sheet data to BigQuery
 */

const config = require("./config");
const { toStoredStartRowsForTable, storedStartFieldsForLog } = require("./startDateSwap");
const { applyDomainTuning } = config;
const admin = require("firebase-admin");
const { logLine, logDetail, logError, setPipelineDetailQuiet, formatDuration } = require("./logger");
const { fetchContractIdOverride } = require("./contractIdOverride");
const {
  buildUrl,
  getNexusAccessToken,
  nexusGetJsonWithRetry,
  normalizePagedResponse,
  normalizeNexusResourceId,
  shortUrlForLog,
  sleep,
  isNotFoundNexusError,
} = require("./nexusClient");
const {
  insertEnrichedDealSheetBatch,
  insertEnrichedDealSheetBatchRouted,
  insertRateChangeLogBatch,
  refreshRateChangeLogPlacementStatus,
  insertAdditionalCostLogBatch,
  insertTerminationReasonLogBatch,
  fetchExistingDealSheetIdsSet,
  fetchExistingDealSheetIdsSetAnyActiveTable,
  fetchExistingPlacementIdsSet,
  fetchExistingPlacementIdsSetAnyActiveTable,
  fetchActiveDealSheetUpdateTargets,
  fetchLatestRowsByDealSheetPlacementPairs,
  fetchLatestRowsByDealSheetIds,
  fetchLatestAdditionalCostLogRowsByKeys,
  fetchLatestTerminationReasonLogRowsByKeys,
  fetchContractRateChangePairsFromActive,
  fetchContractSegmentRateChangePairsFromActive,
  fetchPlacementVersionRateChangePairsFromActive,
  fetchRecruiterHierarchyReconciliation,
  buildOwnershipChangeLogRowsForHierarchyMoves,
  applyRecruiterHierarchyMovesToDealSheet,
  applyLiveRecruiterHierarchyToDealSheet,
  fetchActiveExtensionRowsForInorganic,
  resolveExtensionInorganicLogRows,
  fetchDealSheetRecruiterChangePairsFromActive,
  buildInorganicHierarchyLogCandidate,
  resolveInorganicHierarchyLogRows,
  filterInorganicHierarchyAgainstFrozenOrganic,
  applyContractOrganicOwnerFilterToInorganicRows,
  buildInorganicCandidateFromReconciliation,
  insertInorganicHierarchyLogBatch,
  fetchOwnershipScanVersions,
  buildOwnershipChangeLogRowsFromVersions,
  insertOwnershipChangeLogBatch,
  syncStoredOwnershipChangeLogDates,
  overwriteOwnershipChangeLogCandidateInfoFromDealSheet,
  overwriteDealSheetEffectiveDatesFromTentative,
  backfillHierarchyEmpNoNaForActive,
  backfillDeliveryPocForActive,
  backfillExtensionRehireForDealSheets,
  backfillExtensionRehireNewForDealSheets,
  backfillClusterRegionsForDealSheets,
  backfillExtensionParentInheritForDealSheets,
  finalizeDealSheetRowForResponse,
  hasBusinessColumnChanges,
  compareValueForApiOwnedColumn,
  hasLiveTentativeEndDateChange,
  applyDidNotAcceptDateOverridesForRow,
  applyDidNotAcceptStartEndFreeze,
  revalidateDealContractIdAgainstRunrate,
  allocateContractIdForRepair,
  fetchContractIdsByDealSheetIds,
  repairStoredContractIdForPlacement,
  normalizeForCompare,
  resolveFirstInsertPlacementAllowlist,
  placementStatusAllowsFirstInsert,
  buildDealSheetPlacementCompositeKey,
  buildAdditionalCostLogCompositeKey,
  buildTerminationReasonLogCompositeKey,
  applyManualColumnsCarryForward,
  applyExtensionDateFreeze,
  addOneDayToDateOnly,
  formatDateOnlyForSql,
} = require("./bigQueryClient");
const {
  startDateOnOrAfterUtcMin,
  effectiveMinFilterDate,
  API_OWNED_COLUMNS,
  PASSIVE_API_OWNED_COLUMNS,
  applyEndedPlacementStatusByInitialStart,
} = require("./columnMappings");
const { buildEnrichedRowsFromDealSheetCandidates } = require("./api/dealSheetEnricher");
const { createUpdateLoopPrefetcher, resolveUpdatePrefetchChunk } = require("./updateLoopPrefetch");
const { normalizeContractIdOrNull } = require("./contractIdFormat");
const { getCheckpointRef } = require("./firestoreWorkspace");
const {
  CLUSTER_FILL_STATE_KEY,
  decideClusterFill,
  resolveClusterFillMinIntervalMs,
  resolveClusterFillTimeReserveMs,
  resolveClusterTraceMaxAgeMs,
} = require("./clusterFillSchedule");
const {
  isCanadaDealSheetRow,
  submittalMayBeCanada,
  CANADA_EXCLUDED_API_OWNED_COLUMNS,
  applyCanadaNlPerDiemCarryForward,
} = require("./canadaDerivedPlacementFields");
const {
  isLocumsDealSheetRow, LOCUMS_EXCLUDED_API_OWNED_COLUMNS, submittalMayBeLocums,
} = require("./locumsDerivedPlacementFields");
const { computeNewMargin } = require("./w2PayRateNew");
const {
  resolveActiveDealSheetTableId,
  normalizeSyncDomain,
  rowMatchesSyncDomain,
  resolveActiveDealSheetTableIdForDomain,
  resolveSyncDomainForActiveTableId,
  isPlacementKeyedSyncDomain,
  isPlacementKeyedDealSheetTable,
  buildActiveDealSheetRoutingSentinel,
  resolveEndedDealSheetTableId,
  resolveActiveDealSheetTableIdForRow,
  resolveEndedDealSheetTableIdForRow,
  rowMatchesSyncDomainForRow,
  rowAllowedInActiveTable,
  buildEndedDealSheetRoutingSentinel,
} = require("./recruiterDomainTables");
const {
  selectOneDealSheetPerJobCandidate,
  resolveStoredDealSheetSelection,
} = require("./dealSheetSelection");

function isPositiveInt(value) {
  return value != null && Number.isFinite(Number(value)) && Number(value) > 0;
}

function resolveAdditionalCostLogTarget(params = {}) {
  const datasetId =
    typeof params.bq_additional_cost_log_dataset === "string" &&
    params.bq_additional_cost_log_dataset.trim() !== ""
      ? params.bq_additional_cost_log_dataset.trim()
      : config.additionalCostLogDatasetId;
  const tableId =
    typeof params.bq_additional_cost_log_table === "string" &&
    params.bq_additional_cost_log_table.trim() !== ""
      ? params.bq_additional_cost_log_table.trim()
      : config.additionalCostLogTableId;
  return { datasetId, tableId };
}

function resolveTerminationReasonLogTarget(params = {}) {
  const datasetId =
    typeof params.bq_termination_reason_log_dataset === "string" &&
    params.bq_termination_reason_log_dataset.trim() !== ""
      ? params.bq_termination_reason_log_dataset.trim()
      : config.terminationReasonLogDatasetId;
  const tableId =
    typeof params.bq_termination_reason_log_table === "string" &&
    params.bq_termination_reason_log_table.trim() !== ""
      ? params.bq_termination_reason_log_table.trim()
      : config.terminationReasonLogTableId;
  return { datasetId, tableId };
}

/** Numeric tolerance for VALUE comparisons when deciding whether a log row changed. */
const ADDITIONAL_COST_LOG_VALUE_TOLERANCE = 0.01;

function additionalCostLogStringEquals(a, b) {
  const sa = a == null ? "" : String(a).trim();
  const sb = b == null ? "" : String(b).trim();
  return sa === sb;
}

function additionalCostLogValueEquals(a, b) {
  const na = toFloatOrNull(a);
  const nb = toFloatOrNull(b);
  if (na == null && nb == null) return true;
  if (na == null || nb == null) return false;
  // Allow tiny float noise on the boundary itself (e.g. 100.01 - 100 = 0.0100000000005 in IEEE-754).
  return Math.abs(na - nb) <= ADDITIONAL_COST_LOG_VALUE_TOLERANCE + 1e-9;
}

/**
 * Returns true when the incoming log snapshot differs from the latest existing log row
 * on any line-item field worth recording: name, category, duration, notes, or value
 * (VALUE compared with ±0.01 tolerance to absorb API float noise).
 */
function hasAdditionalCostLogChange(incoming, existing) {
  if (!existing) return true;
  if (!additionalCostLogStringEquals(incoming?.ADDITIONAL_COST_NAME, existing?.ADDITIONAL_COST_NAME)) return true;
  if (!additionalCostLogStringEquals(incoming?.CATEGORY, existing?.CATEGORY)) return true;
  if (!additionalCostLogStringEquals(incoming?.DURATION, existing?.DURATION)) return true;
  if (!additionalCostLogStringEquals(incoming?.NOTES, existing?.NOTES)) return true;
  if (!additionalCostLogValueEquals(incoming?.VALUE, existing?.VALUE)) return true;
  return false;
}

function terminationReasonLogStringEquals(a, b) {
  const sa = a == null ? "" : String(a).trim();
  const sb = b == null ? "" : String(b).trim();
  return sa === sb;
}

/**
 * Returns true when incoming termination log differs from latest existing log row.
 */
function hasTerminationReasonLogChange(incoming, existing) {
  if (!existing) return true;
  if (!terminationReasonLogStringEquals(incoming?.VALUE, existing?.VALUE)) return true;
  if (!terminationReasonLogStringEquals(incoming?.NOTES, existing?.NOTES)) return true;
  if (!terminationReasonLogStringEquals(incoming?.CANCELLED_BY, existing?.CANCELLED_BY)) return true;
  if (!terminationReasonLogStringEquals(incoming?.TERMINATION_TYPE, existing?.TERMINATION_TYPE)) return true;
  if (!terminationReasonLogStringEquals(incoming?.DNR_AT, existing?.DNR_AT)) return true;
  if (!terminationReasonLogStringEquals(incoming?.CONTRACT_ID, existing?.CONTRACT_ID)) return true;
  return false;
}

/**
 * Drop same-batch duplicate composite keys (keep first) and rows with a missing key.
 * Missing keys would otherwise bypass append-on-change and re-insert every run.
 * @param {object[]} rows
 * @param {(row: object) => string} getKey
 * @returns {{ kept: object[], sameBatchDropped: number, skippedMissingKey: number }}
 */
function dedupeLogRowsByCompositeKey(rows, getKey) {
  const kept = [];
  const seen = new Set();
  let sameBatchDropped = 0;
  let skippedMissingKey = 0;
  for (const row of rows || []) {
    const key = typeof getKey === "function" ? getKey(row) : "";
    if (!key) {
      skippedMissingKey++;
      continue;
    }
    if (seen.has(key)) {
      sameBatchDropped++;
      continue;
    }
    seen.add(key);
    kept.push(row);
  }
  return { kept, sameBatchDropped, skippedMissingKey };
}

/**
 * Write termination-reason log rows with append-on-change dedupe (no duplicate unchanged snapshots).
 */
/**
 * Sync domains whose runs do NOT write the per-row enrich logs (ch_additional_cost_logs,
 * ch_termination_reason_logs).
 *
 * Canada and Locums are still being validated: their deal sheet rows get deleted and re-synced
 * repeatedly, and every run would otherwise seed log rows keyed on placements that are about to
 * disappear (see sql/cleanup_canada_test_rows.sql). Remove a domain once its data is trusted.
 *
 * cynet health is NOT in this set and keeps writing these logs exactly as before.
 */
const ENRICH_LOG_WRITES_DISABLED_DOMAINS = new Set(["canada", "locums"]);

/**
 * Domains with NO inorganic hierarchy (business rule, Sep 2026): a person is effective as soon as
 * they are in the recruiter's chain, so the deal sheet itself carries the current chain
 * (syncLiveRecruiterHierarchyForDomain) and inorganic_hierarchy_logs never gets their rows.
 * PERMANENT — unlike ENRICH_LOG_WRITES_DISABLED_DOMAINS this is not a validation switch.
 * Mirrors usesLiveRecruiterHierarchy in bigQueryClient.js, which applies the same rule per row.
 */
const LIVE_RECRUITER_HIERARCHY_DOMAINS = new Set(["canada", "locums"]);

/** True when this run's domain should write the per-row enrich logs. */
function domainWritesEnrichLogs(params) {
  const domain = normalizeSyncDomain(params?.sync_domain);
  const key = domain == null ? "" : String(domain).trim().toLowerCase();
  return !ENRICH_LOG_WRITES_DISABLED_DOMAINS.has(key);
}

async function writeTerminationReasonLogRows(terminationLogRows, insertIdBase, params = {}, options = {}) {
  if (!terminationLogRows || terminationLogRows.length === 0) return { inserted: 0 };
  if (!domainWritesEnrichLogs(params)) {
    logLine(
      `[termination-reason logs] SKIP: domain=${normalizeSyncDomain(params?.sync_domain)} does not write enrich logs`
    );
    return { inserted: 0, skippedDomain: true };
  }

  let rowsToWrite = terminationLogRows;

  const insertedKeys = options.insertedKeys instanceof Set ? options.insertedKeys : null;
  if (insertedKeys) {
    const filtered = [];
    let droppedNotInserted = 0;
    let keptNoCompositeKey = 0;
    for (const row of rowsToWrite) {
      const key = buildDealSheetPlacementCompositeKey(row?.DEAL_SHEET_ID, row?.PLACEMENT_ID);
      if (!key) {
        filtered.push(row);
        keptNoCompositeKey++;
        continue;
      }
      if (insertedKeys.has(key)) {
        filtered.push(row);
      } else {
        droppedNotInserted++;
      }
    }
    rowsToWrite = filtered;
    if (droppedNotInserted > 0 || keptNoCompositeKey > 0) {
      logLine(
        `[termination-reason logs] gate-by-inserted-deal-sheets: droppedNotInserted=${droppedNotInserted} keptNoCompositeKey=${keptNoCompositeKey} remaining=${rowsToWrite.length}`
      );
    }
  }

  if (rowsToWrite.length === 0) {
    logLine(`[termination-reason logs] SKIP: no rows survive inserted-deal-sheet gate`);
    return { inserted: 0 };
  }

  const {
    kept: uniqueRows,
    sameBatchDropped,
    skippedMissingKey,
  } = dedupeLogRowsByCompositeKey(rowsToWrite, (row) =>
    buildTerminationReasonLogCompositeKey(row?.PLACEMENT_ID, row?.TERMINATION_DETAIL_ID)
  );
  rowsToWrite = uniqueRows;
  if (sameBatchDropped > 0 || skippedMissingKey > 0) {
    logLine(
      `[termination-reason logs] same-batch dedupe: sameBatchDropped=${sameBatchDropped} skippedMissingKey=${skippedMissingKey} remaining=${rowsToWrite.length}`
    );
  }

  if (rowsToWrite.length === 0) {
    logLine(`[termination-reason logs] SKIP: no rows survive same-batch/missing-key filter`);
    return { inserted: 0 };
  }

  try {
    const logTarget = resolveTerminationReasonLogTarget(params);

    let latestByKey;
    try {
      latestByKey = await fetchLatestTerminationReasonLogRowsByKeys(rowsToWrite, {
        datasetId: logTarget.datasetId,
        tableId: logTarget.tableId,
      });
    } catch (err) {
      logLine(
        `[termination-reason logs] latest-fetch failed; falling back to insert-without-compare: ${err?.message || err}`
      );
      latestByKey = new Map();
    }

    const filtered = [];
    let unchangedSkipped = 0;
    let newIncluded = 0;
    let changedIncluded = 0;
    for (const row of rowsToWrite) {
      const key = buildTerminationReasonLogCompositeKey(row?.PLACEMENT_ID, row?.TERMINATION_DETAIL_ID);
      // Missing keys already dropped above; keep defensive skip.
      if (!key) continue;
      const existing = latestByKey.get(key);
      if (!existing) {
        filtered.push(row);
        newIncluded++;
        continue;
      }
      if (hasTerminationReasonLogChange(row, existing)) {
        filtered.push(row);
        changedIncluded++;
      } else {
        unchangedSkipped++;
      }
    }
    rowsToWrite = filtered;
    logLine(
      `[termination-reason logs] append-on-change: newIncluded=${newIncluded} changedIncluded=${changedIncluded} unchangedSkipped=${unchangedSkipped} remaining=${rowsToWrite.length}`
    );

    if (rowsToWrite.length === 0) {
      logLine(`[termination-reason logs] SKIP: no rows changed vs latest log snapshot`);
      return { inserted: 0 };
    }

    const result = await insertTerminationReasonLogBatch(rowsToWrite, insertIdBase, {
      datasetId: logTarget.datasetId,
      tableId: logTarget.tableId,
      generatedUuidField: "ID",
    });
    return result;
  } catch (err) {
    logLine(`[termination-reason logs] write failed (non-fatal): ${err?.message || err}`);
    return { inserted: 0, errorBatches: 1 };
  }
}

/**
 * Write additional-cost log rows with two gates:
 *   1. (Optional) `insertedKeys` Set — only keep rows whose DEAL_SHEET_ID|PLACEMENT_ID
 *      matches a deal sheet that the caller actually inserted/appended in this run.
 *   2. Compare each remaining row to the latest existing log row in BigQuery (by
 *      DEAL_SHEET_ID + PLACEMENT_ID + ADDITIONAL_COST_ID) and skip when nothing
 *      meaningful changed (see `hasAdditionalCostLogChange`).
 */
/**
 * START_DATE / EXTENSION_START_DATE on additional-cost log rows, in the log tables' stored format.
 *
 * The log rows are cut at enrich time, before the insert pipeline settles INITIAL_START_DATE
 * (run-rate match, parent-DEAL inherit), so the original start is only known on the FINAL deal row.
 * Each log row takes its dates from the final row of the same deal sheet + placement. A log row with
 * no final row (the placement was not inserted, so the row is dropped below anyway) gets the shape
 * from what it carries.
 * @param {object[]} logRows
 * @param {object[]|undefined} finalRows - insertResult.finalRows (internal format)
 */
function applyLogStartDatesFromFinalRows(logRows, finalRows) {
  const byKey = new Map();
  for (const fr of Array.isArray(finalRows) ? finalRows : []) {
    const key = buildDealSheetPlacementCompositeKey(fr?.DEAL_SHEET_ID, fr?.PLACEMENT_ID);
    if (key) byKey.set(key, fr);
  }
  return logRows.map((row) => {
    const key = buildDealSheetPlacementCompositeKey(row?.DEAL_SHEET_ID, row?.PLACEMENT_ID);
    const deal = key ? byKey.get(key) : null;
    return { ...row, ...storedStartFieldsForLog(deal ?? row) };
  });
}

async function writeAdditionalCostLogRows(additionalCostLogRows, insertIdBase, params = {}, options = {}) {
  if (!additionalCostLogRows || additionalCostLogRows.length === 0) return { inserted: 0 };
  if (!domainWritesEnrichLogs(params)) {
    logLine(
      `[additional-cost logs] SKIP: domain=${normalizeSyncDomain(params?.sync_domain)} does not write enrich logs`
    );
    return { inserted: 0, skippedDomain: true };
  }

  let rowsToWrite = applyLogStartDatesFromFinalRows(additionalCostLogRows, options.finalRows);

  const insertedKeys = options.insertedKeys instanceof Set ? options.insertedKeys : null;
  if (insertedKeys) {
    const filtered = [];
    let droppedNotInserted = 0;
    let keptNoCompositeKey = 0;
    for (const row of rowsToWrite) {
      const key = buildDealSheetPlacementCompositeKey(row?.DEAL_SHEET_ID, row?.PLACEMENT_ID);
      if (!key) {
        filtered.push(row);
        keptNoCompositeKey++;
        continue;
      }
      if (insertedKeys.has(key)) {
        filtered.push(row);
      } else {
        droppedNotInserted++;
      }
    }
    rowsToWrite = filtered;
    if (droppedNotInserted > 0 || keptNoCompositeKey > 0) {
      logLine(
        `[additional-cost logs] gate-by-inserted-deal-sheets: droppedNotInserted=${droppedNotInserted} keptNoCompositeKey=${keptNoCompositeKey} remaining=${rowsToWrite.length}`
      );
    }
  }

  if (rowsToWrite.length === 0) {
    logLine(`[additional-cost logs] SKIP: no rows survive inserted-deal-sheet gate`);
    return { inserted: 0 };
  }

  const {
    kept: uniqueRows,
    sameBatchDropped,
    skippedMissingKey,
  } = dedupeLogRowsByCompositeKey(rowsToWrite, (row) =>
    buildAdditionalCostLogCompositeKey(row?.DEAL_SHEET_ID, row?.PLACEMENT_ID, row?.ADDITIONAL_COST_ID)
  );
  rowsToWrite = uniqueRows;
  if (sameBatchDropped > 0 || skippedMissingKey > 0) {
    logLine(
      `[additional-cost logs] same-batch dedupe: sameBatchDropped=${sameBatchDropped} skippedMissingKey=${skippedMissingKey} remaining=${rowsToWrite.length}`
    );
  }

  if (rowsToWrite.length === 0) {
    logLine(`[additional-cost logs] SKIP: no rows survive same-batch/missing-key filter`);
    return { inserted: 0 };
  }

  try {
    const logTarget = resolveAdditionalCostLogTarget(params);

    let latestByKey;
    try {
      latestByKey = await fetchLatestAdditionalCostLogRowsByKeys(rowsToWrite, {
        datasetId: logTarget.datasetId,
        tableId: logTarget.tableId,
      });
    } catch (err) {
      logLine(
        `[additional-cost logs] latest-fetch failed; falling back to insert-without-compare: ${err?.message || err}`
      );
      latestByKey = new Map();
    }

    const filtered = [];
    let unchangedSkipped = 0;
    let newIncluded = 0;
    let changedIncluded = 0;
    for (const row of rowsToWrite) {
      const key = buildAdditionalCostLogCompositeKey(
        row?.DEAL_SHEET_ID,
        row?.PLACEMENT_ID,
        row?.ADDITIONAL_COST_ID
      );
      if (!key) continue;
      const existing = latestByKey.get(key);
      if (!existing) {
        filtered.push(row);
        newIncluded++;
        continue;
      }
      if (hasAdditionalCostLogChange(row, existing)) {
        filtered.push(row);
        changedIncluded++;
      } else {
        unchangedSkipped++;
      }
    }
    rowsToWrite = filtered;
    logLine(
      `[additional-cost logs] append-on-change: newIncluded=${newIncluded} changedIncluded=${changedIncluded} unchangedSkipped=${unchangedSkipped} remaining=${rowsToWrite.length}`
    );

    if (rowsToWrite.length === 0) {
      logLine(`[additional-cost logs] SKIP: no rows changed vs latest log snapshot`);
      return { inserted: 0 };
    }

    const result = await insertAdditionalCostLogBatch(rowsToWrite, insertIdBase, {
      datasetId: logTarget.datasetId,
      tableId: logTarget.tableId,
      generatedUuidField: "ID",
    });
    return result;
  } catch (err) {
    logLine(`[additional-cost logs] write failed (non-fatal): ${err?.message || err}`);
    return { inserted: 0, errorBatches: 1 };
  }
}

/** BigQuery INT64: use finite integer or null */
function toInt64OrNull(value) {
  if (value == null || value === "") return null;
  const n = Number(typeof value === "string" ? value.trim() : value);
  if (!Number.isFinite(n)) return null;
  return Math.trunc(n);
}

/** BigQuery FLOAT64: finite number or null */
function toFloatOrNull(value) {
  if (value == null || value === "") return null;
  const n = Number(typeof value === "string" ? value.trim() : value);
  return Number.isFinite(n) ? n : null;
}

function toRateChangeEffectiveDate(row) {
  const dt = row?.LAST_UPDATED;
  if (dt == null) return null;
  if (dt instanceof Date) {
    const y = dt.getUTCFullYear();
    const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
    const d = String(dt.getUTCDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  if (typeof dt === "object" && dt.value != null) {
    const s = String(dt.value);
    return s.length >= 10 ? s.slice(0, 10) : null;
  }
  const s = String(dt);
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
}

/**
 * ch_rate_change_logs numbers are kept to 3 decimals: float arithmetic otherwise stores
 * 6.859999999999999 for 6.86 and 2.8900000000000006 for 2.89.
 */
function roundRateLogNumber(value) {
  const n = toFloatOrNull(value);
  if (n == null) return null;
  const rounded = Math.round(n * 1000) / 1000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function numDiff(newVal, oldVal) {
  const n = toFloatOrNull(newVal);
  const o = toFloatOrNull(oldVal);
  if (n == null || o == null) return null;
  return roundRateLogNumber(n - o);
}

/**
 * CALCULATED_MARGIN for rate-change snapshots — recompute from NEW rate family when possible.
 */
function resolveNewMarginForRateSnapshot(row) {
  if (!row) return null;
  const finalBillRateNew = toFloatOrNull(row.FINAL_BILL_RATE_NEW);
  const finalCostNew = toFloatOrNull(row.FINAL_COST_NEW);
  if (finalBillRateNew != null && finalCostNew != null) {
    const computed = computeNewMargin(row, finalBillRateNew, finalCostNew);
    if (computed != null) return computed;
  }
  return toFloatOrNull(row.CALCULATED_MARGIN);
}

function formatBillableOrientationForRateSnapshot(value) {
  if (value == null || String(value).trim() === "") return null;
  return String(value).trim();
}

/**
 * Deal-sheet rate columns snapshotted into ch_rate_change_logs as OLD_<col> / NEW_<col>, under the
 * same name. Added Oct 2026 so every rate the deal sheet carries is visible in the log, not just the
 * base pay/bill pair.
 */
const RATE_LOG_SAME_NAME_COLUMNS = Object.freeze([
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

/**
 * Map deal-sheet row columns into OLD_* or NEW_* rate snapshot fields on the log row.
 *
 * Keys must match ch_rate_change_logs exactly: the insert runs with ignoreUnknownValues, so a key the
 * table does not have is dropped silently. Until Oct 2026 the table's duration / orientation columns
 * were named INITIAL_PROJECT_DURATION_IN_WEEKS / ORIENTATION_HOURS and GROSS_MARGIN was written as
 * MARGIN, so all three (and GM_DIFFERENCE) sat empty.
 *
 * Only the duration / NBO renames of sql/rename_ch_rate_change_logs_to_deal_sheet_names.sql reached
 * the table. RECRUITER, RECRUITER_EMAIL_ID, MSP, ONSITE_MANAGER, *_WEEKLY_PER_DIEM and
 * *_GUARANTEED_HOURS kept their names (RR-Dashboad reads them), so from 2026-10-15 to 2026-12-14
 * the sync wrote the deal-sheet names and those columns landed empty. They are written under the
 * table's names again.
 * @param {object|null} row
 * @param {"OLD_"|"NEW_"} prefix
 */
function extractRateSnapshotFields(row, prefix) {
  const r = row || {};
  const out = {
    // Guaranteed weekly hours: the deal sheet's SCHEDULE_HOURS_1 (what the Canada rate formula uses),
    // stored in the log's GUARANTEED_HOURS column.
    [`${prefix}GUARANTEED_HOURS`]: toFloatOrNull(r.SCHEDULE_HOURS_1),
    [`${prefix}PROJECT_DURATION`]: toFloatOrNull(r.PROJECT_DURATION),
    [`${prefix}NBO_HOURS`]: toFloatOrNull(r.NBO_HOURS),
    [`${prefix}BILLABLE_ORIENTATION_HRS`]: toFloatOrNull(r.BILLABLE_ORIENTATION_HRS),
    [`${prefix}BILLABLE_ORIENTATION`]: formatBillableOrientationForRateSnapshot(r.BILLABLE_ORIENTATION),
    [`${prefix}ADDITIONAL_BONUS`]: toFloatOrNull(r.ADDITIONAL_BONUS),
    [`${prefix}PAY_RATE`]: toFloatOrNull(r.PAY_RATE),
    [`${prefix}WEEKLY_PER_DIEM`]: toFloatOrNull(r.WEEKLY_PER_DIEM_NON_TAXED),
    [`${prefix}W2_PAY_RATE`]: toFloatOrNull(r.T4_PAY_RATE ?? r.W2_PAY_RATE),
    [`${prefix}FINAL_PAY_RATE`]: toFloatOrNull(r.FINAL_PAY_RATE),
    [`${prefix}FINAL_COST`]: toFloatOrNull(r.FINAL_COST),
    [`${prefix}BILL_RATE`]: toFloatOrNull(r.BILL_RATE),
    [`${prefix}FINAL_BILL_RATE`]: toFloatOrNull(r.FINAL_BILL_RATE),
    [`${prefix}NET_MARGIN`]: toFloatOrNull(r.NET_MARGIN),
    [`${prefix}GROSS_MARGIN`]: toFloatOrNull(r.GROSS_MARGIN),
    [`${prefix}CLIENT_MSP_FEE`]: toFloatOrNull(r.CLIENT_MSP_FEE),
    [`${prefix}GM_BASED_ON_NEW_LOADING_COST`]: row ? resolveNewMarginForRateSnapshot(row) : null,
  };
  for (const col of RATE_LOG_SAME_NAME_COLUMNS) {
    out[`${prefix}${col}`] = toFloatOrNull(r[col]);
  }
  for (const [key, value] of Object.entries(out)) {
    if (typeof value === "number") out[key] = roundRateLogNumber(value);
  }
  return out;
}

/**
 * Build wide rate-change log row from BigQuery latest (and optional previous) deal-sheet snapshots.
 * @param {object} latestRow
 * @param {object|null} previousRow
 * @param {object} [options]
 * @param {string|null} [options.effectiveDateOverride] YYYY-MM-DD — used by contract-segment path
 */
function buildRateChangeLogRow(latestRow, previousRow = null, options = {}) {
  const oldSnap = extractRateSnapshotFields(previousRow, "OLD_");
  const newSnap = extractRateSnapshotFields(latestRow, "NEW_");
  const effectiveOverride =
    typeof options.effectiveDateOverride === "string" && options.effectiveDateOverride.trim() !== ""
      ? options.effectiveDateOverride.trim()
      : null;

  return {
    RATE_CHANGE: "YES",
    // The placement the NEW snapshot was read from (sql/add_placement_id_to_ch_rate_change_logs.sql).
    PLACEMENT_ID: toInt64OrNull(latestRow?.PLACEMENT_ID?.value ?? latestRow?.PLACEMENT_ID),
    SKU_NUMBER: latestRow?.SKU_NUMBER ?? null,
    CONTRACT_ID: normalizeContractIdOrNull(latestRow?.CONTRACT_ID),
    CANDIDATE_NAME: latestRow?.CANDIDATE_NAME ?? null,
    // Added to the log table 2026-12-14. UPLOAD_BY / UPLOAD_TIME (added with it) belong to the
    // RR-Dashboad Systems upload and stay empty on synced rows.
    CANDIDATE_EMAIL: latestRow?.CANDIDATE_EMAIL ?? null,
    RATE_CHANGE_EFFECTIVE_DATE: effectiveOverride || toRateChangeEffectiveDate(latestRow),
    PLACEMENT_STATUS: latestRow?.PLACEMENT_STATUS ?? null,
    // Log tables store START_DATE = original start, EXTENSION_START_DATE = the placement's own start.
    ...storedStartFieldsForLog(latestRow),
    END_DATE: latestRow?.END_DATE ?? null,
    // The log keeps its own names for these four (RR-Dashboad reads them); see extractRateSnapshotFields.
    RECRUITER: latestRow?.ASSIGNMENT_RECRUITER ?? null,
    RECRUITER_EMAIL_ID: latestRow?.ASSIGNMENT_RECRUITER_EMAIL ?? null,
    ACCOUNT_MANAGER: latestRow?.ACCOUNT_MANAGER ?? null,
    SECONDARY_AM: latestRow?.SECONDARY_AM ?? null,
    ASSOCIATE_AM: latestRow?.ASSOCIATE_AM ?? null,
    RM: latestRow?.RM ?? null,
    TEAM_LEAD: latestRow?.TEAM_LEAD ?? null,
    ATL: latestRow?.ATL ?? null,
    MSP: latestRow?.MSP_NAME ?? null,
    FACILITY_NAME: latestRow?.FACILITY_NAME ?? null,
    ...oldSnap,
    ...newSnap,
    GM_DIFFERENCE: numDiff(newSnap.NEW_GROSS_MARGIN, oldSnap.OLD_GROSS_MARGIN),
    BR_DIFFERENCE: numDiff(newSnap.NEW_BILL_RATE, oldSnap.OLD_BILL_RATE),
    PROFIT_DIFFERENCE: numDiff(newSnap.NEW_NET_MARGIN, oldSnap.OLD_NET_MARGIN),
    DELIVERY_POC: latestRow?.DELIVERY_POC ?? null,
    ONSITE_MANAGER: latestRow?.ONSITE_AM ?? null,
    CLIENT_STATE: latestRow?.CLIENT_STATE ?? null,
  };
}

/**
 * Rate-change log for consecutive placements under the same CONTRACT_ID.
 * RATE_CHANGE_EFFECTIVE_DATE = COALESCE(previous.END_DATE, previous.TENTATIVE_END_DATE) + 1.
 */
function buildContractSegmentRateChangeLogRow(latestRow, previousRow) {
  const prevEnd =
    formatDateOnlyForSql(previousRow?.END_DATE) || formatDateOnlyForSql(previousRow?.TENTATIVE_END_DATE);
  return buildRateChangeLogRow(latestRow, previousRow, {
    effectiveDateOverride: addOneDayToDateOnly(prevEnd),
  });
}

/**
 * Parse `page` from Nexus job-submittals list URL (checkpoint must match API cursor, not loop counter).
 * @param {string} urlString
 * @returns {number|null}
 */
function parseJobSubmittalsPageQueryFromUrl(urlString) {
  if (urlString == null || typeof urlString !== "string" || String(urlString).trim() === "") return null;
  const raw = String(urlString).trim();
  try {
    const base = String(config.nexus.baseUrl || "").replace(/\/$/, "");
    const abs = /^https?:\/\//i.test(raw) ? raw : `${base}${raw.startsWith("/") ? "" : "/"}${raw}`;
    const u = new URL(abs);
    if (!u.pathname.includes("job-submittals")) return null;
    const p = u.searchParams.get("page");
    if (p == null || String(p).trim() === "") return null;
    const n = parseInt(String(p).trim(), 10);
    if (!Number.isFinite(n) || n < 1) return null;
    return n;
  } catch {
    return null;
  }
}

/** Next Nexus list `page` after this request (from `next` URL, or current+1). */
function resolveNextNexusSubmittalsPageForCheckpoint(requestUrl, nextListUrl, hasMorePages) {
  if (!hasMorePages) return null;
  const fromNext = parseJobSubmittalsPageQueryFromUrl(nextListUrl);
  if (fromNext != null) return fromNext;
  const cur = parseJobSubmittalsPageQueryFromUrl(requestUrl);
  if (cur != null) return cur + 1;
  return null;
}

/** Compare submittal CSV values regardless of order / case */
function normalizeSubmittalCodesForCompare(csv) {
  return String(csv || "")
    .split(",")
    .map((x) => x.trim().toUpperCase())
    .filter(Boolean)
    .sort()
    .join(",");
}

/** Effective deal-sheet status for filtering (code wins over label, same as API semantics). */
function dealSheetCandidateEffectiveStatusKey(candidate) {
  const raw =
    candidate?.deal_sheet_status_code ??
    candidate?.deal_sheet_status ??
    "";
  return String(raw).trim().toUpperCase();
}

function normalizeDealSheetStatusCode(value) {
  return String(value || "").trim().toUpperCase();
}

function parseAllowedDealSheetStatusCodes(csvValue) {
  const out = new Set();
  for (const raw of String(csvValue || "").split(",")) {
    const key = normalizeDealSheetStatusCode(raw);
    if (key) out.add(key);
  }
  if (out.size === 0) out.add("FINAL");
  return out;
}

function parseBooleanLike(value) {
  if (typeof value === "boolean") return value;
  const key = String(value || "").trim().toLowerCase();
  if (!key) return null;
  if (["1", "true", "yes", "y", "on"].includes(key)) return true;
  if (["0", "false", "no", "n", "off"].includes(key)) return false;
  return null;
}

function resolvePreferredCandidateRow(candidateRows, preferredCandidateId, preferredDealSheetId) {
  if (!Array.isArray(candidateRows) || candidateRows.length === 0) return null;
  const prefCand = normalizeNexusResourceId(preferredCandidateId);
  const prefDs = normalizeNexusResourceId(preferredDealSheetId);

  for (const row of candidateRows) {
    const cand = normalizeNexusResourceId(row?.candidate);
    const ds = normalizeNexusResourceId(row?.deal_sheet);
    if (prefCand && cand && prefCand === cand && prefDs && ds && prefDs === ds) return row;
  }
  for (const row of candidateRows) {
    const cand = normalizeNexusResourceId(row?.candidate);
    if (prefCand && cand && prefCand === cand) return row;
  }
  for (const row of candidateRows) {
    const ds = normalizeNexusResourceId(row?.deal_sheet);
    if (prefDs && ds && prefDs === ds) return row;
  }
  return candidateRows[0];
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

function computeChangedFields(incomingRow, existingRow, ignoreFields) {
  const out = [];
  if (!existingRow) return out;
  // Mirror hasBusinessColumnChanges: a defaulted NL per diem yields to the stored one.
  incomingRow = applyCanadaNlPerDiemCarryForward(incomingRow, existingRow);
  const ignore = new Set((ignoreFields || []).map((x) => String(x).trim()).filter(Boolean));
  const isDomainTypeDerived =
    isCanadaDealSheetRow(incomingRow) || isLocumsDealSheetRow(incomingRow);
  if (isDomainTypeDerived) {
    if (normalizeForCompare(incomingRow?.PAYMENT_TYPE) !== normalizeForCompare(existingRow?.PAYMENT_TYPE)) {
      out.push("PAYMENT_TYPE");
    }
  }
  for (const key of API_OWNED_COLUMNS) {
    if (ignore.has(key)) continue;
    // Mirror hasBusinessColumnChanges: passive columns never count as a change on their own.
    if (PASSIVE_API_OWNED_COLUMNS.has(key)) continue;
    if (shouldSkipDomainExcludedApiOwnedColumn(incomingRow, key)) continue;
    const nextVal = normalizeForCompare(compareValueForApiOwnedColumn(key, incomingRow?.[key]));
    const prevVal = normalizeForCompare(compareValueForApiOwnedColumn(key, existingRow?.[key]));
    // Mirror hasBusinessColumnChanges: CONTRACT_ID is resolved inside the insert pipeline (reused
    // from the existing row), so incoming-null vs baseline-populated is not a real change.
    if (key === "CONTRACT_ID" && nextVal == null && prevVal != null) continue;
    if (nextVal !== prevVal) out.push(key);
  }
  // Mirror hasBusinessColumnChanges: a live row's tentative end date change appends on its own.
  if (hasLiveTentativeEndDateChange(incomingRow, existingRow)) out.push("TENTATIVE_END_DATE");
  return out.sort();
}

/**
 * Fetch one job-submittal detail row for a placement id.
 *
 * Uses the retrying GET, not the bare one: an edge-throttle HTML 403 (Cloud Armor answering for
 * Nexus under a request burst) is transient, and isTransientNexusError already classifies it — but
 * only the retry wrapper acts on that. Verified 2026-09-04: placement ids logged as 403 during the
 * health update run returned 200 JSON on a direct call moments later, so these are throttles, not
 * permission decisions.
 *
 * Returns null ONLY for a genuine 404 (the submittal really is gone) — that is a real NOT_FOUND.
 * Every other failure THROWS after its retries are exhausted. Swallowing them into null used to
 * make the caller resolve no job/deal-sheet and report action NOT_FOUND, so a run that lost 1006
 * placements to 403s still logged errors=15 and exited green while those BigQuery rows silently
 * went stale. A throw surfaces as action ERROR instead.
 */
async function fetchSubmittalByPlacementId(accessToken, placementId) {
  const pid = normalizeNexusResourceId(placementId);
  if (!pid) return null;
  const url = `${config.nexus.baseUrl}/api/job-submittals/${encodeURIComponent(pid)}/`;
  try {
    return await nexusGetJsonWithRetry(url, accessToken);
  } catch (err) {
    if (isNotFoundNexusError(err)) {
      logLine(`[placement refresh] submittal not found placement_id=${pid}`);
      return null;
    }
    logLine(
      `[placement refresh] submittal detail lookup failed placement_id=${pid}: ${String(err?.message || err).slice(0, 180)}`
    );
    throw err;
  }
}

async function resolveRefreshSeed(accessToken, params = {}) {
  const placementId = normalizeNexusResourceId(params.placement_id);
  const explicitDealSheetId = normalizeNexusResourceId(params.deal_sheet_id);
  const explicitJobId = normalizeNexusResourceId(params.job_id);
  const explicitCandidateId = normalizeNexusResourceId(params.candidate_id);

  let submittalRow = null;
  if (placementId) submittalRow = await fetchSubmittalByPlacementId(accessToken, placementId);

  const jobId =
    normalizeNexusResourceId(submittalRow?.job) ??
    explicitJobId ??
    null;
  const candidateId =
    normalizeNexusResourceId(submittalRow?.candidate) ??
    explicitCandidateId ??
    null;

  let dealSheetId = explicitDealSheetId || null;
  let preferredCandidateRow = null;
  // Set when BigQuery stores several deal sheets for this placement and the requested one is not the
  // selected one (PRIMARY -> FINAL -> newest created). The caller skips the refresh.
  let notSelectedWinnerDealSheetId = null;
  if (jobId) {
    const byJob = await fetchDealSheetCandidatesByJobIdsParallel([jobId], accessToken, "FINAL,VERBAL");
    const rows = byJob.get(String(jobId)) || [];
    if (Array.isArray(params.stored_deal_sheet_ids) && params.stored_deal_sheet_ids.length > 1) {
      const selection = resolveStoredDealSheetSelection({
        candidateRows: rows,
        candidateId,
        dealSheetId: explicitDealSheetId,
        storedDealSheetIds: params.stored_deal_sheet_ids,
      });
      if (!selection.selected) notSelectedWinnerDealSheetId = selection.winnerDealSheetId;
    }
    preferredCandidateRow = resolvePreferredCandidateRow(rows, candidateId, explicitDealSheetId);
    dealSheetId = normalizeNexusResourceId(preferredCandidateRow?.deal_sheet) || dealSheetId;
  }

  return {
    placementId: placementId || normalizeNexusResourceId(submittalRow?.id),
    jobId,
    candidateId,
    dealSheetId,
    submittalRow,
    preferredCandidateRow,
    notSelectedWinnerDealSheetId,
  };
}

/**
 * Summary of ch_additional_cost_logs writes for refreshPlacementRecordToBigQuery responses.
 * Includes the full enriched cost rows so callers can see name/value/category/notes per line item.
 * @param {string} action
 * @param {object[]} additionalCostLogRows
 * @param {{ inserted?: number, errorBatches?: number }|null|undefined} logResult
 * @returns {{ attempted: number, inserted: number, errorBatches?: number, skipped_reason?: string, rows: object[] }}
 */
function buildRefreshAdditionalCostLogsSummary(action, additionalCostLogRows, logResult) {
  const rows = Array.isArray(additionalCostLogRows) ? additionalCostLogRows : [];
  const attempted = rows.length;
  if (action === "INSERTED" && logResult) {
    return {
      attempted,
      inserted: logResult.inserted ?? 0,
      errorBatches: logResult.errorBatches ?? 0,
      rows,
    };
  }
  if (attempted > 0 && action !== "INSERTED") {
    return { attempted, inserted: 0, skipped_reason: "not inserted", rows };
  }
  return { attempted, inserted: 0, errorBatches: 0, rows };
}

function buildRefreshTerminationReasonLogsSummary(action, terminationLogRows, logResult) {
  const rows = Array.isArray(terminationLogRows) ? terminationLogRows : [];
  const attempted = rows.length;
  if (action === "INSERTED" && logResult) {
    return {
      attempted,
      inserted: logResult.inserted ?? 0,
      errorBatches: logResult.errorBatches ?? 0,
      rows,
    };
  }
  if (attempted > 0 && action !== "INSERTED") {
    return { attempted, inserted: 0, skipped_reason: "not inserted", rows };
  }
  return { attempted, inserted: 0, errorBatches: 0, rows };
}

async function refreshPlacementRecordToBigQuery(params = {}) {
  const startMs = Date.now();
  const compareIgnoreFields = Array.isArray(params.compare_ignore_fields)
    ? params.compare_ignore_fields
    : ["ID", "LAST_UPDATED", "IS_REJECTED"];
  const generatedUuidField =
    typeof params.generated_uuid_field === "string" && params.generated_uuid_field.trim() !== ""
      ? params.generated_uuid_field.trim()
      : "ID";
  const effectiveDatasetId =
    typeof params.bq_dataset === "string" && params.bq_dataset.trim() !== ""
      ? params.bq_dataset.trim()
      : "rr_project_data";
  const applyUpdateToggle = parseBooleanLike(params.apply_update);
  const applyUpdate = applyUpdateToggle == null ? true : applyUpdateToggle;

  // Scheduled update loop only: read the stored CONTRACT_ID and baseline row from the loop's
  // read-ahead cache instead of one BigQuery job each (see updateLoopPrefetch.js). Anything served
  // from cache is re-checked live before this refresh writes; if it changed, the whole refresh is
  // redone live, so writes never rest on cached data. Absent for every other caller.
  const prefetchScope =
    params.update_loop_prefetcher && typeof params.update_loop_prefetcher.scope === "function"
      ? params.update_loop_prefetcher.scope()
      : null;
  const redoRefreshLive = (why) => {
    logLine(
      `[refreshDealSheetByPlacementId] prefetched data changed before ${why} (placement_id=${params.placement_id || "none"} deal_sheet_id=${params.deal_sheet_id || "none"}) — redoing this refresh with live reads`
    );
    return refreshPlacementRecordToBigQuery({ ...params, update_loop_prefetcher: null });
  };

  const accessToken = await getNexusAccessToken();
  const seed = await resolveRefreshSeed(accessToken, params);

  if (seed.notSelectedWinnerDealSheetId) {
    return {
      action: "SKIPPED_NOT_SELECTED_DEAL_SHEET",
      inserted: 0,
      attempted: 0,
      diff_fields: [],
      reason: `Placement has several deal sheets in BigQuery; only ${seed.notSelectedWinnerDealSheetId} is refreshed (PRIMARY > FINAL > newest created)`,
      resolved_ids: {
        placement_id: seed.placementId || null,
        job_id: seed.jobId || null,
        candidate_id: seed.candidateId || null,
        deal_sheet_id: normalizeNexusResourceId(params.deal_sheet_id),
        selected_deal_sheet_id: seed.notSelectedWinnerDealSheetId,
      },
      data: null,
      elapsed: formatDuration(Date.now() - startMs),
    };
  }

  if (!seed.jobId || !seed.preferredCandidateRow || !seed.dealSheetId) {
    return {
      action: "NOT_FOUND",
      inserted: 0,
      attempted: 0,
      diff_fields: [],
      reason: "Unable to resolve candidate/deal-sheet from provided identifiers",
      resolved_ids: {
        placement_id: seed.placementId || null,
        job_id: seed.jobId || null,
        candidate_id: seed.candidateId || null,
        deal_sheet_id: seed.dealSheetId || null,
      },
      data: null,
      elapsed: formatDuration(Date.now() - startMs),
    };
  }

  const preloadedSubmittals = new Map();
  if (seed.jobId && seed.candidateId && seed.submittalRow) {
    preloadedSubmittals.set(`${seed.jobId}:${seed.candidateId}`, seed.submittalRow);
  }

  const { rows: enrichedRows, additionalCostLogRows, terminationLogRows } =
    await buildEnrichedRowsFromDealSheetCandidates(
      [seed.preferredCandidateRow],
      preloadedSubmittals,
      {
        allowedSubmittalCodes: params.organization_submittal_status_code || config.submittalStatusCodes,
        persistDealSheetStatusFromCandidate: true,
        fetchTerminationDetails: true,
        ...(prefetchScope
          ? { fetchContractIdsByDealSheetIdsFn: prefetchScope.fetchContractIdsByDealSheetIds }
          : {}),
      }
    );
  const row = enrichedRows[0] || null;
  if (!row) {
    return {
      action: "NOT_FOUND",
      inserted: 0,
      attempted: 0,
      diff_fields: [],
      reason: "Enrichment returned no row",
      resolved_ids: {
        placement_id: seed.placementId || null,
        job_id: seed.jobId || null,
        candidate_id: seed.candidateId || null,
        deal_sheet_id: seed.dealSheetId || null,
      },
      data: null,
      elapsed: formatDuration(Date.now() - startMs),
    };
  }

  const minStartDateMs =
    params.min_start_date_ms != null && Number.isFinite(Number(params.min_start_date_ms))
      ? Number(params.min_start_date_ms)
      : null;
  if (minStartDateMs != null && !startDateOnOrAfterUtcMin(effectiveMinFilterDate(row), minStartDateMs)) {
    return {
      action: "SKIPPED_DATE",
      inserted: 0,
      attempted: 0,
      diff_fields: [],
      reason: "START_DATE before minimum",
      resolved_ids: {
        placement_id: seed.placementId || normalizeNexusResourceId(row?.PLACEMENT_ID) || null,
        job_id: seed.jobId || null,
        candidate_id: seed.candidateId || null,
        deal_sheet_id: seed.dealSheetId || null,
      },
      data: row,
      elapsed: formatDuration(Date.now() - startMs),
    };
  }

  const explicitBqTable = typeof params.bq_table === "string" && params.bq_table.trim() !== "";
  const effectiveTableId = explicitBqTable
    ? params.bq_table.trim()
    : resolveActiveDealSheetTableIdForRow(row);
  // cynet_locums_deal_sheet takes OFFERING=LOCUMS only (see rowAllowedInActiveTable): a placement
  // whose Nexus offering is not (or is no longer) LOCUMS is never written to it.
  if (!rowAllowedInActiveTable(effectiveTableId, row)) {
    logLine(
      `[refresh] SKIPPED_OFFERING table=${effectiveTableId} placement_id=${seed.placementId || normalizeNexusResourceId(row?.PLACEMENT_ID) || "n/a"} OFFERING=${row?.OFFERING ?? "null"} (locums table takes OFFERING=LOCUMS only)`
    );
    return {
      placement_id: seed.placementId || normalizeNexusResourceId(row?.PLACEMENT_ID) || null,
      action: "SKIPPED_OFFERING",
      inserted: 0,
      attempted: 0,
      diff_fields: [],
      reason: "OFFERING is not LOCUMS; the locums table takes OFFERING=LOCUMS only",
      data: null,
      elapsed: formatDuration(Date.now() - startMs),
    };
  }
  // Log writes follow the ROW's domain (the table it lands in), not the caller's params: the manual
  // HTTP endpoint passes no sync_domain, which the log gates read as "no domain -> write", so a
  // canada placement refreshed by hand used to write canada log rows. Falls back to the caller's
  // domain only when the table is not one of the three active ones.
  const logParams = {
    ...params,
    sync_domain: resolveSyncDomainForActiveTableId(effectiveTableId) ?? params.sync_domain,
  };

  const baselineScope =
    String(params.baseline_scope || "composite").trim().toLowerCase() === "deal_sheet_id"
      ? "deal_sheet_id"
      : "composite";
  const updateOnlyExisting = params.update_only_existing === true;

  let baseline = null;
  if (baselineScope === "deal_sheet_id") {
    const dsid = row?.DEAL_SHEET_ID == null ? "" : String(row.DEAL_SHEET_ID).trim();
    if (dsid) {
      const fetchLatestFn = prefetchScope
        ? prefetchScope.fetchLatestRowsByDealSheetIds
        : fetchLatestRowsByDealSheetIds;
      const byDs = await fetchLatestFn([dsid], {
        datasetId: effectiveDatasetId,
        tableId: effectiveTableId,
      });
      baseline = byDs.get(dsid) || null;
    }
  } else {
    const baselineMap = await fetchLatestRowsByDealSheetPlacementPairs([row], {
      datasetId: effectiveDatasetId,
      tableId: effectiveTableId,
    });
    const compositeKey = `${String(row.DEAL_SHEET_ID || "").trim()}|${String(row.PLACEMENT_ID || "").trim()}`;
    baseline = baselineMap.get(compositeKey) || null;
  }

  // DID NOT ACCEPT rows have END_DATE/TENTATIVE_END_DATE overwritten inside the insert pipeline (END_DATE
  // = START_DATE, TENTATIVE_END_DATE blank). Apply that to the compare row FIRST so the change-gate sees
  // the FINAL dates — otherwise the pre-override dates always differ from the stored (overridden)
  // baseline, which both re-appends 0-diff rows forever AND blocks a stale value from ever being
  // corrected. We compare and insert this same row so the gate decision and the stored row stay
  // consistent. EXTENSION rows are NOT date-overridden from a prior ended placement any more, so
  // there is nothing further to pre-apply here.
  // DID NOT ACCEPT dates are frozen once the stored row is already DNA (applyDidNotAcceptStartEndFreeze).
  const didNotAcceptRow = applyDidNotAcceptDateOverridesForRow(
    applyDidNotAcceptStartEndFreeze(row, baseline).row
  );
  let compareRow = didNotAcceptRow || row;

  // Contract-identity repair (DEAL rows only).
  //
  // A DEAL's CONTRACT_ID can become wrong AFTER it was assigned. The run-rate window it was matched
  // against is START_DATE .. COALESCE(END_DATE, TENTATIVE_END_DATE), so while the previous placement
  // is still running its END_DATE is null and the window reaches the tentative end; when the client
  // ends that assignment the real END_DATE lands and the window shrinks. A booking that sat inside
  // the optimistic window can then be outside the real one — Juan M Silva's DEAL 1464679 was matched
  // on 2026-08-31 while placement 1455761 was STARTED, and on 2026-09-08 that placement ended and
  // left CHC19805 spanning only 2026-06-07..2026-09-05, five weeks before the booking starts.
  //
  // applyContractIdCarryForward makes the id immutable, so nothing in the normal flow revisits it.
  // The refresh endpoint is exactly where a user asks for it to be revisited, so the check runs here
  // and the correction is written in place: the row was wrong, so the placement should end up with
  // the rows it should always have had rather than carrying the bad id on as its history.
  //
  // The replacement id is minted BEFORE the write, so the row moves old -> new in one step. Clearing
  // it first and letting the insert path re-allocate does NOT work: hasBusinessColumnChanges reads
  // "incoming null vs baseline null" as no change, so the row is filtered out and simply stays
  // unidentified.
  let contractRevalidation = null;
  // An id the approver assigned (contractIdOverride.js) is a decision, not a match: re-judging it
  // against run-rate could mint yet another id over it. The insert pipeline still enforces it.
  let approverContractId = null;
  try {
    approverContractId = await fetchContractIdOverride(
      effectiveTableId,
      compareRow.DEAL_SHEET_ID,
      compareRow.PLACEMENT_ID
    );
  } catch (overrideErr) {
    logDetail(
      `[refreshDealSheetByPlacementId] contract id override lookup failed (non-fatal): ${String(overrideErr?.message || overrideErr).slice(0, 200)}`
    );
  }
  if (approverContractId != null) {
    contractRevalidation = { repaired: false, skipped: "approver_assigned", contract_id: approverContractId };
  }
  // Set when a repair was about to mint but the prefetched inputs no longer match BigQuery.
  let prefetchStaleBeforeRepair = false;
  if (approverContractId == null) {
  try {
    // With the loop's cache in play, re-check the cached inputs live BEFORE a replacement id is
    // minted (allocateFn is only reached when a repair is actually needed). A throw here is caught
    // inside revalidate as "keep the id", and the refresh is then redone live below.
    const revalidateDeps = prefetchScope
      ? {
          allocateFn: async (allocOptions) => {
            if (!(await prefetchScope.verify())) {
              prefetchStaleBeforeRepair = true;
              throw new Error("prefetched data changed; refresh will be redone live");
            }
            return allocateContractIdForRepair(allocOptions);
          },
        }
      : {};
    // Preview never mints: the sequence is shared, so a preview used to burn a real number.
    if (!applyUpdate) revalidateDeps.previewOnly = true;
    const verdict = await revalidateDealContractIdAgainstRunrate(
      compareRow,
      baseline,
      {
        datasetId: effectiveDatasetId,
        tableId: effectiveTableId,
      },
      revalidateDeps
    );
    if (verdict.needsRepair) {
      if (applyUpdate) {
        const repaired = await repairStoredContractIdForPlacement(
          {
            dealSheetId: compareRow.DEAL_SHEET_ID,
            placementId: compareRow.PLACEMENT_ID,
            newContractId: verdict.newContractId,
            clearColumns: verdict.clearedColumns,
          },
          { datasetId: effectiveDatasetId, tableId: effectiveTableId }
        );
        // Carry the repair into this run: the row about to be compared/inserted and the baseline it
        // is compared against must both reflect what the table now holds, or the next append would
        // reinstate the old id and the old inherited values.
        compareRow = { ...compareRow, CONTRACT_ID: verdict.newContractId };
        if (baseline && typeof baseline === "object") {
          baseline = { ...baseline, CONTRACT_ID: verdict.newContractId };
          for (const col of verdict.clearedColumns) baseline[col] = null;
          if (compareRow.START_DATE != null) baseline.INITIAL_START_DATE = compareRow.START_DATE;
        }
        contractRevalidation = {
          repaired: true,
          previous_contract_id: verdict.previousContractId,
          new_contract_id: verdict.newContractId,
          cleared_columns: verdict.clearedColumns,
          initial_start_date_reset_to: compareRow.START_DATE ?? null,
          stored_rows_updated: repaired.updatedRows,
        };
      } else {
        contractRevalidation = {
          repaired: false,
          preview_only: true,
          previous_contract_id: verdict.previousContractId,
          new_contract_id: verdict.newContractId,
          cleared_columns: verdict.clearedColumns,
          initial_start_date_reset_to: compareRow.START_DATE ?? null,
          stored_rows_updated: 0,
        };
      }
    }
  } catch (revalErr) {
    logDetail(
      `[refreshDealSheetByPlacementId] contract revalidation failed (non-fatal): ${String(revalErr?.message || revalErr).slice(0, 200)}`
    );
  }
  }
  if (prefetchStaleBeforeRepair) return redoRefreshLive("contract-id repair");


  // ENDED vs ENDED<30 against the INITIAL_START_DATE the row will carry (baseline's, a manual
  // column) so the gate and diff_fields see the final status, same as the insert pipeline's gate.
  if (baseline) {
    compareRow = applyEndedPlacementStatusByInitialStart(compareRow, baseline.INITIAL_START_DATE);
  }
  const changed = hasBusinessColumnChanges(compareRow, baseline, new Set(compareIgnoreFields));
  const diffFields = computeChangedFields(compareRow, baseline, compareIgnoreFields);
  const allowFirstInsert = placementStatusAllowsFirstInsert(
    row?.PLACEMENT_STATUS,
    resolveFirstInsertPlacementAllowlist({
      first_insert_placement_status_allowlist: params.first_insert_placement_status_allowlist,
    })
  );

  let insertResult = { inserted: 0, attempted: 0, errorBatches: 0 };
  let action = "NO_CHANGE";
  let reason = "No business field changes";

  if (updateOnlyExisting && !baseline) {
    action = "NO_BASELINE";
    reason = "No existing BigQuery row for deal sheet (update-only)";
  } else if (!baseline && !allowFirstInsert) {
    action = "NO_CHANGE";
    reason = "First insert blocked by placement status allowlist";
  } else if (applyUpdate && updateOnlyExisting && baseline && changed) {
    // Writes never rest on cached reads: confirm the prefetched baseline / contract id are still
    // what BigQuery holds, or redo this refresh live.
    if (prefetchScope && !(await prefetchScope.verify())) return redoRefreshLive("append");
    insertResult = await insertEnrichedDealSheetBatch([compareRow], 0, {
      appendOnChangeByDealSheet: true,
      compareIgnoreFields,
      generatedUuidField,
      datasetId: effectiveDatasetId,
      tableId: effectiveTableId,
      ...(minStartDateMs != null ? { min_start_date_ms: minStartDateMs } : {}),
    });
    if (insertResult.inserted > 0) {
      action = "INSERTED";
      reason = "Business fields changed and appended";
    } else {
      action = "NO_CHANGE";
      reason = "Insert pipeline filtered row";
    }
  } else if (applyUpdate && !updateOnlyExisting && (changed || !baseline)) {
    if (prefetchScope && !(await prefetchScope.verify())) return redoRefreshLive("append");
    insertResult = await insertEnrichedDealSheetBatch([compareRow], 0, {
      appendOnChangeByDealSheet: true,
      compareIgnoreFields,
      generatedUuidField,
      datasetId: effectiveDatasetId,
      tableId: effectiveTableId,
      first_insert_placement_status_allowlist: params.first_insert_placement_status_allowlist,
      ...(minStartDateMs != null ? { min_start_date_ms: minStartDateMs } : {}),
    });
    if (insertResult.inserted > 0) {
      action = "INSERTED";
      reason = baseline ? "Business fields changed and appended" : "Inserted new baseline row";
    } else {
      action = "NO_CHANGE";
      reason = "Insert pipeline filtered row";
    }
  } else if (!applyUpdate && (changed || !baseline)) {
    action = "PREVIEW_CHANGE";
    reason = "Changes found (preview only, no write)";
  }

  let additionalCostLogWriteResult = null;
  if (action === "INSERTED" && additionalCostLogRows.length > 0) {
    additionalCostLogWriteResult = await writeAdditionalCostLogRows(additionalCostLogRows, 0, logParams, {
      insertedKeys: insertResult.insertedKeys instanceof Set ? insertResult.insertedKeys : new Set(),
      finalRows: insertResult.finalRows,
    });
  }

  let terminationReasonLogWriteResult = null;
  if (action === "INSERTED" && terminationLogRows.length > 0) {
    terminationReasonLogWriteResult = await writeTerminationReasonLogRows(terminationLogRows, 0, logParams, {
      insertedKeys: insertResult.insertedKeys instanceof Set ? insertResult.insertedKeys : new Set(),
      finalRows: insertResult.finalRows,
    });
  }

  // Response `data` must expose the SAME derived fields the deal-sheet table holds (hierarchy
  // names+emp_no, DELIVERY_POC, CSM levels, SKU, PREVIOUS_RECRUITER). On INSERTED that's exactly
  // the row just written; otherwise (preview/no-change/no-baseline) derive it without writing.
  let responseData = row;
  try {
    if (action === "INSERTED" && Array.isArray(insertResult.finalRows) && insertResult.finalRows.length > 0) {
      responseData = insertResult.finalRows[0];
    } else if (params.skip_response_finalize === true) {
      // Scheduled update loop: it only reads `action`, never `data`, and finalize is read-only
      // derivation (several BigQuery lookups per placement) done purely for an HTTP response.
      responseData = row;
    } else {
      responseData = await finalizeDealSheetRowForResponse(row, baseline, {
        datasetId: effectiveDatasetId,
        tableId: effectiveTableId,
      });
    }
  } catch (finalizeErr) {
    logLine(
      `[refreshDealSheetByPlacementId] response finalize failed (non-fatal): ${String(finalizeErr?.message || finalizeErr).slice(0, 200)}`
    );
    responseData = row;
  }
  // The pipeline works in the internal START_DATE format; answer in the format the table stores, so
  // the caller sees the same START_DATE / EXTENSION_START_DATE it would read back from BigQuery.
  [responseData] = toStoredStartRowsForTable([responseData], effectiveTableId);

  // Ownership logs for this placement were written by the insert above (insert-time path in
  // insertEnrichedDealSheetBatch, built from the contract's version history), so nothing is
  // logged separately here.

  // Full inorganic-hierarchy scan (recruiter-change + CSM-divergence + recruiter-hierarchy
  // reconciliation incl. moves + ownership-from-moves). NOTE: this is a table-WIDE reconciliation
  // (~1300 rows, NOT scoped to this placement), so it must NEVER run per-placement inside a loop —
  // doing so re-scans the whole table hundreds of times and the caller never finishes.
  // OPT-IN ONLY: runs solely when the caller explicitly sets refresh_run_inorganic_scan === true
  // (the manual refreshDealSheetByPlacementId HTTP endpoint). The scheduled triggers run this scan
  // exactly once themselves (see dealSheetSyncUpdateTrigger / dealSheetSyncTrigger), so their
  // per-placement refreshes leave it OFF by default. Non-fatal.
  let inorganicScanLog = null;
  if (params.refresh_run_inorganic_scan === true && domainWritesEnrichLogs(logParams)) {
    try {
      inorganicScanLog = await syncInorganicHierarchyLogsFromBigQuery({
        // Only the refreshed row's own domain table is scanned.
        sync_domain: logParams.sync_domain,
        deal_sheet_bq_dataset: effectiveDatasetId,
        bq_dataset: "rr_project_data",
        bq_table: "inorganic_hierarchy_logs",
      });
      logLine(
        `[refreshDealSheetByPlacementId] inorganic scan inserted=${inorganicScanLog?.inserted ?? "n/a"} recruiterHierarchyDivergences=${inorganicScanLog?.recruiterHierarchyDivergences ?? "n/a"}`
      );
    } catch (inErr) {
      logLine(
        `[refreshDealSheetByPlacementId] inorganic scan failed (non-fatal): ${String(inErr?.message || inErr).slice(0, 200)}`
      );
    }
  }

  return {
    action,
    reason,
    inserted: insertResult.inserted,
    // Present only when this refresh repaired a CONTRACT_ID that no longer matches its run-rate
    // window (see revalidateDealContractIdAgainstRunrate). Null on every ordinary refresh.
    contract_id_revalidation: contractRevalidation,
    ownership_handover_log: insertResult.contractChainOwnershipLog ?? null,
    inorganic_scan: inorganicScanLog
      ? { inserted: inorganicScanLog.inserted, recruiterHierarchyDivergences: inorganicScanLog.recruiterHierarchyDivergences }
      : null,
    attempted: insertResult.attempted,
    errorBatches: insertResult.errorBatches,
    diff_fields: diffFields,
    additional_cost_logs: buildRefreshAdditionalCostLogsSummary(
      action,
      additionalCostLogRows,
      additionalCostLogWriteResult
    ),
    termination_reason_logs: buildRefreshTerminationReasonLogsSummary(
      action,
      terminationLogRows,
      terminationReasonLogWriteResult
    ),
    resolved_ids: {
      placement_id: seed.placementId || normalizeNexusResourceId(row?.PLACEMENT_ID) || null,
      job_id: seed.jobId || normalizeNexusResourceId(seed.preferredCandidateRow?.job) || null,
      candidate_id: seed.candidateId || normalizeNexusResourceId(seed.preferredCandidateRow?.candidate) || null,
      deal_sheet_id: seed.dealSheetId || normalizeNexusResourceId(seed.preferredCandidateRow?.deal_sheet) || null,
    },
    data: responseData,
    elapsed: formatDuration(Date.now() - startMs),
  };
}

function resolveBulkBackfillMaxPlacementIds() {
  const raw = process.env.BULK_BACKFILL_MAX_PLACEMENT_IDS;
  const n = parseInt(String(raw != null && raw !== "" ? raw : "200").trim(), 10);
  if (!Number.isFinite(n) || n < 1) return 200;
  return n;
}

function normalizeBulkPlacementIds(placementIds) {
  if (!Array.isArray(placementIds)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of placementIds) {
    const id = raw == null ? "" : String(raw).trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Nexus-only backfill: enrich and insert without BigQuery baseline/existence checks.
 * CONTRACT_ID is always null. Log tables use append-on-change dedupe when deal sheet inserts.
 */
async function backfillPlacementRecordFromNexus(params = {}) {
  const startMs = Date.now();
  const generatedUuidField =
    typeof params.generated_uuid_field === "string" && params.generated_uuid_field.trim() !== ""
      ? params.generated_uuid_field.trim()
      : "ID";
  const effectiveDatasetId =
    typeof params.bq_dataset === "string" && params.bq_dataset.trim() !== ""
      ? params.bq_dataset.trim()
      : "rr_project_data";
  const applyUpdateToggle = parseBooleanLike(params.apply_update);
  const applyUpdate = applyUpdateToggle == null ? true : applyUpdateToggle;
  const inputPlacementId =
    typeof params.placement_id === "string" || typeof params.placement_id === "number"
      ? String(params.placement_id).trim()
      : "";

  const accessToken = await getNexusAccessToken();
  const seed = await resolveRefreshSeed(accessToken, params);

  if (!seed.jobId || !seed.preferredCandidateRow || !seed.dealSheetId) {
    return {
      placement_id: inputPlacementId || seed.placementId || null,
      action: "NOT_FOUND",
      inserted: 0,
      attempted: 0,
      diff_fields: [],
      reason: "Unable to resolve candidate/deal-sheet from provided identifiers",
      resolved_ids: {
        placement_id: seed.placementId || inputPlacementId || null,
        job_id: seed.jobId || null,
        candidate_id: seed.candidateId || null,
        deal_sheet_id: seed.dealSheetId || null,
      },
      data: null,
      additional_cost_logs: buildRefreshAdditionalCostLogsSummary("NOT_FOUND", [], null),
      termination_reason_logs: buildRefreshTerminationReasonLogsSummary("NOT_FOUND", [], null),
      elapsed: formatDuration(Date.now() - startMs),
    };
  }

  const preloadedSubmittals = new Map();
  if (seed.jobId && seed.candidateId && seed.submittalRow) {
    preloadedSubmittals.set(`${seed.jobId}:${seed.candidateId}`, seed.submittalRow);
  }

  const { rows: enrichedRows, additionalCostLogRows, terminationLogRows } =
    await buildEnrichedRowsFromDealSheetCandidates(
      [seed.preferredCandidateRow],
      preloadedSubmittals,
      {
        allowedSubmittalCodes: params.organization_submittal_status_code || config.submittalStatusCodes,
        persistDealSheetStatusFromCandidate: true,
        fetchTerminationDetails: true,
        skip_contract_id: true,
      }
    );
  const row = enrichedRows[0] || null;
  if (!row) {
    return {
      placement_id: inputPlacementId || seed.placementId || null,
      action: "NOT_FOUND",
      inserted: 0,
      attempted: 0,
      diff_fields: [],
      reason: "Enrichment returned no row",
      resolved_ids: {
        placement_id: seed.placementId || inputPlacementId || null,
        job_id: seed.jobId || null,
        candidate_id: seed.candidateId || null,
        deal_sheet_id: seed.dealSheetId || null,
      },
      data: null,
      additional_cost_logs: buildRefreshAdditionalCostLogsSummary("NOT_FOUND", [], null),
      termination_reason_logs: buildRefreshTerminationReasonLogsSummary("NOT_FOUND", [], null),
      elapsed: formatDuration(Date.now() - startMs),
    };
  }

  const explicitBqTable = typeof params.bq_table === "string" && params.bq_table.trim() !== "";
  const effectiveTableId = explicitBqTable
    ? params.bq_table.trim()
    : resolveActiveDealSheetTableIdForRow(row);
  // cynet_locums_deal_sheet takes OFFERING=LOCUMS only (see rowAllowedInActiveTable): a placement
  // whose Nexus offering is not (or is no longer) LOCUMS is never written to it.
  if (!rowAllowedInActiveTable(effectiveTableId, row)) {
    logLine(
      `[refresh] SKIPPED_OFFERING table=${effectiveTableId} placement_id=${seed.placementId || normalizeNexusResourceId(row?.PLACEMENT_ID) || "n/a"} OFFERING=${row?.OFFERING ?? "null"} (locums table takes OFFERING=LOCUMS only)`
    );
    return {
      placement_id: seed.placementId || normalizeNexusResourceId(row?.PLACEMENT_ID) || null,
      action: "SKIPPED_OFFERING",
      inserted: 0,
      attempted: 0,
      diff_fields: [],
      reason: "OFFERING is not LOCUMS; the locums table takes OFFERING=LOCUMS only",
      data: null,
      elapsed: formatDuration(Date.now() - startMs),
    };
  }
  // Log writes follow the ROW's domain (the table it lands in), not the caller's params: the manual
  // HTTP endpoint passes no sync_domain, which the log gates read as "no domain -> write", so a
  // canada placement refreshed by hand used to write canada log rows. Falls back to the caller's
  // domain only when the table is not one of the three active ones.
  const logParams = {
    ...params,
    sync_domain: resolveSyncDomainForActiveTableId(effectiveTableId) ?? params.sync_domain,
  };

  if (!applyUpdate) {
    return {
      placement_id: inputPlacementId || normalizeNexusResourceId(row?.PLACEMENT_ID) || null,
      action: "PREVIEW",
      reason: "Enriched row (preview only, no write)",
      inserted: 0,
      attempted: 0,
      diff_fields: [],
      additional_cost_logs: buildRefreshAdditionalCostLogsSummary("PREVIEW", additionalCostLogRows, null),
      termination_reason_logs: buildRefreshTerminationReasonLogsSummary("PREVIEW", terminationLogRows, null),
      resolved_ids: {
        placement_id: seed.placementId || normalizeNexusResourceId(row?.PLACEMENT_ID) || null,
        job_id: seed.jobId || normalizeNexusResourceId(seed.preferredCandidateRow?.job) || null,
        candidate_id: seed.candidateId || normalizeNexusResourceId(seed.preferredCandidateRow?.candidate) || null,
        deal_sheet_id: seed.dealSheetId || normalizeNexusResourceId(seed.preferredCandidateRow?.deal_sheet) || null,
      },
      data: row,
      elapsed: formatDuration(Date.now() - startMs),
    };
  }

  let rowToInsert = row;
  const backfillDsid = row?.DEAL_SHEET_ID == null ? "" : String(row.DEAL_SHEET_ID).trim();
  const backfillPid = row?.PLACEMENT_ID == null ? "" : String(row.PLACEMENT_ID).trim();
  if (backfillDsid && backfillPid) {
    const baselineMap = await fetchLatestRowsByDealSheetPlacementPairs([row], {
      datasetId: effectiveDatasetId,
      tableId: effectiveTableId,
    });
    const compositeKey = buildDealSheetPlacementCompositeKey(backfillDsid, backfillPid);
    const baseline = baselineMap.get(compositeKey) || null;
    if (baseline) {
      const carried = applyManualColumnsCarryForward(row, baseline);
      const frozen = applyExtensionDateFreeze(carried.row, baseline);
      rowToInsert = frozen.row;
    }
  }

  const insertResult = await insertEnrichedDealSheetBatch([rowToInsert], 0, {
    appendOnChangeByDealSheet: false,
    skip_contract_id: true,
    generatedUuidField,
    datasetId: effectiveDatasetId,
    tableId: effectiveTableId,
  });

  let action = "NO_INSERT";
  let reason = "Insert pipeline filtered row";
  if (insertResult.inserted > 0) {
    action = "INSERTED";
    reason = "Backfill inserted from Nexus";
  }

  let additionalCostLogWriteResult = null;
  if (action === "INSERTED" && additionalCostLogRows.length > 0) {
    additionalCostLogWriteResult = await writeAdditionalCostLogRows(additionalCostLogRows, 0, logParams, {
      insertedKeys: insertResult.insertedKeys instanceof Set ? insertResult.insertedKeys : new Set(),
      finalRows: insertResult.finalRows,
    });
  }

  let terminationReasonLogWriteResult = null;
  if (action === "INSERTED" && terminationLogRows.length > 0) {
    terminationReasonLogWriteResult = await writeTerminationReasonLogRows(terminationLogRows, 0, logParams, {
      insertedKeys: insertResult.insertedKeys instanceof Set ? insertResult.insertedKeys : new Set(),
      finalRows: insertResult.finalRows,
    });
  }

  return {
    placement_id: inputPlacementId || normalizeNexusResourceId(row?.PLACEMENT_ID) || null,
    action,
    reason,
    inserted: insertResult.inserted,
    attempted: insertResult.attempted,
    errorBatches: insertResult.errorBatches,
    diff_fields: [],
    additional_cost_logs: buildRefreshAdditionalCostLogsSummary(
      action,
      additionalCostLogRows,
      additionalCostLogWriteResult
    ),
    termination_reason_logs: buildRefreshTerminationReasonLogsSummary(
      action,
      terminationLogRows,
      terminationReasonLogWriteResult
    ),
    resolved_ids: {
      placement_id: seed.placementId || normalizeNexusResourceId(row?.PLACEMENT_ID) || null,
      job_id: seed.jobId || normalizeNexusResourceId(seed.preferredCandidateRow?.job) || null,
      candidate_id: seed.candidateId || normalizeNexusResourceId(seed.preferredCandidateRow?.candidate) || null,
      deal_sheet_id: seed.dealSheetId || normalizeNexusResourceId(seed.preferredCandidateRow?.deal_sheet) || null,
    },
    data: row,
    elapsed: formatDuration(Date.now() - startMs),
  };
}

/**
 * Bulk Nexus backfill by placement_id (concurrent, capped per request).
 */
async function bulkBackfillPlacementRecordsFromNexus(params = {}) {
  const startMs = Date.now();
  const maxIds = resolveBulkBackfillMaxPlacementIds();
  const placementIds = normalizeBulkPlacementIds(params.placement_ids);

  if (placementIds.length === 0) {
    return {
      _badRequest: true,
      error: "Provide placement_ids array with at least one id",
    };
  }
  if (placementIds.length > maxIds) {
    return {
      _badRequest: true,
      error: `Too many placement_ids (${placementIds.length}); max per request is ${maxIds}`,
    };
  }

  const concurrency = Math.max(1, Math.min(Number(config.fetchAllMax) || 20, 20));
  const baseParams = { ...params };
  delete baseParams.placement_ids;

  const results = new Array(placementIds.length);
  let inserted = 0;
  let not_found = 0;
  let preview = 0;
  let no_insert = 0;
  let errors = 0;

  async function processOne(placementId, index) {
    try {
      const result = await backfillPlacementRecordFromNexus({
        ...baseParams,
        placement_id: placementId,
      });
      results[index] = result;
      if (result.action === "INSERTED") inserted++;
      else if (result.action === "NOT_FOUND") not_found++;
      else if (result.action === "PREVIEW") preview++;
      else if (result.action === "ERROR") errors++;
      else no_insert++;
    } catch (err) {
      errors++;
      results[index] = {
        placement_id: placementId,
        action: "ERROR",
        reason: err?.message || String(err),
        inserted: 0,
        attempted: 0,
        diff_fields: [],
        data: null,
        additional_cost_logs: buildRefreshAdditionalCostLogsSummary("ERROR", [], null),
        termination_reason_logs: buildRefreshTerminationReasonLogsSummary("ERROR", [], null),
        resolved_ids: {
          placement_id: placementId,
          job_id: null,
          candidate_id: null,
          deal_sheet_id: null,
        },
        elapsed: formatDuration(Date.now() - startMs),
      };
    }
  }

  for (let i = 0; i < placementIds.length; i += concurrency) {
    const batch = placementIds.slice(i, i + concurrency);
    await Promise.all(batch.map((placementId, batchIndex) => processOne(placementId, i + batchIndex)));
    if (i + concurrency < placementIds.length) {
      logLine(
        `[bulk backfill] progress processed=${Math.min(i + concurrency, placementIds.length)}/${placementIds.length} inserted=${inserted} not_found=${not_found} errors=${errors}`
      );
    }
  }

  logLine(
    `[bulk backfill] complete total=${placementIds.length} inserted=${inserted} not_found=${not_found} preview=${preview} no_insert=${no_insert} errors=${errors}`
  );

  return {
    success: errors === 0,
    summary: {
      total: placementIds.length,
      inserted,
      not_found,
      preview,
      no_insert,
      errors,
    },
    results,
    executionTimeMs: Date.now() - startMs,
  };
}

/**
 * Why a deal-sheet-candidate row was excluded from sync (for logs).
 * @returns {"EMPTY_STATUS"|"NOT_ALLOWED_STATUS"|null} null if row passes status filter
 */
function dealSheetCandidateExcludeReason(candidate, allowedStatusKeys) {
  const key = dealSheetCandidateEffectiveStatusKey(candidate);
  if (!key) return "EMPTY_STATUS";
  if (allowedStatusKeys.has(key)) return null;
  return "NOT_ALLOWED_STATUS";
}

/** True when a matched submittal row's status is "Offer Rejected" (code OFFER_REJECTED). */
function isOfferRejectedSubmittalRow(submittalRow) {
  if (!submittalRow || typeof submittalRow !== "object") return false;
  const org = submittalRow.organization_submittal_status || {};
  const code = String(org.code ?? "").trim().toUpperCase();
  if (code === "OFFER_REJECTED") return true;
  const label = String(org.submittal_status ?? submittalRow.submittal_status ?? "")
    .trim()
    .toLowerCase();
  return label === "offer rejected";
}

/**
 * Fetch deal-sheet-candidates for multiple job_ids in parallel (tolerates individual failures)
 */
/** Parallel-fetch concurrency for deal-sheet-candidates (env override, clamped 1..20).
 *
 *  Kept low on purpose: 20 simultaneous Nexus connections was breaking sockets (ECONNRESET) once
 *  VERBAL deal sheets multiplied the row volume. Lower fan-out = fewer socket resets at the source.
 *
 *  This is a THIRD fan-out path, separate from config.fetchAllMax (enrich waves) and
 *  updatePlacementConcurrency (the update trigger's placement loop), and until Sep 2026 it read
 *  neither — every domain fanned out 8 wide here regardless of its own pacing. That is what failed
 *  the locums insert trigger on 2026-09-23: with its START_DATE filter removed the page carried 293
 *  job_ids, 8 of which went out at a time against an edge already throttling the run, and 7 still
 *  failed after their retries — enough to throw and pause the whole page.
 *
 *  So the two unfiltered domains are pinned below the default here. Cynet health keeps the
 *  historical 8 exactly: it is not in this map, and raising it to its fetchAllMax of 10 would be a
 *  behaviour change to a domain that never had this problem.
 *
 *  @param {string} [domain] - "health" | "canada" | "locums"
 */
const CANDIDATE_FETCH_CONCURRENCY_BY_DOMAIN = Object.freeze({ canada: 5, locums: 5 });

function resolveCandidateFetchConcurrency(domain) {
  const raw = process.env.DEAL_SHEET_CANDIDATE_FETCH_CONCURRENCY;
  const fromEnv = parseInt(String(raw != null && raw !== "" ? raw : "").trim(), 10);
  if (Number.isFinite(fromEnv) && fromEnv >= 1) return Math.min(fromEnv, 20);

  const key = domain == null ? "" : String(domain).trim().toLowerCase();
  const perDomain = CANDIDATE_FETCH_CONCURRENCY_BY_DOMAIN[key];
  if (Number.isFinite(perDomain) && perDomain >= 1) return Math.min(perDomain, 20);

  return 8;
}

async function fetchDealSheetCandidatesByJobIdsParallel(
  jobIds,
  accessToken,
  dealSheetStatusCodesCsv = "FINAL",
  syncDomain = null
) {
  if (!jobIds || jobIds.length === 0) return new Map();
  const requestedCodes = String(dealSheetStatusCodesCsv || "").trim() || "FINAL";

  const buildJobUrl = (jobId) =>
    buildUrl(`${config.nexus.baseUrl}/api/deal-sheet-candidates/`, {
      job_id: String(jobId),
      deal_sheet_status_code: requestedCodes,
      page: 1,
      per_page: 1000,
    });

  const concurrency = resolveCandidateFetchConcurrency(syncDomain);
  const result = new Map();
  const persistentFailures = [];

  // Bounded-concurrency window: at most `concurrency` in-flight at once, and EACH job_id is fetched
  // with its own retry/backoff (nexusGetJsonWithRetry). A transient failure on one job_id no longer
  // poisons the other 19 in a shared Promise.all batch (the old all-or-nothing behaviour), and every
  // request is retried independently before it is treated as a real failure.
  for (let i = 0; i < jobIds.length; i += concurrency) {
    if (i > 0 && config.batchDelayMs > 0) await sleep(config.batchDelayMs);
    const windowJobIds = jobIds.slice(i, i + concurrency);
    const settled = await Promise.all(
      windowJobIds.map(async (jobId) => {
        try {
          const resp = await nexusGetJsonWithRetry(buildJobUrl(jobId), accessToken);
          return { jobId, resp, error: null };
        } catch (e) {
          return { jobId, resp: null, error: e };
        }
      })
    );
    for (const s of settled) {
      if (s.error) {
        persistentFailures.push({ jobId: s.jobId, message: String(s.error?.message || s.error).slice(0, 150) });
        continue;
      }
      const normalized = normalizePagedResponse(s.resp || {});
      result.set(String(s.jobId), normalized.items || []);
    }
  }

  // Completeness guarantee: if any job_id still failed after its own retries, DO NOT silently drop
  // its deal sheets (that produced half-inserted pages). Throw so the caller's page-level checkpoint
  // pauses on this page and the next scheduled run resumes and re-fetches it. Inserts are idempotent
  // (skip-existing), so re-running the page is safe.
  if (persistentFailures.length > 0) {
    const sample = persistentFailures.slice(0, 5).map((f) => f.jobId).join(",");
    const err = new Error(
      `deal-sheet-candidates fetch failed for ${persistentFailures.length}/${jobIds.length} job_id(s) after retries (e.g. ${sample}); pausing page for checkpoint resume`
    );
    err.code = persistentFailures[0]?.message?.includes("ECONNRESET") ? "ECONNRESET" : "NEXUS_FETCH_INCOMPLETE";
    logLine(
      `[enriched sync] ERROR: ${persistentFailures.length}/${jobIds.length} deal-sheet-candidate fetch(es) failed after retries (concurrency=${concurrency}); throwing to pause page — sample job_ids=${sample}`
    );
    throw err;
  }

  return result;
}

/**
 * Main sync function: job-submittals first -> deal-sheet-candidates -> enrich -> BigQuery
 *
 * Optional Firestore pagination checkpoint: set resume_from_checkpoint and checkpoint_key.
 * clear_checkpoint_on_complete: after a full successful run, delete the checkpoint doc so the
 * next scheduled invocation rescans from page 1 (avoids done=true skipping all pages).
 * use_ended_domain_routing: route BigQuery writes to ended domain tables (no bq_table).
 * checkpoint_use_submittal_page: persist next Nexus job-submittals page in Firestore (with resume).
 */
async function syncEnrichedDealSheetCandidatesToBigQuery(params = {}) {
  /** One of "health" | "canada" | "locums"; null means the legacy all-domains run. */
  const syncDomain = normalizeSyncDomain(params.sync_domain);
  // Pace Nexus requests for THIS domain before any fetching starts (canada runs unfiltered, so it
  // needs a gentler fan-out than health/locums). Credentials are shared and untouched.
  const tuning = applyDomainTuning(syncDomain);
  logLine(
    `[enriched sync] Nexus pacing domain=${syncDomain || "all"} fetchAllMax=${tuning.fetchAllMax} batchDelayMs=${tuning.batchDelayMs} maxRetries=${tuning.maxRetries}`
  );
  const onlyNewDealSheets = params.only_new_deal_sheets === true;
  const skipExistingDealSheetOrPlacement =
    params.skip_existing_deal_sheet_or_placement === true || onlyNewDealSheets;
  const rejectIfExistingDealSheetOrPlacement = params.reject_if_existing_deal_sheet_or_placement === true;
  // Health: skip-existing keys on PLACEMENT_ID alone, so a deal sheet Nexus moved onto a new
  // placement is inserted as that new placement (see isPlacementKeyedDealSheetTable).
  const dedupeExistingByPlacementOnly = isPlacementKeyedSyncDomain(syncDomain);
  const dedupeByPlacementId = params.dedupe_by_placement_id === true;
  const skipDidNotAcceptIfAlreadyDidNotAccept = params.skip_did_not_accept_existing === true;
  const maxCandidatesRaw = params.max_candidates;
  const maxCandidates = isPositiveInt(maxCandidatesRaw) ? Math.floor(Number(maxCandidatesRaw)) : 0;

  const testSubmittalLimit = isPositiveInt(params.test_submittal_limit)
    ? Math.floor(Number(params.test_submittal_limit))
    : 0;

  const maxPagesRequested = isPositiveInt(params.max_pages) ? Math.floor(Number(params.max_pages)) : 0;
  const maxPagesProvided = params.max_pages_provided === true;
  const resumeFromCheckpoint = params.resume_from_checkpoint === true;
  const resetCheckpoint = params.reset_checkpoint === true;
  const checkpointKey = String(params.checkpoint_key || config.backfill?.checkpointKey || "active-records-default");
  /** When true, a fully finished run deletes the checkpoint doc so the next invocation scans from page 1 (recurring schedules). */
  const clearCheckpointOnComplete = params.clear_checkpoint_on_complete === true;
  const maxPages = maxPagesProvided && maxPagesRequested > 0 ? maxPagesRequested : 0;

  const allowedSubmittalCodes = params.organization_submittal_status_code || config.submittalStatusCodes;
  const dealSheetStatusCodesCsv = String(params.deal_sheet_status_codes || "FINAL").trim() || "FINAL";
  const allowedDealSheetStatusKeys = parseAllowedDealSheetStatusCodes(dealSheetStatusCodesCsv);
  const includeVerbalDealSheets = allowedDealSheetStatusKeys.has("VERBAL");
  const effectiveDatasetId =
    typeof params.bq_dataset === "string" && params.bq_dataset.trim() !== ""
      ? params.bq_dataset.trim()
      : config.datasetId;
  const explicitBqTable =
    typeof params.bq_table === "string" && params.bq_table.trim() !== "";
  const useEndedDomainRouting = params.use_ended_domain_routing === true && !explicitBqTable;
  const skipContractId = params.skip_contract_id === true || useEndedDomainRouting;
  const checkpointUseSubmittalPage = params.checkpoint_use_submittal_page === true;
  const effectiveTableId = explicitBqTable ? params.bq_table.trim() : config.tableId;
  const bqWriteOptions = { datasetId: effectiveDatasetId, tableId: effectiveTableId };
  const generatedUuidField =
    typeof params.generated_uuid_field === "string" && params.generated_uuid_field.trim() !== ""
      ? params.generated_uuid_field.trim()
      : "";
  const appendOnChangeByDealSheet = params.append_on_change_by_dealsheet === true;
  const compareIgnoreFields = Array.isArray(params.compare_ignore_fields)
    ? params.compare_ignore_fields
    : ["ID", "LAST_UPDATED", "IS_REJECTED"];
  const firstInsertPlacementStatusAllowlist = params.first_insert_placement_status_allowlist;
  const tableFqn = explicitBqTable
    ? `${config.projectId}.${effectiveDatasetId}.${effectiveTableId}`
    : useEndedDomainRouting
      ? buildEndedDealSheetRoutingSentinel(config.projectId, effectiveDatasetId)
      : buildActiveDealSheetRoutingSentinel(config.projectId, effectiveDatasetId);
  const insertRoutedResolveTableId = useEndedDomainRouting
    ? (row) => resolveEndedDealSheetTableIdForRow(row)
    : undefined;
  const transformRowsFn = typeof params.transform_rows_fn === "function" ? params.transform_rows_fn : null;
  // Same lower bound as transformRowsFn, but re-checked inside the insert pipeline against the FINAL
  // START_DATE (the pipeline's offer-rejected/extension steps rewrite it after transformRowsFn ran).
  const insertMinStartDateMs =
    params.min_start_date_ms != null && Number.isFinite(Number(params.min_start_date_ms))
      ? Number(params.min_start_date_ms)
      : null;
  const insertBatchFn =
    typeof params.insert_batch_fn === "function"
      ? params.insert_batch_fn
      : explicitBqTable
        ? insertEnrichedDealSheetBatch
        : insertEnrichedDealSheetBatchRouted;

  const followNextPage = params.follow_next_page !== false;
  const perPage = testSubmittalLimit > 0 ? testSubmittalLimit : config.perPage;
  const enrichBatchSizeRaw = isPositiveInt(params.enrich_batch_size)
    ? Math.floor(Number(params.enrich_batch_size))
    : config.enrichBatchSize;
  const enrichBatchSize = isPositiveInt(enrichBatchSizeRaw)
    ? Math.min(Math.floor(Number(enrichBatchSizeRaw)), config.batchSize)
    : config.batchSize;

  // Server-side START_DATE lower bound pushed to the Nexus job-submittals list, so we fetch only
  // relevant submittals instead of scanning every page and discarding old ones in-code. NO upper
  // bound: our filter is a minimum only (>=) and many placements have future start dates — capping
  // at "today" would silently drop them. The in-code filterEnrichedRowsByDealSheetMinStartDate stays
  // as a safety net for any record the API over-returns.
  const submittalStartDateFrom =
    typeof params.submittal_start_date_from === "string" && params.submittal_start_date_from.trim() !== ""
      ? params.submittal_start_date_from.trim()
      : "";

  // Server-side submittal CREATED date lower bound (Nexus `created_date_from`). Used by the
  // DID NOT ACCEPT backup trigger, which cannot use start_date_from: Nexus blanks a submittal's
  // start_date once the offer is rejected, so start_date_from never returns those submittals.
  const submittalCreatedDateFrom =
    typeof params.submittal_created_date_from === "string" && params.submittal_created_date_from.trim() !== ""
      ? params.submittal_created_date_from.trim()
      : "";
  // Optional per-submittal filter applied to each list page BEFORE any deal-sheet / enrich call.
  const submittalRowFilterFn =
    typeof params.submittal_row_filter_fn === "function" ? params.submittal_row_filter_fn : null;

  const submittalBasePath = "/api/job-submittals/";
  const urlQuery = {
    organization_submittal_status_code: allowedSubmittalCodes,
    per_page: perPage,
    page: 1,
    ...(submittalStartDateFrom ? { start_date_from: submittalStartDateFrom } : {}),
    ...(submittalCreatedDateFrom ? { created_date_from: submittalCreatedDateFrom } : {}),
  };

  const url = buildUrl(`${config.nexus.baseUrl}${submittalBasePath}`, urlQuery);
  const startMs = Date.now();

  logLine(
    `[enriched sync] === syncEnrichedDealSheetCandidatesToBigQuery START === table=${tableFqn} submittalCodes=${allowedSubmittalCodes} startDateFrom=${submittalStartDateFrom || "none"} dealSheetStatusCodes=${dealSheetStatusCodesCsv} followNextPage=${followNextPage} onlyNewDealSheets=${onlyNewDealSheets} dedupeByPlacementId=${dedupeByPlacementId} skipDidNotAcceptIfAlreadyDidNotAccept=${skipDidNotAcceptIfAlreadyDidNotAccept} skipContractId=${skipContractId ? "true" : "false"} maxStreamRows=${maxCandidates || "none"} maxSubmittalPages=${maxPages || "none"} testSubmittalLimit=${testSubmittalLimit || "none"} batchSize=${config.batchSize} enrichBatchSize=${enrichBatchSize} fetchAllMax=${config.fetchAllMax} batchDelayMs=${config.batchDelayMs}`
  );

  logLine(
    `[enriched sync] LIST PARAMS: organization_submittal_status_code=${allowedSubmittalCodes} page=1 per_page=${perPage} modified_date_from=none`
  );

  logLine(
    `[enriched sync] PIPELINE: (1) auth -> (2) GET job-submittals (pagination ${followNextPage ? "ON" : "OFF"}) -> (3) GET deal-sheet-candidates by job_id -> (4) enrich batches -> (5) BigQuery insertAll`
  );

  logLine(
    `[enriched sync] DEAL_SHEET_CANDIDATES RULE: Nexus query uses deal_sheet_status_code=${dealSheetStatusCodesCsv}; rows excluded when status is empty or not in allowed set (${Array.from(allowedDealSheetStatusKeys).join(",")})`
  );

  logLine("[enriched sync] STEP 1/5 AUTH: Nexus — getNexusAccessToken()");
  const accessToken = await getNexusAccessToken();
  logLine("[enriched sync] STEP 1/5 AUTH: OK");

  let totalCandidatesProcessed = 0;
  let totalRowsInserted = 0;
  let totalRowsSkippedOtherDomain = 0;
  /** CANADA only: submittals dropped before enrich because their client is not in a canadian province. */
  let totalSubmittalsSkippedNonCanada = 0;
  let totalSubmittalsSkippedNonLocums = 0;
  let errorBatches = 0;
  let hasMore = false;

  let nextUrl = url;
  let checkpointNextUrl = null;
  let globalIndex = 0;
  let buffer = [];
  let pageNum = 0;
  let exitedByCap = false;
  let exitedByMaxPages = false;
  let checkpointCompleted = false;
  const checkpointMode = resumeFromCheckpoint || resetCheckpoint;
  const checkpointRef = checkpointMode ? getCheckpointRef(checkpointKey) : null;
  const checkpointStartedAt = new Date().toISOString();
  let checkpointFound = false;
  let checkpointLoadedNextUrl = null;
  let lastSuccessfulNextUrl = null;
  const knownExistingDealSheetIds = new Set();
  const knownNewDealSheetIds = new Set();
  const knownExistingPlacementIds = new Set();
  const knownNewPlacementIds = new Set();
  const submittalByJobCandidate = new Map();
  let totalRowsAfterTransform = 0;

  if (checkpointMode && checkpointRef) {
    if (resetCheckpoint) {
      await checkpointRef.delete();
      logLine(`[checkpoint] reset key=${checkpointKey}`);
    }

    if (resumeFromCheckpoint) {
      const snap = await checkpointRef.get();
      checkpointFound = snap.exists;
      if (snap.exists) {
        const data = snap.data() || {};
        const savedCursorMode = typeof data.checkpointCursorMode === "string" ? data.checkpointCursorMode : "";
        const cursorModeMismatch =
          (checkpointUseSubmittalPage && savedCursorMode === "url") ||
          (!checkpointUseSubmittalPage && savedCursorMode === "page");

        if (cursorModeMismatch) {
          logLine(
            `[checkpoint] cursor mode mismatch saved=${savedCursorMode || "legacy"} current=${checkpointUseSubmittalPage ? "page" : "url"} — starting page=1`
          );
          nextUrl = url;
          checkpointLoadedNextUrl = null;
        } else if (checkpointUseSubmittalPage) {
          const savedPer = data.submittalPerPage;
          if (savedPer != null && Number(savedPer) !== Number(perPage)) {
            logLine(
              `[checkpoint] submittal per_page mismatch saved=${savedPer} current=${perPage} — starting page=1 fresh list`
            );
            nextUrl = url;
            checkpointLoadedNextUrl = null;
          } else if (typeof data.submittalPageNext === "number" && data.submittalPageNext >= 1) {
            nextUrl = buildUrl(`${config.nexus.baseUrl}${submittalBasePath}`, {
              organization_submittal_status_code: allowedSubmittalCodes,
              per_page: perPage,
              page: data.submittalPageNext,
              ...(submittalStartDateFrom ? { start_date_from: submittalStartDateFrom } : {}),
              ...(submittalCreatedDateFrom ? { created_date_from: submittalCreatedDateFrom } : {}),
            });
            checkpointLoadedNextUrl = nextUrl;
            logLine(
              `[checkpoint] resume by page submittalPageNext=${data.submittalPageNext} per_page=${perPage} url=${shortUrlForLog(nextUrl)}`
            );
          } else if (typeof data.nextUrl === "string" && data.nextUrl) {
            nextUrl = data.nextUrl;
            checkpointLoadedNextUrl = data.nextUrl;
          } else if (data.done === true) {
            if (clearCheckpointOnComplete) {
              logLine(
                `[checkpoint] prior doc marked done — full scan from page 1 (clear_checkpoint_on_complete key=${checkpointKey})`
              );
              nextUrl = url;
              checkpointLoadedNextUrl = null;
              checkpointCompleted = false;
            } else {
              checkpointCompleted = true;
              nextUrl = null;
            }
          } else {
            nextUrl = url;
          }
        } else if (typeof data.nextUrl === "string" && data.nextUrl) {
          nextUrl = data.nextUrl;
          checkpointLoadedNextUrl = data.nextUrl;
        } else if (data.done === true) {
          if (clearCheckpointOnComplete) {
            logLine(
              `[checkpoint] prior doc marked done — full scan from page 1 (clear_checkpoint_on_complete key=${checkpointKey})`
            );
            nextUrl = url;
            checkpointLoadedNextUrl = null;
            checkpointCompleted = false;
          } else {
            checkpointCompleted = true;
            nextUrl = null;
          }
        } else {
          nextUrl = url;
        }

        const savedCodes = typeof data.submittalStatusCodes === "string" ? data.submittalStatusCodes : "";
        const savedTable = typeof data.table === "string" ? data.table.trim() : "";
        const savedStartDateFrom = typeof data.submittalStartDateFrom === "string" ? data.submittalStartDateFrom.trim() : "";
        const codesMismatch =
          savedCodes.trim() !== "" &&
          normalizeSubmittalCodesForCompare(savedCodes) !== normalizeSubmittalCodesForCompare(allowedSubmittalCodes);
        const tableMismatch = savedTable !== "" && savedTable !== tableFqn;
        // The result set (and therefore the valid page range) depends on start_date_from. If it
        // changed — including a legacy doc saved before this filter existed (saved "" vs current set)
        // — the old page cursor is meaningless (page 14 of a now-4-page list) and must reset.
        const startDateFromMismatch = savedStartDateFrom !== submittalStartDateFrom;
        if ((codesMismatch || tableMismatch || startDateFromMismatch) && nextUrl && nextUrl !== url) {
          logLine(
            `[checkpoint] resume stale cursor ignored (checkpoint was for different submittalCodes / table / start_date_from saved=${savedStartDateFrom || "none"} current=${submittalStartDateFrom || "none"}) — starting page=1 fresh list`
          );
          nextUrl = url;
          checkpointLoadedNextUrl = null;
          checkpointCompleted = false;
        }
      }
      logLine(
        `[checkpoint] resume key=${checkpointKey} found=${checkpointFound ? "yes" : "no"} nextUrl=${checkpointLoadedNextUrl ? shortUrlForLog(checkpointLoadedNextUrl) : "none"} done=${checkpointCompleted ? "yes" : "no"}`
      );
    }
  }

  async function flushBuffer(label) {
    if (buffer.length === 0) return;
    logLine(`[enriched sync] STEP 4/5 ENRICH: ${label} ${buffer.length} candidates`);
    const { rows: combined, additionalCostLogRows, terminationLogRows } =
      await buildEnrichedRowsFromDealSheetCandidates(buffer, submittalByJobCandidate, {
        allowedSubmittalCodes: allowedSubmittalCodes,
        persistDealSheetStatusFromCandidate: includeVerbalDealSheets,
        skip_contract_id: skipContractId,
        fetchTerminationDetails: true,
        // Locums alone fetches job rates, to fill the client-side codes its deal sheets omit.
        syncDomain,
        // Billing overtime is for the active cynet health table only, never an ended table.
        applyBillingOvertime: !useEndedDomainRouting && !/ended/i.test(effectiveTableId),
      });
    // Domain-scoped run: drop rows belonging to the other domains before anything touches BigQuery,
    // so a canada/locums run can never write to (or allocate ids against) cynet health.
    const domainScoped = syncDomain
      ? combined.filter((row) => rowMatchesSyncDomainForRow(syncDomain, row))
      : combined;
    if (syncDomain && domainScoped.length !== combined.length) {
      totalRowsSkippedOtherDomain += combined.length - domainScoped.length;
      logLine(
        `[enriched sync] domain=${syncDomain} filter: kept=${domainScoped.length} skippedOtherDomain=${combined.length - domainScoped.length}`
      );
    }
    if (domainScoped.length === 0) {
      totalCandidatesProcessed += buffer.length;
      buffer = [];
      return;
    }
    const rowsForInsert = transformRowsFn ? await transformRowsFn(domainScoped) : domainScoped;
    totalRowsAfterTransform += rowsForInsert.length;
    logLine(
      `[enriched sync] STEP 5/5 BIGQUERY: insertAll ${label} rows=${rowsForInsert.length} (beforeTransform=${domainScoped.length})`
    );
    const result = await insertBatchFn(rowsForInsert, totalRowsInserted, {
      skipExistingDealSheets: onlyNewDealSheets,
      rejectIfExistingDealSheetOrPlacement,
      dedupeExistingByPlacementOnly,
      dedupeByPlacementId: dedupeByPlacementId,
      skipDidNotAcceptIfAlreadyDidNotAccept: skipDidNotAcceptIfAlreadyDidNotAccept,
      generatedUuidField,
      appendOnChangeByDealSheet,
      compareIgnoreFields,
      ...(firstInsertPlacementStatusAllowlist != null
        ? { first_insert_placement_status_allowlist: firstInsertPlacementStatusAllowlist }
        : {}),
      ...bqWriteOptions,
      ...(skipContractId ? { skip_contract_id: true } : {}),
      ...(insertMinStartDateMs != null ? { min_start_date_ms: insertMinStartDateMs } : {}),
      ...(insertRoutedResolveTableId ? { resolveTableId: insertRoutedResolveTableId } : {}),
    });
    totalRowsInserted += result.inserted;
    totalCandidatesProcessed += buffer.length;
    errorBatches += result.errorBatches;
    const insertedKeysForLogs =
      result.insertedKeys instanceof Set ? result.insertedKeys : new Set();
    if (additionalCostLogRows.length > 0) {
      const logResult = await writeAdditionalCostLogRows(
        additionalCostLogRows,
        totalRowsInserted,
        params,
        { insertedKeys: insertedKeysForLogs, finalRows: result.finalRows }
      );
      errorBatches += logResult.errorBatches || 0;
    }
    if (terminationLogRows && terminationLogRows.length > 0) {
      const termResult = await writeTerminationReasonLogRows(
        terminationLogRows,
        totalRowsInserted,
        params,
        { insertedKeys: insertedKeysForLogs }
      );
      errorBatches += termResult.errorBatches || 0;
    }
    buffer = [];
  }

  async function writeCheckpoint(reason, overrides = {}) {
    if (!checkpointMode || !checkpointRef) return;
    const resumeUrl =
      Object.prototype.hasOwnProperty.call(overrides, "resumeUrl")
        ? overrides.resumeUrl
        : checkpointNextUrl || nextUrl || null;
    const hasMoreValue =
      Object.prototype.hasOwnProperty.call(overrides, "hasMore")
        ? Boolean(overrides.hasMore)
        : hasMore;

    let submittalPageNextVal = null;
    if (checkpointUseSubmittalPage) {
      if (Object.prototype.hasOwnProperty.call(overrides, "submittalPageNext")) {
        submittalPageNextVal = overrides.submittalPageNext;
      } else if (!hasMoreValue) {
        submittalPageNextVal = null;
      } else {
        submittalPageNextVal = parseJobSubmittalsPageQueryFromUrl(resumeUrl);
      }
    }

    const payload = {
      key: checkpointKey,
      table: tableFqn,
      submittalStatusCodes: allowedSubmittalCodes,
      submittalStartDateFrom: submittalStartDateFrom,
      mode: "resume",
      reason,
      nextUrl: hasMoreValue ? resumeUrl : null,
      hasMore: hasMoreValue,
      done: !hasMoreValue,
      pagesProcessedThisRun: pageNum,
      candidatesProcessedThisRun: totalCandidatesProcessed,
      rowsInsertedThisRun: totalRowsInserted,
      errorBatchesThisRun: errorBatches,
      updatedAt: new Date().toISOString(),
      startedAt: checkpointStartedAt,
      checkpointCursorMode: checkpointUseSubmittalPage ? "page" : "url",
      ...(checkpointUseSubmittalPage
        ? { submittalPerPage: perPage, submittalPageNext: submittalPageNextVal }
        : {}),
    };
    if (overrides.errorMessage) payload.errorMessage = String(overrides.errorMessage);
    await checkpointRef.set(payload, { merge: true });
    const pageLog =
      checkpointUseSubmittalPage && submittalPageNextVal != null ? ` submittalPageNext=${submittalPageNextVal}` : "";
    logLine(
      `[checkpoint] write key=${checkpointKey} reason=${reason} pagesThisRun=${pageNum} hasMore=${hasMoreValue ? "yes" : "no"} nextUrl=${hasMoreValue && resumeUrl ? shortUrlForLog(resumeUrl) : "none"}${pageLog}`
    );
  }

  logLine(`[enriched sync] STEP 2/5 NEXUS API: request GET ${shortUrlForLog(nextUrl || url)} [pagination=${followNextPage ? "ON" : "OFF"}]`);

  let lastJobSubmittalRequestUrl = null;
  try {
    while (nextUrl) {
      const requestUrl = nextUrl;
      lastJobSubmittalRequestUrl = requestUrl;
      pageNum++;
      const nexusListPage = parseJobSubmittalsPageQueryFromUrl(requestUrl);
      const reqStarted = Date.now();
      logLine(
        `[enriched sync] STEP 2/5 NEXUS API: REQUEST wave=${pageNum} listPage=${nexusListPage ?? "?"} GET ${shortUrlForLog(requestUrl)}`
      );

      let page;
      try {
        page = await nexusGetJsonWithRetry(requestUrl, accessToken);
      } catch (pageErr) {
        // A 404 on a page BEYOND the first means we asked for a page past the last one — e.g. a
        // checkpoint cursor saved when the result set was larger (before a tighter start_date_from
        // filter shrank it). Treat it as the natural end of pagination and let the completion logic
        // clear the checkpoint, instead of re-pausing on the same dead page forever. A 404 on page 1
        // is a real problem, so it still throws.
        if (isNotFoundNexusError(pageErr) && nexusListPage != null && nexusListPage > 1) {
          logLine(
            `[enriched sync] STEP 2/5 NEXUS API: listPage=${nexusListPage} returned 404 (past last page) — treating as end of pagination`
          );
          nextUrl = null;
          break;
        }
        throw pageErr;
      }
      const reqMs = Date.now() - reqStarted;
      const normalized = normalizePagedResponse(page);
      const submittalItems = normalized.items || [];
      const next = normalized.next;

      if (testSubmittalLimit > 0) {
        nextUrl = null;
      } else if (followNextPage) {
        nextUrl = next;
      } else {
        nextUrl = null;
      }

      logLine(
        `[enriched sync] STEP 2/5 NEXUS API: RESPONSE wave=${pageNum} listPage=${nexusListPage ?? "?"} submittalsInPage=${submittalItems.length} nextPage=${nextUrl ? "yes" : "no"} httpMs=${reqMs}${testSubmittalLimit > 0 ? " (test: single page)" : ""}`
      );

      // CANADA ONLY: drop non-canadian submittals before anything is fetched for them.
      //
      // Nexus's job-submittals endpoint has no state parameter, so a canada run used to enrich every
      // submittal (~11 API calls each) and discard the non-canada ones afterwards. Only ~5% of live
      // submittals are canadian, so ~95% of that fan-out was wasted — and that volume is what tripped
      // the edge rate limit into HTML 403s. The province is already on the submittal
      // (client.zipcode_data.state_code), which is the very field CLIENT_STATE is derived from.
      //
      // LOCUMS ONLY: the same idea on the client's offerings — a submittal whose client has no
      // LOCUMS offering cannot produce an OFFERING=LOCUMS row, the only kind the locums table takes
      // (see submittalMayBeLocums). Without it every locums run hit the 1800s timeout.
      //
      // health is untouched: no filter is applied for it.
      // rowMatchesSyncDomainForRow still runs after enrich for every domain, as the safety net.
      const submittalsForDomainRaw =
        syncDomain === "canada"
          ? submittalItems.filter(submittalMayBeCanada)
          : syncDomain === "locums"
            ? submittalItems.filter(submittalMayBeLocums)
            : submittalItems;
      // Caller-supplied submittal filter (e.g. DID NOT ACCEPT backup: only blank start_date).
      const submittalsForDomain = submittalRowFilterFn
        ? submittalsForDomainRaw.filter((s) => submittalRowFilterFn(s))
        : submittalsForDomainRaw;
      if (submittalRowFilterFn && submittalsForDomain.length !== submittalsForDomainRaw.length) {
        logLine(
          `[enriched sync] STEP 2/5 submittal_row_filter_fn: kept=${submittalsForDomain.length} dropped=${submittalsForDomainRaw.length - submittalsForDomain.length} (no enrich calls made for those)`
        );
      }
      if (syncDomain === "canada" && submittalsForDomainRaw.length !== submittalItems.length) {
        const dropped = submittalItems.length - submittalsForDomainRaw.length;
        totalSubmittalsSkippedNonCanada += dropped;
        logLine(
          `[enriched sync] STEP 2/5 canada pre-filter: kept=${submittalsForDomainRaw.length} droppedNonCanada=${dropped} (no enrich calls made for those)`
        );
      }
      if (syncDomain === "locums" && submittalsForDomainRaw.length !== submittalItems.length) {
        const dropped = submittalItems.length - submittalsForDomainRaw.length;
        totalSubmittalsSkippedNonLocums += dropped;
        logLine(
          `[enriched sync] STEP 2/5 locums pre-filter: kept=${submittalsForDomainRaw.length} droppedNoLocumsClientOffering=${dropped} (no enrich calls made for those)`
        );
      }

      const uniqueJobIds = [];
      const seenJobIds = new Set();

      for (const row of submittalsForDomain) {
        const jobId = normalizeNexusResourceId(row?.job);
        const candId = normalizeNexusResourceId(row?.candidate);
        if (!jobId || !candId) continue;
        const jcKey = `${jobId}:${candId}`;
        submittalByJobCandidate.set(jcKey, row);
        if (!seenJobIds.has(jobId)) {
          seenJobIds.add(jobId);
          uniqueJobIds.push(jobId);
        }
      }

      // Pre-filter on PLACEMENT_ID before the fetch, not after it.
      //
      // The skip-existing filter below runs on `deal_sheet`, which only /api/deal-sheet-candidates/
      // supplies — so the whole page was fetched just to discover that most of it was already in
      // BigQuery. On a full-history scan that is nearly all of it: listPage=13 fetched 298 job_ids
      // (58s) to find 264 already present and 49 worth enriching.
      //
      // The submittal row already carries the placement id (the same one the filter reads at
      // `submittalRow?.id ?? submittalRow?.placement`), so a job whose every submittal is an
      // already-synced placement can be dropped without fetching it at all.
      //
      // This only ever REMOVES work the filter below would have discarded anyway:
      //   * a job with any unknown placement is kept and fetched;
      //   * a submittal with no placement id is treated as unknown, so it is kept;
      //   * DEAL_SHEET_ID dedupe is untouched — it still runs on the rows that are fetched.
      let jobIdsToFetch = uniqueJobIds;
      let jobsSkippedAllExisting = 0;
      if (skipExistingDealSheetOrPlacement && uniqueJobIds.length > 0) {
        const placementIdsByJob = new Map();
        const unknownPlacementIdsPre = [];
        const unknownPlacementSeenPre = new Set();
        for (const row of submittalsForDomain) {
          const jobId = normalizeNexusResourceId(row?.job);
          if (!jobId) continue;
          const pidRaw = row?.id ?? row?.placement;
          const pid = pidRaw == null ? "" : String(pidRaw).trim();
          let set = placementIdsByJob.get(jobId);
          if (!set) {
            set = new Set();
            placementIdsByJob.set(jobId, set);
          }
          set.add(pid);
          if (
            pid !== ""
            && !knownExistingPlacementIds.has(pid)
            && !knownNewPlacementIds.has(pid)
            && !unknownPlacementSeenPre.has(pid)
          ) {
            unknownPlacementSeenPre.add(pid);
            unknownPlacementIdsPre.push(pid);
          }
        }

        if (unknownPlacementIdsPre.length > 0) {
          const existingPid =
            explicitBqTable || useEndedDomainRouting
              ? await fetchExistingPlacementIdsSet(unknownPlacementIdsPre, bqWriteOptions)
              : await fetchExistingPlacementIdsSetAnyActiveTable(unknownPlacementIdsPre, {
                datasetId: effectiveDatasetId,
              });
          for (const id of unknownPlacementIdsPre) {
            if (existingPid.has(id)) knownExistingPlacementIds.add(id);
            else knownNewPlacementIds.add(id);
          }
        }

        // A job is worth fetching unless EVERY submittal it has is an already-synced placement.
        // A blank placement id counts as unknown, so it keeps the job.
        const kept = uniqueJobIds.filter((jobId) => {
          const pids = placementIdsByJob.get(jobId);
          if (!pids || pids.size === 0) return true;
          for (const pid of pids) {
            if (pid === "" || !knownExistingPlacementIds.has(pid)) return true;
          }
          return false;
        });
        jobsSkippedAllExisting = uniqueJobIds.length - kept.length;
        jobIdsToFetch = kept;
        if (jobsSkippedAllExisting > 0) {
          logLine(
            `[enriched sync] STEP 3/5 PRE-FILTER (PLACEMENT_ID, before fetch): jobIds=${uniqueJobIds.length} skippedAllPlacementsExisting=${jobsSkippedAllExisting} toFetch=${jobIdsToFetch.length}`
          );
        }
      }

      logLine(
        `[enriched sync] STEP 3/5 NEXUS API: fetching deal-sheet-candidates by ${jobIdsToFetch.length} unique job_id(s) in PARALLEL from submittal listPage=${nexusListPage ?? "?"} (wave=${pageNum})`
      );

      const candFetchStart = Date.now();
      const candidatesByJobId = await fetchDealSheetCandidatesByJobIdsParallel(
        jobIdsToFetch,
        accessToken,
        dealSheetStatusCodesCsv,
        normalizeSyncDomain(params?.sync_domain)
      );
      const candFetchMs = Date.now() - candFetchStart;
      logLine(`[enriched sync] STEP 3/5 NEXUS API: parallel fetch completed httpMs=${candFetchMs}`);

      const filteredCandidates = [];
      let excludedByStatus = 0;
      let excludedVerbal = 0;
      let excludedEmptyStatus = 0;
      let excludedNotAllowedStatus = 0;
      let excludedFinalNoSubmittalMatch = 0;
      const verbalSamples = [];
      const maxVerbalSamples = 5;

      for (const jobId of jobIdsToFetch) {
        const rows = candidatesByJobId.get(jobId) || [];
        for (const item of rows) {
          const statusReason = dealSheetCandidateExcludeReason(item, allowedDealSheetStatusKeys);
          if (statusReason != null) {
            excludedByStatus++;
            const itemStatusKey = dealSheetCandidateEffectiveStatusKey(item);
            if (itemStatusKey === "VERBAL") {
              excludedVerbal++;
              if (verbalSamples.length < maxVerbalSamples) {
                verbalSamples.push({
                  job: item?.job ?? null,
                  candidate: item?.candidate ?? null,
                  deal_sheet: item?.deal_sheet ?? null,
                  deal_sheet_status_code: item?.deal_sheet_status_code ?? null,
                  deal_sheet_status: item?.deal_sheet_status ?? null,
                });
              }
            } else if (statusReason === "EMPTY_STATUS") {
              excludedEmptyStatus++;
            } else {
              excludedNotAllowedStatus++;
            }
            continue;
          }
          const jobK = normalizeNexusResourceId(item?.job);
          const candK = normalizeNexusResourceId(item?.candidate);
          if (!jobK || !candK) {
            excludedFinalNoSubmittalMatch++;
            continue;
          }
          const key = `${jobK}:${candK}`;
          if (!submittalByJobCandidate.has(key)) {
            excludedFinalNoSubmittalMatch++;
            continue;
          }
          filteredCandidates.push(item);
        }
      }

      logLine(
        `[enriched sync] STEP 3/5 DEAL_SHEET_STATUS FILTER (allowed=${Array.from(allowedDealSheetStatusKeys).join(",")}): excludedTotal=${excludedByStatus} verbal=${excludedVerbal} emptyStatus=${excludedEmptyStatus} notAllowedStatus=${excludedNotAllowedStatus} finalButNoSubmittalOnPage=${excludedFinalNoSubmittalMatch} verbalSample=${verbalSamples.length ? JSON.stringify(verbalSamples) : "none"}`
      );

      // Placement-keyed tables (health): one deal sheet per job + candidate. Nexus can hold a PRIMARY and
      // a SECONDARY (or a FINAL and a VERBAL) deal sheet for the same submittal; both used to land in the
      // same batch and both were inserted. Pick PRIMARY -> FINAL -> newest created (dealSheetSelection).
      if (dedupeExistingByPlacementOnly && filteredCandidates.length > 1) {
        const { kept, dropped } = selectOneDealSheetPerJobCandidate(filteredCandidates);
        if (dropped.length > 0) {
          const sample = dropped.slice(0, 5).map(({ row, winner }) => ({
            job: row?.job ?? null,
            candidate: row?.candidate ?? null,
            dropped: row?.deal_sheet ?? null,
            droppedType: row?.type ?? null,
            droppedStatus: row?.deal_sheet_status ?? null,
            kept: winner?.deal_sheet ?? null,
            keptType: winner?.type ?? null,
            keptStatus: winner?.deal_sheet_status ?? null,
          }));
          logLine(
            `[enriched sync] STEP 3/5 ONE DEAL SHEET PER PLACEMENT (PRIMARY>FINAL>newest): dropped=${dropped.length} remaining=${kept.length} sample=${JSON.stringify(sample)}`
          );
          filteredCandidates.length = 0;
          filteredCandidates.push(...kept);
        }
      }

      let candidatesToProcess = filteredCandidates;
      if (skipExistingDealSheetOrPlacement && filteredCandidates.length > 0) {
        const unknownDealSheetIds = [];
        const unknownDealSheetSeen = new Set();
        const unknownPlacementIds = [];
        const unknownPlacementSeen = new Set();
        for (const item of filteredCandidates) {
          const dsid = item?.deal_sheet;
          if (!dedupeExistingByPlacementOnly && dsid != null && String(dsid).trim() !== "") {
            const id = String(dsid).trim();
            if (!knownExistingDealSheetIds.has(id) && !knownNewDealSheetIds.has(id) && !unknownDealSheetSeen.has(id)) {
              unknownDealSheetSeen.add(id);
              unknownDealSheetIds.push(id);
            }
          }
          const jobK = normalizeNexusResourceId(item?.job);
          const candK = normalizeNexusResourceId(item?.candidate);
          const submittalRow =
            jobK && candK ? submittalByJobCandidate.get(`${jobK}:${candK}`) : null;
          const pidRaw = submittalRow?.id ?? submittalRow?.placement ?? item?.placement ?? item?.placement_id;
          if (pidRaw != null && String(pidRaw).trim() !== "") {
            const pid = String(pidRaw).trim();
            if (!knownExistingPlacementIds.has(pid) && !knownNewPlacementIds.has(pid) && !unknownPlacementSeen.has(pid)) {
              unknownPlacementSeen.add(pid);
              unknownPlacementIds.push(pid);
            }
          }
        }

        if (unknownDealSheetIds.length > 0) {
          const existingDs =
            explicitBqTable || useEndedDomainRouting
              ? await fetchExistingDealSheetIdsSet(unknownDealSheetIds, bqWriteOptions)
              : await fetchExistingDealSheetIdsSetAnyActiveTable(unknownDealSheetIds, {
                  datasetId: effectiveDatasetId,
                });
          for (const id of unknownDealSheetIds) {
            if (existingDs.has(id)) knownExistingDealSheetIds.add(id);
            else knownNewDealSheetIds.add(id);
          }
        }

        if (unknownPlacementIds.length > 0) {
          const existingPid =
            explicitBqTable || useEndedDomainRouting
              ? await fetchExistingPlacementIdsSet(unknownPlacementIds, bqWriteOptions)
              : await fetchExistingPlacementIdsSetAnyActiveTable(unknownPlacementIds, {
                  datasetId: effectiveDatasetId,
                });
          for (const id of unknownPlacementIds) {
            if (existingPid.has(id)) knownExistingPlacementIds.add(id);
            else knownNewPlacementIds.add(id);
          }
        }

        const nextCandidates = [];
        let skippedExistingDealSheet = 0;
        let skippedExistingPlacement = 0;
        for (const row of filteredCandidates) {
          const dsKey = row?.deal_sheet == null ? "" : String(row.deal_sheet).trim();
          const rowJobK = normalizeNexusResourceId(row?.job);
          const rowCandK = normalizeNexusResourceId(row?.candidate);
          const rowSubmittal =
            rowJobK && rowCandK ? submittalByJobCandidate.get(`${rowJobK}:${rowCandK}`) : null;
          const pidKeyRaw = rowSubmittal?.id ?? rowSubmittal?.placement ?? row?.placement ?? row?.placement_id;
          const pidKey = pidKeyRaw == null ? "" : String(pidKeyRaw).trim();
          if (!dedupeExistingByPlacementOnly && dsKey !== "" && knownExistingDealSheetIds.has(dsKey)) {
            skippedExistingDealSheet++;
            continue;
          }
          if (pidKey !== "" && knownExistingPlacementIds.has(pidKey)) {
            skippedExistingPlacement++;
            continue;
          }
          nextCandidates.push(row);
        }
        candidatesToProcess = nextCandidates;
        logLine(
          `[enriched sync] STEP 3/5 SKIP-EXISTING FILTER (key=${dedupeExistingByPlacementOnly ? "PLACEMENT_ID" : "DEAL_SHEET_ID|PLACEMENT_ID"}): unknownDealSheetsChecked=${unknownDealSheetIds.length} unknownPlacementsChecked=${unknownPlacementIds.length} skippedExistingDealSheet=${skippedExistingDealSheet} skippedExistingPlacement=${skippedExistingPlacement} remainingForFlow=${candidatesToProcess.length}`
        );
      }

      logLine(
        `[enriched sync] STEP 3/5 NEXUS API: listPage=${nexusListPage ?? "?"} wave=${pageNum} filteredCandidates=${filteredCandidates.length} excludedByDealSheetStatus=${excludedByStatus} candidatesForFlow=${candidatesToProcess.length}`
      );

      let pageAccepted = 0;
      for (const item of candidatesToProcess) {
        pageAccepted++;
        buffer.push(item);

        if (buffer.length >= enrichBatchSize) {
          await flushBuffer("batch");
        }

        globalIndex++;
        if (maxCandidates > 0 && globalIndex >= maxCandidates) {
          logLine(`[enriched sync] CAP: max stream rows=${maxCandidates} reached — stopping`);
          if (buffer.length > 0) {
            await flushBuffer("tail-batch");
          }
          exitedByCap = true;
          break;
        }
      }

      logLine(
        `[enriched sync] PROGRESS: listPage=${nexusListPage ?? "?"} wave=${pageNum} acceptedFromPage=${pageAccepted} buffered=${buffer.length} candidatesProcessedSoFar=${totalCandidatesProcessed + buffer.length} rowsInsertedSoFar=${totalRowsInserted}`
      );

      if (checkpointMode && buffer.length > 0) {
        await flushBuffer("page-boundary");
      }

      if (maxPages > 0 && pageNum >= maxPages) {
        logLine(`[enriched sync] CAP: max submittal pages=${maxPages} reached — stopping pagination (more pages may exist)`);
        checkpointNextUrl = nextUrl;
        nextUrl = null;
        exitedByMaxPages = true;
      }

      lastSuccessfulNextUrl = checkpointNextUrl || nextUrl || null;
      hasMore = Boolean(checkpointNextUrl || nextUrl);
      if (checkpointMode) {
        const cpOverrides = {};
        if (checkpointUseSubmittalPage) {
          cpOverrides.submittalPageNext = resolveNextNexusSubmittalsPageForCheckpoint(
            requestUrl,
            checkpointNextUrl || nextUrl,
            hasMore
          );
        }
        await writeCheckpoint(
          exitedByCap ? "max_candidates_cap" : exitedByMaxPages ? "max_pages_cap" : "page_processed",
          cpOverrides
        );
      }

      if (exitedByCap) break;
    }
  } catch (err) {
    const resumeUrl = lastSuccessfulNextUrl;
    if (checkpointMode) {
      const errOverrides = {
        resumeUrl,
        hasMore: Boolean(resumeUrl || (checkpointUseSubmittalPage && pageNum > 0)),
        errorMessage: err?.message || "unknown_error",
      };
      if (checkpointUseSubmittalPage && lastJobSubmittalRequestUrl) {
        const p = parseJobSubmittalsPageQueryFromUrl(lastJobSubmittalRequestUrl);
        if (p != null) {
          errOverrides.submittalPageNext = p;
        } else if (pageNum > 0) {
          errOverrides.submittalPageNext = pageNum;
        }
      }
      if (checkpointUseSubmittalPage) {
        errOverrides.submittalPerPage = perPage;
      }
      await writeCheckpoint("error_paused", errOverrides);
    }
    throw err;
  }

  if (!exitedByCap && !exitedByMaxPages && pageNum > 0) {
    logLine(`[enriched sync] STEP 2/5 NEXUS API: job-submittal paging finished — ${pageNum} GET(s)`);
  } else if (exitedByMaxPages) {
    logLine(`[enriched sync] STEP 2/5 NEXUS API: stopped after max_pages=${maxPages} (${pageNum} submittal GET(s))`);
  }

  if (buffer.length > 0) {
    await flushBuffer("final-tail");
  }

  hasMore = Boolean(checkpointNextUrl || nextUrl);
  if (checkpointMode) {
    if (!hasMore && clearCheckpointOnComplete && checkpointRef) {
      try {
        await checkpointRef.delete();
        logLine(`[checkpoint] deleted key=${checkpointKey} after successful full run (clear_checkpoint_on_complete)`);
      } catch (delErr) {
        logLine(`[checkpoint] delete key=${checkpointKey} failed (non-fatal): ${delErr?.message || delErr}`);
        await writeCheckpoint("completed");
      }
    } else {
      await writeCheckpoint(hasMore ? "run_paused" : "completed");
    }
  }

  const elapsedStr = formatDuration(Date.now() - startMs);
  logLine(
    `[enriched sync] === DONE === rowsInsertedThisRun=${totalRowsInserted} candidatesProcessed=${totalCandidatesProcessed} submittalPagesFetched=${pageNum} errorBatches=${errorBatches} elapsed=${elapsedStr}`
  );
  if (totalSubmittalsSkippedNonCanada > 0) {
    logLine(
      `[enriched sync] canada pre-filter total: droppedNonCanada=${totalSubmittalsSkippedNonCanada} submittal(s) never enriched`
    );
  }
  if (totalSubmittalsSkippedNonLocums > 0) {
    logLine(
      `[enriched sync] locums pre-filter total: droppedNoLocumsClientOffering=${totalSubmittalsSkippedNonLocums} submittal(s) never enriched`
    );
  }
  logLine(`TIMING syncEnrichedDealSheetCandidatesToBigQuery elapsed=${elapsedStr}`);

  return {
    inserted: totalRowsInserted,
    rowsAfterTransform: totalRowsAfterTransform,
    candidatesProcessed: totalCandidatesProcessed,
    syncDomain: syncDomain,
    rowsSkippedOtherDomain: totalRowsSkippedOtherDomain,
    submittalsSkippedNonCanada: totalSubmittalsSkippedNonCanada,
    submittalsSkippedNonLocums: totalSubmittalsSkippedNonLocums,
    errorBatches,
    bigQueryTarget: tableFqn,
    submittalStatusCodes: allowedSubmittalCodes,
    done: true,
    maxCandidates: maxCandidates || null,
    maxPages: maxPages || null,
    submittalPagesFetched: pageNum,
    stoppedEarlyMaxPages: exitedByMaxPages,
    checkpoint: checkpointMode
      ? {
          key: checkpointKey,
          mode: "resume",
          foundAtStart: checkpointFound,
          resumedFromUrl: checkpointLoadedNextUrl ? shortUrlForLog(checkpointLoadedNextUrl) : null,
          hasMore,
        }
      : null,
    hasMore,
    nextPageHint: hasMore && (checkpointNextUrl || nextUrl) ? shortUrlForLog(checkpointNextUrl || nextUrl) : null,
    pagesProcessedThisRun: pageNum,
    elapsed: elapsedStr,
  };
}

async function syncRateChangeLogsFromBigQuery(params = {}) {
  const logDatasetId =
    typeof params.bq_dataset === "string" && params.bq_dataset.trim() !== ""
      ? params.bq_dataset.trim()
      : config.rateChangeLogDatasetId;
  const logTableId =
    typeof params.bq_table === "string" && params.bq_table.trim() !== ""
      ? params.bq_table.trim()
      : config.rateChangeLogTableId;
  const dealSheetDatasetId =
    typeof params.deal_sheet_bq_dataset === "string" && params.deal_sheet_bq_dataset.trim() !== ""
      ? params.deal_sheet_bq_dataset.trim()
      : config.datasetId;

  const startMs = Date.now();
  logLine(
    `[rate-change logs BQ scan] === syncRateChangeLogsFromBigQuery START === dealSheetDataset=${dealSheetDatasetId} logTable=${config.projectId}.${logDatasetId}.${logTableId}`
  );

  const pairs = await fetchContractRateChangePairsFromActive({ datasetId: dealSheetDatasetId });
  logLine(`[rate-change logs BQ scan] contract pairs with RATE_CHANGE=YES and previous row=${pairs.size}`);

  const rows = [];
  const seenDedupe = new Set();
  for (const [, { latest, previous }] of pairs) {
    if (!latest || !previous) continue;
    const row = buildRateChangeLogRow(latest, previous);
    const key = `${row.CONTRACT_ID || ""}|${row.RATE_CHANGE_EFFECTIVE_DATE || ""}`;
    if (key !== "|" && seenDedupe.has(key)) continue;
    if (key !== "|") seenDedupe.add(key);
    rows.push(row);
  }

  // Same placement, latest version vs the one before: any tracked rate changed, with or without
  // RATE_CHANGE=YES. Effective date = the latest version's LAST_UPDATED, as for the YES pairs above.
  const versionPairs = await fetchPlacementVersionRateChangePairsFromActive({
    datasetId: dealSheetDatasetId,
  });
  let versionBuilt = 0;
  for (const [, { latest, previous }] of versionPairs) {
    const row = buildRateChangeLogRow(latest, previous);
    const key = `${row.CONTRACT_ID || ""}|${row.RATE_CHANGE_EFFECTIVE_DATE || ""}`;
    if (key !== "|" && seenDedupe.has(key)) continue;
    if (key !== "|") seenDedupe.add(key);
    rows.push(row);
    versionBuilt++;
  }
  logLine(
    `[rate-change logs BQ scan] placement-version pairs=${versionPairs.size} versionBuilt=${versionBuilt}`
  );

  // Consecutive placements under the same CONTRACT_ID with rate snapshot diffs (or next YES).
  // OWNERSHIP_EFFECTIVE_DATE = COALESCE(prev.END_DATE, prev.TENTATIVE_END_DATE) + 1.
  const segmentPairs = await fetchContractSegmentRateChangePairsFromActive({
    datasetId: dealSheetDatasetId,
  });
  let segmentBuilt = 0;
  for (const [, { latest, previous }] of segmentPairs) {
    if (!latest || !previous) continue;
    const row = buildContractSegmentRateChangeLogRow(latest, previous);
    const key = `${row.CONTRACT_ID || ""}|${row.RATE_CHANGE_EFFECTIVE_DATE || ""}`;
    if (key !== "|" && seenDedupe.has(key)) continue;
    if (key !== "|") seenDedupe.add(key);
    rows.push(row);
    segmentBuilt++;
  }
  logLine(
    `[rate-change logs BQ scan] contract-segment pairs=${segmentPairs.size} segmentBuilt=${segmentBuilt}`
  );

  const result = await insertRateChangeLogBatch(rows, 0, {
    skipExistingRateChangeLogs: true,
    datasetId: logDatasetId,
    tableId: logTableId,
  });

  // Log rows are insert-only; keep their PLACEMENT_STATUS on the placement's current status.
  // Non-fatal: the next run retries.
  let statusUpdated = 0;
  try {
    statusUpdated = await refreshRateChangeLogPlacementStatus({
      datasetId: logDatasetId,
      tableId: logTableId,
      dealSheetDatasetId,
    });
  } catch (e) {
    logError(`[rate-change logs BQ scan] PLACEMENT_STATUS refresh failed: ${e?.message || e}`);
  }

  const elapsedStr = formatDuration(Date.now() - startMs);
  logLine(
    `[rate-change logs BQ scan] DONE inserted=${result.inserted} statusUpdated=${statusUpdated} yesPairs=${pairs.size} versionPairs=${versionPairs.size} segmentPairs=${segmentPairs.size} built=${rows.length} errorBatches=${result.errorBatches} elapsed=${elapsedStr}`
  );

  return {
    inserted: result.inserted,
    statusUpdated,
    total: pairs.size + versionPairs.size + segmentPairs.size,
    rateChangeYes: rows.length,
    versionPairs: versionPairs.size,
    segmentPairs: segmentPairs.size,
    errorBatches: result.errorBatches,
    elapsed: elapsedStr,
  };
}

/**
 * Seeds inorganic_hierarchy_logs from:
 * 1) EXTENSION run-rate INORGANIC_* (Department_Data Active/Inactive resolution), and
 * 2) DEAL+EXTENSION recruiter-email changes: live directory hierarchy for the new recruiter,
 *    filtered against the latest row's frozen organic TL/RM/AM — insert only when roles diverge.
 * The deal sheet rows themselves are never modified by this scan (moves/ownership are separate).
 */
async function syncInorganicHierarchyLogsFromBigQuery(params = {}) {
  const logDatasetId =
    typeof params.bq_dataset === "string" && params.bq_dataset.trim() !== ""
      ? params.bq_dataset.trim()
      : config.inorganicHierarchyLogDatasetId;
  const logTableId =
    typeof params.bq_table === "string" && params.bq_table.trim() !== ""
      ? params.bq_table.trim()
      : config.inorganicHierarchyLogTableId;
  const dealSheetDatasetId =
    typeof params.deal_sheet_bq_dataset === "string" && params.deal_sheet_bq_dataset.trim() !== ""
      ? params.deal_sheet_bq_dataset.trim()
      : config.datasetId;

  // The calling trigger's domain. Every source scan below reads ONLY that domain's deal sheet table.
  // Inorganic hierarchy exists only in cynet health: canada / locums have none
  // (LIVE_RECRUITER_HIERARCHY_DOMAINS), so their runs skip this scan outright and a call with no
  // domain (manual HTTP) scans health alone rather than all three tables.
  const requestedDomain = normalizeSyncDomain(params?.sync_domain);
  if (requestedDomain != null && LIVE_RECRUITER_HIERARCHY_DOMAINS.has(requestedDomain)) {
    logLine(
      `[inorganic hierarchy logs BQ scan] SKIP: domain=${requestedDomain} has no inorganic hierarchy (live chain on the deal sheet instead)`
    );
    return {
      inserted: 0,
      total: 0,
      csmDivergences: 0,
      recruiterHierarchyDivergences: 0,
      errorBatches: 0,
      elapsed: "0s",
      skippedDomain: requestedDomain,
    };
  }
  const domain = requestedDomain ?? "health";

  const startMs = Date.now();
  logLine(
    `[inorganic hierarchy logs BQ scan] === syncInorganicHierarchyLogsFromBigQuery START === domain=${domain ?? "all"} dealSheetDataset=${dealSheetDatasetId} logTable=${config.projectId}.${logDatasetId}.${logTableId}`
  );

  // (1a) EXTENSION run-rate seed: domain run-rate INORGANIC_* validated via Department_Data.
  const extensionRows = await fetchActiveExtensionRowsForInorganic({ datasetId: dealSheetDatasetId, domain });
  logLine(`[inorganic hierarchy logs BQ scan] active EXTENSION rows=${extensionRows.length}`);
  const runrateRows = await resolveExtensionInorganicLogRows(extensionRows, {
    datasetId: dealSheetDatasetId,
  });
  logLine(`[inorganic hierarchy logs BQ scan] runrateRows=${runrateRows.length}`);

  // (1b) Recruiter-change path (DEAL + EXTENSION): live directory chain vs frozen organic.
  const recruiterChangePairs = await fetchDealSheetRecruiterChangePairsFromActive({
    datasetId: dealSheetDatasetId,
    domain,
  });
  const recruiterChangeCandidates = [];
  const candidateFrozenLatest = [];
  for (const pair of recruiterChangePairs.values()) {
    const candidate = buildInorganicHierarchyLogCandidate(pair.latest, pair.previous);
    if (!candidate) continue;
    recruiterChangeCandidates.push(candidate);
    candidateFrozenLatest.push(pair.latest);
  }
  logLine(
    `[inorganic hierarchy logs BQ scan] recruiterChangePairs=${recruiterChangePairs.size} recruiterChangeCandidates=${recruiterChangeCandidates.length}`
  );

  const resolvedRecruiterChange = await resolveInorganicHierarchyLogRows(recruiterChangeCandidates, {
    datasetId: dealSheetDatasetId,
  });
  const recruiterChangeRows = [];
  for (let i = 0; i < resolvedRecruiterChange.length; i++) {
    const frozen = candidateFrozenLatest[i] || null;
    const { row, hasDivergence } = filterInorganicHierarchyAgainstFrozenOrganic(
      resolvedRecruiterChange[i],
      frozen
    );
    if (hasDivergence) recruiterChangeRows.push(row);
  }
  logLine(
    `[inorganic hierarchy logs BQ scan] afterOrganicFilter=${recruiterChangeRows.length} (droppedSameHierarchy=${resolvedRecruiterChange.length - recruiterChangeRows.length})`
  );

  // ONSITE_AM hierarchy (LEVEL_2/3/4_CSM) is deliberately NOT logged inorganic — its organic columns
  // already track the current ONSITE_AM continuously on the deal sheet, and the change is captured in
  // ownership_change_logs. Business rule: no INORGANIC_ONSITE_AM / INORGANIC_LEVEL_*_CSM.

  // Reconciliation drives the hierarchy MOVE (RM<->AM interchange) appends and the
  // ownership_change_logs vacate+fill rows below, AND (1c) its newPersons.
  // Domain-scoped too, which also scopes the hierarchy MOVES in step (2): they are applied to each
  // result's srcTable, so only this domain's deal sheet table can be written.
  const reconResults = await fetchRecruiterHierarchyReconciliation({ datasetId: dealSheetDatasetId, domain });

  // (1c) Recruiter-hierarchy newPersons: a manager who appeared in the recruiter's live chain AFTER
  // the placement's hierarchy was frozen. Neither (1a) nor (1b) can see this — (1a) is EXTENSION-only
  // run-rate sourced, and (1b) fires only when the recruiter EMAIL changes. Without this a DEAL row
  // whose recruiter never changed but whose chain gained (say) a Team Lead post-hire produced no log
  // row at all. Restores the pre-d9c4937 behaviour for that gap only; EXTENSION rows keep taking
  // their INORGANIC_* from (1a), so any placement already covered there is dropped by the
  // DEAL_SHEET_ID+PLACEMENT_ID dedupe inside insertInorganicHierarchyLogBatch.
  const reconCandidates = [];
  const reconFrozenLatest = [];
  for (const r of reconResults) {
    const candidate = buildInorganicCandidateFromReconciliation(r);
    if (!candidate) continue;
    reconCandidates.push(candidate);
    reconFrozenLatest.push(r.latestScanRow || null);
  }
  const resolvedRecon = await resolveInorganicHierarchyLogRows(reconCandidates, {
    datasetId: dealSheetDatasetId,
  });
  const reconRows = [];
  for (let i = 0; i < resolvedRecon.length; i++) {
    // Same frozen-organic filter (1b) applies: a chain slot that already matches the deal sheet's
    // organic hierarchy is not "inorganic" and must not be logged.
    const { row, hasDivergence } = filterInorganicHierarchyAgainstFrozenOrganic(
      resolvedRecon[i],
      reconFrozenLatest[i]
    );
    if (hasDivergence) reconRows.push(row);
  }
  logLine(
    `[inorganic hierarchy logs BQ scan] reconNewPersonCandidates=${reconCandidates.length} afterOrganicFilter=${reconRows.length}`
  );

  // Contract-based gate over all three sources: anyone who already owned the placement's contract
  // organically (recruiter or any hierarchy role, on any of its placements) is a promotion, not an
  // inorganic join. Fails closed — a wrong row is permanent in an append-only log, whereas skipping
  // this run's inserts is caught up by the next scheduled run.
  let rows = [];
  let contractOwnerFilter = { droppedRows: 0, droppedSlots: 0 };
  try {
    contractOwnerFilter = await applyContractOrganicOwnerFilterToInorganicRows(
      [...runrateRows, ...recruiterChangeRows, ...reconRows],
      { datasetId: dealSheetDatasetId, domain }
    );
    rows = contractOwnerFilter.rows;
  } catch (e) {
    logLine(
      `[inorganic hierarchy logs BQ scan] WARN contract organic-owner lookup failed, no log rows inserted this run: ${e && e.message ? e.message : e}`
    );
  }
  logLine(
    `[inorganic hierarchy logs BQ scan] contractOrganicOwnerFilter droppedRows=${contractOwnerFilter.droppedRows} droppedSlots=${contractOwnerFilter.droppedSlots} remaining=${rows.length}`
  );

  const result = await insertInorganicHierarchyLogBatch(rows, 0, {
    datasetId: logDatasetId,
    tableId: logTableId,
  });

  // (2) Apply hierarchy MOVES back to the deal sheet (append-only) ...
  let movesResult = { appended: 0, placements: 0 };
  try {
    movesResult = await applyRecruiterHierarchyMovesToDealSheet(reconResults, { datasetId: dealSheetDatasetId });
  } catch (e) {
    logLine(`[recruiter hierarchy moves] WARN apply-to-deal-sheet failed (non-fatal): ${e && e.message ? e.message : e}`);
  }

  // (3) ... and log those moves to ownership_change_logs (vacate + fill rows).
  let ownershipMovesInserted = 0;
  try {
    const nowIso = new Date().toISOString();
    const moveOwnershipRows = [];
    for (const r of reconResults) {
      moveOwnershipRows.push(...buildOwnershipChangeLogRowsForHierarchyMoves(r, nowIso));
    }
    // One promotion is logged once per contract: the earliest placement's rows go first, so the
    // per-contract dedupe in insertOwnershipChangeLogBatch keeps those and drops the later repeats.
    moveOwnershipRows.sort((a, b) => String(a.START_DATE ?? "").localeCompare(String(b.START_DATE ?? "")));
    if (moveOwnershipRows.length > 0) {
      const ownResult = await insertOwnershipChangeLogBatch(moveOwnershipRows, 0, {
        datasetId: config.ownershipChangeLogDatasetId,
        tableId: config.ownershipChangeLogTableId,
      });
      ownershipMovesInserted = ownResult.inserted;
    }
  } catch (e) {
    logLine(`[recruiter hierarchy moves] WARN ownership-log write failed (non-fatal): ${e && e.message ? e.message : e}`);
  }

  const elapsedStr = formatDuration(Date.now() - startMs);
  logLine(
    `[inorganic hierarchy logs BQ scan] DONE inserted=${result.inserted} runrateRows=${runrateRows.length} recruiterChangePairs=${recruiterChangePairs.size} afterOrganicFilter=${recruiterChangeRows.length} inorganicLogRows=${rows.length} csmDivergences=0(disabled) reconPlacements=${reconResults.length} moveAppends=${movesResult.appended} moveOwnershipRows=${ownershipMovesInserted} errorBatches=${result.errorBatches} elapsed=${elapsedStr}`
  );

  return {
    inserted: result.inserted,
    total: rows.length,
    csmDivergences: 0, // ONSITE_AM hierarchy never logged inorganic (shown organically instead)
    recruiterHierarchyDivergences: recruiterChangeRows.length,
    runrateRows: runrateRows.length,
    recruiterChangePairs: recruiterChangePairs.size,
    recruiterChangeCandidates: recruiterChangeCandidates.length,
    afterOrganicFilter: recruiterChangeRows.length,
    hierarchyMoveAppends: movesResult.appended,
    hierarchyMoveOwnershipRows: ownershipMovesInserted,
    candidates: rows.length,
    errorBatches: result.errorBatches,
    elapsed: elapsedStr,
  };
}

/**
 * Canada / Locums: keep each open placement's deal-sheet recruiter hierarchy equal to the recruiter's
 * CURRENT chain (see applyLiveRecruiterHierarchyToDealSheet). This replaces, for these domains, what
 * the inorganic scan does for health: no log row, the change lands directly on the deal sheet.
 *
 * Runs from both scheduled triggers for its domain. It writes the deal sheet, not a log table, so it
 * is NOT gated by the log switches (ENRICH_LOG_WRITES_DISABLED_DOMAINS /
 * SYNC_DOMAINS_WITHOUT_AUDIT_LOG_SCANS). Any other domain (or none) is a no-op.
 */
async function syncLiveRecruiterHierarchyForDomain(params = {}) {
  const domain = normalizeSyncDomain(params?.sync_domain);
  if (domain == null || !LIVE_RECRUITER_HIERARCHY_DOMAINS.has(domain)) {
    return { skipped: true, domain, checked: 0, changed: 0, appended: 0 };
  }
  const datasetId =
    typeof params.bq_dataset === "string" && params.bq_dataset.trim() !== ""
      ? params.bq_dataset.trim()
      : config.datasetId;
  const startMs = Date.now();
  const result = await applyLiveRecruiterHierarchyToDealSheet({ datasetId, domain });
  const elapsed = formatDuration(Date.now() - startMs);
  logLine(
    `[live recruiter hierarchy] DONE domain=${domain} checked=${result.checked} changed=${result.changed} appended=${result.appended} elapsed=${elapsed}`
  );
  return { skipped: false, domain, ...result, elapsed };
}

/**
 * ownership_change_logs scan for one domain (all three when sync_domain is omitted).
 *
 * Reads every deal-sheet version of the domain and builds one row per ownership change per contract,
 * with its effective date (rules in ownershipChangeLogRules / docs/OWNERSHIP_LOGS.md). Inserts only
 * the changes the table does not hold yet — the data team's history included — then re-dates the
 * system's existing rows against the current deal sheet and refreshes their candidate name / email.
 * Every write is a no-op while OWNERSHIP_LOG_WRITES_ENABLED is off.
 */
async function syncOwnershipChangeLogsFromBigQuery(params = {}) {
  const logDatasetId =
    typeof params.bq_dataset === "string" && params.bq_dataset.trim() !== ""
      ? params.bq_dataset.trim()
      : config.ownershipChangeLogDatasetId;
  const logTableId =
    typeof params.bq_table === "string" && params.bq_table.trim() !== ""
      ? params.bq_table.trim()
      : config.ownershipChangeLogTableId;
  const dealSheetDatasetId =
    typeof params.deal_sheet_bq_dataset === "string" && params.deal_sheet_bq_dataset.trim() !== ""
      ? params.deal_sheet_bq_dataset.trim()
      : config.datasetId;

  // Scoped to the calling trigger's domain — see syncInorganicHierarchyLogsFromBigQuery.
  const domain = normalizeSyncDomain(params?.sync_domain);

  const startMs = Date.now();
  logLine(
    `[ownership change logs BQ scan] === syncOwnershipChangeLogsFromBigQuery START === domain=${domain ?? "all"} dealSheetDataset=${dealSheetDatasetId} logTable=${config.projectId}.${logDatasetId}.${logTableId}`
  );

  const versions = await fetchOwnershipScanVersions({ datasetId: dealSheetDatasetId, domain });
  const rows = buildOwnershipChangeLogRowsFromVersions(versions);
  const contractChainRows = rows.filter((r) => r.CHANGE_REASON_NOTES === "CONTRACT_CHAIN").length;

  const result = await insertOwnershipChangeLogBatch(rows, 0, {
    datasetId: logDatasetId,
    tableId: logTableId,
  });

  // Rows inserted above already carry their dates; this upgrades older provisional ones (END_DATE + 1
  // -> the next extension's START_DATE) and follows date edits on the deal sheet.
  let dateSync = null;
  try {
    dateSync = await syncStoredOwnershipChangeLogDates({
      versions,
      datasetId: logDatasetId,
      tableId: logTableId,
      domain,
    });
  } catch (dsErr) {
    logLine(`[ownership change logs BQ scan] date sync failed (non-fatal): ${String(dsErr?.message || dsErr).slice(0, 200)}`);
  }

  // Candidate name/email can change on the deal sheet (a new appended row); the ownership log keeps
  // one row per change and is OVERWRITTEN in place (by PLACEMENT_ID) — not appended.
  let candidateInfoOverwrite = null;
  try {
    candidateInfoOverwrite = await overwriteOwnershipChangeLogCandidateInfoFromDealSheet({
      dealSheetDatasetId,
      datasetId: logDatasetId,
      tableId: logTableId,
      domain,
    });
  } catch (ciErr) {
    logLine(`[ownership change logs BQ scan] candidate name/email overwrite failed (non-fatal): ${String(ciErr?.message || ciErr).slice(0, 200)}`);
  }

  const elapsedStr = formatDuration(Date.now() - startMs);
  logLine(
    `[ownership change logs BQ scan] DONE versions=${versions.length} changes=${rows.length} contractChainChanges=${contractChainRows} inserted=${result.inserted} alreadyLogged=${result.skippedExisting ?? 0} datesUpdated=${dateSync?.updated ?? "n/a"} candidateInfoUpdated=${candidateInfoOverwrite?.updated ?? "n/a"} writesDisabled=${result.disabled === true} errorBatches=${result.errorBatches} elapsed=${elapsedStr}`
  );

  return {
    inserted: result.inserted,
    total: rows.length,
    contractChainPairs: contractChainRows,
    builtRows: rows.length,
    alreadyLogged: result.skippedExisting ?? 0,
    datesUpdated: dateSync?.updated ?? null,
    candidateInfoUpdated: candidateInfoOverwrite?.updated ?? null,
    writesDisabled: result.disabled === true,
    errorBatches: result.errorBatches,
    elapsed: elapsedStr,
  };
}


/**
 * ownership_change_logs date sync ONLY, for one domain (syncStoredOwnershipChangeLogDates — the same
 * step syncOwnershipChangeLogEffectiveDatesFromExtensions starts with). Canada's trigger calls this
 * instead of that function, whose deal-sheet maintenance backfills are not domain-scoped and are not
 * Canada's to run.
 */
async function syncOwnershipChangeLogDatesForDomain(params = {}) {
  const dealSheetDatasetId =
    typeof params.deal_sheet_bq_dataset === "string" && params.deal_sheet_bq_dataset.trim() !== ""
      ? params.deal_sheet_bq_dataset.trim()
      : config.datasetId;
  const domain = normalizeSyncDomain(params?.sync_domain);
  if (domain == null) throw new Error("syncOwnershipChangeLogDatesForDomain requires sync_domain");
  const startMs = Date.now();
  const result = await syncStoredOwnershipChangeLogDates({
    dealSheetDatasetId,
    datasetId: params.bq_dataset,
    tableId: params.bq_table,
    domain,
  });
  const elapsed = formatDuration(Date.now() - startMs);
  logLine(
    `[ownership change logs] date sync DONE domain=${domain} updated=${result.updated == null ? "n/a" : result.updated} elapsed=${elapsed}`
  );
  return { updated: result.updated, elapsed };
}

/**
 * Cluster/region fill gated by clusterFillSchedule: skipped when another trigger filled within the
 * interval or when too little time is left before deadlineAtMs. Records the start time in Firestore
 * BEFORE running, so the other Health trigger does not start a second fill in the same window.
 * @returns {Promise<{updated:number|null, skipped?:string}>}
 */
async function runClusterRegionFillIfDue({ datasetId, deadlineAtMs = null } = {}) {
  const nowMs = Date.now();
  const stateRef = getCheckpointRef(CLUSTER_FILL_STATE_KEY);
  let lastRunAtMs = null;
  try {
    const snap = await stateRef.get();
    const ms = snap.exists ? Date.parse(String(snap.data()?.lastRunAt || "")) : NaN;
    lastRunAtMs = Number.isFinite(ms) ? ms : null;
  } catch (err) {
    logLine(`[deal sheet] cluster/region fill state read failed (treating as due): ${String(err?.message || err).slice(0, 160)}`);
  }
  const decision = decideClusterFill({
    nowMs,
    deadlineAtMs,
    lastRunAtMs,
    minIntervalMs: resolveClusterFillMinIntervalMs(),
    timeReserveMs: resolveClusterFillTimeReserveMs(),
  });
  if (!decision.run) {
    logLine(`[deal sheet] cluster/region fill SKIPPED (${decision.reason})`);
    return { updated: null, skipped: decision.reason };
  }
  try {
    await stateRef.set({ key: CLUSTER_FILL_STATE_KEY, lastRunAt: new Date(nowMs).toISOString() }, { merge: true });
  } catch (err) {
    logLine(`[deal sheet] cluster/region fill state write failed (non-fatal): ${String(err?.message || err).slice(0, 160)}`);
  }
  logLine(`[deal sheet] cluster/region fill START (${decision.reason})`);
  return backfillClusterRegionsForDealSheets({
    datasetId,
    traceMaxAgeMs: resolveClusterTraceMaxAgeMs(),
  });
}

async function syncOwnershipChangeLogEffectiveDatesFromExtensions(params = {}) {
  const dealSheetDatasetId =
    typeof params.deal_sheet_bq_dataset === "string" && params.deal_sheet_bq_dataset.trim() !== ""
      ? params.deal_sheet_bq_dataset.trim()
      : config.datasetId;
  // Scoped to the calling trigger's domain — see syncInorganicHierarchyLogsFromBigQuery.
  const domain = normalizeSyncDomain(params?.sync_domain);
  const startMs = Date.now();
  // Hard end of the calling trigger run (its start + function timeout). Optional: callers without it
  // (manual / HTTP) get no time guard, exactly as before.
  const deadlineAtMs = Number.isFinite(Number(params?.deadline_at_ms)) ? Number(params.deadline_at_ms) : null;
  logLine(`[ownership change logs] === syncOwnershipChangeLogEffectiveDatesFromExtensions START === domain=${domain ?? "all"}${deadlineAtMs ? ` timeLeft=${Math.round((deadlineAtMs - startMs) / 1000)}s` : ""}`);
  // ownership_change_logs: re-date the system's rows against the CURRENT deal sheet — a provisional
  // END_DATE + 1 / TENTATIVE_END_DATE + 1 becomes the next extension's START_DATE once it is booked.
  // Data team rows are never touched (ownershipChangeLogRules.resolveStoredOwnershipLogDates).
  const result = await syncStoredOwnershipChangeLogDates({
    dealSheetDatasetId,
    datasetId: params.bq_dataset,
    tableId: params.bq_table,
    domain,
  });
  // Deal-sheet recruiter-change rows: same rule as ownership — OWNERSHIP_EFFECTIVE_DATE = TENTATIVE_END_DATE + 1
  // (repairs rows previously overwritten to a wrong CONTRACT_ID MIN(extension START_DATE)).
  let dealSheetResult = { updated: null };
  try {
    dealSheetResult = await overwriteDealSheetEffectiveDatesFromTentative({ datasetId: dealSheetDatasetId });
  } catch (dsErr) {
    logLine(`[deal sheet] effective-date overwrite failed (non-fatal): ${String(dsErr?.message || dsErr).slice(0, 200)}`);
  }

  // Idempotent maintenance backfills (steady state -> 0 rows):
  //  1) hierarchy NAME "NA"/blank -> its EMP_NO also "NA" (name is master).
  //  2) DELIVERY_POC recompute with the corrected priority (now includes AVP + DELIVERY_DIRECTOR).
  //  3) EXTENSION PREVIOUS_RECRUITER from Cluster_Data.ownership_data when still empty.
  //  4) EXT_OR_REHIRE_BY_RMG ("Extension/Rehire") recompute across active + ended tables — a deal's
  //     value moves REOFFERED -> REBOOKED / blank when it starts, which insert-time rules cannot do.
  //  5) EXTENSION rows whose parent DEAL was synced AFTER them: insert-time inherit found no parent,
  //     so CONTRACT_ID / SKU_NUMBER / hierarchy / ops were left null. Nothing else goes back for them.
  //  6) RECRUITER_CLUSTER_REGION / CLIENT_CLUSTER_REGION / CLUSTER_TYPE on the cynet health tables
  //     (fill-if-empty), PLACEMENT_TARGET / RECRUITER_TARGET (recomputed), plus the cluster trace rebuild. Post-sync because the recruiter history and
  //     the client cluster tables move independently of any one placement.
  // Light time guard for the maintenance backfills below: all idempotent, so a step skipped near the
  // deadline is simply done by the next run instead of pushing this one past the function timeout.
  const MAINTENANCE_MIN_LEFT_MS = 3 * 60 * 1000;
  const outOfTime = (step) => {
    if (deadlineAtMs == null) return false;
    const leftMs = deadlineAtMs - Date.now();
    if (leftMs >= MAINTENANCE_MIN_LEFT_MS) return false;
    logLine(`[deal sheet] ${step} SKIPPED (time guard: ${Math.max(0, Math.round(leftMs / 1000))}s left)`);
    return true;
  };
  let empNoNaResult = { updated: null };
  if (!outOfTime("emp-no NA backfill")) try {
    empNoNaResult = await backfillHierarchyEmpNoNaForActive({ datasetId: dealSheetDatasetId });
  } catch (bfErr) {
    logLine(`[deal sheet] emp-no NA backfill failed (non-fatal): ${String(bfErr?.message || bfErr).slice(0, 200)}`);
  }
  let pocResult = { updated: null };
  if (!outOfTime("DELIVERY_POC backfill")) try {
    pocResult = await backfillDeliveryPocForActive({ datasetId: dealSheetDatasetId });
  } catch (pocErr) {
    logLine(`[deal sheet] DELIVERY_POC backfill failed (non-fatal): ${String(pocErr?.message || pocErr).slice(0, 200)}`);
  }
  let extensionRehireResult = { updated: null };
  if (!outOfTime("EXT_OR_REHIRE_BY_RMG recompute")) try {
    extensionRehireResult = await backfillExtensionRehireForDealSheets({
      datasetId: dealSheetDatasetId,
    });
  } catch (erErr) {
    logLine(
      `[deal sheet] EXT_OR_REHIRE_BY_RMG recompute failed (non-fatal): ${String(erErr?.message || erErr).slice(0, 200)}`
    );
  }

  // 4b) EXT_OR_REHIRE_BY_RMG_NEW (Health deal sheet + CH run-rate): step 4's value with the 365-day
  //     gap rule. Reads step 4's column, so it runs right after it.
  let extensionRehireNewResult = { updated: null };
  if (!outOfTime("EXT_OR_REHIRE_BY_RMG_NEW recompute")) try {
    extensionRehireNewResult = await backfillExtensionRehireNewForDealSheets({
      datasetId: dealSheetDatasetId,
    });
  } catch (ernErr) {
    logLine(
      `[deal sheet] EXT_OR_REHIRE_BY_RMG_NEW recompute failed (non-fatal): ${String(ernErr?.message || ernErr).slice(0, 200)}`
    );
  }

  let extParentResult = { updated: null };
  if (!outOfTime("EXTENSION parent-deal late-arrival backfill")) try {
    extParentResult = await backfillExtensionParentInheritForDealSheets({
      datasetId: dealSheetDatasetId,
    });
  } catch (epErr) {
    logLine(
      `[deal sheet] EXTENSION parent-deal late-arrival backfill failed (non-fatal): ${String(epErr?.message || epErr).slice(0, 200)}`
    );
  }

  // 6) Cluster/region fill: at most once per interval across the Health insert + update triggers, never
  //    started without enough time left before this run's deadline, trace rebuilt ~daily. See
  //    clusterFillSchedule.js for why (504s on 2026-12-02 / 2026-12-04).
  let clusterRegionResult = { updated: null };
  try {
    clusterRegionResult = await runClusterRegionFillIfDue({
      datasetId: dealSheetDatasetId,
      deadlineAtMs: deadlineAtMs,
    });
  } catch (crErr) {
    logLine(
      `[deal sheet] cluster/region fill failed (non-fatal): ${String(crErr?.message || crErr).slice(0, 200)}`
    );
  }

  const elapsedStr = formatDuration(Date.now() - startMs);
  logLine(`[ownership change logs] effective-date overwrite DONE ownershipUpdated=${result.updated == null ? "n/a" : result.updated} dealSheetUpdated=${dealSheetResult.updated == null ? "n/a" : dealSheetResult.updated} empNoNaFixed=${empNoNaResult.updated == null ? "n/a" : empNoNaResult.updated} deliveryPocFixed=${pocResult.updated == null ? "n/a" : pocResult.updated} extensionRehireFixed=${extensionRehireResult.updated == null ? "n/a" : extensionRehireResult.updated} extensionRehireNewFixed=${extensionRehireNewResult.updated == null ? "n/a" : extensionRehireNewResult.updated} extParentFilled=${extParentResult.updated == null ? "n/a" : extParentResult.updated} clusterRegionFilled=${clusterRegionResult.updated == null ? "n/a" : clusterRegionResult.updated} elapsed=${elapsedStr}`);
  return {
    updated: result.updated,
    dealSheetUpdated: dealSheetResult.updated,
    empNoNaFixed: empNoNaResult.updated,
    deliveryPocFixed: pocResult.updated,
    extensionRehireFixed: extensionRehireResult.updated,
    extensionRehireNewFixed: extensionRehireNewResult.updated,
    elapsed: elapsedStr,
  };
}

const UPDATE_SYNC_PRIORITY_PLACEMENT_STATUSES = new Set(["STARTED", "BOOKED", "ACTIVE"]);

// Terminal (stable) statuses eligible for the staleness cutoff in the scheduled update trigger.
const UPDATE_SYNC_TERMINAL_STALE_STATUSES = new Set([
  "ENDED",
  "ENDED<30",
  "DID NOT START",
  "DID NOT ACCEPT",
]);

const DEFAULT_TERMINAL_STALE_CUTOFF_DAYS = Number.isFinite(
  Number(process.env.UPDATE_SYNC_TERMINAL_CUTOFF_DAYS)
)
  ? Number(process.env.UPDATE_SYNC_TERMINAL_CUTOFF_DAYS)
  : 20;

function normalizeUpdateSyncPlacementStatusKey(status) {
  if (status == null) return "";
  return String(status).trim().toUpperCase();
}

/**
 * Drop terminal-status batch targets whose latest LAST_UPDATED is older than cutoffDays.
 * Only the four named terminal statuses are subject to the cutoff; every other target is kept.
 * cutoffDays <= 0 disables filtering. Missing/unparseable dates are kept (safe side).
 * @param {Array<{placement_status?: string|null, latest_date_ms?: number|null}>} batchTargets
 * @param {{cutoffDays?: number, nowMs?: number}} [options]
 * @returns {{kept: Array, staleSkipped: number}}
 */
function filterStaleTerminalBatchTargets(batchTargets, options = {}) {
  const cutoffDays = Number.isFinite(Number(options.cutoffDays))
    ? Number(options.cutoffDays)
    : DEFAULT_TERMINAL_STALE_CUTOFF_DAYS;
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  if (!(cutoffDays > 0)) return { kept: batchTargets || [], staleSkipped: 0 };
  const cutoffMs = nowMs - cutoffDays * 24 * 60 * 60 * 1000;
  const kept = [];
  let staleSkipped = 0;
  for (const t of batchTargets || []) {
    const key = normalizeUpdateSyncPlacementStatusKey(t?.placement_status);
    if (!UPDATE_SYNC_TERMINAL_STALE_STATUSES.has(key)) {
      kept.push(t);
      continue;
    }
    const ms = t?.latest_date_ms;
    if (ms == null || !Number.isFinite(ms) || ms >= cutoffMs) {
      kept.push(t);
      continue;
    }
    staleSkipped++;
  }
  return { kept, staleSkipped };
}

/**
 * Split active update targets: STARTED/BOOKED/ACTIVE every run; ended-family + unknown in batch tier.
 * @param {Array<{deal_sheet_id?: string|null, placement_id?: string|null, table_id?: string, placement_status?: string|null}>} targets
 * @returns {{priorityTargets: typeof targets, batchTargets: typeof targets}}
 */
function splitActiveDealSheetUpdateTargetsByPlacementStatus(targets) {
  const priorityTargets = [];
  const batchTargets = [];
  for (const target of targets || []) {
    const key = normalizeUpdateSyncPlacementStatusKey(target?.placement_status);
    if (key !== "" && UPDATE_SYNC_PRIORITY_PLACEMENT_STATUSES.has(key)) {
      priorityTargets.push(target);
    } else {
      batchTargets.push(target);
    }
  }
  return { priorityTargets, batchTargets };
}

/**
 * Build refresh params for scheduled active update (same identifier pattern as refreshDealSheetByPlacementId).
 * @param {{deal_sheet_id?: string|null, placement_id?: string|null, table_id?: string}} target
 * @param {object} baseParams
 * @returns {{params: object|null, skipReason: string|null}}
 */
/**
 * Map "<table_id>|<placement_id>" -> stored DEAL_SHEET_IDs, for placement-keyed tables (health) only, and
 * only where a placement holds more than one deal sheet. The update loop hands this list to the refresh
 * so it can keep refreshing a single deal sheet per placement (see dealSheetSelection).
 *
 * @param {Array<{ deal_sheet_id?: unknown, placement_id?: unknown, table_id?: unknown }>} targets
 * @returns {Map<string, string[]>}
 */
function buildStoredDealSheetIdsByPlacement(targets) {
  const byPlacement = new Map();
  for (const target of Array.isArray(targets) ? targets : []) {
    if (!isPlacementKeyedDealSheetTable(target?.table_id)) continue;
    const pid = target?.placement_id == null ? "" : String(target.placement_id).trim();
    const dsid = target?.deal_sheet_id == null ? "" : String(target.deal_sheet_id).trim();
    if (!pid || !dsid) continue;
    const key = `${String(target.table_id).trim()}|${pid}`;
    if (!byPlacement.has(key)) byPlacement.set(key, new Set());
    byPlacement.get(key).add(dsid);
  }
  const out = new Map();
  for (const [key, ids] of byPlacement) {
    if (ids.size > 1) out.set(key, Array.from(ids));
  }
  return out;
}

function buildActiveUpdateRefreshParams(target, baseParams = {}) {
  const dealSheetId = target?.deal_sheet_id == null ? "" : String(target.deal_sheet_id).trim();
  const placementId = target?.placement_id == null ? "" : String(target.placement_id).trim();

  if (!dealSheetId && !placementId) {
    return { params: null, skipReason: "No deal_sheet_id or placement_id on target" };
  }

  const params = { ...baseParams };
  if (dealSheetId) params.deal_sheet_id = dealSheetId;
  if (placementId) params.placement_id = placementId;
  return { params, skipReason: null };
}

/**
 * Wall-clock budget for the update trigger's placement loop, in ms.
 *
 * Default 1320000 (22 min) against the function's 1800s (30 min) timeout. The ~8 minute margin is
 * not padding for its own sake — after the loop stops, the run still has to write its checkpoint and
 * then run the audit-log scans (inorganic hierarchy, ownership change, ownership date sync) that
 * follow it in runDealSheetUpdateSyncForDomain. Those need room to finish too.
 *
 * Override with UPDATE_LOOP_BUDGET_MS. Raising it above the function timeout would defeat the whole
 * mechanism, so it is clamped to 90% of that.
 *
 * @returns {number}
 */
// Per-domain loop budget defaults. Health's post-loop work (audit-log scans + deal-sheet maintenance
// backfills) is far heavier than Canada's / Locums', and at 22 min it ran past the 1800s timeout
// (504s on 2026-12-02 and 2026-12-04), so Health gets 18 min by default — in code, so a deploy that
// rewrites the Cloud Run env from functions/.env cannot silently drop it.
const UPDATE_LOOP_BUDGET_DEFAULT_MS = 1320000;
const UPDATE_LOOP_BUDGET_DOMAIN_DEFAULT_MS = Object.freeze({ health: 1080000 });

function parsePositiveMs(raw) {
  if (raw == null) return null;
  const n = parseInt(String(raw).trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * @param {string|null} [domain] - sync domain; precedence is UPDATE_LOOP_BUDGET_MS_<DOMAIN> env,
 *   then UPDATE_LOOP_BUDGET_MS env, then the domain's code default, then 22 min.
 */
function resolveUpdateLoopBudgetMs(domain = null) {
  const key = typeof domain === "string" ? domain.trim().toLowerCase() : "";
  const domainEnv = key ? parsePositiveMs(process.env[`UPDATE_LOOP_BUDGET_MS_${key.toUpperCase()}`]) : null;
  const globalEnv = parsePositiveMs(process.env.UPDATE_LOOP_BUDGET_MS);
  const requested =
    domainEnv ?? globalEnv ?? UPDATE_LOOP_BUDGET_DOMAIN_DEFAULT_MS[key] ?? UPDATE_LOOP_BUDGET_DEFAULT_MS;
  // 1800s is the deployed timeoutSeconds (SCHEDULE_TIMEOUT_SEC in index.js).
  const ceiling = Math.floor(1800 * 1000 * 0.9);
  return Math.min(requested, ceiling);
}

/**
 * Share of the loop budget reserved for the PRIORITY tier, as a percentage.
 *
 * Default 70. The remaining 30% is the batch tier's guaranteed slot — guaranteed because priority
 * runs first and, left unbounded, takes everything (health's 970 priority placements are ~4 hours of
 * work at the speeds seen on 2026-09-16, against a 22-minute budget).
 *
 * Clamped to 10..90 so neither tier can ever be starved to nothing by a bad override.
 *
 * @returns {number}
 */
function resolvePriorityBudgetSharePct() {
  const raw = process.env.UPDATE_PRIORITY_BUDGET_SHARE_PCT;
  const n = parseInt(String(raw != null && raw !== "" ? raw : "70").trim(), 10);
  if (!Number.isFinite(n)) return 70;
  return Math.min(90, Math.max(10, n));
}

/**
 * Scheduled update path: load latest row per DEAL_SHEET_ID from active BigQuery tables (placement fallback),
 * refresh via Nexus, append when business columns differ from latest deal-sheet row in BQ.
 */
async function syncExistingActiveDealSheetUpdatesFromBigQuery(params = {}) {
  const startMs = Date.now();
  const effectiveDatasetId =
    typeof params.bq_dataset === "string" && params.bq_dataset.trim() !== ""
      ? params.bq_dataset.trim()
      : config.datasetId;
  const checkpointKey = String(params.checkpoint_key || "active-deal-sheet-update-cursor");
  const resumeFromCheckpoint = params.resume_from_checkpoint === true;
  const clearCheckpointOnComplete = params.clear_checkpoint_on_complete === true;
  const maxPairsPerRun = isPositiveInt(params.max_pairs_per_run)
    ? Math.floor(Number(params.max_pairs_per_run))
    : 500;
  const minStartDateMs =
    params.min_start_date_ms != null && Number.isFinite(Number(params.min_start_date_ms))
      ? Number(params.min_start_date_ms)
      : null;
  const compareIgnoreFields = Array.isArray(params.compare_ignore_fields)
    ? params.compare_ignore_fields
    : ["ID", "LAST_UPDATED", "IS_REJECTED"];
  const generatedUuidField =
    typeof params.generated_uuid_field === "string" && params.generated_uuid_field.trim() !== ""
      ? params.generated_uuid_field.trim()
      : "ID";

  // Domain-scoped run: only read update targets out of this domain's own table, so a canada/locums
  // run never refreshes or re-appends a cynet health row.
  const syncDomain = normalizeSyncDomain(params.sync_domain);
  // Same per-domain Nexus pacing as the insert path.
  const updateTuning = applyDomainTuning(syncDomain);
  logLine(
    `[update sync] Nexus pacing domain=${syncDomain || "all"} fetchAllMax=${updateTuning.fetchAllMax} batchDelayMs=${updateTuning.batchDelayMs} maxRetries=${updateTuning.maxRetries} placementConcurrency=${updateTuning.placementConcurrency}`
  );
  const domainTableId = resolveActiveDealSheetTableIdForDomain(syncDomain);
  const allTargets = await fetchActiveDealSheetUpdateTargets({
    datasetId: effectiveDatasetId,
    ...(domainTableId ? { tableIds: [domainTableId] } : {}),
  });
  const storedDealSheetIdsByPlacement = buildStoredDealSheetIdsByPlacement(allTargets);
  const { priorityTargets, batchTargets: allBatchTargets } =
    splitActiveDealSheetUpdateTargetsByPlacementStatus(allTargets);
  const staleCutoffDays = isPositiveInt(params.terminal_stale_cutoff_days)
    ? Math.floor(Number(params.terminal_stale_cutoff_days))
    : DEFAULT_TERMINAL_STALE_CUTOFF_DAYS;
  const { kept: batchTargets, staleSkipped: batchStaleSkipped } = filterStaleTerminalBatchTargets(
    allBatchTargets,
    { cutoffDays: staleCutoffDays }
  );
  const priorityTotal = priorityTargets.length;
  const batchTotal = batchTargets.length;
  const targetTotal = priorityTotal + batchTotal;

  let batchOffset = 0;
  // Where the PRIORITY tier resumes from.
  //
  // Priority used to restart at 0 on every run, on the assumption that the whole tier fits in one
  // run. At health's real size it does not: 970 priority placements at the ~15s/placement Nexus was
  // serving on 2026-09-16 is ~4 hours of work against a 22-minute budget. So every run re-refreshed
  // the same leading ~88 placements and nothing else ever got a turn — BigQuery showed 894 of 970
  // priority rows untouched for days, and the batch tier sat at offset 0 permanently because the
  // loop never reached it.
  //
  // Rotating priority as well means each run picks up where the last stopped, so every placement
  // comes round on a predictable cycle instead of a lucky few being refreshed forever.
  let priorityOffset = 0;
  const checkpointRef = resumeFromCheckpoint ? getCheckpointRef(checkpointKey) : null;
  if (checkpointRef) {
    try {
      const snap = await checkpointRef.get();
      if (snap.exists) {
        const data = snap.data() || {};
        const savedBatchTotal = Number(data.batchTotal);
        const savedBatchOffset = Number(data.batchOffset);
        if (
          Number.isFinite(savedBatchTotal) &&
          savedBatchTotal === batchTotal &&
          Number.isFinite(savedBatchOffset) &&
          savedBatchOffset >= 0 &&
          savedBatchOffset < batchTotal
        ) {
          batchOffset = Math.trunc(savedBatchOffset);
          logLine(`[update sync] checkpoint resume batchOffset=${batchOffset} batchTotal=${batchTotal}`);
        } else {
          logLine(
            `[update sync] checkpoint ignored (stale batchTotal/offset savedBatchTotal=${data.batchTotal} savedBatchOffset=${data.batchOffset} currentBatchTotal=${batchTotal})`
          );
        }
        // Priority resumes on a LOOSER rule than batch above: only that the offset is in range.
        //
        // Batch demands savedBatchTotal === batchTotal because its membership is filtered by a
        // staleness cutoff, so a changed total means the list was re-cut and an old offset would
        // point somewhere else entirely. Priority's membership changes constantly and benignly — a
        // placement goes BOOKED -> STARTED, a new one is added — and requiring an exact total match
        // would discard the offset on nearly every run, putting us straight back to "always restart
        // at 0". Drifting by a placement or two is harmless here: the cycle still advances, and
        // anything skipped is picked up on the next lap.
        const savedPriorityOffset = Number(data.priorityOffset);
        if (
          Number.isFinite(savedPriorityOffset) &&
          savedPriorityOffset > 0 &&
          savedPriorityOffset < priorityTotal
        ) {
          priorityOffset = Math.trunc(savedPriorityOffset);
          logLine(
            `[update sync] checkpoint resume priorityOffset=${priorityOffset} priorityTotal=${priorityTotal}`
          );
        } else if (data.priorityOffset != null) {
          // Out of range means the tier shrank past the saved point, or a lap just completed.
          logLine(
            `[update sync] priority offset reset to 0 (savedPriorityOffset=${data.priorityOffset} priorityTotal=${priorityTotal})`
          );
        }
      }
    } catch (err) {
      logLine(`[update sync] checkpoint read failed (non-fatal): ${err?.message || err}`);
    }
  }

  // Split the run's time between the two tiers instead of letting priority consume all of it.
  //
  // Priority runs first and, at 970 placements, would use the entire budget by itself — which is
  // exactly why batchOffset was frozen at 0 while 3731 batch rows went 14+ days without a refresh.
  // Giving priority a share (default 70%) guarantees the batch tier gets time on EVERY run, so both
  // cycles advance every hour rather than one starving the other.
  //
  // Priority keeps the larger share because those are the live placements whose fields actually
  // change; the batch tier is terminal statuses that change rarely.
  const prioritySharePct = resolvePriorityBudgetSharePct();

  // Priority is now windowed like batch. maxPairsPerRun stays a batch-only cap (its long-standing
  // meaning); priority is bounded by its own time share, so the window here is deliberately wide and
  // the deadline does the real limiting.
  const prioritySlice = priorityTargets.slice(priorityOffset);
  const batchSlice = batchTargets.slice(batchOffset, batchOffset + maxPairsPerRun);
  const slice = [...prioritySlice, ...batchSlice];
  const priorityCheckedPlanned = prioritySlice.length;
  const batchCheckedPlanned = batchSlice.length;

  logLine(
    `[update sync] === syncExistingActiveDealSheetUpdatesFromBigQuery START === dataset=${effectiveDatasetId} maxPairsPerRun=${maxPairsPerRun} checkpointKey=${checkpointKey} resume=${resumeFromCheckpoint ? "yes" : "no"} priority=${priorityTotal} batch=${batchTotal} staleCutoffDays=${staleCutoffDays} batchStaleSkipped=${batchStaleSkipped} batchOffset=${batchOffset} slice=${slice.length} (priorityAll=${priorityCheckedPlanned} batchThisRun=${batchCheckedPlanned})`
  );

  // Wall-clock budget for the placement loop, well under the function's own timeoutSeconds (1800).
  //
  // Cloud Run kills an over-running instance with SIGKILL: no exception is raised, no catch block
  // runs, no checkpoint is written, and the logs simply stop mid-line. That is exactly what the
  // health update trigger did every hour on 2026-09-15/16 — ~30 minutes of clean work, then silence
  // and a "Function crashed, timed out, or ran out of memory" alert. Worse, because the checkpoint
  // was never written, the next run restarted from the SAME offset and re-did the same placements,
  // so the batch tier never advanced at all.
  //
  // Stopping voluntarily fixes both: the loop leaves itself enough time to persist its checkpoint
  // and log a real summary, so every run makes forward progress no matter how slow Nexus is.
  //
  // This is a TIME bound, not a count bound, and that is the point — max_pairs_per_run has been
  // guessed three times (500, then 300) and each guess broke as soon as Nexus changed speed:
  // placements ran at ~1.7s each on 2026-09-11 and ~15s each on 2026-09-16, a 9x swing. A deadline
  // adapts to both without anyone re-tuning a number.
  const loopBudgetMs = resolveUpdateLoopBudgetMs(syncDomain);

  // NOT fetchAllMax. Each unit here is one whole placement, and refreshPlacementRecordToBigQuery
  // costs ~13 Nexus requests per placement (1 job-submittals + 1 deal-sheet-candidates in
  // resolveRefreshSeed, then an 11-URL enrich wave). Driving this loop at fetchAllMax=10 therefore
  // put ~130 requests in flight, not 10, and the seed's two requests are issued before the enrich
  // wave so fetchAllMax's chunking never bounded them at all — that is the burst the edge answered
  // with HTML 403s. See config.updatePlacementConcurrency for the full accounting.
  const concurrency = Math.max(1, Math.min(Number(config.updatePlacementConcurrency) || 3, 20));
  logLine(
    `[update sync] placement concurrency=${concurrency} (~${concurrency * 13} Nexus requests in flight per batch)`
  );

  let checked = 0;
  let appended = 0;
  let no_change = 0;
  let not_found = 0;
  let no_baseline = 0;
  let skipped_date = 0;
  let skipped_not_selected = 0;
  let errors = 0;

  // Read-ahead cache for the two per-placement BigQuery lookups (stored CONTRACT_ID + baseline row).
  // One query per chunk of placements instead of two per placement; see updateLoopPrefetch.js for
  // the safety rules. null when UPDATE_PREFETCH_TTL_MS=0 — the loop then runs exactly as before.
  const prefetcher = createUpdateLoopPrefetcher({
    datasetId: effectiveDatasetId,
    contractDatasetId: config.datasetId,
    fetchLatestRowsFn: fetchLatestRowsByDealSheetIds,
    fetchContractIdsFn: fetchContractIdsByDealSheetIds,
    isPlacementKeyedTable: isPlacementKeyedDealSheetTable,
    log: logLine,
  });
  const prefetchChunk = Math.max(resolveUpdatePrefetchChunk(), concurrency);
  logLine(
    prefetcher
      ? `[update sync] read-ahead cache ON ttl=${formatDuration(prefetcher.ttlMs)} chunk=${prefetchChunk}`
      : "[update sync] read-ahead cache OFF (UPDATE_PREFETCH_TTL_MS=0)"
  );

  async function processTarget(target) {
    try {
      const baseParams = {
        bq_dataset: effectiveDatasetId,
        bq_table: target.table_id,
        apply_update: true,
        baseline_scope: "deal_sheet_id",
        update_only_existing: true,
        generated_uuid_field: generatedUuidField,
        compare_ignore_fields: compareIgnoreFields,
        // The loop only reads `action`; skip the read-only response derivation (several BigQuery
        // lookups per placement) that exists purely for the HTTP endpoint's `data`.
        skip_response_finalize: true,
        ...(prefetcher ? { update_loop_prefetcher: prefetcher } : {}),
        // The inorganic-hierarchy scan is table-WIDE and identical for every placement — running it
        // per-target here would re-scan ~1300 rows hundreds of times and the trigger would never
        // finish. The trigger runs that scan exactly once at the end (see dealSheetSyncUpdateTrigger),
        // so per-placement refreshes must skip it. (The manual refresh HTTP endpoint leaves it on.)
        refresh_run_inorganic_scan: false,
        ...(minStartDateMs != null ? { min_start_date_ms: minStartDateMs } : {}),
      };
      const { params, skipReason } = buildActiveUpdateRefreshParams(target, baseParams);
      if (!params) {
        return { action: "NOT_FOUND", reason: skipReason, inserted: 0 };
      }
      const storedDealSheetIds = params.placement_id
        ? storedDealSheetIdsByPlacement.get(`${target.table_id}|${params.placement_id}`)
        : null;
      if (storedDealSheetIds && storedDealSheetIds.length > 1) {
        params.stored_deal_sheet_ids = storedDealSheetIds;
      }
      if (params.deal_sheet_id && !params.placement_id) {
        logLine(
          `[update sync] target missing placement_id deal_sheet_id=${params.deal_sheet_id} (Nexus seed may fail)`
        );
      }
      return await refreshPlacementRecordToBigQuery(params);
    } catch (err) {
      return {
        action: "ERROR",
        reason: err?.message || String(err),
        inserted: 0,
      };
    }
  }

  // Silence the per-placement insert-pipeline DETAIL logs (contractId resolver, hierarchy/CSM/
  // DELIVERY_POC/previous-recruiter sub-steps, etc.) during this loop — with hundreds of placements
  // each processed one-row-at-a-time they'd be thousands of near-identical lines. Only the high-level
  // [update sync] progress + the trigger-level summaries (in index.js) stay visible. Reset in finally
  // so the end-of-run scans and any later work log normally.
  setPipelineDetailQuiet(true);
  // Placements actually processed this run. NOT the same as slice.length once the loop can stop
  // early — the checkpoint below is derived from this, so a partial run resumes at the right offset
  // instead of skipping whatever it never got to.
  let processedFromSlice = 0;
  let budgetExhausted = false;
  // Set when priority hit its time share and the loop jumped to the batch tier. Both are needed to
  // work out how far each tier's cursor advanced, since processedFromSlice alone can no longer tell
  // priority work from batch work once a gap has been skipped.
  let priorityStoppedEarly = false;
  let priorityProcessed = 0;
  let skippedPriorityCount = 0;

  // Absolute deadline for the priority tier, as a share of the whole loop budget.
  const priorityBudgetMs = Math.floor((loopBudgetMs * prioritySharePct) / 100);
  logLine(
    `[update sync] budget ${formatDuration(loopBudgetMs)} split priority=${prioritySharePct}% (${formatDuration(priorityBudgetMs)}) batch=${100 - prioritySharePct}% — priority ${priorityOffset}..${priorityOffset + priorityCheckedPlanned} of ${priorityTotal}, batch ${batchOffset}..${batchOffset + batchCheckedPlanned} of ${batchTotal}`
  );
  try {
    for (let i = 0; i < slice.length; i += concurrency) {
      // Stop before starting a batch we may not be able to finish. Checked per batch rather than per
      // placement because a batch is the atomic unit here: its results are counted together, and
      // abandoning one mid-flight would lose the placements already in flight.
      const elapsedMs = Date.now() - startMs;
      if (elapsedMs >= loopBudgetMs) {
        budgetExhausted = true;
        logLine(
          `[update sync] BUDGET REACHED after ${formatDuration(elapsedMs)} (budget ${formatDuration(loopBudgetMs)}): stopping at ${processedFromSlice}/${slice.length} of this run's slice. Checkpoint below resumes the remainder next run — this is a clean stop, not a failure.`
        );
        break;
      }

      // Hand the rest of the run to the batch tier once priority has used its share.
      //
      // `slice` is [...prioritySlice, ...batchSlice], so every index below priorityCheckedPlanned is
      // priority work. Skipping straight to the batch section is what guarantees the batch tier runs
      // at all: before this, priority alone outlasted the whole budget and batchOffset never left 0
      // while thousands of batch rows went unrefreshed for weeks.
      if (i < priorityCheckedPlanned && elapsedMs >= priorityBudgetMs && batchCheckedPlanned > 0) {
        logLine(
          `[update sync] priority share used (${formatDuration(elapsedMs)} of ${formatDuration(priorityBudgetMs)}): processed ${processedFromSlice}/${priorityCheckedPlanned} priority, switching to batch tier`
        );
        priorityStoppedEarly = true;
        // Jump to the first batch index. The loop's `i += concurrency` runs after this iteration, so
        // set i to (boundary - concurrency) and let the increment land exactly on the boundary.
        //
        // Do NOT round the boundary down to a concurrency multiple: when priorityCheckedPlanned is
        // not a multiple (97 with concurrency 3 rounds to 96, and the increment then lands on 99)
        // the first two batch placements are silently skipped and never refreshed.
        i = priorityCheckedPlanned - concurrency;
        priorityProcessed = processedFromSlice;
        skippedPriorityCount = priorityCheckedPlanned - processedFromSlice;
        continue;
      }

      // Gap between placement batches, mirroring nexusFetchAllJsonBatched's inter-chunk delay on the
      // insert path. Without it the batches run back-to-back and the edge sees one continuous burst
      // even at a low concurrency.
      if (i > 0 && config.batchDelayMs > 0) await sleep(config.batchDelayMs);
      const batch = slice.slice(i, i + concurrency);
      if (prefetcher) {
        try {
          await prefetcher.ensure(batch, slice.slice(i, i + prefetchChunk));
        } catch (prefetchErr) {
          // Never fatal: the refreshes below just read live, as they always did.
          logLine(`[update sync] read-ahead failed (non-fatal, reading live): ${String(prefetchErr?.message || prefetchErr).slice(0, 200)}`);
        }
      }
      const results = await Promise.all(batch.map(processTarget));
      processedFromSlice += batch.length;
      for (const r of results) {
        checked++;
        if (r.action === "INSERTED") appended++;
        else if (r.action === "NO_CHANGE" || r.action === "PREVIEW_CHANGE") no_change++;
        else if (r.action === "NOT_FOUND") not_found++;
        else if (r.action === "NO_BASELINE") no_baseline++;
        else if (r.action === "SKIPPED_DATE") skipped_date++;
        else if (r.action === "SKIPPED_NOT_SELECTED_DEAL_SHEET") skipped_not_selected++;
        else if (r.action === "ERROR") errors++;
        else no_change++;
      }
      if (checked > 0 && checked % 100 === 0) {
        logLine(
          `[update sync] progress checked=${checked}/${slice.length} appended=${appended} no_change=${no_change} not_found=${not_found} no_baseline=${no_baseline} skipped_date=${skipped_date} skipped_not_selected_deal_sheet=${skipped_not_selected} errors=${errors} elapsed=${formatDuration(Date.now() - startMs)}/${formatDuration(loopBudgetMs)}`
        );
      }
    }
  } finally {
    setPipelineDetailQuiet(false);
    if (prefetcher) {
      const s = prefetcher.stats;
      logLine(
        `[update sync] read-ahead stats prefetchQueries=${s.prefetchQueries} prefetchFailures=${s.prefetchFailures} baselineHits=${s.baselineHits} baselineMisses=${s.baselineMisses} contractHits=${s.contractHits} contractMisses=${s.contractMisses} verifyRuns=${s.verifyRuns} verifyStale=${s.verifyStale}`
      );
    }
  }

  // How far into the BATCH tier this run actually got.
  //
  // The slice is [...priorityTargets, ...batchSlice], and priority always runs first, so anything
  // processed beyond priorityCheckedPlanned came out of the batch tier. On a full run this equals
  // batchSlice.length and the offset advances exactly as before; on a budget-stopped run it is
  // smaller, and the checkpoint records where the batch tier really stopped rather than claiming the
  // whole slice was done. Getting this wrong would silently skip placements — they would sit
  // un-refreshed until the batch pass wrapped all the way around again.
  // Split processedFromSlice back into the two tiers.
  //
  // Once priority can stop early, processedFromSlice is the SUM of two disjoint runs of work with a
  // skipped gap between them, so it no longer maps to a position in `slice`. priorityProcessed is
  // captured at the moment of the switch, and everything after that point is batch work.
  const priorityProcessedThisRun = priorityStoppedEarly
    ? priorityProcessed
    : Math.min(processedFromSlice, priorityCheckedPlanned);
  const batchProcessedThisRun = Math.max(0, processedFromSlice - priorityProcessedThisRun);

  // Advance the priority cursor, wrapping to 0 when the tier is exhausted.
  //
  // Wrapping is what makes this a rotation rather than a one-way scan: reaching the end means every
  // priority placement has had a turn, and the next lap starts over. Without the wrap the offset
  // would pin at the end and priority would stop being refreshed entirely.
  const priorityOffsetEndRaw = priorityOffset + priorityProcessedThisRun;
  const priorityLapComplete = priorityOffsetEndRaw >= priorityTotal;
  const priorityOffsetEnd = priorityLapComplete ? 0 : priorityOffsetEndRaw;

  const batchOffsetEnd = batchOffset + batchProcessedThisRun;
  const hasMore = batchOffsetEnd < batchTotal;
  const priorityChecked = Math.min(checked, priorityProcessedThisRun);
  const batchCheckedThisRun = Math.max(0, checked - priorityChecked);

  if (checkpointRef) {
    try {
      // Deleting the checkpoint declares "the batch pass finished" and sends the next run back to
      // offset 0. A run that stopped on its time budget has NOT finished — it may not even have
      // reached the batch tier (a large enough priority tier can consume the whole budget on its
      // own, leaving batchProcessedThisRun at 0 and hasMore false when batchTotal is 0). Deleting
      // then would throw away a perfectly good offset and restart the pass from the beginning, which
      // is the same "never makes progress" loop the SIGKILL was causing. Keep the checkpoint
      // whenever the stop was involuntary.
      if (!hasMore && clearCheckpointOnComplete && !budgetExhausted) {
        // A finished batch pass resets the BATCH cursor to 0 — but deleting the document would take
        // the PRIORITY cursor with it, and the two tiers run on independent cycles: batch wrapping
        // says nothing about how far priority has rotated. Overwrite the batch fields instead of
        // deleting, so the priority rotation survives.
        await checkpointRef.set(
          {
            key: checkpointKey,
            batchOffset: 0,
            batchTotal,
            priorityOffset: priorityOffsetEnd,
            priorityTotal,
            updatedAt: new Date().toISOString(),
          },
          { merge: true }
        );
        logLine(
          `[update sync] batch pass complete key=${checkpointKey} batchOffset reset to 0, priorityOffset=${priorityOffsetEnd}/${priorityTotal} preserved`
        );
      } else if (!hasMore && budgetExhausted) {
        // The batch pass is done but the run was cut short, so the batch offset must not be cleared.
        // The priority cursor still has to be persisted — it is the only record of where the
        // priority rotation reached, and losing it restarts that tier at 0 next run.
        await checkpointRef.set(
          {
            key: checkpointKey,
            priorityOffset: priorityOffsetEnd,
            priorityTotal,
            updatedAt: new Date().toISOString(),
          },
          { merge: true }
        );
        logLine(
          `[update sync] checkpoint kept key=${checkpointKey} batchOffset=${batchOffsetEnd} priorityOffset=${priorityOffsetEnd} (budget-stopped run; pass is not complete)`
        );
      } else if (hasMore) {
        await checkpointRef.set(
          {
            key: checkpointKey,
            batchOffset: batchOffsetEnd,
            batchTotal,
            priorityOffset: priorityOffsetEnd,
            priorityTotal,
            updatedAt: new Date().toISOString(),
          },
          { merge: true }
        );
        logLine(
          `[update sync] checkpoint saved key=${checkpointKey} batchOffset=${batchOffsetEnd} batchTotal=${batchTotal} priorityOffset=${priorityOffsetEnd}/${priorityTotal}${priorityLapComplete ? " (priority lap complete, wrapped to 0)" : ""}`
        );
      }
    } catch (err) {
      logLine(`[update sync] checkpoint write failed (non-fatal): ${err?.message || err}`);
    }
  }

  const elapsed = formatDuration(Date.now() - startMs);
  logLine(
    `[update sync] === DONE === checked=${checked} appended=${appended} no_change=${no_change} not_found=${not_found} no_baseline=${no_baseline} skipped_date=${skipped_date} skipped_not_selected_deal_sheet=${skipped_not_selected} errors=${errors} priorityTotal=${priorityTotal} priorityChecked=${priorityChecked} batchTotal=${batchTotal} batchStaleSkipped=${batchStaleSkipped} batchCheckedThisRun=${batchCheckedThisRun} batchOffset=${batchOffset} batchOffsetEnd=${batchOffsetEnd} targetTotal=${targetTotal} hasMore=${hasMore ? "yes" : "no"} budgetExhausted=${budgetExhausted ? "yes" : "no"} priorityOffset=${priorityOffset}->${priorityOffsetEnd}/${priorityTotal} priorityStoppedEarly=${priorityStoppedEarly ? "yes" : "no"} prioritySkipped=${skippedPriorityCount} elapsed=${elapsed}`
  );

  return {
    checked,
    appended,
    no_change,
    not_found,
    no_baseline,
    skipped_date,
    skipped_not_selected_deal_sheet: skipped_not_selected,
    errors,
    // True when the loop stopped on its wall-clock budget rather than finishing the slice. The
    // trigger logs it so a short run is visibly a deliberate stop, not a silent truncation.
    budgetExhausted,
    // Priority rotation state, so a run's forward progress is visible without reading Firestore.
    priorityOffset,
    priorityOffsetEnd,
    priorityLapComplete,
    priorityStoppedEarly,
    priorityProcessedThisRun,
    batchProcessedThisRun,
    syncDomain: syncDomain,
    priorityTotal,
    priorityChecked,
    batchTotal,
    batchStaleSkipped,
    batchCheckedThisRun,
    batchOffset,
    batchOffsetEnd,
    targetTotal,
    pairTotal: targetTotal,
    targetOffset: batchOffset,
    pairOffset: batchOffset,
    targetOffsetEnd: batchOffsetEnd,
    pairOffsetEnd: batchOffsetEnd,
    // What this run actually got through — slice.length is only the PLAN, and a budget-stopped run
    // processes less than it planned.
    targetsProcessedThisRun: processedFromSlice,
    pairsProcessedThisRun: processedFromSlice,
    hasMore,
    elapsed,
  };
}

module.exports = {
  resolveUpdateLoopBudgetMs,
  runClusterRegionFillIfDue,
  resolvePriorityBudgetSharePct,
  ENRICH_LOG_WRITES_DISABLED_DOMAINS,
  domainWritesEnrichLogs,
  resolveCandidateFetchConcurrency,
  syncEnrichedDealSheetCandidatesToBigQuery,
  isOfferRejectedSubmittalRow,
  syncExistingActiveDealSheetUpdatesFromBigQuery,
  syncRateChangeLogsFromBigQuery,
  syncInorganicHierarchyLogsFromBigQuery,
  syncLiveRecruiterHierarchyForDomain,
  LIVE_RECRUITER_HIERARCHY_DOMAINS,
  syncOwnershipChangeLogsFromBigQuery,
  syncOwnershipChangeLogEffectiveDatesFromExtensions,
  syncOwnershipChangeLogDatesForDomain,
  refreshPlacementRecordToBigQuery,
  backfillPlacementRecordFromNexus,
  bulkBackfillPlacementRecordsFromNexus,
  resolveBulkBackfillMaxPlacementIds,
  normalizeBulkPlacementIds,
  buildRefreshAdditionalCostLogsSummary,
  buildActiveUpdateRefreshParams,
  buildStoredDealSheetIdsByPlacement,
  splitActiveDealSheetUpdateTargetsByPlacementStatus,
  filterStaleTerminalBatchTargets,
  buildRateChangeLogRow,
  applyLogStartDatesFromFinalRows,
  extractRateSnapshotFields,
  buildContractSegmentRateChangeLogRow,
  parseBooleanLike,
  computeChangedFields,
  resolvePreferredCandidateRow,
  formatDuration,
  parseJobSubmittalsPageQueryFromUrl,
  resolveNextNexusSubmittalsPageForCheckpoint,
  hasAdditionalCostLogChange,
  hasTerminationReasonLogChange,
  additionalCostLogValueEquals,
  additionalCostLogStringEquals,
  ADDITIONAL_COST_LOG_VALUE_TOLERANCE,
  dedupeLogRowsByCompositeKey,
};
