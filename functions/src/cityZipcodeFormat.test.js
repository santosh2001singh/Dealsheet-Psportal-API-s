const test = require("node:test");
const assert = require("node:assert/strict");
const { mapClientToBq, canonicalCityZipcode } = require("./columnMappings");
const { hasBusinessColumnChanges } = require("./bigQueryClient");

test("CITY_ZIPCODE is written as 'City, Zip'", () => {
  const row = mapClientToBq({ name: "X", zipcode_data: { zipcode: "10016", city: "New York City", state_code: "NY" } });
  assert.equal(row.CITY_ZIPCODE, "New York City, 10016");
  assert.equal(mapClientToBq({ zipcode_data: { zipcode: "10016" } }).CITY_ZIPCODE, "10016");
  assert.equal(mapClientToBq({ zipcode_data: { city: "Sechelt" } }).CITY_ZIPCODE, "Sechelt");
  assert.equal(mapClientToBq({ zipcode_data: {} }).CITY_ZIPCODE, null);
});

test("old zip-first values canonicalise to 'City, Zip'", () => {
  assert.equal(canonicalCityZipcode("10016 New York City"), "New York City, 10016");
  assert.equal(canonicalCityZipcode("V0K2E0 100 Mile House"), "100 Mile House, V0K2E0");
  assert.equal(canonicalCityZipcode("L5L 0B9 Mississauga"), "Mississauga, L5L 0B9");
  assert.equal(canonicalCityZipcode("8629 Trenton"), "Trenton, 8629");
  assert.equal(canonicalCityZipcode("Unknown Sechelt"), "Sechelt, Unknown");
  // Left alone: already City, Zip; zip or city only; a zip-less city starting with digits.
  for (const v of ["New York City, 10016", "10016", "Unknown", "100 Mile House", "Remote - CA", null]) {
    assert.equal(canonicalCityZipcode(v), v);
  }
});

test("format change alone is not a business change", () => {
  const base = { DEAL_TYPE: "DEAL", PLACEMENT_STATUS: "STARTED" };
  assert.equal(
    hasBusinessColumnChanges({ ...base, CITY_ZIPCODE: "New York City, 10016" }, { ...base, CITY_ZIPCODE: "10016 New York City" }),
    false,
  );
  assert.equal(
    hasBusinessColumnChanges({ ...base, CITY_ZIPCODE: "Boston, 02115" }, { ...base, CITY_ZIPCODE: "10016 New York City" }),
    true,
  );
});
