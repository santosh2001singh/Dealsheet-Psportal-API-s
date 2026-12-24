/**
 * Nexus client details -> BigQuery history (nexus_client_logs).
 *
 * WHAT IT STORES
 * One row per client OFFERING (a client with no offering gets one row with the offering columns
 * blank), carrying the client fields the deal sheet already brings, the client's address and created
 * date (and its parent's), the client status and division, the offering's MSP / VMS / MSP fee /
 * type of client (LINE_OF_BUSINESS) / contract start + end / work week, and the offering's three
 * sales reps (id + name + email). Client payment terms are not in the Nexus API (checked 2026-12-23:
 * the offering only carries a client_billing_details id, with no endpoint behind it). Every Nexus
 * client is covered — ACTIVE, PROSPECT, PENDING, INACTIVE, ON HOLD — not only deal-sheet clients.
 * PLACEHOLDER_COLUMNS (client contract id, classification, industry, client type, invoicing cycle,
 * payment terms) were asked for on 2026-12-24 but have no Nexus source yet: they stay blank, and a
 * new version row carries the previous row's value so a later source is not wiped by the diff.
 *
 * CLIENT CONTACTS (POC)
 * nexus_client_contacts holds each client's CURRENT Nexus contacts (/api/client-contacts/), no
 * history: the CONTACTS phase re-reads them after the logs are finalized and replaces each client's
 * contacts whose call succeeded. A client whose call failed keeps yesterday's contacts.
 *
 * HISTORY, NOT OVERWRITE
 * A run compares the fresh Nexus snapshot with the table's current rows (IS_CURRENT). A key whose
 * tracked columns changed gets its current row closed (END_DATE, IS_CURRENT=FALSE) and a new row
 * (ACTIVITY_TYPE=UPDATED, CHANGED_FIELDS lists what moved). A key that disappeared from Nexus gets a
 * REMOVED row; one that comes back gets RESTORED. Unchanged keys write nothing.
 * Rep names / emails are not tracked: a rep renaming themselves in Nexus would otherwise open a new
 * row on every offering they own. Only a change of rep ID opens one.
 *
 * WHY IT RUNS IN STAGES
 * Nexus cannot list "what changed since": /api/clients/ and /api/client-offerings/ reject every
 * modified-date filter, and editing an offering does not move the client's modified_date (246 of 400
 * clients sampled on 2026-12-17 had an offering edited after the client). So every run re-reads
 * everything: 24 client pages plus one offerings call per client (~23,800). The plain offerings list
 * cannot be paged instead — pages past ~150 (1000/page) time out at 45s on Nexus's side.
 * At 20 parallel that is ~32 minutes, over the 30-minute cap Firebase puts on a scheduled function.
 * So a run is split into phases recorded in a Firestore checkpoint, and fetched data is parked in a
 * staging table between invocations:
 *
 *   CLIENTS    fetch every client page -> staging (ROW_KIND=CLIENT)
 *   OFFERINGS  walk client ids in order, fetch their offerings -> staging (ROW_KIND=OFFERING); a
 *              client whose call failed is parked as ROW_KIND=FAILED
 *   RETRY      one slow pass over those failed clients (Nexus's edge answers bursts with HTML 403s,
 *              ~0.7% of clients on the first live run, 2026-12-17); a client that now succeeds gets
 *              its OFFERING rows plus a ROW_KIND=RECOVERED marker. Still-failed clients are left
 *              untouched by the diff — never REMOVED or UPDATED on a bad read.
 *   FINALIZE   resolve rep names/emails, then one SQL script diffs staging against the history table
 *   CONTACTS   walk client ids again, fetch their contacts -> contacts staging (ROW_KIND=CONTACT, plus
 *              an OK marker per client whose call succeeded), then replace those clients' rows in
 *              nexus_client_contacts. Runs after FINALIZE so the logs never wait for the contacts.
 *   DONE       nothing left for this date
 *
 * The 10:00 ET trigger starts the day's run; the half-hourly slots up to 13:30 resume it if it is
 * not finished and do nothing once it is. Logically it is one sync per weekday.
 */

const config = require("./config");
const { logLine, logError } = require("./logger");
const {
  buildUrl,
  getNexusAccessToken,
  nexusGetJson,
  nexusGetJsonWithRetry,
  isTransientNexusError,
  isNotFoundNexusError,
  sleep,
} = require("./nexusClient");
const { mapClientToBq, mapMspFromClientOfferingRow } = require("./columnMappings");
const { getBigQueryClient, escapeSqlString } = require("./bigQueryClient");

const LOG_PREFIX = "[nexus client logs]";

/** org_client_status ids (Nexus status master, model CLIENT). Anything else stores its raw id. */
const CLIENT_STATUS_LABELS = Object.freeze({
  324: "Active",
  325: "Prospect",
  326: "Pending",
  327: "Inactive",
  806: "On Hold",
});

const PHASE = Object.freeze({
  CLIENTS: "CLIENTS",
  OFFERINGS: "OFFERINGS",
  RETRY: "RETRY",
  FINALIZE: "FINALIZE",
  CONTACTS: "CONTACTS",
  DONE: "DONE",
});

const ROW_KIND = Object.freeze({ CLIENT: "CLIENT", OFFERING: "OFFERING", FAILED: "FAILED", RECOVERED: "RECOVERED" });

/** Contacts staging row kinds: a contact, or the marker that a client's contacts call succeeded. */
const CONTACT_ROW_KIND = Object.freeze({ CONTACT: "CONTACT", OK: "OK", FAILED: "FAILED" });

/** org_client_contact_status ids. Nexus has no endpoint for this master; 46 is what the UI shows as Active. */
const CONTACT_STATUS_LABELS = Object.freeze({ 46: "Active" });

/**
 * Columns that come from the client record (same names + logic as the deal sheet). The deal sheet's
 * combined CITY_ZIPCODE is not stored here: CITY and ZIPCODE are separate columns (user, 2026-12-24;
 * the history's CITY_ZIPCODE values were split into them before the column was dropped).
 */
const CLIENT_COLUMNS = Object.freeze([
  { name: "FACILITY_NAME", type: "STRING" },
  { name: "CLIENT_STATE", type: "STRING" },
  { name: "REGION", type: "STRING" },
  { name: "NEXUS_PARENT_CLIENT_ID", type: "INT64" },
  { name: "PARENT_CLIENT_NAME", type: "STRING" },
  { name: "CLIENT_STATUS_ID", type: "INT64" },
  { name: "CLIENT_STATUS", type: "STRING" },
  { name: "PRIMARY_DIVISION", type: "STRING" },
  { name: "CLIENT_ADDRESS", type: "STRING" },
  { name: "CLIENT_CREATED_DATE", type: "DATE" },
  { name: "ADDRESS_LINE_1", type: "STRING" },
  { name: "ADDRESS_LINE_2", type: "STRING" },
  { name: "CITY", type: "STRING" },
  { name: "ZIPCODE", type: "STRING" },
  { name: "COUNTRY", type: "STRING" },
]);

/** Columns that come from the client offering. */
const OFFERING_COLUMNS = Object.freeze([
  { name: "OFFERING", type: "STRING" },
  { name: "SUB_OFFERING", type: "STRING" },
  { name: "MSP_ID", type: "INT64" },
  { name: "MSP_NAME", type: "STRING" },
  { name: "LINE_OF_BUSINESS", type: "STRING" },
  { name: "CLIENT_TYPE", type: "STRING" },
  { name: "SALES_REP_ID", type: "INT64" },
  { name: "SECONDARY_SALES_REP_ID", type: "INT64" },
  { name: "PERMANENT_SALES_REP_ID", type: "INT64" },
  { name: "VMS_NAME", type: "STRING" },
  { name: "MSP_FEE", type: "NUMERIC" },
  { name: "CLIENT_START_DATE", type: "DATE" },
  { name: "CLIENT_END_DATE", type: "DATE" },
  { name: "WORK_WEEK", type: "STRING" },
]);

/** Built by the finalize SQL from other staged rows (the parent client's own CLIENT row). */
const DERIVED_COLUMNS = Object.freeze([
  { name: "PARENT_CLIENT_CREATED_DATE", type: "DATE" },
]);

