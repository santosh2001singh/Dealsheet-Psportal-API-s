/**
 * Firebase Functions for Deal Sheet BigQuery Sync (Gen2 — longer timeouts)
 *
 * 1. dealSheetSync — HTTP (v2 onRequest, up to 3600s)
 * 2. rateChangeLogSync — HTTP rate-change log (BigQuery CONTRACT_ID scan)
 * 3. dealSheetSyncTrigger{Health,Canada,Locums} — scheduled insert (new deal sheets only), one per
 *    sync domain so cynet health stays live and untouched while canada / locums are worked on.
 *    Each reads and writes only its own deal sheet table and keeps its own checkpoint.
 * 4. dealSheetSyncUpdateTrigger{Health,Canada,Locums} — scheduled update (existing BQ composites),
 *    same per-domain split; also runs the recruiter-reassignment / CSM-divergence audit log scan
 *    (inorganic_hierarchy_logs) as its last step, on the same invocation
 * 5. dealSheetSyncOfferRejected — HTTP ended / offer-rejected stream (manual)
 * 6. rateChangeLogSyncTrigger — scheduled rate-change logs (BigQuery CONTRACT_ID scan)
 * 7. bulkBackfillByPlacementId — HTTP bulk Nexus backfill (no BQ baseline checks)
 * 8. inorganicHierarchyLogSync — HTTP manual/debug trigger for the audit log scan (see 4.)
 * 9. aitaWebhookSyncTriggerHealth — scheduled AITA candidate webhook (Health STARTED / ENDED /
 *    ENDED<30); aitaWebhookSyncHealth is its HTTP twin (dry_run=true to preview)
 * 10. nexusClientLogsSyncTrigger — scheduled Nexus client details history (nexus_client_logs),
 *     weekdays 10:00 ET + resume slots; nexusClientLogsSync is its HTTP twin
 */

const { onRequest } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const admin = require("firebase-admin");
const {
  syncEnrichedDealSheetCandidatesToBigQuery,
  syncExistingActiveDealSheetUpdatesFromBigQuery,
  syncRateChangeLogsFromBigQuery,
  syncInorganicHierarchyLogsFromBigQuery,
  syncLiveRecruiterHierarchyForDomain,
  syncOwnershipChangeLogsFromBigQuery,
  syncOwnershipChangeLogEffectiveDatesFromExtensions,
  syncOwnershipChangeLogDatesForDomain,
  refreshPlacementRecordToBigQuery,
  bulkBackfillPlacementRecordsFromNexus,
  resolveBulkBackfillMaxPlacementIds,
} = require("./syncService");
const { syncPeopleStrongEmployeeDetailsToBigQuery } = require("./peoplestrongEmployeeDetailsService");
const { runNexusClientLogsSync } = require("./nexusClientLogsService");
const { logLine, logError, withTimingAsync } = require("./logger");
const { withRunLock } = require("./syncRunLock");
const { startDateOnOrAfterUtcMin, effectiveMinFilterDate } = require("./columnMappings");
const { transformOfferRejectedEndedRowsForBigQuery } = require("./offerRejectedRowTransform");
const { assignNewContractIdForPlacement } = require("./contractIdOverride");
const { runAitaWebhookSyncHealth } = require("./aitaWebhook");
const { runSystemsDealSheetSync } = require("./systemsDealSheetSync");
const { loadEntityRules } = require("./systemsEntityRules");
const { reconcileSystemsEntities } = require("./systemsEntityReconcile");

/** Firestore marker (dealSheetSyncCheckpoints/<key>): the entity-rules version last applied. */
const SYSTEMS_ENTITY_MARKER_KEY = "systems-entity-rules";

/**
 * Re-check ENTITY on every stored Systems row against the current rules (systemsEntityReconcile.js),
 * under its own lock so the sync trigger and the watcher never run the UPDATEs at the same time.
 * Records the rules version applied, so the watcher does nothing until a rule changes again.
 */
async function runSystemsEntityReconcile(label) {
  const { getCheckpointRef } = require("./firestoreWorkspace");
  const { ran, result } = await withRunLock("systems-entity-reconcile", { label }, async () => {
    const rules = await loadEntityRules();
    const summary = await reconcileSystemsEntities({ rules });
    await getCheckpointRef(SYSTEMS_ENTITY_MARKER_KEY).set(
      { appliedRulesUpdatedAt: rules.updatedAt ?? null, appliedAt: new Date().toISOString(), lastSummary: summary },
      { merge: true }
    );
    logLine(`[${label}] entity reconcile ${JSON.stringify(summary)}`);
    return summary;
  });
  if (!ran) logLine(`[${label}] entity reconcile SKIPPED: another reconcile is running.`);
  return ran ? result : { skipped: true };
}
const {
  DNA_BACKUP_CREATED_DATE_FROM,
  DNA_BACKUP_SUBMITTAL_CODES,
  DNA_BACKUP_FIRST_INSERT_PLACEMENT_STATUSES,
  buildDidNotAcceptBackupSyncParams,
} = require("./didNotAcceptBackup");
const config = require("./config");

admin.initializeApp();

const REGION = "us-central1";
const ENDED_BACKFILL_SUBMITTAL_CODES = "EARLY_TERM,COMPLETED,CANCELLED,CANCELED";
/** Firestore pagination cursor for HTTP ended (domain-routed) offer-rejected sync */
const OFFER_REJECTED_SYNC_CHECKPOINT_KEY = "offer-rejected-ended-records";
/** Firestore pair-index cursor for scheduled active update sync (distinct from Nexus page checkpoints) */
const ACTIVE_UPDATE_SYNC_CHECKPOINT_KEY = "active-deal-sheet-update-cursor";
/** Firestore submittal-page cursor for scheduled active INSERT trigger. On a socket-hangup / thrown
 *  error mid-run the failed page is saved here and the next run resumes from it; once every page is
 *  processed the doc is deleted (clear_checkpoint_on_complete) so the next run rescans from page 1. */
const ACTIVE_INSERT_SYNC_CHECKPOINT_KEY = "active-deal-sheet-insert-page-cursor";
/** First-insert placement allowlist for new DEAL_SHEET_ID+PLACEMENT_ID baselines on active `dealSheetSyncTrigger`
 *  (STARTED/BOOKED, plus DID NOT ACCEPT for offer-rejected and DID NOT START for cancelled VERBAL
 *  candidates admitted below). */
const ACTIVE_BOOTSTRAP_FIRST_INSERT_PLACEMENT_STATUSES = "STARTED,BOOKED,ENDED,ENDED<30,DID NOT ACCEPT,DID NOT START,OFFERED";
/** First-insert allowlist for `dealSheetSyncOfferRejected` ended tables (wider than active scheduled) */
const ACTIVE_EXPANDED_FIRST_INSERT_PLACEMENT_STATUSES =
  "STARTED,BOOKED,ENDED,ENDED<30,DID NOT START,DID NOT ACCEPT";
/** Active HTTP/trigger + scheduled update: only insert rows with START_DATE on or after this day (UTC). */
const DEAL_SHEET_MIN_START_DATE_MS = Date.UTC(2026, 0, 1);
/** Same lower bound as YYYY-MM-DD, pushed to the Nexus job-submittals list as start_date_from so the
 *  scan fetches only relevant submittals. Derived from the ms constant so the two never drift. */
const DEAL_SHEET_MIN_START_DATE_ISO = new Date(DEAL_SHEET_MIN_START_DATE_MS).toISOString().slice(0, 10);

/** Nexus submittal filter for scheduled insert trigger (new deal sheets only).
 *  OFFER_REJECTED (-> DID NOT ACCEPT) and CANCELLED/CANCELED (-> DID NOT START) included so those
 *  candidates (deal sheet often only VERBAL) are picked up into the ACTIVE tables too — their VERBAL
 *  deal sheet is admitted via deal_sheet_status_codes=FINAL,VERBAL and the placement status is mapped
 *  by mapSubmittalCodeToPlacementStatus.
 *  COMPLETED (-> ENDED) and EARLY_TERM (-> ENDED / ENDED<30) included so ended placements are fetched
 *  into the ACTIVE tables as well (admitted by the ENDED/ENDED<30 entries in
 *  ACTIVE_BOOTSTRAP_FIRST_INSERT_PLACEMENT_STATUSES); they stay in the active tables (no move-to-ended
 *  routing runs on this path). */
const ACTIVE_BOOTSTRAP_SUBMITTAL_CODES = "PERM_STARTS,ACTIVE,BOOKED,OFFER_REJECTED,CANCELLED,CANCELED,OFFERED,COMPLETED,EARLY_TERM";

function filterEnrichedRowsByDealSheetMinStartDate(rows) {
  return rows.filter((row) =>
    startDateOnOrAfterUtcMin(effectiveMinFilterDate(row), DEAL_SHEET_MIN_START_DATE_MS)
  );
}

/**
 * Sync domains exempt from the START_DATE >= 2026-01-01 lower bound.
 *
 * Cynet Health Canada and Cynet Locums are each loaded from scratch and need their FULL Nexus
 * history — every deal and placement, however old — so all three layers of the date filter are
 * switched off for them:
 *   1. submittal_start_date_from  (the Nexus list's server-side lower bound)
 *   2. transform_rows_fn          (the post-enrich row filter)
 *   3. min_start_date_ms          (the final gate inside the insert pipeline)
 *
 * Locums joined in Sep 2026: its run-rate history starts in 2023, so the 2026-01-01 bound was
 * hiding most of the domain's deals.
 *
 * cynet health keeps the 2026-01-01 bound exactly as before — the constants above are untouched,
 * only the domains in this set read them as absent.
 */
const SYNC_DOMAINS_WITHOUT_MIN_START_DATE = new Set(["canada", "locums"]);

/** True when `domain` should apply the START_DATE lower bound. */
function domainUsesDealSheetMinStartDate(domain) {
  const key = domain == null ? "" : String(domain).trim().toLowerCase();
  return !SYNC_DOMAINS_WITHOUT_MIN_START_DATE.has(key);
}

/**
 * Sync domains whose triggers skip the shared audit-log scans (ownership_change_logs,
 * inorganic_hierarchy_logs and the ownership effective-date reconciliation).
 *
 * Canada and Locums are still being validated: their deal sheet rows are deleted and re-synced
 * repeatedly, and every scan run writes log rows keyed on those placements that then have to be
 * cleaned up too. Remove a domain here once its data is trusted and the logs should accumulate.
 *
 * This only gates the table-WIDE scans run from the scheduled triggers. Per-row log writes that
 * happen inside the enrich pipeline (ch_additional_cost_logs, ch_termination_reason_logs) are
 * separate — see ENRICH_LOG_WRITES_DISABLED_DOMAINS in syncService.js.
 */
const SYNC_DOMAINS_WITHOUT_AUDIT_LOG_SCANS = new Set(["canada", "locums"]);

