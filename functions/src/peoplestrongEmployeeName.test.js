const test = require("node:test");
const assert = require("node:assert/strict");

const { mapPeopleStrongEmployeeRows } = require("./peoplestrongEmployeeDetailsService");

function payload(detail) {
  return { root: { EmployeeMaster: { EmployeeMasterData: [{ BasicDetails: { BasicDetail: detail } }] } } };
}

test("Employee_Name is PeopleStrong EmployeeName as-is (middle name kept, no first+last concat)", () => {
  const [row] = mapPeopleStrongEmployeeRows(
    payload({ "Employee Id": "CY5930", FirstName: "VISHAL", MiddleName: "SINGH", LastName: "THAKUR", EmployeeName: "VISHAL SINGH THAKUR" })
  );
  assert.equal(row.Employee_Name, "VISHAL SINGH THAKUR");
  assert.equal(row.first_name, "VISHAL");
  assert.equal(row.last_name, "THAKUR");
});

test("Employee_Name is null when EmployeeName is blank — first/last are not concatenated", () => {
  const [row] = mapPeopleStrongEmployeeRows(payload({ "Employee Id": "CY1", FirstName: "A", LastName: "B", EmployeeName: "  " }));
  assert.equal(row.Employee_Name, null);
});

test("goes_by_name comes from PeopleStrong nickname; blank -> null", () => {
  const [withNick] = mapPeopleStrongEmployeeRows(payload({ "Employee Id": "CY785", EmployeeName: "Harprakash", nickname: " Monty Rajput " }));
  assert.equal(withNick.goes_by_name, "Monty Rajput");
  const [blank] = mapPeopleStrongEmployeeRows(payload({ "Employee Id": "CY5975", EmployeeName: "NISHTHA JAISWAL", nickname: "" }));
  assert.equal(blank.goes_by_name, null);
});