/**
 * Asked for on 2026-12-24 with no Nexus source yet (contract id of the client is not in Nexus;
 * invoicing cycle / payment terms come back blank; classification, industry and the Hospital / LTC /
 * School type are not Nexus fields). Never tracked or staged: blank on a NEW row, and an UPDATED /
 * REMOVED row carries the previous row's value. CLIENT_FACILITY_TYPE is the "Client Type" of the
 * request (Hospital, Nursing Home, LTC, School, University, Others); CLIENT_TYPE already holds the
 * offering's VMS / Direct type and the ERP API returns it, so it keeps its meaning.
 */
const PLACEHOLDER_COLUMNS = Object.freeze([
  { name: "CLIENT_CONTRACT_ID", type: "STRING" },
  { name: "CLIENT_CLASSIFICATION", type: "STRING" },
  { name: "CLIENT_INDUSTRY", type: "STRING" },
  { name: "CLIENT_FACILITY_TYPE", type: "STRING" },
  { name: "INVOICING_CYCLE", type: "STRING" },
  { name: "CLIENT_PAYMENT_TERMS", type: "STRING" },
]);

/**
 * Column-set version. Columns added after the table already held history start NULL on every
 * current row, so the first finalize that knows them would see "NULL -> value" on every key and
 * open ~170k UPDATED rows that are not Nexus changes. Instead, the first finalize at a new version
 * writes these columns into the current rows in place, then diffs. LINE_OF_BUSINESS is here because
 * its meaning changed (it held the MSP name; it is now the offering's type of client).
 * The checkpoint remembers the version that was seeded.
 */
const COLUMNS_VERSION = 3;
const SEED_COLUMNS_BY_VERSION = Object.freeze({
  2: Object.freeze([
    "CLIENT_ADDRESS",
    "CLIENT_CREATED_DATE",
    "PARENT_CLIENT_CREATED_DATE",
    "VMS_NAME",
    "MSP_FEE",
    "CLIENT_START_DATE",
    "CLIENT_END_DATE",
    "WORK_WEEK",
    "LINE_OF_BUSINESS",
  ]),
  3: Object.freeze(["ADDRESS_LINE_1", "ADDRESS_LINE_2", "CITY", "ZIPCODE", "COUNTRY"]),
});

/** Columns to seed when the table was last seeded at `fromVersion`: every later version's. */
function seedColumnsSince(fromVersion) {
  return Object.entries(SEED_COLUMNS_BY_VERSION)
    .filter(([v]) => Number(v) > (Number(fromVersion) || 1))
    .flatMap(([, cols]) => cols);
}

/** Every seedable column (all versions). */
const SEED_COLUMNS = Object.freeze(seedColumnsSince(1));

/** Offering rep id column -> the prefix of its _NAME / _EMAIL columns. */
const REP_ID_COLUMNS = Object.freeze({
  SALES_REP_ID: "SALES_REP",
  SECONDARY_SALES_REP_ID: "SECONDARY_SALES_REP",
  PERMANENT_SALES_REP_ID: "PERMANENT_SALES_REP",
});

/** A change in any of these opens a new history row. Rep names / emails are deliberately absent. */
const TRACKED_COLUMNS = Object.freeze(
  [...CLIENT_COLUMNS, ...OFFERING_COLUMNS, ...DERIVED_COLUMNS].map((c) => c.name)
);

/** Final table, in column order. */
const LOG_TABLE_SCHEMA = Object.freeze([
  { name: "LOG_ID", type: "STRING", mode: "REQUIRED" },
  { name: "CLIENT_ID", type: "INT64", mode: "REQUIRED" },
  { name: "OFFERING_ROW_ID", type: "INT64" },
  { name: "ACTIVITY_TYPE", type: "STRING" },
  { name: "CHANGED_FIELDS", type: "STRING" },
  { name: "EFFECTIVE_DATE", type: "DATE" },
  { name: "END_DATE", type: "DATE" },
  { name: "IS_CURRENT", type: "BOOL" },
  { name: "FACILITY_NAME", type: "STRING" },
  { name: "CLIENT_STATE", type: "STRING" },
  { name: "REGION", type: "STRING" },
  { name: "NEXUS_PARENT_CLIENT_ID", type: "INT64" },
  { name: "PARENT_CLIENT_NAME", type: "STRING" },
  { name: "OFFERING", type: "STRING" },
  { name: "SUB_OFFERING", type: "STRING" },
  { name: "MSP_ID", type: "INT64" },
  { name: "MSP_NAME", type: "STRING" },
  { name: "LINE_OF_BUSINESS", type: "STRING" },
  { name: "CLIENT_TYPE", type: "STRING" },
  { name: "CLIENT_STATUS_ID", type: "INT64" },
  { name: "CLIENT_STATUS", type: "STRING" },
  { name: "PRIMARY_DIVISION", type: "STRING" },
  { name: "SALES_REP_ID", type: "INT64" },
  { name: "SALES_REP_NAME", type: "STRING" },
  { name: "SALES_REP_EMAIL", type: "STRING" },
  { name: "SECONDARY_SALES_REP_ID", type: "INT64" },
  { name: "SECONDARY_SALES_REP_NAME", type: "STRING" },
  { name: "SECONDARY_SALES_REP_EMAIL", type: "STRING" },
  { name: "PERMANENT_SALES_REP_ID", type: "INT64" },
  { name: "PERMANENT_SALES_REP_NAME", type: "STRING" },
  { name: "PERMANENT_SALES_REP_EMAIL", type: "STRING" },
  { name: "SYNC_TIMESTAMP", type: "TIMESTAMP" },
  // Added 2026-12-23 (ALTER TABLE ADD COLUMN appends, so they sit after SYNC_TIMESTAMP).
  { name: "CLIENT_ADDRESS", type: "STRING" },
  { name: "CLIENT_CREATED_DATE", type: "DATE" },
  { name: "PARENT_CLIENT_CREATED_DATE", type: "DATE" },
  { name: "VMS_NAME", type: "STRING" },
  { name: "MSP_FEE", type: "NUMERIC" },
  { name: "CLIENT_START_DATE", type: "DATE" },
  { name: "CLIENT_END_DATE", type: "DATE" },
  { name: "WORK_WEEK", type: "STRING" },
  // Added 2026-12-24.
  { name: "ADDRESS_LINE_1", type: "STRING" },
  { name: "ADDRESS_LINE_2", type: "STRING" },
  { name: "CITY", type: "STRING" },
  { name: "ZIPCODE", type: "STRING" },
  { name: "COUNTRY", type: "STRING" },
  ...PLACEHOLDER_COLUMNS,
]);

/** Staging table: one day's raw snapshot, between invocations. */
const STAGING_TABLE_SCHEMA = Object.freeze([
  { name: "RUN_DATE", type: "DATE", mode: "REQUIRED" },
  { name: "ROW_KIND", type: "STRING", mode: "REQUIRED" },
  { name: "LOADED_AT", type: "TIMESTAMP" },
  { name: "CLIENT_ID", type: "INT64", mode: "REQUIRED" },
  { name: "OFFERING_ROW_ID", type: "INT64" },
  ...CLIENT_COLUMNS,
  ...OFFERING_COLUMNS,
  { name: "ERROR", type: "STRING" },
]);

/** A contact as the CONTACTS phase stages it (and nexus_client_contacts stores it, + SYNC_TIMESTAMP). */
const CONTACT_COLUMNS = Object.freeze([
  { name: "CLIENT_ID", type: "INT64", mode: "REQUIRED" },
  { name: "CONTACT_ID", type: "INT64" },
  { name: "FULL_NAME", type: "STRING" },
  { name: "FIRST_NAME", type: "STRING" },
  { name: "LAST_NAME", type: "STRING" },
  { name: "TITLE", type: "STRING" },
  { name: "PHONE", type: "STRING" },
  { name: "CELL_PHONE", type: "STRING" },
  { name: "OTHER_PHONE", type: "STRING" },
  { name: "PRIMARY_EMAIL", type: "STRING" },
  { name: "SECONDARY_EMAIL", type: "STRING" },
  { name: "IS_PRIMARY", type: "BOOL" },
  { name: "STATUS_ID", type: "INT64" },
  { name: "STATUS", type: "STRING" },
  { name: "NOTES", type: "STRING" },
  { name: "CREATED_DATE", type: "TIMESTAMP" },
  { name: "MODIFIED_DATE", type: "TIMESTAMP" },
]);

/** nexus_client_contacts: each client's current contacts. */
const CONTACTS_TABLE_SCHEMA = Object.freeze([
  ...CONTACT_COLUMNS,
  { name: "SYNC_TIMESTAMP", type: "TIMESTAMP" },
]);