/** True when `domain`'s trigger should run the shared audit-log scans. */
function domainRunsAuditLogScans(domain) {
  const key = domain == null ? "" : String(domain).trim().toLowerCase();
  return !SYNC_DOMAINS_WITHOUT_AUDIT_LOG_SCANS.has(key);
}

/**
 * Domains in SYNC_DOMAINS_WITHOUT_AUDIT_LOG_SCANS that still run the ownership_change_logs scan and
 * its date sync — nothing else (no inorganic scan, no deal-sheet maintenance backfills).
 *
 * Canada (Sep 2026): no inorganic hierarchy, so ownership_change_logs is its only record of who held
 * each seat and from when. See OWNERSHIP_LOG_WRITES_ENABLED_FOR_CANADA (bigQueryClient) for the
 * matching insert-time switch.
 */
const SYNC_DOMAINS_WITH_OWNERSHIP_LOG_SCANS_ONLY = new Set(["canada"]);

/** True when `domain` skips the shared audit scans but still runs the ownership-log ones. */
function domainRunsOwnershipLogScansOnly(domain) {
  const key = domain == null ? "" : String(domain).trim().toLowerCase();
  return SYNC_DOMAINS_WITH_OWNERSHIP_LOG_SCANS_ONLY.has(key);
}

/**
 * ownership_change_logs scan, then its date sync, for one domain. Both non-fatal: the deal sheet
 * work of the run has already succeeded. The date sync runs second so rows inserted by the scan are
 * re-dated in the same run.
 */
async function runOwnershipLogScansForDomain(label, domain, bqDataset) {
  let ownershipChangeLog = null;
  try {
    ownershipChangeLog = await syncOwnershipChangeLogsFromBigQuery({
      sync_domain: domain,
      bq_dataset: bqDataset,
      bq_table: "ownership_change_logs",
    });
    logLine(
      `[${label}] ownership change log result domain=${domain} inserted=${ownershipChangeLog.inserted} changedPairs=${ownershipChangeLog.total} contractChainPairs=${ownershipChangeLog.contractChainPairs} builtRows=${ownershipChangeLog.builtRows} errorBatches=${ownershipChangeLog.errorBatches} elapsed=${ownershipChangeLog.elapsed || "n/a"}`
    );
  } catch (ownershipErr) {
    logError(`[${label}] ownership change log scan FAILED (non-fatal)`, ownershipErr);
  }
  let ownershipDates = null;
  try {
    ownershipDates = await syncOwnershipChangeLogDatesForDomain({
      sync_domain: domain,
      deal_sheet_bq_dataset: bqDataset,
      bq_table: "ownership_change_logs",
    });
  } catch (dateErr) {
    logError(`[${label}] ownership date sync FAILED (non-fatal)`, dateErr);
  }
  return { ownershipChangeLog, ownershipDates };
}

/** Max placement composites refreshed per `dealSheetSyncUpdateTrigger` invocation (env override). */
function resolveDealSheetUpdateTriggerMaxPairs() {
  const raw = process.env.DEAL_SHEET_UPDATE_TRIGGER_MAX_PAIRS;
  const n = parseInt(String(raw != null && raw !== "" ? raw : "500").trim(), 10);
  if (!Number.isFinite(n) || n < 1) return 500;
  return n;
}

/**
 * Optional per-run submittal-page cap for `dealSheetSyncTrigger` (env override). 0 = no cap (default).
 * Set DEAL_SHEET_INSERT_TRIGGER_MAX_PAGES > 0 so each run voluntarily stops after N pages, writes the
 * page checkpoint, and the next scheduled run resumes — protects against the 1800s hard timeout (which
 * kills the process before the error-pause checkpoint can be written) when the full scan is large.
 */
function resolveDealSheetInsertTriggerMaxPages() {
  const raw = process.env.DEAL_SHEET_INSERT_TRIGGER_MAX_PAGES;
  const n = parseInt(String(raw != null && raw !== "" ? raw : "0").trim(), 10);
  if (!Number.isFinite(n) || n < 1) return 0;
  return n;
}
/**
 * Per-domain row cap for the scheduled INSERT trigger, from an env var.
 *
 * A test switch: canada syncs its whole Nexus history with no start-date filter, so a full run takes
 * a long time and a mistake is only visible at the end. Setting
 * DEAL_SHEET_INSERT_TRIGGER_MAX_ROWS_CANADA=100 makes the run stop after 100 rows, so the output can
 * be checked in minutes instead of waiting for the whole load.
 *
 * The cap is read per domain, so health and locums are unaffected unless their own var is set.
 * Unset (or 0) means no cap — the normal production behaviour.
 *
 *   DEAL_SHEET_INSERT_TRIGGER_MAX_ROWS_CANADA=100   -> canada stops at 100 rows
 *   DEAL_SHEET_INSERT_TRIGGER_MAX_ROWS=100          -> applies to every domain
 *
 * Remove the var (and redeploy) to go back to a full run.
 *
 * @param {string} domain - "health" | "canada" | "locums"
 * @returns {number} row cap, or 0 for no cap
 */
function resolveInsertTriggerMaxRows(domain) {
  const key = domain == null ? "" : String(domain).trim().toUpperCase();
  const raw =
    (key && process.env[`DEAL_SHEET_INSERT_TRIGGER_MAX_ROWS_${key}`]) ||
    process.env.DEAL_SHEET_INSERT_TRIGGER_MAX_ROWS;
  const n = parseInt(String(raw != null && raw !== "" ? raw : "0").trim(), 10);
  if (!Number.isFinite(n) || n < 1) return 0;
  return n;
}

/** Gen2 HTTP: max 3600s; avoids 540s Gen1 cap on full sync */
const HTTP_TIMEOUT_SEC = 3600;
const HTTP_MEMORY = "2GiB";
/** Gen2 scheduled (Pub/Sub) functions are capped at 1800s by Cloud Run. */
const SCHEDULE_TIMEOUT_SEC = 1800;
const SCHEDULE_MEMORY = "1GiB";

/**
 * HTTP: manual / API sync
 *
 * Query: only_new, max_candidates, test_limit, max_pages,
 *        resume, reset_checkpoint, checkpoint_key (chunked backfill controls),
 *        submittal_codes, bq_table, bq_dataset (per-run Nexus filter + BigQuery target),
 *        checkpoint_use_submittal_page=true (Firestore saves next submittal list page),
 *        use_ended_domain_routing=true (three ended tables by recruiter email; requires no bq_table)
 *
 * Inserts are limited to rows with START_DATE >= 2026-01-01 (see DEAL_SHEET_MIN_START_DATE_MS).
 */
exports.dealSheetSync = onRequest(
  {
    region: REGION,
    timeoutSeconds: HTTP_TIMEOUT_SEC,
    memory: HTTP_MEMORY,
  },
  async (req, res) => {
    const wallStartMs = Date.now();
    try {
      const result = await withTimingAsync("dealSheetSync", async () => {
        const q = req.query || {};
        const submittalCodesRaw =
          typeof q.submittal_codes === "string"
            ? q.submittal_codes.trim()
            : typeof q.organization_submittal_status_code === "string"
              ? q.organization_submittal_status_code.trim()
              : "";
        const bqTableRaw = typeof q.bq_table === "string" ? q.bq_table.trim() : "";
        const bqDatasetRaw = typeof q.bq_dataset === "string" ? q.bq_dataset.trim() : "";
        const onlyNew = q.only_new !== "false";
        const dedupeByPlacementId = q.dedupe_by_placement_id !== "false";
        logLine(
          `[dealSheetSync] HTTP Gen2 region=${REGION} timeoutSeconds=${HTTP_TIMEOUT_SEC} method=${req.method} only_new=${onlyNew ? "true" : "false"} dedupe_by_placement_id=${dedupeByPlacementId ? "true" : "false"} max_candidates=${q.max_candidates || "none"} test_limit=${q.test_limit || "none"} max_pages=${q.max_pages || "none"} resume=${q.resume || "false"} reset_checkpoint=${q.reset_checkpoint || "false"} checkpoint_key=${q.checkpoint_key || "default"} submittal_codes=${submittalCodesRaw || "default"} bq_table=${bqTableRaw || "default"} bq_dataset=${bqDatasetRaw || "default"} START_DATE>=${DEAL_SHEET_MIN_START_DATE_ISO} only`
        );

        const maxCandidates = parseInt(q.max_candidates || "0", 10);
        const testLimit = parseInt(q.test_limit || "0", 10);
        const maxPages = parseInt(q.max_pages || "0", 10);
        const maxPagesProvided = Object.prototype.hasOwnProperty.call(q, "max_pages");
        const resume = q.resume === "true";
        const resetCheckpoint = q.reset_checkpoint === "true";
        const checkpointKey = typeof q.checkpoint_key === "string" ? q.checkpoint_key.trim() : "";

        const params = {};
        if (onlyNew) params.only_new_deal_sheets = true;
        if (dedupeByPlacementId) params.dedupe_by_placement_id = true;
        if (maxCandidates > 0) params.max_candidates = maxCandidates;
        if (testLimit > 0) params.test_submittal_limit = testLimit;
        if (maxPagesProvided) {
          params.max_pages_provided = true;
          if (maxPages > 0) params.max_pages = maxPages;
        }
        if (resume) params.resume_from_checkpoint = true;
        if (resetCheckpoint) params.reset_checkpoint = true;
        if (checkpointKey) params.checkpoint_key = checkpointKey;
        if (submittalCodesRaw) params.organization_submittal_status_code = submittalCodesRaw;
        if (bqTableRaw) params.bq_table = bqTableRaw;
        if (bqDatasetRaw) params.bq_dataset = bqDatasetRaw;
        if (q.checkpoint_use_submittal_page === "true") params.checkpoint_use_submittal_page = true;
        if (q.use_ended_domain_routing === "true") params.use_ended_domain_routing = true;

        params.transform_rows_fn = filterEnrichedRowsByDealSheetMinStartDate;
        // Re-checked inside the insert pipeline against the FINAL START_DATE (pipeline steps rewrite
        // it after transform_rows_fn), so no pre-cutoff row can slip through.
        params.min_start_date_ms = DEAL_SHEET_MIN_START_DATE_MS;

        logLine(`[dealSheetSync] Params object: ${JSON.stringify(params)}`);
        logLine(
          `[dealSheetSync] Invoking syncEnrichedDealSheetCandidatesToBigQuery (submittals -> deal-sheet-candidates -> enrich -> BigQuery)`
        );

        // Serialised against the scheduled insert trigger and against any other manual call for the
        // same target. This is the entry point the Aug 19 2026 incident came through: a socket hangup
        // was read as "the run died", a manual re-run was fired, and the original run was in fact
        // still alive — two loops then wrote every batch twice. The lock key follows the destination
        // table so a manual call aimed at a different table is never blocked by an unrelated run.
        const lockKey = `insert-table:${(bqDatasetRaw || "default")}.${(bqTableRaw || "default")}`;
        const { ran, result: syncResult } = await withRunLock(
          lockKey,
          { label: "dealSheetSync" },
          () => syncEnrichedDealSheetCandidatesToBigQuery(params)
        );
        if (!ran) {
          logLine(
            `[dealSheetSync] SKIPPED: another sync is already running for ${lockKey}. Its checkpoint resumes where it left off — re-running now would duplicate every row it inserts.`
          );
          return {
            skipped: true,
            reason: "another sync is already running for this target",
            inserted: 0,
            candidatesProcessed: 0,
            errorBatches: 0,
          };
        }
        return syncResult;
      });

      const executionTimeMs = Date.now() - wallStartMs;
      logLine(
        `[dealSheetSync] DONE success inserted=${result.inserted} candidatesProcessed=${result.candidatesProcessed} errorBatches=${result.errorBatches} executionTimeMs=${executionTimeMs}`
      );

      res.status(200).json({
        success: true,
        message: "Deal sheet sync completed successfully",
        result,
        executionTimeMs,
      });
    } catch (error) {
      const executionTimeMs = Date.now() - wallStartMs;
      logError(`[dealSheetSync] FAILED after ${executionTimeMs}ms`, error);

      res.status(500).json({
        success: false,
        error: error.message,
        executionTimeMs,
      });
    }
  }
);

