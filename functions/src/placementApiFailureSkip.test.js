const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createFailedIdsByKind,
  collectPlacementApiFailureKinds,
} = require("./api/dealSheetEnricher");

/**
 * Placement 1473391, 2026-11-25: the termination-details call got an edge HTML 403 at 00:49 UTC, the
 * row was built with TERMINATION_REASON = null, and the update loop appended "Compliance -> null".
 * The next good run (13:46 UTC) appended "null -> Compliance". A failed lookup is not "no data":
 * the row must be skipped for that run, never written with the blank.
 */

test("a clean placement has no failures", () => {
  const failedIdsByKind = createFailedIdsByKind();
  assert.deepEqual(
    collectPlacementApiFailureKinds({ placementId: "1473391", overtimeId: "7", failedIdsByKind }),
    []
  );
});

test("a failed termination lookup skips that placement only", () => {
  const failedIdsByKind = createFailedIdsByKind();
  failedIdsByKind.term.add("1473391");
  assert.deepEqual(
    collectPlacementApiFailureKinds({ placementId: "1473391", failedIdsByKind }),
    ["term:1473391"]
  );
  assert.deepEqual(collectPlacementApiFailureKinds({ placementId: "1425918", failedIdsByKind }), []);
});

test("a failed submittal-notes lookup skips the placement (NEW_HIRE_DATE / SUBMISSION_DATE)", () => {
  const failedIdsByKind = createFailedIdsByKind();
  failedIdsByKind.notes.add("1473391");
  assert.deepEqual(
    collectPlacementApiFailureKinds({ placementId: 1473391, failedIdsByKind }),
    ["notes:1473391"]
  );
});

test("a failed billing-overtime lookup skips the row", () => {
  const failedIdsByKind = createFailedIdsByKind();
  failedIdsByKind.overtime.add("7");
  assert.deepEqual(
    collectPlacementApiFailureKinds({ placementId: null, overtimeId: " 7 ", failedIdsByKind }),
    ["overtime:7"]
  );
  assert.deepEqual(
    collectPlacementApiFailureKinds({ placementId: null, overtimeId: null, failedIdsByKind }),
    []
  );
});

test("every failure on the placement is reported", () => {
  const failedIdsByKind = createFailedIdsByKind();
  failedIdsByKind.notes.add("1473391");
  failedIdsByKind.term.add("1473391");
  assert.deepEqual(
    collectPlacementApiFailureKinds({ placementId: "1473391", failedIdsByKind }),
    ["notes:1473391", "term:1473391"]
  );
});

test("a missing placement id never matches", () => {
  const failedIdsByKind = createFailedIdsByKind();
  failedIdsByKind.term.add("");
  assert.deepEqual(collectPlacementApiFailureKinds({ placementId: null, failedIdsByKind }), []);
});