const CONTACTS_STAGING_TABLE_SCHEMA = Object.freeze([
  { name: "RUN_DATE", type: "DATE", mode: "REQUIRED" },
  { name: "ROW_KIND", type: "STRING", mode: "REQUIRED" },
  { name: "LOADED_AT", type: "TIMESTAMP" },
  ...CONTACT_COLUMNS,
  { name: "ERROR", type: "STRING" },
]);

function settings() {
  const s = config.nexusClientLogs || {};
  return {
    datasetId: s.datasetId || config.datasetId,
    tableId: s.tableId || "nexus_client_logs",
    stagingTableId: s.stagingTableId || "nexus_client_logs_staging",
    contactsTableId: s.contactsTableId || "nexus_client_contacts",
    contactsStagingTableId: s.contactsStagingTableId || "nexus_client_contacts_staging",
    contactsFinalizeReserveMs: s.contactsFinalizeReserveMs || 3 * 60 * 1000,
    checkpointKey: s.checkpointKey || "nexus-client-logs",
    clientsPerPage: s.clientsPerPage || 1000,
    concurrency: s.concurrency || 15,
    batchDelayMs: s.batchDelayMs ?? 200,
    retryMaxAttempts: s.retryMaxAttempts || 5,
    retryGapMs: s.retryGapMs ?? 1000,
    retryLoadEvery: s.retryLoadEvery || 50,
    throttleCooldownMs: s.throttleCooldownMs ?? 15000,
    minConcurrency: s.minConcurrency || 5,
    rampUpAfterWaves: s.rampUpAfterWaves || 20,
    clientsPerChunk: s.clientsPerChunk || 400,
    finalizeReserveMs: s.finalizeReserveMs || 6 * 60 * 1000,
    missingVerifyCap: s.missingVerifyCap || 300,
    stagingKeepDays: s.stagingKeepDays || 3,
  };
}

function fqn(datasetId, tableId) {
  return `\`${config.projectId}.${datasetId}.${tableId}\``;
}