/**
 * HTTP: rate-change log sync (BigQuery CONTRACT_ID scan; no Nexus)
 */
exports.rateChangeLogSync = onRequest(
  {
    region: REGION,
    timeoutSeconds: HTTP_TIMEOUT_SEC,
    memory: HTTP_MEMORY,
  },
  async (req, res) => {
    const wallStartMs = Date.now();
    try {
      const result = await withTimingAsync("rateChangeLogSync", async () => {
        const q = req.query || {};
        const bqTableRaw = typeof q.bq_table === "string" ? q.bq_table.trim() : "";
        const bqDatasetRaw = typeof q.bq_dataset === "string" ? q.bq_dataset.trim() : "";
        const dealSheetDatasetRaw =
          typeof q.deal_sheet_bq_dataset === "string" ? q.deal_sheet_bq_dataset.trim() : "";
        logLine(
          `[rateChangeLogSync] HTTP Gen2 region=${REGION} timeoutSeconds=${HTTP_TIMEOUT_SEC} method=${req.method} bq_table=${bqTableRaw || "default"} bq_dataset=${bqDatasetRaw || "default"} deal_sheet_bq_dataset=${dealSheetDatasetRaw || "default"}`
        );

        const params = {};
        if (bqTableRaw) params.bq_table = bqTableRaw;
        if (bqDatasetRaw) params.bq_dataset = bqDatasetRaw;
        if (dealSheetDatasetRaw) params.deal_sheet_bq_dataset = dealSheetDatasetRaw;

        logLine(`[rateChangeLogSync] Params object: ${JSON.stringify(params)}`);
        logLine(`[rateChangeLogSync] Invoking syncRateChangeLogsFromBigQuery`);
        return syncRateChangeLogsFromBigQuery(params);
      });

      const executionTimeMs = Date.now() - wallStartMs;
      logLine(
        `[rateChangeLogSync] DONE success inserted=${result.inserted} total=${result.total} rateChangeYes=${result.rateChangeYes} errorBatches=${result.errorBatches} executionTimeMs=${executionTimeMs}`
      );

      res.status(200).json({
        success: true,
        message: "Rate change log sync completed successfully",
        result,
        executionTimeMs,
      });
    } catch (error) {
      const executionTimeMs = Date.now() - wallStartMs;
      logError(`[rateChangeLogSync] FAILED after ${executionTimeMs}ms`, error);

      res.status(500).json({
        success: false,
        error: error.message,
        executionTimeMs,
      });
    }
  }
);

/**
 * HTTP: manual/debug trigger for the recruiter-reassignment + CSM-divergence audit log scan.
 * The scheduled path is dealSheetSyncUpdateTrigger (runs this automatically as its last step);
 * this endpoint exists only for on-demand testing/re-runs.
 */
exports.inorganicHierarchyLogSync = onRequest(
  {
    region: REGION,
    timeoutSeconds: HTTP_TIMEOUT_SEC,
    memory: HTTP_MEMORY,
  },
  async (req, res) => {
    const wallStartMs = Date.now();
    try {
      const result = await withTimingAsync("inorganicHierarchyLogSync", async () => {
        const q = req.query || {};
        const bqTableRaw = typeof q.bq_table === "string" ? q.bq_table.trim() : "";
        const bqDatasetRaw = typeof q.bq_dataset === "string" ? q.bq_dataset.trim() : "";
        const dealSheetDatasetRaw =
          typeof q.deal_sheet_bq_dataset === "string" ? q.deal_sheet_bq_dataset.trim() : "";
        logLine(
          `[inorganicHierarchyLogSync] HTTP Gen2 region=${REGION} timeoutSeconds=${HTTP_TIMEOUT_SEC} method=${req.method} bq_table=${bqTableRaw || "default"} bq_dataset=${bqDatasetRaw || "default"} deal_sheet_bq_dataset=${dealSheetDatasetRaw || "default"}`
        );

        const params = {};
        if (bqTableRaw) params.bq_table = bqTableRaw;
        if (bqDatasetRaw) params.bq_dataset = bqDatasetRaw;
        if (dealSheetDatasetRaw) params.deal_sheet_bq_dataset = dealSheetDatasetRaw;

        logLine(`[inorganicHierarchyLogSync] Params object: ${JSON.stringify(params)}`);
        logLine(`[inorganicHierarchyLogSync] Invoking syncInorganicHierarchyLogsFromBigQuery`);
        return syncInorganicHierarchyLogsFromBigQuery(params);
      });

      const executionTimeMs = Date.now() - wallStartMs;
      logLine(
        `[inorganicHierarchyLogSync] DONE success inserted=${result.inserted} total=${result.total} candidates=${result.candidates} errorBatches=${result.errorBatches} executionTimeMs=${executionTimeMs}`
      );

      res.status(200).json({
        success: true,
        message: "Inorganic hierarchy log sync completed successfully",
        result,
        executionTimeMs,
      });
    } catch (error) {
      const executionTimeMs = Date.now() - wallStartMs;
      logError(`[inorganicHierarchyLogSync] FAILED after ${executionTimeMs}ms`, error);

      res.status(500).json({
        success: false,
        error: error.message,
        executionTimeMs,
      });
    }
  }
);

/**
 * HTTP: PeopleStrong employee details sync to BigQuery
 * Query: bq_dataset, bq_table
 */
exports.peoplestrongEmployeeDetailsSync = onRequest(
  {
    region: REGION,
    timeoutSeconds: HTTP_TIMEOUT_SEC,
    memory: HTTP_MEMORY,
  },
  async (req, res) => {
    const wallStartMs = Date.now();
    try {
      const result = await withTimingAsync("peoplestrongEmployeeDetailsSync", async () => {
        const q = req.query || {};
        const bqDatasetRaw = typeof q.bq_dataset === "string" ? q.bq_dataset.trim() : "";
        const bqTableRaw = typeof q.bq_table === "string" ? q.bq_table.trim() : "";

        logLine(
          `[peoplestrongEmployeeDetailsSync] HTTP Gen2 region=${REGION} timeoutSeconds=${HTTP_TIMEOUT_SEC} method=${req.method} bq_dataset=${bqDatasetRaw || "default"} bq_table=${bqTableRaw || "default"}`
        );

        const params = {};
        if (bqDatasetRaw) params.bq_dataset = bqDatasetRaw;
        if (bqTableRaw) params.bq_table = bqTableRaw;
        return syncPeopleStrongEmployeeDetailsToBigQuery(params);
      });

      const executionTimeMs = Date.now() - wallStartMs;
      res.status(200).json({
        success: true,
        message: "PeopleStrong employee details sync completed successfully",
        result,
        executionTimeMs,
      });
    } catch (error) {
      const executionTimeMs = Date.now() - wallStartMs;
      logError(`[peoplestrongEmployeeDetailsSync] FAILED after ${executionTimeMs}ms`, error);
      res.status(500).json({
        success: false,
        error: error.message,
        executionTimeMs,
      });
    }
  }
);

/**
 * HTTP: on-demand refresh by placement/deal-sheet/job identifiers.
 * Primary key: placement_id. Optional fallbacks: deal_sheet_id, job_id, candidate_id.
 */
exports.refreshDealSheetByPlacementId = onRequest(
  {
    region: REGION,
    timeoutSeconds: HTTP_TIMEOUT_SEC,
    memory: HTTP_MEMORY,
  },
  async (req, res) => {
    const wallStartMs = Date.now();
    try {
      const result = await withTimingAsync("refreshDealSheetByPlacementId", async () => {
        const q = req.query || {};
        const placementId = typeof q.placement_id === "string" ? q.placement_id.trim() : "";
        const dealSheetId = typeof q.deal_sheet_id === "string" ? q.deal_sheet_id.trim() : "";
        const jobId = typeof q.job_id === "string" ? q.job_id.trim() : "";
        const candidateId = typeof q.candidate_id === "string" ? q.candidate_id.trim() : "";
        const applyUpdate = typeof q.apply_update === "string" ? q.apply_update.trim() : "";
        const bqDatasetRaw = typeof q.bq_dataset === "string" ? q.bq_dataset.trim() : "";
        const bqTableRaw = typeof q.bq_table === "string" ? q.bq_table.trim() : "";

        if (!placementId && !dealSheetId && !jobId) {
          return {
            _badRequest: true,
            error: "Provide placement_id (preferred) or fallback deal_sheet_id/job_id",
          };
        }

        const params = {};
        if (placementId) params.placement_id = placementId;
        if (dealSheetId) params.deal_sheet_id = dealSheetId;
        if (jobId) params.job_id = jobId;
        if (candidateId) params.candidate_id = candidateId;
        if (applyUpdate) params.apply_update = applyUpdate;
        if (bqDatasetRaw) params.bq_dataset = bqDatasetRaw;
        if (bqTableRaw) params.bq_table = bqTableRaw;
        params.generated_uuid_field = "ID";
        params.compare_ignore_fields = ["ID", "LAST_UPDATED", "IS_REJECTED"];
        params.first_insert_placement_status_allowlist =
          ACTIVE_EXPANDED_FIRST_INSERT_PLACEMENT_STATUSES;
        // Manual single-placement call: opt IN to the table-wide inorganic scan for full parity
        // (pass ?run_inorganic_scan=false to skip the heavy scan). Scheduled triggers never set this,
        // so their per-placement refreshes never trigger it (opt-in default OFF).
        params.refresh_run_inorganic_scan = q.run_inorganic_scan !== "false";

        logLine(
          `[refreshDealSheetByPlacementId] method=${req.method} placement_id=${placementId || "none"} deal_sheet_id=${dealSheetId || "none"} job_id=${jobId || "none"} candidate_id=${candidateId || "none"} apply_update=${applyUpdate || "default:true"} bq_dataset=${bqDatasetRaw || "rr_project_data"} bq_table=${bqTableRaw || "domain-routed (from ASSIGNMENT_RECRUITER_EMAIL)"} first_insert_placement_status_allowlist=${ACTIVE_EXPANDED_FIRST_INSERT_PLACEMENT_STATUSES}`
        );

        return refreshPlacementRecordToBigQuery(params);
      });

      if (result && result._badRequest) {
        res.status(400).json({ success: false, error: result.error });
        return;
      }

      const executionTimeMs = Date.now() - wallStartMs;
      const statusCode = result?.action === "NOT_FOUND" ? 404 : 200;
      res.status(statusCode).json({
        success: statusCode === 200,
        result,
        executionTimeMs,
      });
    } catch (error) {
      const executionTimeMs = Date.now() - wallStartMs;
      logError(`[refreshDealSheetByPlacementId] FAILED after ${executionTimeMs}ms`, error);
      res.status(500).json({
        success: false,
        error: error.message,
        executionTimeMs,
      });
    }
  }
);

