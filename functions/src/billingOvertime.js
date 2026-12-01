/**
 * Submittal billing overtime label (OVERTIME column) from /api/billing-overtimes/{id}/.
 *
 * The lookup list is tiny and static (13 rows: "After 8 Hours", "After 40 Hours", "Never", ...), so
 * each id is fetched once per process and kept. Only a submittal that carries an overtime id is
 * looked up; a null id never hits the API.
 *
 * A failed lookup is reported (fetchBillingOvertimeLabel -> failed: true) and the enricher skips the
 * row for this run, so OVERTIME is never written as a blank that the next good run reverts.
 */

const config = require("./config");
const { logLine } = require("./logger");
const { nexusGetJsonWithRetry } = require("./nexusClient");
const { normalizeOvertimeId } = require("./w2PayRateNew");

/** id -> Promise<string|null> */
const labelById = new Map();

/**
 * Lookup that reports a failure instead of hiding it behind a null label.
 *
 * A failed call must not reach BigQuery as OVERTIME = null: the update diff would append a blank
 * and the next good run would append the label back. The enricher skips the row on `failed` and
 * retries it next run (see collectPlacementApiFailureKinds in api/dealSheetEnricher.js).
 *
 * @param {*} overtimeId submittal `overtime`
 * @param {string} accessToken
 * @returns {Promise<{label: string|null, failed: boolean}>}
 */
async function fetchBillingOvertimeLabel(overtimeId, accessToken) {
  const id = normalizeOvertimeId(overtimeId);
  if (id == null) return { label: null, failed: false };
  if (!labelById.has(id)) {
    const url = `${config.nexus.baseUrl}/api/billing-overtimes/${id}/`;
    const pending = nexusGetJsonWithRetry(url, accessToken)
      .then((json) => {
        const value = json?.value == null ? "" : String(json.value).trim();
        return { label: value === "" ? null : value, failed: false };
      })
      .catch((err) => {
        // Not cached: the next call for this id tries the API again.
        labelById.delete(id);
        logLine(`[billing overtime] lookup failed id=${id}: ${String(err?.message || err).slice(0, 180)}`);
        return { label: null, failed: true };
      });
    labelById.set(id, pending);
  }
  return labelById.get(id);
}

/**
 * @param {*} overtimeId submittal `overtime`
 * @param {string} accessToken
 * @returns {Promise<string|null>} the label, or null when absent or the lookup failed
 */
async function getBillingOvertimeLabel(overtimeId, accessToken) {
  return (await fetchBillingOvertimeLabel(overtimeId, accessToken)).label;
}

module.exports = { fetchBillingOvertimeLabel, getBillingOvertimeLabel };
