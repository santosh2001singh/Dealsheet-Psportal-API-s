/**
 * When the hourly triggers run the cluster/region fill and rebuild the cluster trace table.
 *
 * Why this exists (2026-12-05): the fill re-resolves cluster/region for EVERY row of the cynet health
 * deal sheet tables and then rebuilds deal_sheet_cluster_trace from scratch, and both the Health
 * insert trigger (:00) and the Health update trigger (:30) ran it every hour. It grew from ~4-5 min to
 * 6-11 min and pushed the update trigger past Cloud Run's 1800s request timeout (504 alerts on
 * 2026-12-02 and 2026-12-04), while each run changed only 0-9 rows.
 *
 * Three rules, all decided here so they can be unit-tested without BigQuery or Firestore:
 *  1. Fill at most once per CLUSTER_FILL_MIN_INTERVAL_MS across all triggers (default 50 min). The
 *     insert trigger, which has ~15 min of headroom, normally takes it; the update trigger only runs
 *     it when the insert run did not (failed, skipped, or was itself out of time).
 *  2. Never START the fill unless at least CLUSTER_FILL_TIME_RESERVE_MS (default 12 min) is left
 *     before the run's hard deadline. A skipped fill is harmless: it is idempotent and the next run
 *     picks it up.
 *  3. Rebuild the trace table (diagnostics only) at most once per CLUSTER_TRACE_MAX_AGE_MS
 *     (default 20 h), judged by the table's own last-modified time.
 */

const CLUSTER_FILL_STATE_KEY = "cluster-region-fill-last-run";

const DEFAULTS = Object.freeze({
  minIntervalMs: 50 * 60 * 1000,
  timeReserveMs: 12 * 60 * 1000,
  traceMaxAgeMs: 20 * 60 * 60 * 1000,
});

function envMs(name, fallback, { allowZero = false } = {}) {
  const raw = process.env[name];
  if (raw == null || String(raw).trim() === "") return fallback;
  const n = parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(n) || n < 0 || (n === 0 && !allowZero)) return fallback;
  return n;
}

/** 0 disables the interval throttle (fill on every run, still subject to the time reserve). */
function resolveClusterFillMinIntervalMs() {
  return envMs("CLUSTER_FILL_MIN_INTERVAL_MS", DEFAULTS.minIntervalMs, { allowZero: true });
}

function resolveClusterFillTimeReserveMs() {
  return envMs("CLUSTER_FILL_TIME_RESERVE_MS", DEFAULTS.timeReserveMs, { allowZero: true });
}

/** 0 rebuilds the trace on every fill (the old behaviour). */
function resolveClusterTraceMaxAgeMs() {
  return envMs("CLUSTER_TRACE_MAX_AGE_MS", DEFAULTS.traceMaxAgeMs, { allowZero: true });
}

/**
 * @param {object} p
 * @param {number} p.nowMs
 * @param {number|null} [p.deadlineAtMs] - hard end of this run (start + function timeout); null = no guard
 * @param {number|null} [p.lastRunAtMs] - when any trigger last started a fill; null = unknown
 * @param {number} [p.minIntervalMs]
 * @param {number} [p.timeReserveMs]
 * @returns {{ run: boolean, reason: string }}
 */
function decideClusterFill({ nowMs, deadlineAtMs = null, lastRunAtMs = null, minIntervalMs, timeReserveMs }) {
  const interval = Number.isFinite(minIntervalMs) ? minIntervalMs : DEFAULTS.minIntervalMs;
  const reserve = Number.isFinite(timeReserveMs) ? timeReserveMs : DEFAULTS.timeReserveMs;

  if (Number.isFinite(deadlineAtMs)) {
    const leftMs = deadlineAtMs - nowMs;
    if (leftMs < reserve) {
      return {
        run: false,
        reason: `time guard: ${Math.max(0, Math.round(leftMs / 1000))}s left < reserve ${Math.round(reserve / 1000)}s`,
      };
    }
  }
  if (interval > 0 && Number.isFinite(lastRunAtMs)) {
    const ageMs = nowMs - lastRunAtMs;
    if (ageMs >= 0 && ageMs < interval) {
      return {
        run: false,
        reason: `ran ${Math.round(ageMs / 60000)}m ago < interval ${Math.round(interval / 60000)}m`,
      };
    }
  }
  return { run: true, reason: Number.isFinite(lastRunAtMs) ? "due" : "no previous run recorded" };
}

/**
 * @param {object} p
 * @param {number} p.nowMs
 * @param {number|null} p.traceLastModifiedMs - null when the table is missing (rebuild) or unknown
 * @param {boolean} [p.traceMissing] - true when the table does not exist
 * @param {number} [p.maxAgeMs]
 * @returns {{ rebuild: boolean, reason: string }}
 */
function decideTraceRebuild({ nowMs, traceLastModifiedMs = null, traceMissing = false, maxAgeMs }) {
  const maxAge = Number.isFinite(maxAgeMs) ? maxAgeMs : DEFAULTS.traceMaxAgeMs;
  if (maxAge === 0) return { rebuild: true, reason: "max age 0 (always)" };
  if (traceMissing) return { rebuild: true, reason: "trace table missing" };
  // Unknown age (metadata read failed): skip. The trace is diagnostics; a slow run is not worth it.
  if (!Number.isFinite(traceLastModifiedMs)) return { rebuild: false, reason: "trace age unknown" };
  const ageMs = nowMs - traceLastModifiedMs;
  if (ageMs >= maxAge) {
    return { rebuild: true, reason: `trace ${Math.round(ageMs / 3600000)}h old >= ${Math.round(maxAge / 3600000)}h` };
  }
  return { rebuild: false, reason: `trace ${Math.round(ageMs / 60000)}m old` };
}

module.exports = {
  CLUSTER_FILL_STATE_KEY,
  CLUSTER_FILL_DEFAULTS: DEFAULTS,
  resolveClusterFillMinIntervalMs,
  resolveClusterFillTimeReserveMs,
  resolveClusterTraceMaxAgeMs,
  decideClusterFill,
  decideTraceRebuild,
};