/**
 * HTTP: give one DEAL placement a brand-new CONTRACT_ID (approver chose "new contract" in the run
 * rate tool). Mints from the same Firestore counter the sync uses and records the decision so the
 * sync keeps it — see contractIdOverride.js. Idempotent per placement.
 *
 * POST JSON (or GET query): deal_sheet_id, placement_id, bq_table (active deal sheet table,
 * default cynet_health_deal_sheet), requested_by (approver email).
 */
exports.assignNewContractId = onRequest(
  {
    region: REGION,
    timeoutSeconds: 120,
    memory: "512MiB",
  },
  async (req, res) => {
    if (req.method !== "POST" && req.method !== "GET") {
      res.status(405).json({ success: false, error: "Method not allowed" });
      return;
    }
    const input = { ...(req.query || {}), ...(req.body && typeof req.body === "object" ? req.body : {}) };
    const str = (v) => (v == null ? "" : String(v).trim());
    try {
      const result = await assignNewContractIdForPlacement({
        tableId: str(input.bq_table) || config.tableId,
        dealSheetId: str(input.deal_sheet_id),
        placementId: str(input.placement_id),
        requestedBy: str(input.requested_by),
      });
      res.status(200).json({ success: true, result });
    } catch (error) {
      const statusByCode = { BAD_REQUEST: 400, NOT_FOUND: 404, NOT_A_DEAL: 409 };
      const status = statusByCode[error?.code] ?? 500;
      if (status === 500) logError("[assignNewContractId] FAILED", error);
      res.status(status).json({ success: false, code: error?.code ?? null, error: error.message });
    }
  }
);

/**
 * HTTP: bulk Nexus backfill by placement_id (POST JSON).
 * No BigQuery baseline/existence checks on deal-sheet rows; CONTRACT_ID always null.
 */
exports.bulkBackfillByPlacementId = onRequest(
  {
    region: REGION,
    timeoutSeconds: HTTP_TIMEOUT_SEC,
    memory: HTTP_MEMORY,
  },
  async (req, res) => {
    const wallStartMs = Date.now();
    try {
      const result = await withTimingAsync("bulkBackfillByPlacementId", async () => {
        const body = req.body && typeof req.body === "object" ? req.body : {};
        const q = req.query || {};

        let placementIds = [];
        if (Array.isArray(body.placement_ids)) {
          placementIds = body.placement_ids;
        } else if (typeof body.placement_ids === "string" && body.placement_ids.trim() !== "") {
          placementIds = body.placement_ids.split(",");
        } else if (typeof q.placement_ids === "string" && q.placement_ids.trim() !== "") {
          placementIds = q.placement_ids.split(",");
        }

        const params = { placement_ids: placementIds };
        const applyUpdate =
          body.apply_update != null
            ? body.apply_update
            : q.apply_update != null
              ? q.apply_update
              : undefined;
        if (applyUpdate != null) params.apply_update = applyUpdate;

        const bqDataset =
          typeof body.bq_dataset === "string"
            ? body.bq_dataset.trim()
            : typeof q.bq_dataset === "string"
              ? q.bq_dataset.trim()
              : "";
        if (bqDataset) params.bq_dataset = bqDataset;

        const bqTable =
          typeof body.bq_table === "string"
            ? body.bq_table.trim()
            : typeof q.bq_table === "string"
              ? q.bq_table.trim()
              : "";
        if (bqTable) params.bq_table = bqTable;

        const maxIds = resolveBulkBackfillMaxPlacementIds();
        logLine(
          `[bulkBackfillByPlacementId] method=${req.method} placement_ids=${placementIds.length} max_per_request=${maxIds} apply_update=${applyUpdate == null ? "default:true" : applyUpdate} bq_dataset=${bqDataset || "rr_project_data"} bq_table=${bqTable || "domain-routed (from ASSIGNMENT_RECRUITER_EMAIL)"}`
        );

        return bulkBackfillPlacementRecordsFromNexus(params);
      });

      if (result && result._badRequest) {
        res.status(400).json({ success: false, error: result.error });
        return;
      }

      const executionTimeMs = Date.now() - wallStartMs;
      res.status(200).json({
        ...result,
        executionTimeMs,
      });
    } catch (error) {
      const executionTimeMs = Date.now() - wallStartMs;
      logError(`[bulkBackfillByPlacementId] FAILED after ${executionTimeMs}ms`, error);
      res.status(500).json({
        success: false,
        error: error.message,
        executionTimeMs,
      });
    }
  }
);

/**
 * Scheduled: PeopleStrong employee sync daytime window — 9 runs on WEEKDAYS ONLY (Mon-Fri), Eastern:
 *   09:30, 10:30, 12:30, 13:30, 14:30, 15:30, 16:30, 17:30, 18:30.
 * History: hourly 08:00-15:00 daily -> 08/10/12/14 Mon-Fri -> 08:00 + 10:30, 12:30-17:30 (two
 * triggers, 08:00 had its own) -> this schedule, all on :30 so one trigger holds it.
 */
function peoplestrongScheduledSync(triggerName) {
  return async (event) => {
    logLine(
      `[${triggerName}] Gen2 onSchedule region=${REGION} timeoutSeconds=${SCHEDULE_TIMEOUT_SEC} scheduleTime=${event.scheduleTime || "n/a"} jobName=${event.jobName || "n/a"}`
    );

    return withTimingAsync(triggerName, async () => {
      logLine(
        `[${triggerName}] Scheduled (Mon-Fri 09:30, 10:30, 12:30-18:30 ET): PeopleStrong EmployeeData -> BigQuery target from env defaults`
      );
      logLine(`[${triggerName}] Invoking syncPeopleStrongEmployeeDetailsToBigQuery`);

      const result = await syncPeopleStrongEmployeeDetailsToBigQuery();

      logLine(
        `[${triggerName}] Pipeline result fetched=${result.fetched || 0} inserted=${result.inserted || 0} attempted=${result.attempted || 0} targetTable=${result.targetTable || "n/a"} elapsedMs=${result.elapsedMs || "n/a"}`
      );

      return { success: true, result };
    });
  };
}

exports.peoplestrongEmployeeDetailsSyncTrigger = onSchedule(
  {
    schedule: "30 9,10,12,13,14,15,16,17,18 * * 1-5",
    timeZone: "America/New_York",
    region: REGION,
    timeoutSeconds: SCHEDULE_TIMEOUT_SEC,
    memory: SCHEDULE_MEMORY,
  },
  peoplestrongScheduledSync("peoplestrongEmployeeDetailsSyncTrigger")
);

/**
 * Nexus client details history (nexus_client_logs): every Nexus client + offering, a new row when
 * anything tracked changes. One logical run per weekday: the 10:00 ET slot starts it, and because a
 * full read is ~25-55 min against a 30-min scheduled-function cap, the 10:30 / 11:00 / 11:30 slots
 * resume it from its Firestore checkpoint. Once the day's run is DONE the later slots do nothing.
 */
const NEXUS_CLIENT_LOGS_LOCK = "nexus-client-logs";

async function runNexusClientLogsLocked(label, opts) {
  const { ran, result } = await withRunLock(NEXUS_CLIENT_LOGS_LOCK, { label }, () =>
    runNexusClientLogsSync(opts)
  );
  if (!ran) logLine(`[${label}] another nexus client logs run holds the lock — skipped`);
  return { ran, result };
}

exports.nexusClientLogsSyncTrigger = onSchedule(
  {
    schedule: "0,30 10,11 * * 1-5",
    timeZone: "America/New_York",
    region: REGION,
    timeoutSeconds: SCHEDULE_TIMEOUT_SEC,
    memory: SCHEDULE_MEMORY,
  },
  async (event) => {
    const label = "nexusClientLogsSyncTrigger";
    logLine(
      `[${label}] Gen2 onSchedule region=${REGION} scheduleTime=${event.scheduleTime || "n/a"} jobName=${event.jobName || "n/a"}`
    );
    return withTimingAsync(label, () =>
      // 25 of the 30 minutes: the rest covers the lock, checkpoint writes and the finalize reserve.
      runNexusClientLogsLocked(label, { budgetMs: (SCHEDULE_TIMEOUT_SEC - 300) * 1000 })
    );
  }
);

/**
 * HTTP twin, for the first full load and manual re-runs. Up to 55 minutes in one go.
 * Query: start_new=true restarts today's run from scratch.
 */
exports.nexusClientLogsSync = onRequest(
  {
    region: REGION,
    timeoutSeconds: HTTP_TIMEOUT_SEC,
    memory: HTTP_MEMORY,
  },
  async (req, res) => {
    const label = "nexusClientLogsSync";
    const wallStartMs = Date.now();
    try {
      const startNew = String(req.query?.start_new || "").toLowerCase() === "true";
      const out = await withTimingAsync(label, () =>
        runNexusClientLogsLocked(label, { budgetMs: (HTTP_TIMEOUT_SEC - 300) * 1000, startNew })
      );
      res.status(200).json({ success: true, ...out, executionTimeMs: Date.now() - wallStartMs });
    } catch (error) {
      logError(`[${label}] FAILED`, error);
      res.status(500).json({ success: false, error: error.message, executionTimeMs: Date.now() - wallStartMs });
    }
  }
);

/**
 * Body of the scheduled insert trigger, parameterized by sync domain.
 *
 * Inserts **new** deal sheets only (DEAL_SHEET_ID not yet in BigQuery), first row STARTED/BOOKED.
 * Each domain's insert runs ~30m before its own update run, giving a clean
 * insert -> (30m) update rhythm: a new EXTENSION whose parent DEAL is inserted in the same run (and
 * may sort before it) gets its CONTRACT_ID / hierarchy / INITIAL_START_DATE inherited on the very
 * next update run, once the parent DEAL row exists in BigQuery.
 *
 * One trigger per domain (health / canada / locums) so cynet health can stay live and untouched
 * while canada or locums are being worked on — pause or redeploy one domain's schedule without
 * affecting the others. Each domain gets its OWN checkpoint key: a shared key would let one
 * domain's resume cursor swallow another's pages.
 *
 * @param {"health"|"canada"|"locums"} domain
 * @param {string} label - trigger name, used as the log prefix
 */
