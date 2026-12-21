const test = require("node:test");
const assert = require("node:assert/strict");

const {
  TRACKED_COLUMNS,
  LOG_TABLE_SCHEMA,
  STAGING_TABLE_SCHEMA,
  clientStatusLabel,
  easternDateString,
  mapNexusClientRow,
  mapNexusOfferingRow,
  mapNexusUser,
  buildFinalizeSql,
  fetchMany,
  runNexusClientLogsSync,
} = require("./nexusClientLogsService");

const CLIENT = {
  id: 3918220,
  name: "Federal Correctional Complex Yazoo City",
  zipcode_data: { zipcode: "39194", city: "Yazoo City", state_code: "MS" },
  parent_client: { id: 3917639, name: "Department of Veterans Affairs - ES" },
  primary_division: { id: 899, name: "Federal" },
  org_client_status: 324,
};

const OFFERING = {
  id: 10246437,
  client: 3918220,
  offering: "ALLIED",
  sub_offering: "RADIOLOGY",
  client_setting_type: { id: 447, value: "Federal Direct" },
  msp: { id: 553, name: "EGA Associates" },
  sales_rep: 2845139,
  secondary_sales_rep: null,
  permanent_sales_rep: 2845139,
};

test("client row uses the deal sheet's client columns and logic", () => {
  assert.deepEqual(mapNexusClientRow(CLIENT), {
    CLIENT_ID: 3918220,
    FACILITY_NAME: "Federal Correctional Complex Yazoo City",
    CITY_ZIPCODE: "Yazoo City, 39194",
    CLIENT_STATE: "MS",
    REGION: "South East",
    NEXUS_PARENT_CLIENT_ID: 3917639,
    PARENT_CLIENT_NAME: "Department of Veterans Affairs - ES",
    CLIENT_STATUS_ID: 324,
    CLIENT_STATUS: "Active",
    PRIMARY_DIVISION: "Federal",
  });
});

test("a client with no parent is its own parent, as on the deal sheet", () => {
  const row = mapNexusClientRow({ ...CLIENT, parent_client: null });
  assert.equal(row.NEXUS_PARENT_CLIENT_ID, 3918220);
  assert.equal(row.PARENT_CLIENT_NAME, "Federal Correctional Complex Yazoo City");
});

test("client status: known ids get a label, anything else keeps its raw id", () => {
  assert.equal(clientStatusLabel(324), "Active");
  assert.equal(clientStatusLabel(325), "Prospect");
  assert.equal(clientStatusLabel(326), "Pending");
  assert.equal(clientStatusLabel(327), "Inactive");
  assert.equal(clientStatusLabel(806), "On Hold");
  assert.equal(clientStatusLabel(999), "999");
  assert.equal(clientStatusLabel(null), null);
});

test("offering row: MSP, line of business, client type and rep ids", () => {
  assert.deepEqual(mapNexusOfferingRow(OFFERING), {
    OFFERING_ROW_ID: 10246437,
    OFFERING: "ALLIED",
    SUB_OFFERING: "RADIOLOGY",
    MSP_ID: 553,
    MSP_NAME: "EGA Associates",
    LINE_OF_BUSINESS: "EGA Associates",
    CLIENT_TYPE: "Federal Direct",
    SALES_REP_ID: 2845139,
    SECONDARY_SALES_REP_ID: null,
    PERMANENT_SALES_REP_ID: 2845139,
  });
});

test("an offering without MSP leaves the MSP columns blank", () => {
  const row = mapNexusOfferingRow({ ...OFFERING, msp: null, sub_offering: "" });
  assert.equal(row.MSP_ID, null);
  assert.equal(row.MSP_NAME, null);
  assert.equal(row.LINE_OF_BUSINESS, null);
  assert.equal(row.SUB_OFFERING, null);
});

test("user -> name and email", () => {
  assert.deepEqual(
    mapNexusUser({ first_name: "Kaycee", last_name: "Turner", email: "k@example.com" }),
    { name: "Kaycee Turner", email: "k@example.com" }
  );
  assert.deepEqual(mapNexusUser({}), { name: null, email: null });
});

test("rep names and emails never open a new history row", () => {
  for (const col of TRACKED_COLUMNS) {
    assert.ok(!/_NAME$|_EMAIL$/.test(col) || ["FACILITY_NAME", "PARENT_CLIENT_NAME", "MSP_NAME"].includes(col), col);
  }
  assert.ok(TRACKED_COLUMNS.includes("SALES_REP_ID"));
  assert.ok(!TRACKED_COLUMNS.includes("SALES_REP_NAME"));
});

test("history table has the 33 agreed columns; staging carries every tracked column", () => {
  assert.equal(LOG_TABLE_SCHEMA.length, 33);
  const staging = new Set(STAGING_TABLE_SCHEMA.map((c) => c.name));
  for (const col of TRACKED_COLUMNS) assert.ok(staging.has(col), col);
});

test("eastern date rolls over at midnight New York time, not UTC", () => {
  // 2026-12-18 03:30 UTC is still 2026-12-17 in New York.
  assert.equal(easternDateString(Date.UTC(2026, 11, 18, 3, 30)), "2026-12-17");
  assert.equal(easternDateString(Date.UTC(2026, 11, 18, 15, 0)), "2026-12-18");
});