function toIntOrNull(v) {
  if (v == null || v === "") return null;
  const raw = typeof v === "object" ? v.id : v;
  if (raw == null || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function toStrOrNull(v) {
  if (v == null) return null;
  const s = String(v).trim();
  return s === "" ? null : s;
}

/** "2024-06-12" or "2024-06-12T21:51:53Z" -> "2024-06-12" (the UTC date, as Nexus stores it). */
function toDateOrNull(v) {
  const s = toStrOrNull(v);
  if (!s) return null;
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  return m ? m[1] : null;
}

/** "3.00" -> "3.00"; anything that is not a number -> null. Kept as a string so NUMERIC stays exact. */
function toDecimalOrNull(v) {
  const s = toStrOrNull(v);
  if (!s || !Number.isFinite(Number(s))) return null;
  return s;
}

/** Nexus timestamp -> ISO string BigQuery loads as TIMESTAMP; anything unparseable -> null. */
function toTimestampOrNull(v) {
  const s = toStrOrNull(v);
  if (!s) return null;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** address_1 + address_2 in one line; blank parts dropped. */
function joinAddress(client) {
  const parts = [client?.address_1, client?.address_2].map(toStrOrNull).filter(Boolean);
  return parts.length ? parts.join(", ") : null;
}

/** YYYY-MM-DD in America/New_York — the business day the run belongs to. */
function easternDateString(nowMs = Date.now()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(nowMs));
}

function clientStatusLabel(id) {
  if (id == null) return null;
  return CLIENT_STATUS_LABELS[id] || String(id);
}

/** Client record -> CLIENT_COLUMNS, reusing the deal sheet's mapClientToBq for the shared columns. */
function mapNexusClientRow(client) {
  const parentName = client?.parent_client && typeof client.parent_client === "object"
    ? toStrOrNull(client.parent_client.name)
    : null;
  const base = mapClientToBq(client, parentName);
  const statusId = toIntOrNull(client?.org_client_status);
  return {
    CLIENT_ID: toIntOrNull(client?.id),
    FACILITY_NAME: toStrOrNull(base.FACILITY_NAME),
    CLIENT_STATE: base.CLIENT_STATE ?? null,
    REGION: base.REGION ?? null,
    NEXUS_PARENT_CLIENT_ID: base.NEXUS_PARENT_CLIENT_ID ?? null,
    PARENT_CLIENT_NAME: base.PARENT_CLIENT_NAME ?? null,
    CLIENT_STATUS_ID: statusId,
    CLIENT_STATUS: clientStatusLabel(statusId),
    PRIMARY_DIVISION: toStrOrNull(client?.primary_division?.name),
    CLIENT_ADDRESS: joinAddress(client),
    CLIENT_CREATED_DATE: toDateOrNull(client?.created_date),
    ADDRESS_LINE_1: toStrOrNull(client?.address_1),
    ADDRESS_LINE_2: toStrOrNull(client?.address_2),
    // zipcode_data, as the deal sheet's CITY_ZIPCODE; the client's own city / zip are almost always blank.
    CITY: toStrOrNull(client?.zipcode_data?.city) ?? toStrOrNull(client?.city),
    ZIPCODE: toStrOrNull(client?.zipcode_data?.zipcode) ?? toStrOrNull(client?.zip),
    COUNTRY: toStrOrNull(client?.zipcode_data?.iso_country_code),
  };
}

/**
 * Client offering -> OFFERING_COLUMNS (MSP via the deal sheet's mapMspFromClientOfferingRow).
 * LINE_OF_BUSINESS is the offering's type of client (client_setting_type: VMS / Direct / ...), not
 * the MSP name the deal sheet's mapper calls line of business — MSP_NAME already holds that.
 * MSP_FEE is Nexus's vms_fee; CLIENT_START_DATE / CLIENT_END_DATE are the offering's contract dates.
 */
function mapNexusOfferingRow(offering) {
  const msp = mapMspFromClientOfferingRow(offering);
  const clientType = toStrOrNull(offering?.client_setting_type?.value);
  return {
    OFFERING_ROW_ID: toIntOrNull(offering?.id),
    OFFERING: toStrOrNull(offering?.offering),
    SUB_OFFERING: toStrOrNull(offering?.sub_offering),
    MSP_ID: msp.MSP_ID ?? null,
    MSP_NAME: msp.MSP_NAME ?? null,
    LINE_OF_BUSINESS: clientType,
    CLIENT_TYPE: clientType,
    SALES_REP_ID: toIntOrNull(offering?.sales_rep),
    SECONDARY_SALES_REP_ID: toIntOrNull(offering?.secondary_sales_rep),
    PERMANENT_SALES_REP_ID: toIntOrNull(offering?.permanent_sales_rep),
    VMS_NAME: toStrOrNull(offering?.vms_name),
    MSP_FEE: toDecimalOrNull(offering?.vms_fee),
    CLIENT_START_DATE: toDateOrNull(offering?.contract_date),
    CLIENT_END_DATE: toDateOrNull(offering?.contract_expiration_date),
    WORK_WEEK: toStrOrNull(offering?.work_week),
  };
}

/** Nexus client contact -> CONTACT_COLUMNS. */
function mapNexusContactRow(contact) {
  const statusId = toIntOrNull(contact?.org_client_contact_status_id);
  const fullName = toStrOrNull(contact?.full_name)
    || [contact?.firstname, contact?.lastname].map(toStrOrNull).filter(Boolean).join(" ")
    || null;
  return {
    CLIENT_ID: toIntOrNull(contact?.client_id),
    CONTACT_ID: toIntOrNull(contact?.id),
    FULL_NAME: fullName,
    FIRST_NAME: toStrOrNull(contact?.firstname),
    LAST_NAME: toStrOrNull(contact?.lastname),
    TITLE: toStrOrNull(contact?.client_contact_title_name),
    PHONE: toStrOrNull(contact?.phone),
    CELL_PHONE: toStrOrNull(contact?.cellphone),
    OTHER_PHONE: toStrOrNull(contact?.otherphone),
    PRIMARY_EMAIL: toStrOrNull(contact?.primary_email),
    SECONDARY_EMAIL: toStrOrNull(contact?.secondary_email),
    IS_PRIMARY: contact?.is_primary === true,
    STATUS_ID: statusId,
    STATUS: statusId == null ? null : CONTACT_STATUS_LABELS[statusId] || String(statusId),
    NOTES: toStrOrNull(contact?.notes),
    CREATED_DATE: toTimestampOrNull(contact?.created_date),
    MODIFIED_DATE: toTimestampOrNull(contact?.modified_date),
  };
}

/** Nexus user -> { name, email }. */
function mapNexusUser(user) {
  const name = [user?.first_name, user?.last_name].map(toStrOrNull).filter(Boolean).join(" ");
  return { name: name || null, email: toStrOrNull(user?.email) };
}

function itemsOf(json) {
  if (Array.isArray(json)) return json;
  return Array.isArray(json?.results) ? json.results : [];
}

// ---------------------------------------------------------------------------------------------
// BigQuery helpers
// ---------------------------------------------------------------------------------------------

async function loadRows(rows, tableId, deps = {}) {
  if (!rows.length) return 0;
  const { datasetId } = settings();
  const bq = deps.bigquery || getBigQueryClient();
  const table = bq.dataset(datasetId).table(tableId);
  const buffer = Buffer.from(rows.map((r) => JSON.stringify(r)).join("\n"), "utf8");
  const meta = await new Promise((resolve, reject) => {
    const stream = table.createWriteStream({
      sourceFormat: "NEWLINE_DELIMITED_JSON",
      writeDisposition: "WRITE_APPEND",
      createDisposition: "CREATE_NEVER",
    });
    stream.on("error", reject);
    stream.on("job", (job) => {
      job.on("error", reject);
      job.on("complete", resolve);
    });
    stream.end(buffer);
  });
  const errors = meta?.status?.errors;
  if (Array.isArray(errors) && errors.length) {
    throw new Error(`${LOG_PREFIX} load into ${tableId} failed: ${JSON.stringify(errors.slice(0, 3))}`);
  }
  return Number(meta?.statistics?.load?.outputRows ?? rows.length);
}

async function query(sql, deps = {}) {
  const bq = deps.bigquery || getBigQueryClient();
  const [job] = await bq.createQueryJob({ query: sql });
  const [rows] = await job.getQueryResults();
  return rows;
}

function stagingRow(runDate, kind, loadedAt, fields, schema = STAGING_TABLE_SCHEMA) {
  const row = { RUN_DATE: runDate, ROW_KIND: kind, LOADED_AT: loadedAt };
  for (const col of schema) {
    if (row[col.name] !== undefined) continue;
    row[col.name] = fields[col.name] ?? null;
  }
  return row;
}

// ---------------------------------------------------------------------------------------------
// Nexus fetch helpers
// ---------------------------------------------------------------------------------------------

/** Adaptive pacing shared by every fetchMany call of one phase (see fetchMany). */
function newPace() {
  return { concurrency: settings().concurrency, cleanWaves: 0, throttles: 0 };
}

/**
 * GET many URLs at a bounded concurrency. Never throws for a single URL: each result is
 * { ok: true, json } or { ok: false, error }, so one bad client cannot sink a whole chunk.
 *
 * Nexus's edge answers bursts with HTML 403s and keeps refusing for several seconds: in the first
 * live runs (2026-12-17) whole waves 403'd and immediate 1s/2s retries of the same URLs failed too,
 * while the very same URLs worked from a laptop minutes later. So on a transient failure this
 * backs off instead of hammering: it waits `throttleCooldownMs`, halves the concurrency for the
 * following waves (never below `minConcurrency`), then retries the failed URLs once each, slowly.
 * If the edge is still refusing it stops there — those URLs come back failed and the RETRY phase
 * takes them later. After `rampUpAfterWaves` clean waves the concurrency climbs back by 2.
 *
 * A non-transient failure (404, a real JSON 403) is returned as is, without a retry.
 */
async function fetchMany(urls, deps = {}) {
  const s = settings();
  const pause = deps.sleep || sleep;
  const getToken = deps.getNexusAccessToken || getNexusAccessToken;
  const getOnce = deps.nexusGetJson || nexusGetJson;
  const isTransient = deps.isTransientNexusError || isTransientNexusError;
  const pace = deps.pace || newPace();
  const out = new Array(urls.length);
  let i = 0;
  while (i < urls.length) {
    if (i > 0 && s.batchDelayMs > 0) await pause(s.batchDelayMs);
    const slice = urls.slice(i, i + pace.concurrency);
    const token = await getToken();
    const settled = await Promise.all(
      slice.map((url) => getOnce(url, token).then((json) => ({ ok: true, json }), (error) => ({ ok: false, error })))
    );
    const throttled = [];
    settled.forEach((r, j) => {
      out[i + j] = r;
      if (!r.ok && isTransient(r.error)) throttled.push(i + j);
    });
    i += slice.length;

    if (!throttled.length) {
      pace.cleanWaves++;
      if (pace.cleanWaves >= s.rampUpAfterWaves && pace.concurrency < s.concurrency) {
        pace.concurrency = Math.min(s.concurrency, pace.concurrency + 2);
        pace.cleanWaves = 0;
      }
      continue;
    }

    pace.cleanWaves = 0;
    pace.throttles++;
    pace.concurrency = Math.max(s.minConcurrency, Math.ceil(pace.concurrency / 2));
    logLine(
      `${LOG_PREFIX} throttled: ${throttled.length}/${slice.length} calls failed — cooling down ` +
        `${s.throttleCooldownMs}ms, concurrency now ${pace.concurrency}`
    );
    await pause(s.throttleCooldownMs);
    for (const k of throttled) {
      try {
        out[k] = { ok: true, json: await getOnce(urls[k], await getToken()) };
      } catch (error) {
        out[k] = { ok: false, error };
        if (isTransient(error)) break; // edge still refusing: leave the rest to the RETRY phase
      }
      if (s.batchDelayMs > 0) await pause(s.batchDelayMs);
    }
  }
  return out;
}

/** Every item of one client's list (offerings, contacts), following `next` past the first page. */
async function fetchRemainingPages(firstJson, deps = {}) {
  const items = [...itemsOf(firstJson)];
  let next = firstJson?.next || null;
  const getOne = deps.nexusGetJsonWithRetry || nexusGetJsonWithRetry;
  const getToken = deps.getNexusAccessToken || getNexusAccessToken;
  while (next) {
    const json = await getOne(next, await getToken());
    items.push(...itemsOf(json));
    next = json?.next || null;
  }
  return items;
}

// ---------------------------------------------------------------------------------------------
// Phases
// ---------------------------------------------------------------------------------------------

/** CLIENTS: every client page into staging, then re-check current clients missing from the list. */
async function runClientsPhase(runDate, deps = {}) {
  const s = settings();
  const base = config.nexus.baseUrl;
  const getToken = deps.getNexusAccessToken || getNexusAccessToken;
  const getOne = deps.nexusGetJsonWithRetry || nexusGetJsonWithRetry;
  const loadedAt = new Date().toISOString();

  const byId = new Map();
  let url = buildUrl(`${base}/api/clients/`, { per_page: s.clientsPerPage, page: 1 });
  let pages = 0;
  let expected = null;
  while (url) {
    const json = await getOne(url, await getToken());
    pages++;
    if (expected == null && Number.isFinite(Number(json?.count))) expected = Number(json.count);
    for (const c of itemsOf(json)) {
      const row = mapNexusClientRow(c);
      if (row.CLIENT_ID != null) byId.set(row.CLIENT_ID, row);
    }
    url = json?.next || null;
  }
  logLine(`${LOG_PREFIX} CLIENTS: pages=${pages} nexusCount=${expected ?? "n/a"} distinct=${byId.size}`);

  // The list is newest-first, so a client deleted while we paged shifts the rest up and one row can
  // be skipped. Before the diff calls anything REMOVED, ask Nexus for each missing current client.
  const failed = [];
  const missing = (await query(
    `SELECT DISTINCT CLIENT_ID FROM ${fqn(s.datasetId, s.tableId)}
     WHERE IS_CURRENT AND ACTIVITY_TYPE != 'REMOVED'`,
    deps
  )).map((r) => Number(r.CLIENT_ID)).filter((id) => !byId.has(id));
  if (missing.length > s.missingVerifyCap) {
    // Far more than a paging slip — keep them all as they are rather than mass-remove on a bad read.
    logError(`${LOG_PREFIX} CLIENTS: ${missing.length} current clients missing from Nexus list (cap ${s.missingVerifyCap}); carrying them forward unchanged`);
    failed.push(...missing.map((id) => ({ id, error: "missing_from_list_over_cap" })));
  } else if (missing.length > 0) {
    const results = await fetchMany(missing.map((id) => `${base}/api/clients/${id}/`), deps);
    let found = 0;
    let gone = 0;
    results.forEach((r, i) => {
      if (r.ok) {
        const row = mapNexusClientRow(r.json);
        if (row.CLIENT_ID != null) { byId.set(row.CLIENT_ID, row); found++; }
      } else if (isNotFoundNexusError(r.error)) {
        gone++;
      } else {
        failed.push({ id: missing[i], error: String(r.error?.message || r.error).slice(0, 300) });
      }
    });
    logLine(`${LOG_PREFIX} CLIENTS: verified missing=${missing.length} stillInNexus=${found} gone=${gone} failed=${failed.length}`);
  }

  const rows = [...byId.values()].map((r) => stagingRow(runDate, ROW_KIND.CLIENT, loadedAt, r));
  for (const f of failed) {
    rows.push(stagingRow(runDate, ROW_KIND.FAILED, loadedAt, { CLIENT_ID: f.id, ERROR: f.error }));
  }
  await loadRows(rows, s.stagingTableId, deps);
  return { clients: byId.size, failed: failed.length };
}

/**
 * OFFERINGS: clients in ascending id order from `cursor`, a chunk at a time, until done or out of
 * time. Returns the new cursor and whether every client has been covered.
 */
async function runOfferingsPhase(runDate, cursor, deadlineMs, deps = {}) {
  const s = settings();
  const base = config.nexus.baseUrl;
  const now = deps.now || Date.now;
  const ids = (await query(
    `SELECT DISTINCT CLIENT_ID FROM ${fqn(s.datasetId, s.stagingTableId)}
     WHERE RUN_DATE = DATE '${runDate}' AND ROW_KIND = '${ROW_KIND.CLIENT}' AND CLIENT_ID > ${Number(cursor) || 0}
     ORDER BY CLIENT_ID`,
    deps
  )).map((r) => Number(r.CLIENT_ID));

  let done = 0;
  let offeringRows = 0;
  let failedClients = 0;
  let lastId = Number(cursor) || 0;
  const pace = newPace();
  for (let i = 0; i < ids.length; i += s.clientsPerChunk) {
    if (now() >= deadlineMs) {
      logLine(`${LOG_PREFIX} OFFERINGS: time budget reached; resume after client ${lastId} (${ids.length - i} left)`);
      return { cursor: lastId, complete: false, clientsDone: done, offeringRows, failedClients, throttles: pace.throttles };
    }
    const chunk = ids.slice(i, i + s.clientsPerChunk);
    const loadedAt = new Date().toISOString();
    const urls = chunk.map((id) => buildUrl(`${base}/api/client-offerings/`, { client_id: id, per_page: 100 }));
    const results = await fetchMany(urls, { ...deps, pace });
    const rows = [];
    for (let j = 0; j < chunk.length; j++) {
      const clientId = chunk[j];
      const r = results[j];
      let items = null;
      if (r.ok) {
        try {
          items = await fetchRemainingPages(r.json, deps);
        } catch (e) {
          r.ok = false;
          r.error = e;
        }
      }
      if (!r.ok) {
        failedClients++;
        rows.push(stagingRow(runDate, ROW_KIND.FAILED, loadedAt, {
          CLIENT_ID: clientId,
          ERROR: String(r.error?.message || r.error).slice(0, 300),
        }));
        continue;
      }
      for (const o of items) {
        const mapped = mapNexusOfferingRow(o);
        if (mapped.OFFERING_ROW_ID == null) continue;
        rows.push(stagingRow(runDate, ROW_KIND.OFFERING, loadedAt, { CLIENT_ID: clientId, ...mapped }));
        offeringRows++;
      }
    }
    await loadRows(rows, s.stagingTableId, deps);
    done += chunk.length;
    lastId = chunk[chunk.length - 1];
    if (deps.onChunk) await deps.onChunk(lastId);
    logLine(`${LOG_PREFIX} OFFERINGS: clients ${done}/${ids.length} offeringRows=${offeringRows} failedClients=${failedClients} throttles=${pace.throttles} concurrency=${pace.concurrency} cursor=${lastId}`);
  }
  return { cursor: lastId, complete: true, clientsDone: done, offeringRows, failedClients, throttles: pace.throttles };
}

/**
 * RETRY: one slow pass over the clients whose offerings call failed in OFFERINGS, ascending from
 * `cursor`. A client recovered here gets its OFFERING rows plus a RECOVERED marker, which lifts
 * its FAILED row out of the diff's exclusion list. Clients that fail again stay excluded.
 *
 * "Failed in OFFERINGS" = a FAILED row for a client that has a CLIENT row. FAILED rows from the
 * CLIENTS phase belong to clients missing from the list whose detail check failed; they have no
 * CLIENT row and nothing to retry here.
 */
async function runRetryPhase(runDate, cursor, deadlineMs, deps = {}) {
  const s = settings();
  const base = config.nexus.baseUrl;
  const now = deps.now || Date.now;
  const getToken = deps.getNexusAccessToken || getNexusAccessToken;
  const getWithRetry = deps.nexusGetJsonWithRetry || nexusGetJsonWithRetry;
  const staging = fqn(s.datasetId, s.stagingTableId);
  const ids = (await query(
    `SELECT DISTINCT CLIENT_ID FROM ${staging}
     WHERE RUN_DATE = DATE '${runDate}' AND ROW_KIND = '${ROW_KIND.FAILED}' AND CLIENT_ID > ${Number(cursor) || 0}
       AND CLIENT_ID IN (SELECT CLIENT_ID FROM ${staging} WHERE RUN_DATE = DATE '${runDate}' AND ROW_KIND = '${ROW_KIND.CLIENT}')
       AND CLIENT_ID NOT IN (SELECT CLIENT_ID FROM ${staging} WHERE RUN_DATE = DATE '${runDate}' AND ROW_KIND = '${ROW_KIND.RECOVERED}')
     ORDER BY CLIENT_ID`,
    deps
  )).map((r) => Number(r.CLIENT_ID));
  logLine(`${LOG_PREFIX} RETRY: failed clients to retry=${ids.length}`);

  let recovered = 0;
  let stillFailed = 0;
  let lastId = Number(cursor) || 0;
  let pending = [];
  const flush = async () => {
    if (!pending.length) return;
    await loadRows(pending, s.stagingTableId, deps);
    pending = [];
    if (deps.onChunk) await deps.onChunk(lastId);
  };

  for (const clientId of ids) {
    if (now() >= deadlineMs) {
      await flush();
      logLine(`${LOG_PREFIX} RETRY: time budget reached; resume after client ${lastId}`);
      return { cursor: lastId, complete: false, recovered, stillFailed };
    }
    if (s.retryGapMs > 0) await sleep(s.retryGapMs);
    const url = buildUrl(`${base}/api/client-offerings/`, { client_id: clientId, per_page: 100 });
    const loadedAt = new Date().toISOString();
    try {
      const first = await getWithRetry(url, await getToken(), s.retryMaxAttempts);
      const items = await fetchRemainingPages(first, deps);
      for (const o of items) {
        const mapped = mapNexusOfferingRow(o);
        if (mapped.OFFERING_ROW_ID == null) continue;
        pending.push(stagingRow(runDate, ROW_KIND.OFFERING, loadedAt, { CLIENT_ID: clientId, ...mapped }));
      }
      pending.push(stagingRow(runDate, ROW_KIND.RECOVERED, loadedAt, { CLIENT_ID: clientId }));
      recovered++;
    } catch (_e) {
      stillFailed++;
    }
    lastId = clientId;
    if (pending.length >= s.retryLoadEvery) await flush();
  }
  await flush();
  logLine(`${LOG_PREFIX} RETRY: done recovered=${recovered} stillFailed=${stillFailed}`);
  return { cursor: lastId, complete: true, recovered, stillFailed };
}

/** Rep ids in today's staging -> { id: { name, email } } from /api/users/{id}/. */
async function resolveRepUsers(runDate, deps = {}) {
  const s = settings();
  const repCols = Object.keys(REP_ID_COLUMNS);
  const ids = (await query(
    `SELECT DISTINCT id FROM ${fqn(s.datasetId, s.stagingTableId)},
       UNNEST([${repCols.join(", ")}]) AS id
     WHERE RUN_DATE = DATE '${runDate}' AND ROW_KIND = '${ROW_KIND.OFFERING}' AND id IS NOT NULL`,
    deps
  )).map((r) => Number(r.id));
  const results = await fetchMany(ids.map((id) => `${config.nexus.baseUrl}/api/users/${id}/`), deps);
  const users = new Map();
  let failed = 0;
  results.forEach((r, i) => {
    if (r.ok) users.set(ids[i], mapNexusUser(r.json));
    else failed++;
  });
  logLine(`${LOG_PREFIX} FINALIZE: rep users=${ids.length} resolved=${users.size} failed=${failed}`);
  return users;
}

function sqlStr(v) {
  return v == null ? "NULL" : `'${escapeSqlString(v)}'`;
}

/**
 * The diff, as one BigQuery script: build the snapshot from staging, compare it with the current
 * history rows, then close / insert in a single transaction. Re-running it for the same date is a
 * no-op, because the second pass finds the history already equal to the snapshot.
 *
 * @param {object} [opts]
 * @param {string[]} [opts.seedColumns] - columns to copy from the snapshot into the matching current
 *   rows in place before the diff (see COLUMNS_VERSION), so they never count as a change
 */
function buildFinalizeSql(runDate, users, syncTimestampIso, opts = {}) {
  const s = settings();
  const logTable = fqn(s.datasetId, s.tableId);
  const stagingTable = fqn(s.datasetId, s.stagingTableId);
  const userStructs = [...users.entries()].map(
    ([id, u]) => `STRUCT(${Number(id)} AS ID, ${sqlStr(u.name)} AS NAME, ${sqlStr(u.email)} AS EMAIL)`
  );
  const usersSql = userStructs.length
    ? `[${userStructs.join(",\n      ")}]`
    : "ARRAY<STRUCT<ID INT64, NAME STRING, EMAIL STRING>>[]";

  const seedColumns = opts.seedColumns || [];
  const clientCols = CLIENT_COLUMNS.map((c) => c.name);
  const offeringCols = OFFERING_COLUMNS.map((c) => c.name);
  const repJoins = Object.entries(REP_ID_COLUMNS).map(
    ([idCol], i) => `LEFT JOIN users u${i} ON u${i}.ID = o.${idCol}`
  );
  const repSelects = Object.entries(REP_ID_COLUMNS).map(
    ([, prefix], i) => `u${i}.NAME AS ${prefix}_NAME, u${i}.EMAIL AS ${prefix}_EMAIL`
  );
  const changedExpr = `ARRAY_TO_STRING([${TRACKED_COLUMNS.map(
    (col) => `IF(s.${col} IS DISTINCT FROM c.${col}, '${col}', NULL)`
  ).join(", ")}], ', ')`;
  const insertCols = LOG_TABLE_SCHEMA.map((c) => c.name);
  const insertList = insertCols.join(", ");
  const fromSnap = insertCols.map((col) => {
    switch (col) {
      case "LOG_ID": return "GENERATE_UUID()";
      case "ACTIVITY_TYPE": return "x.ACTIVITY";
      case "CHANGED_FIELDS": return "x.CHANGED";
      case "EFFECTIVE_DATE": return "v_run_date";
      case "END_DATE": return "CAST(NULL AS DATE)";
      case "IS_CURRENT": return "TRUE";
      case "SYNC_TIMESTAMP": return "v_sync_ts";
      default: return `x.${col}`;
    }
  }).join(", ");
  const fromRemoved = insertCols.map((col) => {
    switch (col) {
      case "LOG_ID": return "GENERATE_UUID()";
      case "ACTIVITY_TYPE": return "'REMOVED'";
      case "CHANGED_FIELDS": return "CAST(NULL AS STRING)";
      case "EFFECTIVE_DATE": return "v_run_date";
      case "END_DATE": return "CAST(NULL AS DATE)";
      case "IS_CURRENT": return "TRUE";
      case "SYNC_TIMESTAMP": return "v_sync_ts";
      default: return `r.${col}`;
    }
  }).join(", ");

  // Script variables carry a v_ prefix on purpose: BigQuery names are case-insensitive, so a variable
  // called run_date IS the staging column RUN_DATE inside a query on that table, and
  // "WHERE RUN_DATE = run_date" is always true (it pulled every staged day into the snapshot).
  return `
DECLARE v_run_date DATE DEFAULT DATE '${runDate}';
DECLARE v_sync_ts TIMESTAMP DEFAULT TIMESTAMP '${syncTimestampIso}';

CREATE TEMP TABLE snap AS
WITH st AS (
  SELECT * FROM ${stagingTable} WHERE RUN_DATE = v_run_date
),
failed AS (
  SELECT DISTINCT CLIENT_ID FROM st WHERE ROW_KIND = '${ROW_KIND.FAILED}'
  EXCEPT DISTINCT
  SELECT DISTINCT CLIENT_ID FROM st WHERE ROW_KIND = '${ROW_KIND.RECOVERED}'
),
clients AS (
  SELECT * FROM st WHERE ROW_KIND = '${ROW_KIND.CLIENT}'
  QUALIFY ROW_NUMBER() OVER (PARTITION BY CLIENT_ID ORDER BY LOADED_AT DESC) = 1
),
offerings AS (
  SELECT * FROM st WHERE ROW_KIND = '${ROW_KIND.OFFERING}'
  QUALIFY ROW_NUMBER() OVER (PARTITION BY CLIENT_ID, OFFERING_ROW_ID ORDER BY LOADED_AT DESC) = 1
),
users AS (
  SELECT * FROM UNNEST(${usersSql})
)
SELECT
  cl.CLIENT_ID,
  o.OFFERING_ROW_ID,
  ${clientCols.map((c) => `cl.${c}`).join(",\n  ")},
  ${offeringCols.map((c) => `o.${c}`).join(",\n  ")},
  p.CLIENT_CREATED_DATE AS PARENT_CLIENT_CREATED_DATE,
  ${repSelects.join(",\n  ")}
FROM clients cl
LEFT JOIN offerings o ON o.CLIENT_ID = cl.CLIENT_ID
LEFT JOIN clients p ON p.CLIENT_ID = cl.NEXUS_PARENT_CLIENT_ID
${repJoins.join("\n")}
WHERE cl.CLIENT_ID NOT IN (SELECT CLIENT_ID FROM failed);

CREATE TEMP TABLE failed_clients AS
SELECT DISTINCT CLIENT_ID FROM ${stagingTable}
WHERE RUN_DATE = v_run_date AND ROW_KIND = '${ROW_KIND.FAILED}'
EXCEPT DISTINCT
SELECT DISTINCT CLIENT_ID FROM ${stagingTable}
WHERE RUN_DATE = v_run_date AND ROW_KIND = '${ROW_KIND.RECOVERED}';

${seedColumns.length ? `-- One-time seed of newly added / redefined columns (COLUMNS_VERSION): written in place, no history.
UPDATE ${logTable} t
SET ${seedColumns.map((col) => `${col} = s.${col}`).join(",\n    ")}
FROM snap s
WHERE t.IS_CURRENT
  AND t.ACTIVITY_TYPE != 'REMOVED'
  AND t.CLIENT_ID = s.CLIENT_ID
  AND IFNULL(t.OFFERING_ROW_ID, -1) = IFNULL(s.OFFERING_ROW_ID, -1);

` : ""}CREATE TEMP TABLE cur AS
SELECT * FROM ${logTable} WHERE IS_CURRENT;

CREATE TEMP TABLE changes AS
SELECT
  s.*,
  ${PLACEHOLDER_COLUMNS.map((c) => `c.${c.name} AS ${c.name}`).join(",\n  ")},
  CASE
    WHEN c.CLIENT_ID IS NULL THEN 'NEW'
    WHEN c.ACTIVITY_TYPE = 'REMOVED' THEN 'RESTORED'
    ELSE 'UPDATED'
  END AS ACTIVITY,
  IF(c.CLIENT_ID IS NULL OR c.ACTIVITY_TYPE = 'REMOVED', CAST(NULL AS STRING), ${changedExpr}) AS CHANGED,
  c.CLIENT_ID IS NOT NULL AS HAD_CURRENT
FROM snap s
LEFT JOIN cur c
  ON c.CLIENT_ID = s.CLIENT_ID AND IFNULL(c.OFFERING_ROW_ID, -1) = IFNULL(s.OFFERING_ROW_ID, -1)
WHERE c.CLIENT_ID IS NULL
   OR c.ACTIVITY_TYPE = 'REMOVED'
   OR ${changedExpr} != '';

CREATE TEMP TABLE removed AS
SELECT c.*
FROM cur c
LEFT JOIN snap s
  ON s.CLIENT_ID = c.CLIENT_ID AND IFNULL(s.OFFERING_ROW_ID, -1) = IFNULL(c.OFFERING_ROW_ID, -1)
WHERE s.CLIENT_ID IS NULL
  AND c.ACTIVITY_TYPE != 'REMOVED'
  AND c.CLIENT_ID NOT IN (SELECT CLIENT_ID FROM failed_clients);

BEGIN TRANSACTION;

UPDATE ${logTable} t
SET IS_CURRENT = FALSE,
    END_DATE = GREATEST(IFNULL(t.EFFECTIVE_DATE, v_run_date), DATE_SUB(v_run_date, INTERVAL 1 DAY))
FROM (
  SELECT CLIENT_ID, IFNULL(OFFERING_ROW_ID, -1) AS K FROM changes WHERE HAD_CURRENT
  UNION DISTINCT
  SELECT CLIENT_ID, IFNULL(OFFERING_ROW_ID, -1) AS K FROM removed
) k
WHERE t.IS_CURRENT AND t.CLIENT_ID = k.CLIENT_ID AND IFNULL(t.OFFERING_ROW_ID, -1) = k.K;

INSERT INTO ${logTable} (${insertList})
SELECT ${fromSnap} FROM changes x;

INSERT INTO ${logTable} (${insertList})
SELECT ${fromRemoved} FROM removed r;

COMMIT TRANSACTION;

SELECT
  (SELECT COUNT(*) FROM snap) AS snapshot_rows,
  (SELECT COUNTIF(ACTIVITY = 'NEW') FROM changes) AS new_rows,
  (SELECT COUNTIF(ACTIVITY = 'UPDATED') FROM changes) AS updated_rows,
  (SELECT COUNTIF(ACTIVITY = 'RESTORED') FROM changes) AS restored_rows,
  (SELECT COUNT(*) FROM removed) AS removed_rows,
  (SELECT COUNT(*) FROM failed_clients) AS failed_clients;
`;
}

async function runFinalizePhase(runDate, deps = {}, opts = {}) {
  const users = await resolveRepUsers(runDate, deps);
  if (opts.seedColumns?.length) {
    logLine(`${LOG_PREFIX} FINALIZE: seeding ${opts.seedColumns.join(", ")} into current rows (column set v${COLUMNS_VERSION})`);
  }
  const sql = buildFinalizeSql(runDate, users, new Date().toISOString(), opts);
  const rows = await query(sql, deps);
  const summary = rows?.[0] || {};
  logLine(`${LOG_PREFIX} FINALIZE: ${JSON.stringify(summary)}`);
  return summary;
}

// ---------------------------------------------------------------------------------------------
// Client contacts (POC)
// ---------------------------------------------------------------------------------------------

/**
 * CONTACTS: every client of today's CLIENT staging rows, ascending from `cursor`, a chunk at a time.
 * A client whose call succeeded gets its contacts (deleted ones left out) plus an OK marker, even
 * with no contact, so the replace below also clears contacts Nexus no longer has. A failed client
 * gets a FAILED row and keeps its stored contacts.
 */
async function runContactsPhase(runDate, cursor, deadlineMs, deps = {}) {
  const s = settings();
  const base = config.nexus.baseUrl;
  const now = deps.now || Date.now;
  const ids = (await query(
    `SELECT DISTINCT CLIENT_ID FROM ${fqn(s.datasetId, s.stagingTableId)}
     WHERE RUN_DATE = DATE '${runDate}' AND ROW_KIND = '${ROW_KIND.CLIENT}' AND CLIENT_ID > ${Number(cursor) || 0}
     ORDER BY CLIENT_ID`,
    deps
  )).map((r) => Number(r.CLIENT_ID));

  let done = 0;
  let contactRows = 0;
  let failedClients = 0;
  let lastId = Number(cursor) || 0;
  const pace = newPace();
  const schema = CONTACTS_STAGING_TABLE_SCHEMA;
  for (let i = 0; i < ids.length; i += s.clientsPerChunk) {
    if (now() >= deadlineMs) {
      logLine(`${LOG_PREFIX} CONTACTS: time budget reached; resume after client ${lastId} (${ids.length - i} left)`);
      return { cursor: lastId, complete: false, clientsDone: done, contactRows, failedClients, throttles: pace.throttles };
    }
    const chunk = ids.slice(i, i + s.clientsPerChunk);
    const loadedAt = new Date().toISOString();
    const urls = chunk.map((id) => buildUrl(`${base}/api/client-contacts/`, { client_id: id, per_page: 100 }));
    const results = await fetchMany(urls, { ...deps, pace });
    const rows = [];
    for (let j = 0; j < chunk.length; j++) {
      const clientId = chunk[j];
      const r = results[j];
      let items = null;
      if (r.ok) {
        try {
          items = await fetchRemainingPages(r.json, deps);
        } catch (e) {
          r.ok = false;
          r.error = e;
        }
      }
      if (!r.ok) {
        failedClients++;
        rows.push(stagingRow(runDate, CONTACT_ROW_KIND.FAILED, loadedAt, {
          CLIENT_ID: clientId,
          ERROR: String(r.error?.message || r.error).slice(0, 300),
        }, schema));
        continue;
      }
      for (const c of items) {
        if (c?.is_deleted === true) continue;
        const mapped = mapNexusContactRow(c);
        if (mapped.CONTACT_ID == null) continue;
        rows.push(stagingRow(runDate, CONTACT_ROW_KIND.CONTACT, loadedAt, { ...mapped, CLIENT_ID: clientId }, schema));
        contactRows++;
      }
      rows.push(stagingRow(runDate, CONTACT_ROW_KIND.OK, loadedAt, { CLIENT_ID: clientId }, schema));
    }
    await loadRows(rows, s.contactsStagingTableId, deps);
    done += chunk.length;
    lastId = chunk[chunk.length - 1];
    if (deps.onChunk) await deps.onChunk(lastId);
    logLine(`${LOG_PREFIX} CONTACTS: clients ${done}/${ids.length} contactRows=${contactRows} failedClients=${failedClients} throttles=${pace.throttles} concurrency=${pace.concurrency} cursor=${lastId}`);
  }
  return { cursor: lastId, complete: true, clientsDone: done, contactRows, failedClients, throttles: pace.throttles };
}

/**
 * Replace the stored contacts of every client whose contacts call succeeded today (an OK marker),
 * in one transaction. Clients without one (failed, or not in today's list) keep what they had.
 * A chunk staged twice (a crash before its checkpoint) is deduplicated per contact.
 */
function buildContactsFinalizeSql(runDate, syncTimestampIso) {
  const s = settings();
  const table = fqn(s.datasetId, s.contactsTableId);
  const staging = fqn(s.datasetId, s.contactsStagingTableId);
  const cols = CONTACT_COLUMNS.map((c) => c.name);
  return `
DECLARE v_run_date DATE DEFAULT DATE '${runDate}';
DECLARE v_sync_ts TIMESTAMP DEFAULT TIMESTAMP '${syncTimestampIso}';

CREATE TEMP TABLE ok_clients AS
SELECT DISTINCT CLIENT_ID FROM ${staging}
WHERE RUN_DATE = v_run_date AND ROW_KIND = '${CONTACT_ROW_KIND.OK}';

CREATE TEMP TABLE fresh AS
SELECT ${cols.join(", ")}
FROM ${staging}
WHERE RUN_DATE = v_run_date
  AND ROW_KIND = '${CONTACT_ROW_KIND.CONTACT}'
  AND CLIENT_ID IN (SELECT CLIENT_ID FROM ok_clients)
QUALIFY ROW_NUMBER() OVER (PARTITION BY CLIENT_ID, CONTACT_ID ORDER BY LOADED_AT DESC) = 1;

BEGIN TRANSACTION;

DELETE FROM ${table} WHERE CLIENT_ID IN (SELECT CLIENT_ID FROM ok_clients);

INSERT INTO ${table} (${[...cols, "SYNC_TIMESTAMP"].join(", ")})
SELECT ${cols.join(", ")}, v_sync_ts FROM fresh;

COMMIT TRANSACTION;

SELECT
  (SELECT COUNT(*) FROM ok_clients) AS replaced_clients,
  (SELECT COUNT(*) FROM fresh) AS contact_rows,
  (SELECT COUNT(DISTINCT CLIENT_ID) FROM ${staging}
     WHERE RUN_DATE = v_run_date AND ROW_KIND = '${CONTACT_ROW_KIND.FAILED}'
       AND CLIENT_ID NOT IN (SELECT CLIENT_ID FROM ok_clients)) AS failed_clients;
`;
}

async function runContactsFinalize(runDate, deps = {}) {
  const rows = await query(buildContactsFinalizeSql(runDate, new Date().toISOString()), deps);
  const summary = rows?.[0] || {};
  logLine(`${LOG_PREFIX} CONTACTS FINALIZE: ${JSON.stringify(summary)}`);
  return summary;
}

// ---------------------------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------------------------

async function readCheckpoint(deps) {
  if (deps.checkpoint) return deps.checkpoint.get();
  const { getCheckpointRef } = require("./firestoreWorkspace");
  const snap = await getCheckpointRef(settings().checkpointKey).get();
  return snap.exists ? snap.data() : null;
}

async function writeCheckpoint(state, deps) {
  const next = { ...state, updatedAt: new Date().toISOString() };
  if (deps.checkpoint) return deps.checkpoint.set(next);
  const { getCheckpointRef } = require("./firestoreWorkspace");
  await getCheckpointRef(settings().checkpointKey).set(next);
  return next;
}

/**
 * Run (or resume) today's sync until it is done or `budgetMs` is spent.
 *
 * @param {object} [opts]
 * @param {number} [opts.budgetMs] - wall-clock budget for this invocation
 * @param {boolean} [opts.startNew] - restart today's run from scratch even if one is in progress
 * @param {boolean} [opts.allowStart=true] - false = only resume an unfinished run, never start one
 * @param {object} [deps] - test seams
 */
async function runNexusClientLogsSync(opts = {}, deps = {}) {
  const s = settings();
  const now = deps.now || Date.now;
  const startedMs = now();
  const budgetMs = Number.isFinite(opts.budgetMs) ? opts.budgetMs : 25 * 60 * 1000;
  const deadlineMs = startedMs + budgetMs;
  const runDate = opts.runDate || easternDateString(startedMs);

  let state = await readCheckpoint(deps);
  const sameDay = state && state.runDate === runDate;

  if (sameDay && state.phase === PHASE.DONE && !opts.startNew) {
    logLine(`${LOG_PREFIX} run for ${runDate} already DONE — nothing to do`);
    return { runDate, phase: PHASE.DONE, skipped: true };
  }
  // A run half-staged by code with an older column set has staging rows without the new columns:
  // finishing it would seed / diff blanks. Start it over instead (only happens on a mid-run deploy).
  const staleColumns = sameDay && state.phase !== PHASE.DONE && (state.runColumnsVersion || 1) !== COLUMNS_VERSION;
  if (staleColumns) {
    logLine(`${LOG_PREFIX} run for ${runDate} was staged with column set v${state.runColumnsVersion || 1}; restarting at v${COLUMNS_VERSION}`);
  }
  if (!sameDay || opts.startNew || staleColumns) {
    if (opts.allowStart === false && !staleColumns) {
      logLine(`${LOG_PREFIX} no run in progress for ${runDate} and allowStart=false — nothing to do`);
      return { runDate, skipped: true };
    }
    logLine(`${LOG_PREFIX} starting new run for ${runDate}`);
    for (const stagingTableId of [s.stagingTableId, s.contactsStagingTableId]) {
      await query(
        `DELETE FROM ${fqn(s.datasetId, stagingTableId)}
         WHERE RUN_DATE = DATE '${runDate}'
            OR RUN_DATE < DATE_SUB(DATE '${runDate}', INTERVAL ${Number(s.stagingKeepDays)} DAY)`,
        deps
      );
    }
    state = await writeCheckpoint({
      runDate,
      phase: PHASE.CLIENTS,
      cursor: 0,
      startedAt: new Date(startedMs).toISOString(),
      columnsVersion: state?.columnsVersion || 1,
      runColumnsVersion: COLUMNS_VERSION,
    }, deps);
  }

  const result = { runDate };

  if (state.phase === PHASE.CLIENTS) {
    result.clients = await runClientsPhase(runDate, deps);
    state = await writeCheckpoint({ ...state, phase: PHASE.OFFERINGS, cursor: 0 }, deps);
  }

  if (state.phase === PHASE.OFFERINGS) {
    const offeringDeadline = deadlineMs - s.finalizeReserveMs;
    let checkpointState = state;
    const offerings = await runOfferingsPhase(runDate, state.cursor || 0, offeringDeadline, {
      ...deps,
      onChunk: async (lastId) => {
        checkpointState = await writeCheckpoint({ ...checkpointState, cursor: lastId }, deps);
      },
    });
    result.offerings = offerings;
    state = await writeCheckpoint({
      ...checkpointState,
      cursor: offerings.cursor,
      phase: offerings.complete ? PHASE.RETRY : PHASE.OFFERINGS,
      retryCursor: 0,
    }, deps);
    if (!offerings.complete) {
      return { ...result, phase: state.phase, finished: false };
    }
  }

  if (state.phase === PHASE.RETRY) {
    let checkpointState = state;
    const retry = await runRetryPhase(runDate, state.retryCursor || 0, deadlineMs - s.finalizeReserveMs, {
      ...deps,
      onChunk: async (lastId) => {
        checkpointState = await writeCheckpoint({ ...checkpointState, retryCursor: lastId }, deps);
      },
    });
    result.retry = retry;
    state = await writeCheckpoint({
      ...checkpointState,
      retryCursor: retry.cursor,
      phase: retry.complete ? PHASE.FINALIZE : PHASE.RETRY,
    }, deps);
    if (!retry.complete) {
      return { ...result, phase: state.phase, finished: false };
    }
  }

  if (state.phase === PHASE.FINALIZE) {
    if (now() > deadlineMs - Math.floor(s.finalizeReserveMs / 2)) {
      logLine(`${LOG_PREFIX} not enough time left to finalize safely; next slot will do it`);
      return { ...result, phase: state.phase, finished: false };
    }
    result.finalize = await runFinalizePhase(runDate, deps, { seedColumns: seedColumnsSince(state.columnsVersion || 1) });
    state = await writeCheckpoint({
      ...state,
      phase: PHASE.CONTACTS,
      contactsCursor: 0,
      logsFinishedAt: new Date().toISOString(),
      summary: result.finalize,
      columnsVersion: COLUMNS_VERSION,
    }, deps);
  }

  if (state.phase === PHASE.CONTACTS) {
    let checkpointState = state;
    const contacts = await runContactsPhase(runDate, state.contactsCursor || 0, deadlineMs - s.contactsFinalizeReserveMs, {
      ...deps,
      onChunk: async (lastId) => {
        checkpointState = await writeCheckpoint({ ...checkpointState, contactsCursor: lastId }, deps);
      },
    });
    result.contacts = contacts;
    state = await writeCheckpoint({ ...checkpointState, contactsCursor: contacts.cursor }, deps);
    if (!contacts.complete) {
      return { ...result, phase: state.phase, finished: false };
    }
    result.contactsFinalize = await runContactsFinalize(runDate, deps);
    state = await writeCheckpoint({
      ...state,
      phase: PHASE.DONE,
      finishedAt: new Date().toISOString(),
      contactsSummary: result.contactsFinalize,
    }, deps);
  }

  const elapsedMs = now() - startedMs;
  logLine(`${LOG_PREFIX} === ${state.phase} === runDate=${runDate} elapsedMs=${elapsedMs}`);
  return { ...result, phase: state.phase, finished: state.phase === PHASE.DONE, elapsedMs };
}

module.exports = {
  CLIENT_STATUS_LABELS,
  CONTACT_STATUS_LABELS,
  PHASE,
  ROW_KIND,
  CONTACT_ROW_KIND,
  TRACKED_COLUMNS,
  PLACEHOLDER_COLUMNS,
  COLUMNS_VERSION,
  SEED_COLUMNS,
  SEED_COLUMNS_BY_VERSION,
  seedColumnsSince,
  LOG_TABLE_SCHEMA,
  STAGING_TABLE_SCHEMA,
  CONTACTS_TABLE_SCHEMA,
  CONTACTS_STAGING_TABLE_SCHEMA,
  easternDateString,
  clientStatusLabel,
  mapNexusClientRow,
  mapNexusOfferingRow,
  mapNexusContactRow,
  mapNexusUser,
  buildFinalizeSql,
  buildContactsFinalizeSql,
  fetchMany,
  runNexusClientLogsSync,
};