async function runDealSheetInsertSyncForDomain(domain, label) {
  // Hard end of this run, 1 min early for the time before this function was entered (lock acquire,
  // cold start). Post-sync maintenance uses it to skip work that would push the run past the timeout.
  const runDeadlineAtMs = Date.now() + SCHEDULE_TIMEOUT_SEC * 1000 - 60 * 1000;
  const bqDataset = "rr_project_data";
  const organizationSubmittalCodes = ACTIVE_BOOTSTRAP_SUBMITTAL_CODES;
  const firstInsertPlacementStatuses = ACTIVE_BOOTSTRAP_FIRST_INSERT_PLACEMENT_STATUSES;
  const insertMaxPages = resolveDealSheetInsertTriggerMaxPages();
  const checkpointKey = `${ACTIVE_INSERT_SYNC_CHECKPOINT_KEY}-${domain}`;
  const useMinStartDate = domainUsesDealSheetMinStartDate(domain);
  // Test cap: stop after N rows so a run can be inspected without waiting for the full load.
  const insertMaxRows = resolveInsertTriggerMaxRows(domain);

  logLine(
    `[${label}] Scheduled insert-only domain=${domain}: ${organizationSubmittalCodes} -> cynetdatabase.${bqDataset}; skip if DEAL_SHEET_ID or PLACEMENT_ID exists in BQ; START_DATE${useMinStartDate ? `>=${DEAL_SHEET_MIN_START_DATE_ISO}` : "=no filter (full history)"}; first_insert_allowlist=${firstInsertPlacementStatuses}; no append-on-change; checkpoint_key=${checkpointKey} (resume-on-error/timeout by submittal page, clear-on-complete); max_pages_per_run=${insertMaxPages || "none"}; max_rows_per_run=${insertMaxRows || "none"}`
  );
  logLine(`[${label}] Invoking syncEnrichedDealSheetCandidatesToBigQuery`);

  const result = await syncEnrichedDealSheetCandidatesToBigQuery({
    sync_domain: domain,
    organization_submittal_status_code: organizationSubmittalCodes,
    only_new_deal_sheets: true,
    skip_existing_deal_sheet_or_placement: true,
    reject_if_existing_deal_sheet_or_placement: true,
    dedupe_by_placement_id: false,
    bq_dataset: bqDataset,
    generated_uuid_field: "ID",
    append_on_change_by_dealsheet: false,
    compare_ignore_fields: ["ID", "LAST_UPDATED", "IS_REJECTED"],
    first_insert_placement_status_allowlist: firstInsertPlacementStatuses,
    // Bring in BOTH FINAL and VERBAL deal sheets (no longer FINAL-only).
    deal_sheet_status_codes: "FINAL,VERBAL",
    // Push the START_DATE >= 2026-01-01 lower bound to the Nexus list (server-side) so we fetch
    // ~1k relevant submittals instead of scanning every page (~3k+) and discarding old ones —
    // this is the real cut to the socket-hangup / timeout load. No upper bound (future starts).
    // filterEnrichedRowsByDealSheetMinStartDate stays below as the in-code safety net.
    //
    // Canada and locums are exempt (see SYNC_DOMAINS_WITHOUT_MIN_START_DATE): each needs its full
    // Nexus history, so all three layers are omitted and the scan covers every submittal page.
    ...(useMinStartDate
      ? {
        submittal_start_date_from: DEAL_SHEET_MIN_START_DATE_ISO,
        transform_rows_fn: filterEnrichedRowsByDealSheetMinStartDate,
        // Final gate inside the insert pipeline, against the FINAL START_DATE (the offer-rejected /
        // extension steps rewrite it from a prior ended assignment after transform_rows_fn ran).
        min_start_date_ms: DEAL_SHEET_MIN_START_DATE_MS,
      }
      : {}),
    // Page-level Firestore checkpoint: on a thrown socket-hangup (ECONNRESET after retries) the
    // failed submittal page is saved and the next run resumes from it; on a fully-successful pass
    // the doc is deleted so the next run rescans from page 1 to pick up newly-added deal sheets.
    resume_from_checkpoint: true,
    checkpoint_key: checkpointKey,
    checkpoint_use_submittal_page: true,
    clear_checkpoint_on_complete: true,
    ...(insertMaxPages > 0 ? { max_pages: insertMaxPages, max_pages_provided: true } : {}),
    // Honoured by the enrich stream, which stops as soon as the cap is reached.
    ...(insertMaxRows > 0 ? { max_candidates: insertMaxRows } : {}),
  });

  logLine(
    `[${label}] Pipeline result domain=${domain} inserted=${result.inserted} candidatesProcessed=${result.candidatesProcessed} skippedOtherDomain=${result.rowsSkippedOtherDomain ?? 0} errorBatches=${result.errorBatches} elapsed=${result.elapsed || "n/a"} pagesProcessed=${result.pagesProcessedThisRun ?? "n/a"}`
  );

  // The audit-log scans below are NOT domain-scoped: they scan all three deal sheet tables and
  // write to shared log tables. Running them from each domain's trigger is harmless (they are
  // idempotent — they only insert rows for changes not already logged), and it keeps every domain's
  // logs current even while another domain's schedule is paused.
  //
  // EXCEPT while a domain is still being validated: canada and locums load from scratch and their
  // rows are deleted and re-synced repeatedly, so writing audit logs for them just creates rows that
  // have to be cleaned up again (see sql/cleanup_canada_test_rows.sql). Skipped entirely for the
  // domains in SYNC_DOMAINS_WITHOUT_AUDIT_LOG_SCANS; health is unaffected.
  // Canada / Locums have no inorganic hierarchy: the recruiter's CURRENT chain is written straight
  // onto the deal sheet instead (no-op for health). Runs BEFORE the audit-log guard below because it
  // is a deal sheet update, not a log write, so the log switches must not suppress it.
  let liveRecruiterHierarchy = null;
  try {
    liveRecruiterHierarchy = await syncLiveRecruiterHierarchyForDomain({
      sync_domain: domain,
      bq_dataset: bqDataset,
    });
  } catch (liveErr) {
    logError(`[${label}] live recruiter hierarchy FAILED (non-fatal)`, liveErr);
  }

  if (!domainRunsAuditLogScans(domain)) {
    if (domainRunsOwnershipLogScansOnly(domain)) {
      logLine(`[${label}] audit-log scans SKIPPED for domain=${domain} except ownership (inorganic / effective-date backfills)`);
      const ownershipLogs = await runOwnershipLogScansForDomain(label, domain, bqDataset);
      return { success: true, domain, result, liveRecruiterHierarchy, auditLogScansSkipped: true, ...ownershipLogs };
    }
    logLine(
      `[${label}] audit-log scans SKIPPED for domain=${domain} (ownership / inorganic / effective-date)`
    );
    return { success: true, domain, result, liveRecruiterHierarchy, auditLogScansSkipped: true };
  }

  // Extensions get inserted here; reconcile ownership_change_logs OWNERSHIP_EFFECTIVE_DATE from the
  // matching CONTRACT_ID's extension start date (overwrites the temporary tentative+1 value).
  logLine(`[${label}] Invoking syncOwnershipChangeLogEffectiveDatesFromExtensions`);
  let ownershipEffectiveDateResult = null;
  try {
    ownershipEffectiveDateResult = await syncOwnershipChangeLogEffectiveDatesFromExtensions({
      // Scan only this trigger's domain table, so one domain's run never touches another's logs.
      sync_domain: domain,
      deal_sheet_bq_dataset: bqDataset,
      bq_table: "ownership_change_logs",
      deadline_at_ms: runDeadlineAtMs,
    });
    logLine(
      `[${label}] ownership effective-date overwrite updated=${ownershipEffectiveDateResult.updated == null ? "n/a" : ownershipEffectiveDateResult.updated} elapsed=${ownershipEffectiveDateResult.elapsed || "n/a"}`
    );
  } catch (effErr) {
    logError(`[${label}] ownership effective-date overwrite FAILED (non-fatal)`, effErr);
  }

  // Fresh inserts freeze hierarchy as of NEW_HIRE_DATE; the org chart can already have moved on
  // by the time this same run happens (see recruiter-hierarchy-divergence signal below), so this
  // full active-table scan runs on both triggers, not just the update trigger.
  logLine(
    `[${label}] Invoking syncInorganicHierarchyLogsFromBigQuery (recruiter-change + CSM-divergence + recruiter-hierarchy-divergence scan)`
  );
  let inorganicHierarchyLogResult = null;
  try {
    inorganicHierarchyLogResult = await syncInorganicHierarchyLogsFromBigQuery({
      // Scan only this trigger's domain table, so one domain's run never touches another's logs.
      sync_domain: domain,
      bq_dataset: bqDataset,
      bq_table: "inorganic_hierarchy_logs",
    });
    logLine(
      `[${label}] inorganic hierarchy log result inserted=${inorganicHierarchyLogResult.inserted} recruiterChangePairs=${inorganicHierarchyLogResult.total} csmDivergences=${inorganicHierarchyLogResult.csmDivergences} recruiterHierarchyDivergences=${inorganicHierarchyLogResult.recruiterHierarchyDivergences} errorBatches=${inorganicHierarchyLogResult.errorBatches} elapsed=${inorganicHierarchyLogResult.elapsed || "n/a"}`
    );
  } catch (inorganicErr) {
    logError(`[${label}] inorganic hierarchy log scan FAILED (non-fatal)`, inorganicErr);
  }

  // Ownership change logs incl. the recruiter-handover (previous->new recruiter + vacated role)
  // rows — runs on this insert trigger too (not just the update trigger) per requirement.
  logLine(`[${label}] Invoking syncOwnershipChangeLogsFromBigQuery (per-role + recruiter-handover scan)`);
  let ownershipChangeLogResult = null;
  try {
    ownershipChangeLogResult = await syncOwnershipChangeLogsFromBigQuery({
      // Scan only this trigger's domain table, so one domain's run never touches another's logs.
      sync_domain: domain,
      bq_dataset: bqDataset,
      bq_table: "ownership_change_logs",
    });
    logLine(
      `[${label}] ownership change log result inserted=${ownershipChangeLogResult.inserted} changedPairs=${ownershipChangeLogResult.total} alreadyLogged=${ownershipChangeLogResult.alreadyLogged} builtRows=${ownershipChangeLogResult.builtRows} errorBatches=${ownershipChangeLogResult.errorBatches} elapsed=${ownershipChangeLogResult.elapsed || "n/a"}`
    );
  } catch (ownershipErr) {
    logError(`[${label}] ownership change log scan FAILED (non-fatal)`, ownershipErr);
  }

  return {
    success: true,
    domain,
    result,
    ownershipEffectiveDate: ownershipEffectiveDateResult,
    inorganicHierarchyLog: inorganicHierarchyLogResult,
    liveRecruiterHierarchy,
    ownershipChangeLog: ownershipChangeLogResult,
  };
}