test("finalize SQL escapes user names and inlines an empty user list safely", () => {
  const sql = buildFinalizeSql("2026-12-17", new Map([[1, { name: "O'Brien", email: null }]]), "2026-12-17T15:00:00.000Z");
  assert.match(sql, /'O\\'Brien'/);
  assert.match(sql, /BEGIN TRANSACTION;[\s\S]*COMMIT TRANSACTION;/);
  const empty = buildFinalizeSql("2026-12-17", new Map(), "2026-12-17T15:00:00.000Z");
  assert.match(empty, /ARRAY<STRUCT<ID INT64, NAME STRING, EMAIL STRING>>\[\]/);
});

test("a run already DONE today does nothing", async () => {
  const calls = [];
  const out = await runNexusClientLogsSync(
    { runDate: "2026-12-17" },
    {
      checkpoint: { get: async () => ({ runDate: "2026-12-17", phase: "DONE" }), set: async (v) => v },
      bigquery: { createQueryJob: async () => { calls.push("query"); return [{ getQueryResults: async () => [[]] }]; } },
    }
  );
  assert.equal(out.skipped, true);
  assert.deepEqual(calls, []);
});

test("script variables never share a name with a table column (BigQuery names are case-insensitive)", () => {
  const sql = buildFinalizeSql("2026-12-17", new Map(), "2026-12-17T15:00:00.000Z");
  const columns = new Set([...LOG_TABLE_SCHEMA, ...STAGING_TABLE_SCHEMA].map((c) => c.name.toUpperCase()));
  const declared = [...sql.matchAll(/DECLARE\s+(\w+)/g)].map((m) => m[1].toUpperCase());
  assert.ok(declared.length > 0);
  for (const name of declared) assert.ok(!columns.has(name), `variable ${name} shadows a column`);
});

const throttle403 = () => new Error("HTTP 403 Forbidden | <!doctype html><title>403</title>403 Forbidden");

function fetchStub(failUntil) {
  // failUntil: url -> number of calls that 403 before it succeeds
  const calls = [];
  const sleeps = [];
  const seen = {};
  return {
    calls,
    sleeps,
    deps: {
      getNexusAccessToken: async () => "t",
      sleep: async (ms) => sleeps.push(ms),
      nexusGetJson: async (url) => {
        calls.push(url);
        seen[url] = (seen[url] || 0) + 1;
        if (seen[url] <= (failUntil[url] || 0)) throw throttle403();
        return { url };
      },
    },
  };
}

test("throttle: cools down, then retries only the URLs that failed", async () => {
  const { calls, sleeps, deps } = fetchStub({ u2: 1 });
  const out = await fetchMany(["u1", "u2", "u3"], deps);
  assert.deepEqual(calls, ["u1", "u2", "u3", "u2"]);
  assert.ok(sleeps.includes(15000), "cooled down before retrying");
  assert.deepEqual(out.map((r) => r.ok), [true, true, true]);
});

test("throttle: still refused after the cooldown -> stops retrying, returns failures, no throw", async () => {
  const { calls, deps } = fetchStub({ u1: 9, u2: 9 });
  const out = await fetchMany(["u1", "u2", "u3"], deps);
  // u1 retried once and refused again, so u2 is not hammered; both left for the RETRY phase.
  assert.deepEqual(calls, ["u1", "u2", "u3", "u1"]);
  assert.deepEqual(out.map((r) => r.ok), [false, false, true]);
});

test("throttle: concurrency halves for the next waves and climbs back after clean waves", async () => {
  const urls = Array.from({ length: 15 + 8 + 8 * 20 + 10 }, (_, k) => `u${k}`);
  const pace = { concurrency: 15, cleanWaves: 0, throttles: 0 };
  const waveSizes = [];
  let inWave = 0;
  const { deps } = fetchStub({ u0: 1 });
  const getOnce = deps.nexusGetJson;
  deps.nexusGetJson = async (url) => {
    inWave++;
    return getOnce(url);
  };
  deps.sleep = async () => {
    if (inWave) waveSizes.push(inWave);
    inWave = 0;
  };
  await fetchMany(urls, { ...deps, pace });
  assert.equal(pace.throttles, 1);
  assert.equal(waveSizes[0], 15);
  assert.equal(waveSizes[2], 8, "halved after the throttled wave (15 -> 8)");
  assert.ok(waveSizes.includes(10), "back up by 2 after 20 clean waves");
});

test("non-transient failure (404) is returned as is, without a cooldown or retry", async () => {
  const sleeps = [];
  let calls = 0;
  const notFound = Object.assign(new Error("HTTP 404"), { response: { status: 404, data: { detail: "Not found." } } });
  const out = await fetchMany(["u1"], {
    getNexusAccessToken: async () => "t",
    sleep: async (ms) => sleeps.push(ms),
    nexusGetJson: async () => {
      calls++;
      throw notFound;
    },
  });
  assert.equal(calls, 1);
  assert.deepEqual(sleeps, []);
  assert.equal(out[0].ok, false);
  assert.equal(out[0].error, notFound);
});

test("finalize: a recovered client leaves the excluded list", () => {
  const sql = buildFinalizeSql("2026-12-17", new Map(), "2026-12-17T15:00:00.000Z");
  const excludes = sql.match(/ROW_KIND = 'FAILED'[\s\S]{0,200}?EXCEPT DISTINCT[\s\S]{0,200}?ROW_KIND = 'RECOVERED'/g) || [];
  assert.equal(excludes.length, 2);
});
