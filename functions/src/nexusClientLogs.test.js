const test = require("node:test");
const assert = require("node:assert/strict");

const {
  TRACKED_COLUMNS,
  PLACEHOLDER_COLUMNS,
  COLUMNS_VERSION,
  SEED_COLUMNS,
  seedColumnsSince,
  LOG_TABLE_SCHEMA,
  STAGING_TABLE_SCHEMA,
  CONTACTS_TABLE_SCHEMA,
  CONTACTS_STAGING_TABLE_SCHEMA,
  mapNexusContactRow,
  buildContactsFinalizeSql,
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
  zipcode_data: { zipcode: "39194", city: "Yazoo City", state_code: "MS", iso_country_code: "US" },
  parent_client: { id: 3917639, name: "Department of Veterans Affairs - ES" },
  primary_division: { id: 899, name: "Federal" },
  org_client_status: 324,
  address_1: " 5615 Highpoint Drive ",
  address_2: "Suite 200",
  created_date: "2024-06-12T21:51:53Z",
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
  vms_name: "GNWL(D)",
  vms_fee: "3.00",
  contract_date: "2024-07-01",
  contract_expiration_date: "2027-07-01",
  work_week: null,
};

test("client row uses the deal sheet's client columns and logic", () => {
  assert.deepEqual(mapNexusClientRow(CLIENT), {
    CLIENT_ID: 3918220,
    FACILITY_NAME: "Federal Correctional Complex Yazoo City",
    CLIENT_STATE: "MS",
    REGION: "South East",
    NEXUS_PARENT_CLIENT_ID: 3917639,
    PARENT_CLIENT_NAME: "Department of Veterans Affairs - ES",
    CLIENT_STATUS_ID: 324,
    CLIENT_STATUS: "Active",
    PRIMARY_DIVISION: "Federal",
    CLIENT_ADDRESS: "5615 Highpoint Drive, Suite 200",
    CLIENT_CREATED_DATE: "2024-06-12",
    ADDRESS_LINE_1: "5615 Highpoint Drive",
    ADDRESS_LINE_2: "Suite 200",
    CITY: "Yazoo City",
    ZIPCODE: "39194",
    COUNTRY: "US",
  });
});

test("city / zip / country come from zipcode_data, the client's own city / zip only as a fallback", () => {
  const row = mapNexusClientRow({ ...CLIENT, zipcode_data: null, city: "Neenah", zip: "54956" });
  assert.equal(row.CITY, "Neenah");
  assert.equal(row.ZIPCODE, "54956");
  assert.equal(row.COUNTRY, null);
});