/**
 * Build a scheduled insert trigger bound to one domain.
 * @param {"health"|"canada"|"locums"} domain
 * @param {string} label - exported function name, used as the log prefix
 * @param {string} schedule - cron expression (domains are staggered so they don't run concurrently)
 */
function buildDealSheetInsertTrigger(domain, label, schedule) {
  return onSchedule(
    {
      schedule,
      timeZone: "America/New_York",
      region: REGION,
      timeoutSeconds: SCHEDULE_TIMEOUT_SEC,
      memory: SCHEDULE_MEMORY,
    },
    async (event) => {
      logLine(
        `[${label}] Gen2 onSchedule domain=${domain} region=${REGION} timeoutSeconds=${SCHEDULE_TIMEOUT_SEC} scheduleTime=${event.scheduleTime || "n/a"} jobName=${event.jobName || "n/a"}`
      );
      // One run per domain at a time. A socket hangup does not kill a run (the retry layer keeps
      // going and the page checkpoint keeps hasMore=yes), so a manual re-run started on top of a
      // still-live one used to give two loops over the same submittal pages — every insert batch
      // landed twice. See syncRunLock.js for the Aug 19 2026 incident this prevents.
      return withTimingAsync(label, async () => {
        const { ran, result } = await withRunLock(
          `insert-${domain}`,
          // No runId passed on purpose: acquireRunLock mints a unique one per acquire.
          // event.jobName is identical on every scheduled firing, so deriving the runId from it gave
          // every run the same id — and two runs sharing an id defeat the holder checks in
          // releaseRunLock / refreshRunLock (a finishing run would release its successor's lock).
          { label },
          () => runDealSheetInsertSyncForDomain(domain, label)
        );
        if (!ran) {
          logLine(
            `[${label}] SKIPPED: another ${domain} insert run is still in progress. Its page checkpoint resumes where it left off — no work is lost.`
          );
          return { skipped: true, reason: "run already in progress" };
        }
        return result;
      });
    }
  );
}

// Staggered :00 / :10 / :20 so the three domains never run concurrently (shared Nexus API budget).
// Weekdays only (day-of-week 1-5): no recruiting activity lands on Sat/Sun, so a weekend run scans
// the same rows for nothing. Monday 08:00 picks up anything that did arrive over the weekend --
// the sync is incremental over the page checkpoint, not a fixed lookback, so nothing is skipped.
exports.dealSheetSyncTriggerHealth = buildDealSheetInsertTrigger(
  "health",
  "dealSheetSyncTriggerHealth",
  "0 8-19 * * 1-5"
);
exports.dealSheetSyncTriggerCanada = buildDealSheetInsertTrigger(
  "canada",
  "dealSheetSyncTriggerCanada",
  "10 8-19 * * 1-5"
);
exports.dealSheetSyncTriggerLocums = buildDealSheetInsertTrigger(
  "locums",
  "dealSheetSyncTriggerLocums",
  "20 8-19 * * 1-5"
);

/**
 * Scheduled DID NOT ACCEPT backup insert (health). Lists OFFER_REJECTED submittals created since
 * DNA_BACKUP_CREATED_DATE_FROM, keeps the ones with a blank start_date, and inserts any whose
 * PLACEMENT_ID is not in BigQuery yet. See didNotAcceptBackup.js for why the normal insert trigger
 * misses these. Once a day at 07:30 ET, before the 08:00 health insert; shares the health insert
 * run lock so the two never insert the same placement at the same time.
 */
exports.dealSheetDidNotAcceptBackupTriggerHealth = onSchedule(
  {
    schedule: "30 7 * * *",
    timeZone: "America/New_York",
    region: REGION,
    timeoutSeconds: SCHEDULE_TIMEOUT_SEC,
    memory: SCHEDULE_MEMORY,
  },
  async (event) => {
    const label = "dealSheetDidNotAcceptBackupTriggerHealth";
    logLine(
      `[${label}] Gen2 onSchedule region=${REGION} scheduleTime=${event.scheduleTime || "n/a"}; codes=${DNA_BACKUP_SUBMITTAL_CODES} created_date_from=${DNA_BACKUP_CREATED_DATE_FROM} blank start_date only; insert-only (skip if PLACEMENT_ID / DEAL_SHEET_ID exists); first_insert_allowlist=${DNA_BACKUP_FIRST_INSERT_PLACEMENT_STATUSES}`
    );
    return withTimingAsync(label, async () => {
      const { ran, result } = await withRunLock("insert-health", { label }, () =>
        syncEnrichedDealSheetCandidatesToBigQuery(buildDidNotAcceptBackupSyncParams())
      );
      if (!ran) {
        logLine(`[${label}] SKIPPED: a health insert run is in progress; next daily run picks these up.`);
        return { skipped: true, reason: "run already in progress" };
      }
      logLine(
        `[${label}] DONE inserted=${result.inserted} candidatesProcessed=${result.candidatesProcessed} errorBatches=${result.errorBatches} elapsed=${result.elapsed || "n/a"}`
      );
      return { success: true, result };
    });
  }
);

/**
 * Body of the scheduled update trigger, parameterized by sync domain. Loads existing DEAL_SHEET_IDs
 * from this domain's BigQuery table (placement_id fallback when deal sheet null), refreshes via
 * Nexus, appends on column diff vs latest deal-sheet row. This is also where a same-run-inserted
 * EXTENSION gets its parent-DEAL inheritance (CONTRACT_ID / hierarchy / INITIAL_START_DATE) filled
 * in. Own checkpoint key per domain, same reason as the insert trigger.
 *
 * @param {"health"|"canada"|"locums"} domain
 * @param {string} label - trigger name, used as the log prefix
 */
async function runDealSheetUpdateSyncForDomain(domain, label) {
  // Hard end of this run, 1 min early for the time before this function was entered (lock acquire,
  // cold start). Post-sync maintenance uses it to skip work that would push the run past the timeout.
  const runDeadlineAtMs = Date.now() + SCHEDULE_TIMEOUT_SEC * 1000 - 60 * 1000;
  const bqDataset = "rr_project_data";
  const maxPairsPerRun = resolveDealSheetUpdateTriggerMaxPairs();
  const checkpointKey = `${ACTIVE_UPDATE_SYNC_CHECKPOINT_KEY}-${domain}`;
  const useMinStartDate = domainUsesDealSheetMinStartDate(domain);

  logLine(
    `[${label}] Scheduled update domain=${domain}: cynetdatabase.${bqDataset}; BQ deal_sheet targets -> Nexus refresh; baseline=deal_sheet_id; priority=STARTED,BOOKED,ACTIVE (all each run); batch=ENDED,ENDED<30,DID NOT START,DID NOT ACCEPT+unknown; max_pairs_per_run=${maxPairsPerRun} (batch only); terminal_stale_cutoff_days=20 (ENDED/ENDED<30/DID NOT START/DID NOT ACCEPT, latest LAST_UPDATED older than cutoff dropped); checkpoint_key=${checkpointKey}; START_DATE${useMinStartDate ? `>=${DEAL_SHEET_MIN_START_DATE_ISO}` : "=no filter (full history)"}`
  );
  logLine(`[${label}] Invoking syncExistingActiveDealSheetUpdatesFromBigQuery`);

  const result = await syncExistingActiveDealSheetUpdatesFromBigQuery({
        sync_domain: domain,
        bq_dataset: bqDataset,
        resume_from_checkpoint: true,
        checkpoint_key: checkpointKey,
        clear_checkpoint_on_complete: true,
        max_pairs_per_run: maxPairsPerRun,
        // Canada and locums are exempt from the 2026-01-01 lower bound (full history); health keeps it.
        ...(useMinStartDate ? { min_start_date_ms: DEAL_SHEET_MIN_START_DATE_MS } : {}),
        generated_uuid_field: "ID",
        compare_ignore_fields: ["ID", "LAST_UPDATED", "IS_REJECTED"],
  });

  logLine(
    `[${label}] Pipeline result domain=${domain} checked=${result.checked} appended=${result.appended} no_change=${result.no_change} not_found=${result.not_found} no_baseline=${result.no_baseline ?? 0} skipped_date=${result.skipped_date} errors=${result.errors} priorityTotal=${result.priorityTotal ?? "n/a"} priorityChecked=${result.priorityChecked ?? "n/a"} batchTotal=${result.batchTotal ?? "n/a"} batchStaleSkipped=${result.batchStaleSkipped ?? "n/a"} batchCheckedThisRun=${result.batchCheckedThisRun ?? "n/a"} batchOffsetEnd=${result.batchOffsetEnd ?? result.targetOffsetEnd ?? "n/a"} targetTotal=${result.targetTotal ?? result.pairTotal ?? "n/a"} hasMore=${result.hasMore ? "yes" : "no"} budgetExhausted=${result.budgetExhausted ? "yes" : "no"} elapsed=${result.elapsed || "n/a"}`
  );

  // As on the insert trigger, the audit-log scans below are shared (not domain-scoped) and
  // idempotent, so running them from each domain's trigger is safe — except for a domain still being
  // validated, which skips them so its test rows do not seed log tables. See
  // SYNC_DOMAINS_WITHOUT_AUDIT_LOG_SCANS.
  // Canada / Locums have no inorganic hierarchy: the recruiter's CURRENT chain is written straight
  // onto the deal sheet instead (no-op for health). Runs BEFORE the audit-log guard below because it
  // is a deal sheet update, not a log write, so the log switches must not suppress it.
  let liveRecruiterHierarchy = null;
  try {
    liveRecruiterHierarchy = await syncLiveRecruiterHierarchyForDomain({
      sync_domain: domain,
      bq_dataset: bqDataset,
    });
  } catch (liveErr) {
    logError(`[${label}] live recruiter hierarchy FAILED (non-fatal)`, liveErr);
  }

  if (!domainRunsAuditLogScans(domain)) {
    if (domainRunsOwnershipLogScansOnly(domain)) {
      logLine(`[${label}] audit-log scans SKIPPED for domain=${domain} except ownership (inorganic)`);
      const ownershipLogs = await runOwnershipLogScansForDomain(label, domain, bqDataset);
      return { success: true, domain, result, liveRecruiterHierarchy, auditLogScansSkipped: true, ...ownershipLogs };
    }
    logLine(`[${label}] audit-log scans SKIPPED for domain=${domain} (inorganic / ownership)`);
    return { success: true, domain, result, liveRecruiterHierarchy, auditLogScansSkipped: true };
  }

  logLine(
    `[${label}] Invoking syncInorganicHierarchyLogsFromBigQuery (recruiter-change + CSM-divergence + recruiter-hierarchy-divergence scan)`
  );
  let inorganicHierarchyLogResult = null;
  try {
    inorganicHierarchyLogResult = await syncInorganicHierarchyLogsFromBigQuery({
      // Scan only this trigger's domain table, so one domain's run never touches another's logs.
      sync_domain: domain,
      bq_dataset: bqDataset,
      bq_table: "inorganic_hierarchy_logs",
    });
    logLine(
      `[${label}] inorganic hierarchy log result inserted=${inorganicHierarchyLogResult.inserted} recruiterChangePairs=${inorganicHierarchyLogResult.total} csmDivergences=${inorganicHierarchyLogResult.csmDivergences} recruiterHierarchyDivergences=${inorganicHierarchyLogResult.recruiterHierarchyDivergences} errorBatches=${inorganicHierarchyLogResult.errorBatches} elapsed=${inorganicHierarchyLogResult.elapsed || "n/a"}`
    );
  } catch (inorganicErr) {
    // Non-fatal: the main deal-sheet update already succeeded above; don't fail the whole
    // trigger run over the audit-log scan.
    logError(`[${label}] inorganic hierarchy log scan FAILED (non-fatal)`, inorganicErr);
  }

  logLine(`[${label}] Invoking syncOwnershipChangeLogsFromBigQuery (per-role ownership handover scan)`);
  let ownershipChangeLogResult = null;
  try {
    ownershipChangeLogResult = await syncOwnershipChangeLogsFromBigQuery({
      // Scan only this trigger's domain table, so one domain's run never touches another's logs.
      sync_domain: domain,
      bq_dataset: bqDataset,
      bq_table: "ownership_change_logs",
    });
    logLine(
      `[${label}] ownership change log result inserted=${ownershipChangeLogResult.inserted} changedPairs=${ownershipChangeLogResult.total} alreadyLogged=${ownershipChangeLogResult.alreadyLogged} builtRows=${ownershipChangeLogResult.builtRows} errorBatches=${ownershipChangeLogResult.errorBatches} elapsed=${ownershipChangeLogResult.elapsed || "n/a"}`
    );
  } catch (ownershipErr) {
    // Non-fatal, same as the inorganic scan above.
    logError(`[${label}] ownership change log scan FAILED (non-fatal)`, ownershipErr);
  }

  // Keep ownership_change_logs' placement dates (START_DATE / END_DATE_PREVIOUS_OWNER /
  // OWNERSHIP_EFFECTIVE_DATE) in sync with each placement's CURRENT deal-sheet row. Date changes (e.g. a
  // placement going ENDED / ENDED<30, or START/TENTATIVE edits) happen on THIS update trigger,
  // so the overwrite must run here too — not only on the insert trigger. Runs AFTER the
  // ownership-change scan so freshly-inserted handover rows are re-dated as well. Non-fatal.
  logLine(`[${label}] Invoking syncOwnershipChangeLogEffectiveDatesFromExtensions (placement date sync)`);
  let ownershipEffectiveDateResult = null;
  try {
    ownershipEffectiveDateResult = await syncOwnershipChangeLogEffectiveDatesFromExtensions({
      // Scan only this trigger's domain table, so one domain's run never touches another's logs.
      sync_domain: domain,
      deal_sheet_bq_dataset: bqDataset,
      bq_table: "ownership_change_logs",
      deadline_at_ms: runDeadlineAtMs,
    });
    logLine(
      `[${label}] ownership date sync updated=${ownershipEffectiveDateResult.updated == null ? "n/a" : ownershipEffectiveDateResult.updated} dealSheetUpdated=${ownershipEffectiveDateResult.dealSheetUpdated == null ? "n/a" : ownershipEffectiveDateResult.dealSheetUpdated} elapsed=${ownershipEffectiveDateResult.elapsed || "n/a"}`
    );
  } catch (effErr) {
    logError(`[${label}] ownership date sync FAILED (non-fatal)`, effErr);
  }

  return {
    success: true,
    domain,
    result,
    inorganicHierarchyLog: inorganicHierarchyLogResult,
    liveRecruiterHierarchy,
    ownershipChangeLog: ownershipChangeLogResult,
    ownershipEffectiveDate: ownershipEffectiveDateResult,
  };
}

