"use strict";

/**
 * DID NOT ACCEPT backup insert (health only, Dec 2026).
 *
 * The health insert trigger lists Nexus submittals with start_date_from=2026-01-01. Once an offer
 * is rejected Nexus blanks the submittal's start_date, so a placement rejected BEFORE it ever
 * reached the deal sheet table is never returned by that list (e.g. 1475067: Offered then
 * Offer Rejected 13 seconds later).
 *
 * This backup lists OFFER_REJECTED submittals by created_date_from instead, keeps only the ones
 * whose start_date is blank, and inserts the placement when its PLACEMENT_ID is not already in
 * BigQuery. START_DATE is then taken from the job, the normal DID NOT ACCEPT rule
 * (resolveStartAndOfferTimeDates). Insert only: existing rows are left to the update trigger.
 */

/** Fixed lower bound on the submittal's created_date (user decision 2026-12-03). */
const DNA_BACKUP_CREATED_DATE_FROM = "2026-11-01";
const DNA_BACKUP_SUBMITTAL_CODES = "OFFER_REJECTED";
const DNA_BACKUP_FIRST_INSERT_PLACEMENT_STATUSES = "DID NOT ACCEPT";

/**
 * True when the Nexus job-submittal row has no start_date (null / blank).
 * @param {object} submittal - one row from /api/job-submittals/
 */
function isBlankStartDateSubmittal(submittal) {
  if (!submittal || typeof submittal !== "object") return false;
  const v = submittal.start_date;
  return v == null || String(v).trim() === "";
}

/**
 * Params for syncEnrichedDealSheetCandidatesToBigQuery.
 * No start_date_from / transform_rows_fn / min_start_date_ms: those are the filters this backup
 * exists to get around.
 */
function buildDidNotAcceptBackupSyncParams() {
  return {
    sync_domain: "health",
    organization_submittal_status_code: DNA_BACKUP_SUBMITTAL_CODES,
    submittal_created_date_from: DNA_BACKUP_CREATED_DATE_FROM,
    submittal_row_filter_fn: isBlankStartDateSubmittal,
    only_new_deal_sheets: true,
    skip_existing_deal_sheet_or_placement: true,
    reject_if_existing_deal_sheet_or_placement: true,
    dedupe_by_placement_id: false,
    bq_dataset: "rr_project_data",
    generated_uuid_field: "ID",
    append_on_change_by_dealsheet: false,
    compare_ignore_fields: ["ID", "LAST_UPDATED", "IS_REJECTED"],
    first_insert_placement_status_allowlist: DNA_BACKUP_FIRST_INSERT_PLACEMENT_STATUSES,
    deal_sheet_status_codes: "FINAL,VERBAL",
  };
}

module.exports = {
  DNA_BACKUP_CREATED_DATE_FROM,
  DNA_BACKUP_SUBMITTAL_CODES,
  DNA_BACKUP_FIRST_INSERT_PLACEMENT_STATUSES,
  isBlankStartDateSubmittal,
  buildDidNotAcceptBackupSyncParams,
};
