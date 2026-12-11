const test = require("node:test");
const assert = require("node:assert/strict");

const config = require("./config");
const { mapPeopleStrongEmployeeRows } = require("./peoplestrongEmployeeDetailsService");

// PS_Portal_Employee_Details gets columns added by hand (the RR dashboard's MOVE_DEPARTMENT_SHEET /
// IS_REJECTED / REJECTION_REASON, and more later). The sync appends through insertAll's load job,
// which leaves a table column the row lacks NULL and, with ignoreUnknownValues, drops a row field
// the table lacks (LAST_UPDATED is always added). Checked live 2026-12-11 against a copy of the
// table with extra columns. These tests keep both halves in place.

test("insertAll load job ignores row fields the table does not have", () => {
  assert.equal(config.bigQuery.ignoreUnknownValues, true);
});

test("PS rows never carry the dashboard's flag columns, so a new sync arrives unflagged", () => {
  const [row] = mapPeopleStrongEmployeeRows({
    root: { EmployeeMaster: { EmployeeMasterData: [{ BasicDetails: { BasicDetail: { "Employee Id": "CY1", EmployeeName: "A" } } }] } },
  });
  for (const column of ["MOVE_DEPARTMENT_SHEET", "IS_REJECTED", "REJECTION_REASON"]) {
    assert.equal(column in row, false, column);
  }
});