/**
 * Build a scheduled update trigger bound to one domain.
 * @param {"health"|"canada"|"locums"} domain
 * @param {string} label - exported function name, used as the log prefix
 * @param {string} schedule - cron expression
 */
function buildDealSheetUpdateTrigger(domain, label, schedule) {
  return onSchedule(
    {
      schedule,
      timeZone: "America/New_York",
      region: REGION,
      timeoutSeconds: SCHEDULE_TIMEOUT_SEC,
      memory: SCHEDULE_MEMORY,
    },
    async (event) => {
      logLine(
        `[${label}] Gen2 onSchedule domain=${domain} region=${REGION} timeoutSeconds=${SCHEDULE_TIMEOUT_SEC} scheduleTime=${event.scheduleTime || "n/a"} jobName=${event.jobName || "n/a"}`
      );
      // Same one-run-per-domain rule as the insert trigger above.
      return withTimingAsync(label, async () => {
        const { ran, result } = await withRunLock(
          `update-${domain}`,
          // No runId passed on purpose: acquireRunLock mints a unique one per acquire.
          // event.jobName is identical on every scheduled firing, so deriving the runId from it gave
          // every run the same id — and two runs sharing an id defeat the holder checks in
          // releaseRunLock / refreshRunLock (a finishing run would release its successor's lock).
          { label },
          () => runDealSheetUpdateSyncForDomain(domain, label)
        );
        if (!ran) {
          logLine(
            `[${label}] SKIPPED: another ${domain} update run is still in progress. Its checkpoint resumes where it left off — no work is lost.`
          );
          return { skipped: true, reason: "run already in progress" };
        }
        return result;
      });
    }
  );
}

// Interleaved with the inserts (:00/:10/:20) so each domain runs insert -> ~30m -> update.
// Weekdays only, matching the insert triggers above.
exports.dealSheetSyncUpdateTriggerHealth = buildDealSheetUpdateTrigger(
  "health",
  "dealSheetSyncUpdateTriggerHealth",
  "30 8-19 * * 1-5"
);
exports.dealSheetSyncUpdateTriggerCanada = buildDealSheetUpdateTrigger(
  "canada",
  "dealSheetSyncUpdateTriggerCanada",
  "40 8-19 * * 1-5"
);
exports.dealSheetSyncUpdateTriggerLocums = buildDealSheetUpdateTrigger(
  "locums",
  "dealSheetSyncUpdateTriggerLocums",
  "50 8-19 * * 1-5"
);

/**
 * HTTP: ended / offer-rejected stream (manual only — no Cloud Scheduler from Firebase).
 *
 * Query: `resume` (default true; set `resume=false` to start without reading checkpoint),
 *        `reset_checkpoint=true`, `checkpoint_key` (default `offer-rejected-ended-records`),
 *        `max_pages`, `max_candidates`, `test_limit`, `submittal_codes`, `bq_dataset`,
 *        `dedupe_by_placement_id` (default false; set `true` for legacy single-row-per-placement skip),
 *        `skip_did_not_accept_existing` (default false; set `true` to skip when BQ already has DID NOT ACCEPT),
 *        `checkpoint_use_submittal_page` (default true; set `false` to disable page cursor).
 *
 * BigQuery write path matches scheduled active sync: append-on-change, `ID` UUID, same compare-ignore fields,
 * and `first_insert_placement_status_allowlist` = expanded active list (ENDED etc. allowed on first baseline in ended tables).
 * With default `dedupe_by_placement_id=false`, multiple history rows per placement are possible (like active tables).
 * If you need one row per placement only, pass `dedupe_by_placement_id=true` and do not rely on append-on-change for that placement.
 *
 * Placement filter: DID NOT START, ENDED, ENDED<30, DID NOT ACCEPT; TENTATIVE_END_DATE >= 2026-05-01 UTC.
 * CONTRACT_ID: always null on ended inserts (`skip_contract_id`); allocation only on active insert (`dealSheetSyncTrigger` / `dealSheetSync` HTTP).
 * After deploy, delete the legacy GCP job `firebase-schedule-dealSheetSyncOfferRejectedTrigger-*` if it still exists.
 * To run from Cloud Scheduler, create an HTTP job targeting this function URL (GET/POST).
 */
exports.dealSheetSyncOfferRejected = onRequest(
  {
    region: REGION,
    timeoutSeconds: HTTP_TIMEOUT_SEC,
    memory: HTTP_MEMORY,
  },
  async (req, res) => {
    const wallStartMs = Date.now();
    try {
      const result = await withTimingAsync("dealSheetSyncOfferRejected", async () => {
        const q = req.query || {};
        const submittalCodesRaw =
          typeof q.submittal_codes === "string"
            ? q.submittal_codes.trim()
            : typeof q.organization_submittal_status_code === "string"
              ? q.organization_submittal_status_code.trim()
              : "";
        const bqDatasetRaw = typeof q.bq_dataset === "string" ? q.bq_dataset.trim() : "";
        const resume = q.resume !== "false";
        const resetCheckpoint = q.reset_checkpoint === "true";
        const checkpointKey =
          typeof q.checkpoint_key === "string" && q.checkpoint_key.trim() !== ""
            ? q.checkpoint_key.trim()
            : OFFER_REJECTED_SYNC_CHECKPOINT_KEY;
        const dedupeByPlacementId = q.dedupe_by_placement_id === "true";
        const skipDidNotAcceptExisting = q.skip_did_not_accept_existing === "true";
        const checkpointUseSubmittalPage = q.checkpoint_use_submittal_page !== "false";

        const maxCandidates = parseInt(q.max_candidates || "0", 10);
        const testLimit = parseInt(q.test_limit || "0", 10);
        const maxPages = parseInt(q.max_pages || "0", 10);
        const maxPagesProvided = Object.prototype.hasOwnProperty.call(q, "max_pages");

        logLine(
          `[dealSheetSyncOfferRejected] HTTP Gen2 region=${REGION} timeoutSeconds=${HTTP_TIMEOUT_SEC} method=${req.method} resume=${resume ? "true" : "false"} reset_checkpoint=${resetCheckpoint ? "true" : "false"} checkpoint_key=${checkpointKey} max_pages=${maxPagesProvided ? maxPages || "0" : "none"} max_candidates=${q.max_candidates || "none"} test_limit=${q.test_limit || "none"} submittal_codes=${submittalCodesRaw || "default"} bq_dataset=${bqDatasetRaw || "rr_project_data"} dedupe_by_placement_id=${dedupeByPlacementId ? "true" : "false"} skip_did_not_accept_existing=${skipDidNotAcceptExisting ? "true" : "false"} checkpoint_use_submittal_page=${checkpointUseSubmittalPage ? "true" : "false"}`
        );

        const params = {
          organization_submittal_status_code: submittalCodesRaw || ENDED_BACKFILL_SUBMITTAL_CODES,
          deal_sheet_status_codes: "FINAL",
          resume_from_checkpoint: resume,
          checkpoint_key: checkpointKey,
          clear_checkpoint_on_complete: true,
          dedupe_by_placement_id: dedupeByPlacementId,
          skip_did_not_accept_existing: skipDidNotAcceptExisting,
          bq_dataset: bqDatasetRaw || "rr_project_data",
          use_ended_domain_routing: true,
          checkpoint_use_submittal_page: checkpointUseSubmittalPage,
          generated_uuid_field: "ID",
          append_on_change_by_dealsheet: true,
          compare_ignore_fields: ["ID", "LAST_UPDATED", "IS_REJECTED"],
          first_insert_placement_status_allowlist: ACTIVE_EXPANDED_FIRST_INSERT_PLACEMENT_STATUSES,
          transform_rows_fn: transformOfferRejectedEndedRowsForBigQuery,
          skip_contract_id: true,
        };

        if (resetCheckpoint) params.reset_checkpoint = true;
        if (maxCandidates > 0) params.max_candidates = maxCandidates;
        if (testLimit > 0) params.test_submittal_limit = testLimit;
        if (maxPagesProvided) {
          params.max_pages_provided = true;
          if (maxPages > 0) params.max_pages = maxPages;
        }

        logLine(`[dealSheetSyncOfferRejected] Params object: ${JSON.stringify({ ...params, transform_rows_fn: "[fn]" })}`);
        logLine("[dealSheetSyncOfferRejected] Invoking syncEnrichedDealSheetCandidatesToBigQuery");

        return syncEnrichedDealSheetCandidatesToBigQuery(params);
      });

      const executionTimeMs = Date.now() - wallStartMs;
      logLine(
        `[dealSheetSyncOfferRejected] DONE success inserted=${result.inserted} candidatesProcessed=${result.candidatesProcessed} errorBatches=${result.errorBatches} executionTimeMs=${executionTimeMs}`
      );

      res.status(200).json({
        success: true,
        message: "Offer-rejected ended deal sheet sync completed successfully",
        result,
        executionTimeMs,
      });
    } catch (error) {
      const executionTimeMs = Date.now() - wallStartMs;
      logError(`[dealSheetSyncOfferRejected] FAILED after ${executionTimeMs}ms`, error);

      res.status(500).json({
        success: false,
        error: error.message,
        executionTimeMs,
      });
    }
  }
);

