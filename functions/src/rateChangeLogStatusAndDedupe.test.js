const test = require("node:test");
const assert = require("node:assert/strict");

const {
  rateChangeLogTransitionsMatch,
  insertRateChangeLogBatch,
  refreshRateChangeLogPlacementStatus,
} = require("./bigQueryClient");

// Placement 1470148: logged once at 2027-02-02 before the Oct 2026 columns existed (GP%, GM_OT, OT
// empty), and again at 2026-11-15 after the previous placement's tentative end moved.
const legacy1470148 = {
  PLACEMENT_ID: { value: "1470148" },
  CONTRACT_ID: "CHC22628",
  RATE_CHANGE_EFFECTIVE_DATE: { value: "2027-02-02" },
  OLD_FINAL_PAY_RATE: 76.28,
  NEW_FINAL_PAY_RATE: 75.07,
  OLD_FINAL_COST: 82.38,
  NEW_FINAL_COST: 81.08,
  OLD_BILL_RATE: 95,
  NEW_BILL_RATE: 95,
  OLD_NET_MARGIN: 6.45,
  NEW_NET_MARGIN: 7.75,
  OLD_ADDITIONAL_BONUS: 0,
  NEW_ADDITIONAL_BONUS: 400,
  OLD_GP_PERCENTAGE: null,
  NEW_GP_PERCENTAGE: null,
  OLD_OT_RATE: null,
  NEW_OT_RATE: null,
};

function newRow(overrides = {}) {
  return {
    RATE_CHANGE: "YES",
    PLACEMENT_ID: 1470148,
    CONTRACT_ID: "CHC22628",
    RATE_CHANGE_EFFECTIVE_DATE: "2026-11-15",
    OLD_FINAL_PAY_RATE: 76.28,
    NEW_FINAL_PAY_RATE: 75.07,
    OLD_FINAL_COST: 82.38,
    NEW_FINAL_COST: 81.08,
    OLD_BILL_RATE: 95,
    NEW_BILL_RATE: 95,
    OLD_NET_MARGIN: 6.45,
    NEW_NET_MARGIN: 7.75,
    OLD_ADDITIONAL_BONUS: 0,
    NEW_ADDITIONAL_BONUS: 400,
    OLD_GP_PERCENTAGE: 6.93,
    NEW_GP_PERCENTAGE: 8.47,
    OLD_OT_RATE: 85,
    NEW_OT_RATE: 70,
    ...overrides,
  };
}

test("same placement + same OLD/NEW rates = same transition, even with another date and pre-Oct blanks", () => {
  assert.equal(rateChangeLogTransitionsMatch(newRow(), legacy1470148), true);
});

test("float noise does not split a transition", () => {
  assert.equal(
    rateChangeLogTransitionsMatch(newRow({ NEW_NET_MARGIN: 7.749999999 }), newRow()),
    true
  );
});

test("a different rate (OT 43.8 -> 70 vs 70 -> 70) is a different transition", () => {
  assert.equal(
    rateChangeLogTransitionsMatch(newRow({ OLD_OT_RATE: 70 }), newRow()),
    false
  );
});

test("another placement never matches", () => {
  assert.equal(rateChangeLogTransitionsMatch(newRow({ PLACEMENT_ID: 1463094 }), newRow()), false);
});

test("rows with no comparable rates never match", () => {
  assert.equal(
    rateChangeLogTransitionsMatch({ PLACEMENT_ID: 1 }, { PLACEMENT_ID: 1 }),
    false
  );
});

test("insert skips a row whose transition is already logged under another date", async () => {
  let inserted = null;
  const result = await insertRateChangeLogBatch(
    [newRow({ RATE_CHANGE_EFFECTIVE_DATE: "2026-12-14" }), newRow({ PLACEMENT_ID: 1500000, CONTRACT_ID: "CHC1" })],
    0,
    {
      skipExistingRateChangeLogs: true,
      fetchExistingIndex: async () => ({
        keys: new Set(["CHC22628|2026-11-15"]),
        byPlacement: new Map([["1470148", [legacy1470148, newRow()]]]),
      }),
      insertAllFn: async (rows) => {
        inserted = rows;
        return { inserted: rows.length, attempted: rows.length, errors: [] };
      },
    }
  );
  assert.equal(result.inserted, 1);
  assert.deepEqual(inserted.map((r) => r.PLACEMENT_ID), [1500000]);
});

test("insert drops a same-transition duplicate inside one batch", async () => {
  let inserted = null;
  await insertRateChangeLogBatch(
    [newRow(), newRow({ RATE_CHANGE_EFFECTIVE_DATE: "2027-02-02" })],
    0,
    {
      insertAllFn: async (rows) => {
        inserted = rows;
        return { inserted: rows.length, attempted: rows.length, errors: [] };
      },
    }
  );
  assert.equal(inserted.length, 1);
  assert.equal(inserted[0].RATE_CHANGE_EFFECTIVE_DATE, "2026-11-15");
});

test("status refresh: latest row per placement from active + ended Health, never Canada/Locums, never blank", async () => {
  let sql = "";
  const updated = await refreshRateChangeLogPlacementStatus({
    runDml: async (q) => {
      sql = q;
      return 7;
    },
  });
  assert.equal(updated, 7);
  assert.match(sql, /UPDATE `[^`]+\.ch_rate_change_logs` l/);
  assert.match(sql, /cynet_health_deal_sheet/);
  assert.match(sql, /cynet_health_ended_deal_sheet/);
  assert.doesNotMatch(sql, /canada/);
  assert.doesNotMatch(sql, /locums/);
  assert.match(sql, /PARTITION BY pid ORDER BY LAST_UPDATED DESC/);
  assert.match(sql, /NULLIF\(TRIM\(cur\.PLACEMENT_STATUS\), ''\) IS NOT NULL/);
});
