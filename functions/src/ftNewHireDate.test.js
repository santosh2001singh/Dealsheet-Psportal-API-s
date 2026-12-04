const test = require("node:test");
const assert = require("node:assert");
const {
  resolveNewHireDateForDealRow,
  applyFtNewHireDateOnFirstInsert,
} = require("./columnMappings");

const BOOKED = [{ org_submittal_status: { code: "BOOKED" }, modified_date: "2026-11-02T10:00:00Z" }];
const TS = "2026-12-04T09:30:00.000Z";

test("FT DEAL ignores the BOOKED note in enrich", () => {
  assert.strictEqual(resolveNewHireDateForDealRow("DEAL", BOOKED, "STARTED", null, "FT"), null);
  assert.strictEqual(resolveNewHireDateForDealRow("DEAL", BOOKED, "DID NOT ACCEPT", null, " ft "), null);
});

test("CT DEAL keeps the BOOKED rule", () => {
  assert.strictEqual(
    resolveNewHireDateForDealRow("DEAL", BOOKED, "STARTED", null, "CT"),
    "2026-11-02T10:00:00Z"
  );
  assert.strictEqual(
    resolveNewHireDateForDealRow("DEAL", BOOKED, "STARTED", null),
    "2026-11-02T10:00:00Z"
  );
});

test("FT DEAL first insert stamps the insert time", () => {
  const row = applyFtNewHireDateOnFirstInsert(
    { PLACEMENT_TYPE: "FT", DEAL_TYPE: "DEAL", PLACEMENT_STATUS: "STARTED", NEW_HIRE_DATE: null },
    TS
  );
  assert.strictEqual(row.NEW_HIRE_DATE, TS);
});

test("FT update-append is never re-stamped", () => {
  const row = { PLACEMENT_TYPE: "FT", DEAL_TYPE: "DEAL", NEW_HIRE_DATE: null, __CARRIED_FORWARD_UPDATE: true };
  assert.strictEqual(applyFtNewHireDateOnFirstInsert(row, TS).NEW_HIRE_DATE, null);
});

test("FT row that already has a value (ended inherit from active) keeps it", () => {
  const row = { PLACEMENT_TYPE: "FT", DEAL_TYPE: "DEAL", NEW_HIRE_DATE: "2026-08-19T00:00:00Z" };
  assert.strictEqual(applyFtNewHireDateOnFirstInsert(row, TS).NEW_HIRE_DATE, "2026-08-19T00:00:00Z");
});

test("CT and FT EXTENSION rows are untouched", () => {
  assert.strictEqual(
    applyFtNewHireDateOnFirstInsert({ PLACEMENT_TYPE: "CT", DEAL_TYPE: "DEAL", NEW_HIRE_DATE: null }, TS).NEW_HIRE_DATE,
    null
  );
  assert.strictEqual(
    applyFtNewHireDateOnFirstInsert({ PLACEMENT_TYPE: "FT", DEAL_TYPE: "EXTENSION", NEW_HIRE_DATE: null }, TS).NEW_HIRE_DATE,
    null
  );
});