test("client address drops a blank second line; no address or created date stays blank", () => {
  assert.equal(mapNexusClientRow({ ...CLIENT, address_2: "" }).CLIENT_ADDRESS, "5615 Highpoint Drive");
  const bare = mapNexusClientRow({ ...CLIENT, address_1: null, address_2: " ", created_date: null });
  assert.equal(bare.CLIENT_ADDRESS, null);
  assert.equal(bare.CLIENT_CREATED_DATE, null);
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

test("offering row: MSP, line of business = type of client, VMS, MSP fee, contract dates, rep ids", () => {
  assert.deepEqual(mapNexusOfferingRow(OFFERING), {
    OFFERING_ROW_ID: 10246437,
    OFFERING: "ALLIED",
    SUB_OFFERING: "RADIOLOGY",
    MSP_ID: 553,
    MSP_NAME: "EGA Associates",
    LINE_OF_BUSINESS: "Federal Direct",
    CLIENT_TYPE: "Federal Direct",
    SALES_REP_ID: 2845139,
    SECONDARY_SALES_REP_ID: null,
    PERMANENT_SALES_REP_ID: 2845139,
    VMS_NAME: "GNWL(D)",
    MSP_FEE: "3.00",
    CLIENT_START_DATE: "2024-07-01",
    CLIENT_END_DATE: "2027-07-01",
    WORK_WEEK: null,
  });
});

test("an offering without MSP leaves the MSP columns blank but keeps its type of client", () => {
  const row = mapNexusOfferingRow({ ...OFFERING, msp: null, sub_offering: "" });
  assert.equal(row.MSP_ID, null);
  assert.equal(row.MSP_NAME, null);
  assert.equal(row.LINE_OF_BUSINESS, "Federal Direct");
  assert.equal(row.SUB_OFFERING, null);
});

test("a fee that is not a number and missing dates stay blank", () => {
  const row = mapNexusOfferingRow({ ...OFFERING, vms_fee: "n/a", contract_date: "", contract_expiration_date: null, client_setting_type: null });
  assert.equal(row.MSP_FEE, null);
  assert.equal(row.CLIENT_START_DATE, null);
  assert.equal(row.CLIENT_END_DATE, null);
  assert.equal(row.LINE_OF_BUSINESS, null);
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
    assert.ok(!/_NAME$|_EMAIL$/.test(col) || ["FACILITY_NAME", "PARENT_CLIENT_NAME", "MSP_NAME", "VMS_NAME"].includes(col), col);
  }
  assert.ok(TRACKED_COLUMNS.includes("SALES_REP_ID"));
  assert.ok(!TRACKED_COLUMNS.includes("SALES_REP_NAME"));
});

test("history table has the 51 columns; staging carries every tracked column but the derived one", () => {
  assert.equal(LOG_TABLE_SCHEMA.length, 51);
  // CITY / ZIPCODE replace the deal sheet's combined column here (2026-12-24).
  assert.ok(!LOG_TABLE_SCHEMA.some((c) => c.name === "CITY_ZIPCODE"));
  assert.ok(!STAGING_TABLE_SCHEMA.some((c) => c.name === "CITY_ZIPCODE"));
  const history = new Set(LOG_TABLE_SCHEMA.map((c) => c.name));
  const staging = new Set(STAGING_TABLE_SCHEMA.map((c) => c.name));
  for (const col of TRACKED_COLUMNS) {
    assert.ok(history.has(col), col);
    if (col !== "PARENT_CLIENT_CREATED_DATE") assert.ok(staging.has(col), col);
  }
  for (const col of SEED_COLUMNS) assert.ok(TRACKED_COLUMNS.includes(col), col);
  for (const { name } of PLACEHOLDER_COLUMNS) {
    assert.ok(history.has(name), name);
    assert.ok(!staging.has(name) && !TRACKED_COLUMNS.includes(name), name);
  }
});

test("placeholder columns: blank on a NEW row, carried from the current row on UPDATED / REMOVED", () => {
  const sql = buildFinalizeSql("2026-12-24", new Map(), "2026-12-24T15:00:00.000Z");
  for (const { name } of PLACEHOLDER_COLUMNS) {
    assert.match(sql, new RegExp(`c\\.${name} AS ${name}`));
    assert.doesNotMatch(sql, new RegExp(`IF\\(s\\.${name} IS DISTINCT FROM`));
  }
});

test("seeding picks up every column added after the last seeded version", () => {
  assert.deepEqual(seedColumnsSince(2), ["ADDRESS_LINE_1", "ADDRESS_LINE_2", "CITY", "ZIPCODE", "COUNTRY"]);
  assert.ok(seedColumnsSince(1).includes("VMS_NAME") && seedColumnsSince(1).includes("CITY"));
  assert.deepEqual(seedColumnsSince(COLUMNS_VERSION), []);
});

test("contact -> name, title, phones, emails, status; Nexus's trailing spaces trimmed", () => {
  const row = mapNexusContactRow({
    id: 1731436, client_id: 974455, firstname: "Beth Ann ", lastname: "Turner", full_name: "Beth Ann Turner",
    client_contact_title_name: "VMS Manager", phone: null, cellphone: "(920) 750-7683", otherphone: "",
    primary_email: "bturner@Staffency.com", secondary_email: null, is_primary: false, notes: null,
    org_client_contact_status_id: 46, created_date: "2021-07-01T18:15:53Z", modified_date: "2023-03-23T02:01:36Z",
  });
  assert.deepEqual(row, {
    CLIENT_ID: 974455, CONTACT_ID: 1731436, FULL_NAME: "Beth Ann Turner", FIRST_NAME: "Beth Ann", LAST_NAME: "Turner",
    TITLE: "VMS Manager", PHONE: null, CELL_PHONE: "(920) 750-7683", OTHER_PHONE: null,
    PRIMARY_EMAIL: "bturner@Staffency.com", SECONDARY_EMAIL: null, IS_PRIMARY: false,
    STATUS_ID: 46, STATUS: "Active", NOTES: null,
    CREATED_DATE: "2021-07-01T18:15:53.000Z", MODIFIED_DATE: "2023-03-23T02:01:36.000Z",
  });
  assert.equal(mapNexusContactRow({ id: 1, client_id: 2, firstname: "Jamie ", lastname: "M", org_client_contact_status_id: 99 }).FULL_NAME, "Jamie M");
  assert.equal(mapNexusContactRow({ id: 1, client_id: 2, org_client_contact_status_id: 99 }).STATUS, "99");
});

test("contacts table = staged contact columns + SYNC_TIMESTAMP", () => {
  const table = CONTACTS_TABLE_SCHEMA.map((c) => c.name);
  const staged = CONTACTS_STAGING_TABLE_SCHEMA.map((c) => c.name);
  assert.equal(table[table.length - 1], "SYNC_TIMESTAMP");
  for (const col of table.slice(0, -1)) assert.ok(staged.includes(col), col);
});

test("contacts replace only clients whose call succeeded, in one transaction", () => {
  const sql = buildContactsFinalizeSql("2026-12-24", "2026-12-24T17:00:00.000Z");
  assert.match(sql, /ROW_KIND = 'OK'/);
  assert.match(sql, /BEGIN TRANSACTION;\s+DELETE FROM [^;]+WHERE CLIENT_ID IN \(SELECT CLIENT_ID FROM ok_clients\);\s+INSERT INTO/);
  assert.match(sql, /PARTITION BY CLIENT_ID, CONTACT_ID ORDER BY LOADED_AT DESC/);
  const columns = new Set(CONTACTS_STAGING_TABLE_SCHEMA.map((c) => c.name.toUpperCase()));
  for (const m of sql.matchAll(/DECLARE\s+(\w+)/g)) assert.ok(!columns.has(m[1].toUpperCase()), m[1]);
});

test("after the logs are finalized the run fetches contacts, replaces them, then is DONE", async () => {
  const run = fakeRun({ runDate: "2026-12-24", phase: "FINALIZE", runColumnsVersion: COLUMNS_VERSION, columnsVersion: COLUMNS_VERSION });
  await runNexusClientLogsSync({ runDate: "2026-12-24", budgetMs: 25 * 60 * 1000 }, run.deps);
  const finalizeAt = run.sqls.findIndex((q) => q.includes("CREATE TEMP TABLE snap"));
  const contactsAt = run.sqls.findIndex((q) => q.includes("CREATE TEMP TABLE ok_clients"));
  assert.ok(finalizeAt >= 0 && contactsAt > finalizeAt);
  assert.equal(run.state().phase, "DONE");
  assert.ok(run.state().contactsSummary);
});

test("a contacts phase out of time stays in CONTACTS and does not replace anything", async () => {
  let t = 0;
  const run = fakeRun({ runDate: "2026-12-24", phase: "CONTACTS", contactsCursor: 5, runColumnsVersion: COLUMNS_VERSION, columnsVersion: COLUMNS_VERSION });
  run.deps.bigquery = { createQueryJob: async ({ query }) => { run.sqls.push(query); return [{ getQueryResults: async () => [[{ CLIENT_ID: 6 }]] }]; } };
  run.deps.now = () => (t += 30 * 60 * 1000);
  await runNexusClientLogsSync({ runDate: "2026-12-24", budgetMs: 25 * 60 * 1000 }, run.deps);
  assert.equal(run.state().phase, "CONTACTS");
  assert.ok(!run.sqls.some((q) => q.includes("ok_clients")));
  assert.match(run.sqls[0], /CLIENT_ID > 5/);
});

test("finalize takes the parent's created date from the parent's own staged client row", () => {
  const sql = buildFinalizeSql("2026-12-23", new Map(), "2026-12-23T15:00:00.000Z");
  assert.match(sql, /p\.CLIENT_CREATED_DATE AS PARENT_CLIENT_CREATED_DATE/);
  assert.match(sql, /LEFT JOIN clients p ON p\.CLIENT_ID = cl\.NEXUS_PARENT_CLIENT_ID/);
});

test("seed columns are written into current rows before the diff, only when asked", () => {
  const plain = buildFinalizeSql("2026-12-23", new Map(), "2026-12-23T15:00:00.000Z");
  assert.doesNotMatch(plain, /One-time seed/);
  const seeded = buildFinalizeSql("2026-12-23", new Map(), "2026-12-23T15:00:00.000Z", { seedColumns: SEED_COLUMNS });
  const seedAt = seeded.indexOf("One-time seed");
  assert.ok(seedAt > 0 && seedAt < seeded.indexOf("CREATE TEMP TABLE cur"));
  for (const col of SEED_COLUMNS) assert.match(seeded, new RegExp(`${col} = s\\.${col}`));
  assert.match(seeded, /t\.IS_CURRENT\s+AND t\.ACTIVITY_TYPE != 'REMOVED'/);
});

function fakeRun(initialState) {
  let state = initialState;
  const sqls = [];
  return {
    sqls,
    state: () => state,
    deps: {
      checkpoint: { get: async () => state, set: async (v) => { state = v; return v; } },
      bigquery: { createQueryJob: async ({ query }) => { sqls.push(query); return [{ getQueryResults: async () => [[]] }]; } },
      getNexusAccessToken: async () => "t",
      nexusGetJson: async () => ({ results: [] }),
      nexusGetJsonWithRetry: async () => ({ results: [] }),
      now: () => 0,
    },
  };
}

test("first finalize at a new column set seeds once and records the version", async () => {
  const run = fakeRun({ runDate: "2026-12-23", phase: "FINALIZE", runColumnsVersion: COLUMNS_VERSION });
  await runNexusClientLogsSync({ runDate: "2026-12-23", budgetMs: 25 * 60 * 1000 }, run.deps);
  assert.ok(run.sqls.some((q) => q.includes("One-time seed")));
  assert.equal(run.state().phase, "DONE");
  assert.equal(run.state().columnsVersion, COLUMNS_VERSION);

  const next = fakeRun({ runDate: "2026-12-24", phase: "FINALIZE", runColumnsVersion: COLUMNS_VERSION, columnsVersion: COLUMNS_VERSION });
  await runNexusClientLogsSync({ runDate: "2026-12-24", budgetMs: 25 * 60 * 1000 }, next.deps);
  assert.ok(!next.sqls.some((q) => q.includes("One-time seed")));
});

test("a run staged by the older column set restarts instead of finishing, even from a resume slot", async () => {
  const run = fakeRun({ runDate: "2026-12-23", phase: "FINALIZE", cursor: 0 });
  await runNexusClientLogsSync({ runDate: "2026-12-23", allowStart: false, budgetMs: 25 * 60 * 1000 }, run.deps);
  assert.match(run.sqls[0], /DELETE FROM/);
  assert.equal(run.state().runColumnsVersion, COLUMNS_VERSION);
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
