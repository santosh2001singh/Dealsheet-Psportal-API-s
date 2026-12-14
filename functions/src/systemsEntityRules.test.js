const test = require("node:test");
const assert = require("node:assert/strict");
const r = require("./systemsEntityRules");

test("a missing document gives the old built-in rules", () => {
  const rules = r.normalizeEntityRules(null);
  assert.equal(rules.isDefault, true);
  assert.deepEqual(rules.entities, ["SYSTEMS", "HEALTH", "CANADA"]);
  assert.equal(r.resolveEntity({ sku: "H134224_H14493" }, rules), "HEALTH");
  assert.equal(r.resolveEntity({ client: "  quest   DIAGNOSTICS " }, rules), "HEALTH");
  assert.equal(r.resolveEntity({ client: "LabCorp", sku: "S1" }, rules), "HEALTH");
  assert.equal(r.resolveEntity({ client: "Google", sku: "S10214" }, rules), null);
  assert.equal(r.resolveEntity({}, rules), null);
});

test("client name beats SKU prefix; the longest prefix wins; first rule for a client wins", () => {
  const rules = r.normalizeEntityRules({
    entities: ["egov"],
    rules: [
      { type: "skuPrefix", value: "E", entity: "egov" },
      { type: "skuPrefix", value: "E66", entity: "Federal" },
      { type: "client", value: "LabCorp", entity: "HEALTH" },
      { type: "client", value: "labcorp", entity: "SYSTEMS" },
      { type: "client", value: "", entity: "HEALTH" },
      { type: "bogus", value: "x", entity: "HEALTH" },
      { type: "client", value: "Acme", entity: "" },
    ],
  });
  assert.deepEqual(rules.entities, ["SYSTEMS", "EGOV", "FEDERAL", "HEALTH"]);
  assert.equal(rules.rules.length, 4, "invalid rules are dropped");
  assert.equal(r.resolveEntity({ sku: "E661_E1033" }, rules), "FEDERAL");
  assert.equal(r.resolveEntity({ sku: "e700" }, rules), "EGOV");
  assert.equal(r.resolveEntity({ client: "LabCorp", sku: "E661" }, rules), "HEALTH");
  assert.equal(r.resolveEntity({ sku: "H1" }, rules), null, "a saved document replaces the defaults");
});

test("an empty saved rule list is respected (no rules -> everything SYSTEMS)", () => {
  const rules = r.normalizeEntityRules({ entities: ["SYSTEMS", "HEALTH"], rules: [] });
  assert.equal(rules.isDefault, false);
  assert.equal(r.resolveEntity({ client: "LabCorp", sku: "H1" }, rules), null);
});

test("state rules: code stored, messy run rate text matched, client and SKU rules win", () => {
  const rules = r.normalizeEntityRules({
    entities: ["SYSTEMS", "HEALTH", "EGOV"],
    rules: [
      { type: "state", value: "texas", entity: "egov" },
      { type: "state", value: "NJ", entity: "EGOV" },
      { type: "state", value: "Remote", entity: "EGOV" },
      { type: "skuPrefix", value: "H", entity: "HEALTH" },
      { type: "client", value: "LabCorp", entity: "HEALTH" },
    ],
  });
  assert.deepEqual(
    rules.rules.filter((x) => x.type === "state").map((x) => x.value),
    ["TX", "NJ"],
    "a value that is not a state is dropped; names become codes",
  );
  assert.equal(r.resolveEntity({ state: "TX" }, rules), "EGOV");
  assert.equal(r.resolveEntity({ state: "NJ(Remote)" }, rules), "EGOV");
  assert.equal(r.resolveEntity({ state: "Remote (NJ)" }, rules), "EGOV");
  assert.equal(r.resolveEntity({ state: "Remote" }, rules), null);
  assert.equal(r.resolveEntity({ state: "CA" }, rules), null);
  assert.equal(r.resolveEntity({ sku: "H1", state: "TX" }, rules), "HEALTH", "SKU beats state");
  assert.equal(r.resolveEntity({ client: "labcorp", state: "TX" }, rules), "HEALTH", "client beats state");
});

test("stateCodeFromText reads the run rate's free-text CLIENT_STATE", () => {
  const { stateCodeFromText: f } = require("./stateCodes");
  const cases = {
    "NJ(Remote)": "NJ", "Remote (CA)": "CA", "Calgary, AB": "AB", Tx: "TX", "Toronto, Ontario": "ON",
    "Remote in TX": "TX", "West Virginia": "WV", Arkansas: "AR", "IN, Remote": "IN",
    Remote: null, Qatar: null, "US(Remote)": null, "Q-Data Inc": null, "": null,
  };
  for (const [input, want] of Object.entries(cases)) assert.equal(f(input), want, input);
  assert.equal(f(null), null);
});
