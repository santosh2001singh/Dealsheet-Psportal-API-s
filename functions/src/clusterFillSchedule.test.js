const test = require("node:test");
const assert = require("node:assert/strict");

const {
  CLUSTER_FILL_DEFAULTS,
  decideClusterFill,
  decideTraceRebuild,
  resolveClusterFillMinIntervalMs,
  resolveClusterTraceMaxAgeMs,
} = require("./clusterFillSchedule");

const MIN = 60 * 1000;
const NOW = Date.parse("2026-12-05T14:00:00Z");

test("fills when nothing is recorded and there is time", () => {
  const d = decideClusterFill({ nowMs: NOW, deadlineAtMs: NOW + 20 * MIN, lastRunAtMs: null });
  assert.equal(d.run, true);
});

test("time guard: never starts with less than the 12 min reserve left", () => {
  // The 2026-12-04 Health update runs reached the fill with ~8 min left, then spent 6-11 min in it.
  const d = decideClusterFill({ nowMs: NOW, deadlineAtMs: NOW + 8 * MIN, lastRunAtMs: null });
  assert.equal(d.run, false);
  assert.match(d.reason, /time guard/);
  assert.equal(decideClusterFill({ nowMs: NOW, deadlineAtMs: NOW + 12 * MIN }).run, true, "exactly the reserve is enough");
});

test("time guard wins even when the fill is overdue", () => {
  const d = decideClusterFill({ nowMs: NOW, deadlineAtMs: NOW + MIN, lastRunAtMs: NOW - 10 * 60 * MIN });
  assert.equal(d.run, false);
});

test("interval: the :30 update run skips when the :00 insert run already filled", () => {
  const d = decideClusterFill({ nowMs: NOW, deadlineAtMs: NOW + 25 * MIN, lastRunAtMs: NOW - 40 * MIN });
  assert.equal(d.run, false);
  assert.match(d.reason, /interval/);
});

test("interval: the next hour's insert run fills again", () => {
  const d = decideClusterFill({ nowMs: NOW, deadlineAtMs: NOW + 25 * MIN, lastRunAtMs: NOW - 60 * MIN });
  assert.equal(d.run, true);
});

test("no deadline (manual / HTTP caller) means no time guard", () => {
  assert.equal(decideClusterFill({ nowMs: NOW, deadlineAtMs: null, lastRunAtMs: null }).run, true);
});

test("interval 0 disables the throttle but keeps the time guard", () => {
  assert.equal(decideClusterFill({ nowMs: NOW, lastRunAtMs: NOW - MIN, minIntervalMs: 0 }).run, true);
  assert.equal(
    decideClusterFill({ nowMs: NOW, deadlineAtMs: NOW + MIN, lastRunAtMs: NOW - MIN, minIntervalMs: 0 }).run,
    false
  );
});

test("a future lastRunAt (clock skew) does not block the fill forever", () => {
  assert.equal(decideClusterFill({ nowMs: NOW, deadlineAtMs: NOW + 25 * MIN, lastRunAtMs: NOW + 5 * MIN }).run, true);
});

test("trace: rebuilt when older than 20 h or missing, skipped when fresh or unknown", () => {
  const h = 60 * MIN;
  assert.equal(decideTraceRebuild({ nowMs: NOW, traceLastModifiedMs: NOW - 21 * h }).rebuild, true);
  assert.equal(decideTraceRebuild({ nowMs: NOW, traceLastModifiedMs: NOW - 2 * h }).rebuild, false);
  assert.equal(decideTraceRebuild({ nowMs: NOW, traceLastModifiedMs: null, traceMissing: true }).rebuild, true);
  assert.equal(decideTraceRebuild({ nowMs: NOW, traceLastModifiedMs: null }).rebuild, false);
  assert.equal(decideTraceRebuild({ nowMs: NOW, traceLastModifiedMs: NOW, maxAgeMs: 0 }).rebuild, true, "0 = always");
});

test("env overrides and defaults", () => {
  delete process.env.CLUSTER_FILL_MIN_INTERVAL_MS;
  assert.equal(resolveClusterFillMinIntervalMs(), CLUSTER_FILL_DEFAULTS.minIntervalMs);
  process.env.CLUSTER_FILL_MIN_INTERVAL_MS = "0";
  assert.equal(resolveClusterFillMinIntervalMs(), 0);
  process.env.CLUSTER_FILL_MIN_INTERVAL_MS = "abc";
  assert.equal(resolveClusterFillMinIntervalMs(), CLUSTER_FILL_DEFAULTS.minIntervalMs);
  delete process.env.CLUSTER_FILL_MIN_INTERVAL_MS;
  process.env.CLUSTER_TRACE_MAX_AGE_MS = "3600000";
  assert.equal(resolveClusterTraceMaxAgeMs(), 3600000);
  delete process.env.CLUSTER_TRACE_MAX_AGE_MS;
});