/**
 * Scheduled: rate-change log stream (BigQuery CONTRACT_ID scan).
 * Scans active deal-sheet tables; when latest row per CONTRACT_ID has RATE_CHANGE=YES
 * and a previous row exists, writes OLD/NEW snapshot to ch_rate_change_logs.
 *
 * Runs 4 times on WEEKDAYS ONLY at 08:00 / 11:00 / 14:00 / 17:00 Eastern (every 3 hours).
 * Was every 30 minutes 08:00-19:00 every day (24 runs/day); cut to a 3-hour cadence and Mon-Fri
 * to reduce cost. This is an audit-log scan, not a data path — a longer gap only delays when a
 * rate change is recorded, it never loses one (the scan is idempotent over CONTRACT_ID history).
 */
exports.rateChangeLogSyncTrigger = onSchedule(
  {
    schedule: "0 8,11,14,17 * * 1-5",
    timeZone: "America/New_York",
    region: REGION,
    timeoutSeconds: SCHEDULE_TIMEOUT_SEC,
    memory: SCHEDULE_MEMORY,
  },
  async (event) => {
    logLine(
      `[rateChangeLogSyncTrigger] Gen2 onSchedule region=${REGION} timeoutSeconds=${SCHEDULE_TIMEOUT_SEC} scheduleTime=${event.scheduleTime || "n/a"} jobName=${event.jobName || "n/a"}`
    );

    return withTimingAsync("rateChangeLogSyncTrigger", async () => {
      logLine(
        "[rateChangeLogSyncTrigger] Scheduled (every 30 min Eastern, 8:00 AM–7:30 PM): BQ CONTRACT_ID scan -> ch_rate_change_logs (RATE_CHANGE=YES on latest row); skip existing CONTRACT_ID+OWNERSHIP_EFFECTIVE_DATE"
      );
      logLine("[rateChangeLogSyncTrigger] Invoking syncRateChangeLogsFromBigQuery");

      const result = await syncRateChangeLogsFromBigQuery({
        bq_dataset: "rr_project_data",
        bq_table: "ch_rate_change_logs",
      });

      logLine(
        `[rateChangeLogSyncTrigger] Pipeline result inserted=${result.inserted} total=${result.total} rateChangeYes=${result.rateChangeYes} errorBatches=${result.errorBatches} elapsed=${result.elapsed || "n/a"}`
      );

      return { success: true, result };
    });
  }
);

// Recruiter-reassignment / CSM-divergence audit log (inorganic_hierarchy_logs) is no longer a
// separate schedule — it runs as the last step of dealSheetSyncUpdateTrigger above, right after
// syncExistingActiveDealSheetUpdatesFromBigQuery, on the same invocation/schedule.

/**
 * Scheduled: AITA candidate webhook for Health (see aitaWebhook.js).
 *
 * :50 past each weekday hour, after the Health insert (:00) and update (:30) triggers have written
 * that hour's status changes. Reads cynet_health_deal_sheet only, never touches the sync, and is a
 * no-op until AITA_WEBHOOK_ENABLED=true. One run at a time: two overlapping runs would both see the
 * same new keys and POST them twice.
 */
exports.aitaWebhookSyncTriggerHealth = onSchedule(
  {
    schedule: "50 8-19 * * 1-5",
    timeZone: "America/New_York",
    region: REGION,
    timeoutSeconds: SCHEDULE_TIMEOUT_SEC,
    memory: "512MiB",
  },
  async (event) => {
    logLine(
      `[aitaWebhookSyncTriggerHealth] Gen2 onSchedule region=${REGION} scheduleTime=${event.scheduleTime || "n/a"} jobName=${event.jobName || "n/a"}`
    );
    return withTimingAsync("aitaWebhookSyncTriggerHealth", async () => {
      const { ran, result } = await withRunLock(
        "aita-webhook-health",
        { label: "aitaWebhookSyncTriggerHealth" },
        () => runAitaWebhookSyncHealth()
      );
      if (!ran) {
        logLine("[aitaWebhookSyncTriggerHealth] SKIPPED: previous run still in progress");
        return { skipped: true, reason: "run already in progress" };
      }
      return result;
    });
  }
);

/**
 * HTTP: manual AITA webhook run for Health. ?dry_run=true returns the events a run would send
 * without POSTing or writing the outbox.
 */
exports.aitaWebhookSyncHealth = onRequest(
  {
    region: REGION,
    timeoutSeconds: SCHEDULE_TIMEOUT_SEC,
    memory: "512MiB",
  },
  async (req, res) => {
    const dryRun = String(req.query?.dry_run || "").trim().toLowerCase() === "true";
    try {
      if (dryRun) {
        res.status(200).json({ success: true, result: await runAitaWebhookSyncHealth({ dryRun }) });
        return;
      }
      const { ran, result } = await withRunLock(
        "aita-webhook-health",
        { label: "aitaWebhookSyncHealth" },
        () => runAitaWebhookSyncHealth({ dryRun })
      );
      if (!ran) {
        res.status(409).json({ success: false, error: "run already in progress" });
        return;
      }
      res.status(200).json({ success: true, result });
    } catch (error) {
      logError("[aitaWebhookSyncHealth] FAILED", error);
      res.status(500).json({ success: false, error: error.message });
    }
  }
);

// ---------------------------------------------------------------- Cynet Systems (CEIPAL)

/**
 * Cynet Systems runrate: CEIPAL "Runrate Tool" report -> rr_project_data.cynet_systems_deal_sheet
 * (systemsDealSheetSync.js). ONE trigger (user, 2026-12-10), mode "all":
 *   - a PLACEMENT_ID not yet in the table is inserted (new CONTRACT_ID minted);
 *   - a PLACEMENT_ID already in the table whose CEIPAL columns changed (recruiter, rates, status, ...)
 *     gets a NEW row appended with the latest row's manual columns and CONTRACT_ID carried; the
 *     existing rows are never overwritten.
 * The CEIPAL report period is "Modified On / Today", so each run only reads today's changes.
 * The separate update trigger (dealSheetSyncUpdateTriggerSystems) and the manual HTTP run
 * (systemsDealSheetSync) were removed. CEIPAL is a different API from Nexus, so this runs at :15
 * without sharing a budget with it.
 */
exports.dealSheetSyncTriggerSystems = onSchedule(
  {
    schedule: "15 8-19 * * 1-5",
    timeZone: "America/New_York",
    region: REGION,
    timeoutSeconds: SCHEDULE_TIMEOUT_SEC,
    memory: SCHEDULE_MEMORY,
  },
  async (event) => {
    const label = "dealSheetSyncTriggerSystems";
    const mode = "all";
    logLine(
      `[${label}] Gen2 onSchedule domain=systems mode=${mode} scheduleTime=${event.scheduleTime || "n/a"} jobName=${event.jobName || "n/a"}`
    );
    return withTimingAsync(label, async () => {
      const { ran, result } = await withRunLock(`systems-${mode}`, { label }, () =>
        runSystemsDealSheetSync({ mode, label })
      );
      if (!ran) {
        logLine(`[${label}] SKIPPED: another systems ${mode} run is still in progress.`);
        return { skipped: true, reason: "run already in progress" };
      }
      // Every run also re-checks ENTITY on the rows already stored (entity rules, 2026-12-14). A
      // failure here is logged, not thrown: the CEIPAL rows of this run are already written.
      try {
        result.entityReconcile = await runSystemsEntityReconcile(label);
      } catch (err) {
        logError(`[${label}] entity reconcile failed: ${err?.message || err}`);
      }
      return result;
    });
  }
);

/**
 * Applies a changed entity rule within minutes (2026-12-14). A super admin edits the rules in the RR
 * dashboard (workspaces/{ws}/settings/systemsEntityRules); every 5 minutes this compares the
 * document's updatedAt with the version last applied and, only when it changed, re-checks ENTITY on
 * the rows already in cynet_systems_deal_sheet and all_CS_data_runrate. Otherwise it costs one
 * Firestore read pair and no BigQuery.
 */
exports.systemsEntityRulesWatcher = onSchedule(
  {
    schedule: "*/5 * * * *",
    timeZone: "America/New_York",
    region: REGION,
    timeoutSeconds: 540,
    memory: SCHEDULE_MEMORY,
  },
  async () => {
    const label = "systemsEntityRulesWatcher";
    const { getCheckpointRef } = require("./firestoreWorkspace");
    const rules = await loadEntityRules();
    const marker = (await getCheckpointRef(SYSTEMS_ENTITY_MARKER_KEY).get()).data() || {};
    const current = rules.updatedAt ?? null;
    if (current === (marker.appliedRulesUpdatedAt ?? null) && marker.appliedAt) {
      return { skipped: true, reason: "rules unchanged" };
    }
    logLine(`[${label}] entity rules changed (${marker.appliedRulesUpdatedAt ?? "never applied"} -> ${current ?? "default"}); reconciling`);
    return runSystemsEntityReconcile(label);
  }
);
