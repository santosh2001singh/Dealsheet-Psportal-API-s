const test = require("node:test");
const assert = require("node:assert/strict");

const {
  resolveNewHireDateForDealRow,
  resolveOfferedDateFromSubmittalNotes,
  applyFtNewHireDateOnFirstInsert,
} = require("./columnMappings");
const { applyNewHireDateFreeze } = require("./bigQueryClient");

// Dec 2026 rule: FT and DID NOT ACCEPT DEAL rows take NEW_HIRE_DATE = earliest OFFERED note
// created_date. FT without OFFERED -> first-insert time; DNA without OFFERED -> OFFER_REJECTED.

const note = (code, created) => ({ org_submittal_status: { code }, created_date: created, modified_date: created });
const OFFERED = note("OFFERED", "2026-12-04T16:14:00Z");
const REJECTED = note("OFFER_REJECTED", "2026-12-08T22:55:30Z");
const BOOKED = note("BOOKED", "2026-12-05T10:00:00Z");

test("earliest OFFERED note created_date", () => {
  assert.equal(
    resolveOfferedDateFromSubmittalNotes([note("OFFERED", "2026-12-06T00:00:00Z"), OFFERED, REJECTED]),
    "2026-12-04T16:14:00Z"
  );
  assert.equal(resolveOfferedDateFromSubmittalNotes([REJECTED, BOOKED]), null);
});

test("DID NOT ACCEPT DEAL -> OFFERED, not the rejection (1476431)", () => {
  assert.equal(
    resolveNewHireDateForDealRow("DEAL", [REJECTED, OFFERED], "DID NOT ACCEPT", null, "CT"),
    "2026-12-04T16:14:00Z"
  );
});

test("DID NOT ACCEPT DEAL without OFFERED -> OFFER_REJECTED fallback", () => {
  assert.equal(
    resolveNewHireDateForDealRow("DEAL", [REJECTED], "DID NOT ACCEPT", null, "CT"),
    "2026-12-08T22:55:30Z"
  );
});

test("FT DEAL -> OFFERED, ignores BOOKED, any status", () => {
  assert.equal(resolveNewHireDateForDealRow("DEAL", [BOOKED, OFFERED], "STARTED", null, "FT"), "2026-12-04T16:14:00Z");
  assert.equal(resolveNewHireDateForDealRow("DEAL", [REJECTED, OFFERED], "DID NOT ACCEPT", null, "FT"), "2026-12-04T16:14:00Z");
});

test("FT DEAL without OFFERED -> null, then first insert stamps the insert time", () => {
  const notes = [note("OFFER_ACCEPTED", "2026-09-15T19:25:08Z"), BOOKED];
  const nhd = resolveNewHireDateForDealRow("DEAL", notes, "STARTED", null, "FT");
  assert.equal(nhd, null);
  const row = applyFtNewHireDateOnFirstInsert(
    { PLACEMENT_TYPE: "FT", DEAL_TYPE: "DEAL", NEW_HIRE_DATE: nhd },
    "2026-09-15T20:02:24.000Z"
  );
  assert.equal(row.NEW_HIRE_DATE, "2026-09-15T20:02:24.000Z");
});

test("FT DEAL with OFFERED keeps it on first insert (no insert-time overwrite)", () => {
  const row = applyFtNewHireDateOnFirstInsert(
    { PLACEMENT_TYPE: "FT", DEAL_TYPE: "DEAL", NEW_HIRE_DATE: "2026-12-04T16:14:00Z" },
    "2026-12-10T00:00:00.000Z"
  );
  assert.equal(row.NEW_HIRE_DATE, "2026-12-04T16:14:00Z");
});

test("CT DEAL STARTED keeps the BOOKED rule", () => {
  assert.equal(resolveNewHireDateForDealRow("DEAL", [OFFERED, BOOKED], "STARTED", null, "CT"), "2026-12-05T10:00:00Z");
});

test("EXTENSION -> null for FT and DNA", () => {
  assert.equal(resolveNewHireDateForDealRow("EXTENSION", [OFFERED], "DID NOT ACCEPT", null, "CT"), null);
  assert.equal(resolveNewHireDateForDealRow("EXTENSION", [OFFERED], "STARTED", null, "FT"), null);
});

test("freeze: DEAL turning DID NOT ACCEPT re-takes OFFERED once over a BOOKED baseline", () => {
  const baseline = { DEAL_TYPE: "DEAL", PLACEMENT_STATUS: "BOOKED", NEW_HIRE_DATE: "2026-12-05T10:00:00Z" };
  const incoming = { DEAL_TYPE: "DEAL", PLACEMENT_STATUS: "DID NOT ACCEPT", NEW_HIRE_DATE: "2026-12-04T16:14:00Z" };
  const out = applyNewHireDateFreeze(incoming, baseline);
  assert.equal(out.frozen, false);
  assert.equal(out.row.NEW_HIRE_DATE, "2026-12-04T16:14:00Z");
});

test("freeze: already-DNA baseline stays frozen", () => {
  const baseline = { DEAL_TYPE: "DEAL", PLACEMENT_STATUS: "DID NOT ACCEPT", NEW_HIRE_DATE: "2026-12-04T16:14:00Z" };
  const incoming = { DEAL_TYPE: "DEAL", PLACEMENT_STATUS: "DID NOT ACCEPT", NEW_HIRE_DATE: "2026-12-01T00:00:00Z" };
  assert.equal(applyNewHireDateFreeze(incoming, baseline).row.NEW_HIRE_DATE, "2026-12-04T16:14:00Z");
});

test("freeze: EXTENSION turning DNA stays frozen", () => {
  const baseline = { DEAL_TYPE: "EXTENSION", PLACEMENT_STATUS: "BOOKED", NEW_HIRE_DATE: "2026-01-01T00:00:00Z" };
  const incoming = { DEAL_TYPE: "EXTENSION", PLACEMENT_STATUS: "DID NOT ACCEPT", NEW_HIRE_DATE: "2026-12-04T16:14:00Z" };
  assert.equal(applyNewHireDateFreeze(incoming, baseline).row.NEW_HIRE_DATE, "2026-01-01T00:00:00Z");
});
