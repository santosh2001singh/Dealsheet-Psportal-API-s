"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  isBlankStartDateSubmittal,
  buildDidNotAcceptBackupSyncParams,
} = require("./didNotAcceptBackup");

test("blank start_date submittals are kept, dated ones dropped", () => {
  assert.equal(isBlankStartDateSubmittal({ id: 1475067, start_date: null }), true);
  assert.equal(isBlankStartDateSubmittal({ id: 1, start_date: "" }), true);
  assert.equal(isBlankStartDateSubmittal({ id: 1 }), true);
  assert.equal(isBlankStartDateSubmittal({ id: 1, start_date: "2026-12-14" }), false);
  assert.equal(isBlankStartDateSubmittal(null), false);
});

test("backup params: OFFER_REJECTED by created date, insert-only, no start-date filters", () => {
  const p = buildDidNotAcceptBackupSyncParams();
  assert.equal(p.sync_domain, "health");
  assert.equal(p.organization_submittal_status_code, "OFFER_REJECTED");
  assert.equal(p.submittal_created_date_from, "2026-11-01");
  assert.equal(p.submittal_row_filter_fn, isBlankStartDateSubmittal);
  assert.equal(p.only_new_deal_sheets, true);
  assert.equal(p.skip_existing_deal_sheet_or_placement, true);
  assert.equal(p.append_on_change_by_dealsheet, false);
  assert.equal(p.first_insert_placement_status_allowlist, "DID NOT ACCEPT");
  assert.equal(p.deal_sheet_status_codes, "FINAL,VERBAL");
  assert.equal(p.submittal_start_date_from, undefined);
  assert.equal(p.min_start_date_ms, undefined);
  assert.equal(p.transform_rows_fn, undefined);
});
