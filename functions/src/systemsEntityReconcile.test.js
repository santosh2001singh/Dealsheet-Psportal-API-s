const test = require("node:test");
const assert = require("node:assert/strict");
const { normalizeEntityRules } = require("./systemsEntityRules");
const { planEntityChanges, buildUpdateSql, reconcileSystemsEntities } = require("./systemsEntityReconcile");

const RULES = normalizeEntityRules({
  entities: ["SYSTEMS", "HEALTH", "CANADA", "EGOV"],
  rules: [
    { type: "skuPrefix", value: "E", entity: "EGOV" },
    { type: "skuPrefix", value: "H", entity: "HEALTH" },
    { type: "client", value: "LabCorp", entity: "HEALTH" },
  ],
});

const row = (o) => ({
  ID: "1", ENTITY: "SYSTEMS", PARENT_CLIENT_NAME: "Acme", SKU_NUMBER: "S1", PLACEMENT_TYPE: "CT", TYPE: "W2",
  PAY_RATE: 60, PER_DIEM_HOURLY: 0, BILL_RATE: 98.34, CLIENT_MSP_FEE: 0.025, SCHEDULE_HOURS_1: 40,
  PROJECT_DURATION: 13, FINAL_BILL_RATE: 95.8815, FINAL_PAY_RATE: 68.4, ...o,
});

test("rows are moved to the entity the rules give, with CALCULATED_MARGIN for that entity", () => {
  const changes = planEntityChanges([
    row({ ID: "a", SKU_NUMBER: "E661_E1033" }),                // SYSTEMS -> EGOV: FBR - FPR
    row({ ID: "b", PARENT_CLIENT_NAME: "LabCorp" }),           // SYSTEMS -> HEALTH: Health formula
    row({ ID: "c", ENTITY: "EGOV", SKU_NUMBER: "S9" }),         // rule gone -> back to SYSTEMS
    row({ ID: "d", ENTITY: "CANADA", SKU_NUMBER: "H1" }),       // CANADA is never touched
    row({ ID: "e", ENTITY: "Internal", SKU_NUMBER: "H1" }),     // unmanaged entity left alone
    row({ ID: "f", ENTITY: "HEALTH", SKU_NUMBER: "H1" }),       // already right
    row({ ID: "g", ENTITY: null, SKU_NUMBER: "H2", TYPE: "FT" }), // blank -> HEALTH, FT keeps margin
  ], RULES, { digits: 2 });
  const byId = Object.fromEntries(changes.map((c) => [c.ID, c]));
  assert.deepEqual(Object.keys(byId).sort(), ["a", "b", "c", "g"]);
  assert.equal(byId.a.ENTITY, "EGOV");
  assert.equal(byId.a.CALCULATED_MARGIN, 27.48);
  assert.equal(byId.b.ENTITY, "HEALTH");
  assert.equal(byId.b.CALCULATED_MARGIN, 26.48, "95.88 - (60 x 1.14 + 1)");
  assert.equal(byId.c.FROM_ENTITY, "EGOV");
  assert.equal(byId.c.ENTITY, "SYSTEMS");
  assert.equal(byId.g.FROM_ENTITY, "");
  assert.equal(byId.g.KEEP_MARGIN, true);
});

test("the UPDATE only touches rows that still have the entity the plan saw", () => {
  const sql = buildUpdateSql("`p.d.t`", [
    { ID: "x'1", FROM_ENTITY: "SYSTEMS", ENTITY: "EGOV", CALCULATED_MARGIN: 1.5, KEEP_MARGIN: false },
    { ID: "y", FROM_ENTITY: "", ENTITY: "HEALTH", CALCULATED_MARGIN: null, KEEP_MARGIN: true },
  ]);
  assert.match(sql, /\('x\\'1', 'SYSTEMS', 'EGOV', 1\.5, FALSE\)/);
  assert.match(sql, /\('y', '', 'HEALTH', NULL, TRUE\)/);
  assert.match(sql, /= c\.FROM_ENTITY/);
});

test("reconcile scans both tables, writes in batches and retries a concurrent-update clash", async () => {
  const dml = [];
  let failOnce = true;
  const s = await reconcileSystemsEntities(
    {
      rules: RULES,
      tables: [{ key: "dealSheet", tableId: "ds", digits: 6 }, { key: "runrate", tableId: "rr", digits: 2 }],
    },
    {
      queryObjects: async (sql) => (sql.includes(".ds`") ? [row({ ID: "a", SKU_NUMBER: "E1" })] : [row({ ID: "b" })]),
      runDml: async (sql) => {
        if (failOnce) {
          failOnce = false;
          throw new Error("Could not serialize access to table due to concurrent update");
        }
        dml.push(sql);
        return 1;
      },
      sleep: async () => {},
    }
  );
  assert.equal(dml.length, 1);
  assert.equal(s.tables.dealSheet.updated, 1);
  assert.deepEqual(s.tables.dealSheet.moves, { "SYSTEMS -> EGOV": 1 });
  assert.equal(s.tables.runrate.toChange, 0);

  const dry = await reconcileSystemsEntities(
    { rules: RULES, dryRun: true, tables: [{ key: "dealSheet", tableId: "ds", digits: 6 }] },
    { queryObjects: async () => [row({ ID: "a", SKU_NUMBER: "E1" })], runDml: async () => assert.fail("dry run wrote") }
  );
  assert.equal(dry.tables.dealSheet.toChange, 1);
  assert.equal(dry.tables.dealSheet.updated, 0);
});

test("a state rule moves stored rows by CLIENT_STATE, free text included", () => {
  const rules = normalizeEntityRules({
    entities: ["SYSTEMS", "EGOV"],
    rules: [{ type: "state", value: "NJ", entity: "EGOV" }],
  });
  const changes = planEntityChanges([
    row({ ID: "s1", CLIENT_STATE: "NJ" }),
    row({ ID: "s2", CLIENT_STATE: "NJ(Remote)" }),
    row({ ID: "s3", CLIENT_STATE: "TX" }),
  ], rules, { digits: 2 });
  assert.deepEqual(changes.map((c) => [c.ID, c.ENTITY]), [["s1", "EGOV"], ["s2", "EGOV"]]);
});
