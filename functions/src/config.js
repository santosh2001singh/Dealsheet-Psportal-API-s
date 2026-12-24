/**
 * Configuration for Deal Sheet BigQuery Sync
 * Uses environment variables set via Firebase Functions config
 */

const config = {
  projectId: process.env.GCP_PROJECT || "cynetdatabase",
  datasetId: process.env.BQ_DATASET || "rr_project_data",
  /** Default single-table target; domain-routed sync omits bq_table and ignores this for writes */
  tableId: process.env.BQ_TABLE || "cynet_health_deal_sheet",
  /**
   * Historical run-rate source tables used to backfill INITIAL_START_DATE/NEW_HIRE_DATE/hierarchy
   * on brand-new EXTENSION rows, one per domain (see recruiterDomainTables.resolveRunrateTableIdForDealSheetTable).
   */
  runrateTableId: process.env.RUNRATE_TABLE_ID || "all_CH_data_runrate",
  /**
   * Canada's legacy source: the run-rate table SKU_NUMBER / CONTRACT_ID / manual ops columns are
   * recovered from, the Canada twin of all_CH_data_runrate.
   *
   * History, because this moved twice: it briefly pointed at all_Health_Canada_Deal_sheet_data,
   * which held the data at the time. That table was recreated empty on 2026-08-24, so lookups
   * against it matched nothing and every synced row landed with a blank SKU and blank manual
   * columns. The populated table is all_Health_Canada_data_Runrate (620 rows, 498 with a SKU) —
   * verified to match all 86 synced deal rows on candidate + facility + parent client + date window.
   */
  runrateCanadaTableId:
    process.env.RUNRATE_CANADA_TABLE_ID || "all_Health_Canada_data_Runrate",
  runrateLocumsTableId: process.env.RUNRATE_LOCUMS_TABLE_ID || "all_locums_runrate",

  /**
   * Cynet Systems runrate (IT / US, ENTITY = SYSTEMS), sourced from CEIPAL instead of Nexus.
   * dealSheetTableId is what systemsDealSheetSync writes; runrateTableId is the history copied from
   * cynetdatabase.cynet_Data.CS_TABLE_RUNRATE (sql/create_systems_deal_sheet_and_runrate_tables.sql).
   */
  systems: {
    dealSheetTableId: process.env.SYSTEMS_DEAL_SHEET_TABLE_ID || "cynet_systems_deal_sheet",
    runrateTableId: process.env.SYSTEMS_RUNRATE_TABLE_ID || "all_CS_data_runrate",
    /**
     * A scheduled run stops itself after this long and saves its page checkpoint, so the 30-minute
     * function timeout never kills it mid-page. CEIPAL pages take ~15-18 s each on the full report.
     */
    timeBudgetMs: parseInt(process.env.SYSTEMS_SYNC_TIME_BUDGET_MS || String(25 * 60 * 1000), 10),
  },

  /** CEIPAL API (ceipalClient.js). Credentials are set in functions/.env only. */
  ceipal: {
    authUrl: process.env.CEIPAL_AUTH_URL || "https://api.ceipal.com/v2/createAuthtoken/",
    email: process.env.CEIPAL_EMAIL || "",
    password: process.env.CEIPAL_PASSWORD || "",
    apiKey: process.env.CEIPAL_API_KEY || "",
    /** Full get-report-data URL of the "Runrate Tool" report, without query string. */
    reportUrl: process.env.CEIPAL_RUNRATE_REPORT_URL || "",
    reportPageLimit: parseInt(process.env.CEIPAL_REPORT_PAGE_LIMIT || "100", 10),
    reportMaxPages: parseInt(process.env.CEIPAL_REPORT_MAX_PAGES || "200", 10),
    requestTimeoutMs: parseInt(process.env.CEIPAL_REQUEST_TIMEOUT_MS || "60000", 10),
    maxRetries: parseInt(process.env.CEIPAL_MAX_RETRIES || "3", 10),
    pageDelayMs: parseInt(process.env.CEIPAL_PAGE_DELAY_MS || "250", 10),
  },
  rateChangeLogDatasetId: process.env.BQ_RATE_CHANGE_LOG_DATASET || "rr_project_data",
  rateChangeLogTableId: process.env.BQ_RATE_CHANGE_LOG_TABLE || "ch_rate_change_logs",
  additionalCostLogDatasetId: process.env.BQ_ADDITIONAL_COST_LOG_DATASET || "rr_project_data",
  additionalCostLogTableId: process.env.BQ_ADDITIONAL_COST_LOG_TABLE || "ch_additional_cost_logs",
  terminationReasonLogDatasetId:
    process.env.BQ_TERMINATION_REASON_LOG_DATASET || "rr_project_data",
  terminationReasonLogTableId:
    process.env.BQ_TERMINATION_REASON_LOG_TABLE || "ch_termination_reason_logs",
  /** Audit log of recruiter-reassignment events: new recruiter's hierarchy at time of change */
  inorganicHierarchyLogDatasetId:
    process.env.BQ_INORGANIC_HIERARCHY_LOG_DATASET || "rr_project_data",
  inorganicHierarchyLogTableId:
    process.env.BQ_INORGANIC_HIERARCHY_LOG_TABLE || "inorganic_hierarchy_logs",
  /** Per-role ownership-change audit log (recruiter / onsite AM / CSM level handovers) */
  ownershipChangeLogDatasetId:
    process.env.BQ_OWNERSHIP_CHANGE_LOG_DATASET || "rr_project_data",
  ownershipChangeLogTableId:
    process.env.BQ_OWNERSHIP_CHANGE_LOG_TABLE || "ownership_change_logs",
  /**
   * Master switch for every ownership_change_logs write (inserts, date sync, candidate name sync).
   * OFF unless OWNERSHIP_LOG_WRITES_ENABLED=true. The table was rebuilt from the data team's history
   * on 2026-10-02 (sql/ownership_rebuild/); deploy with this off, clean out anything the old code
   * wrote (05_delete_old_code_rows.sql), then set it to true in functions/.env and redeploy.
   */
  ownershipLogWritesEnabled: process.env.OWNERSHIP_LOG_WRITES_ENABLED === "true",
  /**
   * ownership_change_logs: the data team reload (sql/ownership_rebuild/03, EDITED_BY=DATA_TEAM_SYNC)
   * is the history up to this moment; the sync only logs changes first seen after it. Move it if
   * the data team data is reloaded.
   */
  ownershipLogDataTeamCutoff: process.env.OWNERSHIP_LOG_DATA_TEAM_CUTOFF || "2026-10-02T12:50:26Z",

  batchSize: parseInt(process.env.BATCH_SIZE || "300", 10),
  /** Nexus job-submittals per_page (deal-sheet sync paths); override via PER_PAGE */
  perPage: parseInt(process.env.PER_PAGE || "300", 10),
  /** Max candidates per enrich wave (controls API fan-out burst size) */
  enrichBatchSize: parseInt(process.env.ENRICH_BATCH_SIZE || "300", 10),
  /** Parallel Nexus GETs per batch; lower default to reduce 500s under load */
  fetchAllMax: parseInt(process.env.FETCH_ALL_MAX || "20", 10),
  maxRetries: parseInt(process.env.MAX_RETRIES || "3", 10),
  /** Delay between fetch chunks; slightly higher default for API stability */
  batchDelayMs: parseInt(process.env.BATCH_DELAY_MS || "100", 10),

  /**
   * Per-domain Nexus fan-out tuning, applied on top of the values above.
   *
   * Canada and Locums run with NO start-date filter, so one run enriches the whole Nexus history —
   * a single Canada wave fired 3222 requests on 2026-08-24 and tripped the edge (Cloud Armor) rate
   * limit, which answers with an HTML 403 page. Health still fetches only from 2026-01-01, so its
   * volume never reaches that point from the insert side.
   *
   * These live in code rather than per-function env vars on purpose: setting them with
   * `gcloud --update-env-vars` truncated NEXUS_PASSWORD at its trailing "#" (shell comment), which
   * broke Canada's auth with a 401. Keeping the tuning here means every function can be deployed
   * with plain `firebase deploy`, which reads .env verbatim and handles "#" correctly.
   *
   * An explicit env var still wins — see resolveDomainTuning.
   */
  domainTuning: {
    canada: { fetchAllMax: 5, batchDelayMs: 500, maxRetries: 5, placementConcurrency: 2 },
    /**
     * Health hits the same edge limit from the other direction. Its start-date bound keeps any one
     * enrich wave small, but the UPDATE trigger used to reuse fetchAllMax as its per-placement
     * concurrency (see syncService), so 20 placements refreshed in parallel and each fired its own
     * submittal GET. On 2026-09-03 that put ~60 requests into a 0.4s window and the edge answered
     * HTML 403s; the run logged not_found=1006 of 1200 checked and appended only 1 row. The same
     * placement ids returned 200 JSON on a direct call, confirming a throttle rather than a
     * permission problem. Dropping fetchAllMax to 10 halved the burst but did not clear it — see
     * placementConcurrency below, which is the knob that actually bounds the update trigger.
     *
     * Health's volume is far larger than Canada's, so it is paced less aggressively than canada
     * above — enough headroom to stay under the limit without stretching the run past its timeout.
     */
    health: { fetchAllMax: 10, batchDelayMs: 250, maxRetries: 5, placementConcurrency: 3 },
    /**
     * Locums joined the unfiltered domains in Sep 2026: its START_DATE lower bound was removed so
     * the sync covers the full Nexus history, and its very first run after that hit exactly the
     * failure Canada's numbers were written for — dealsheetsynctriggerlocums logging HTML 403s on
     * every wave1 sub-request (deal-sheets, hours, revenue, rates, additional-costs, travel,
     * client-costs, rate-changes) for one deal sheet id after another, and finishing
     * "wave1 fallback: skipped=82 successful=344".
     *
     * A 403 there is the edge throttling the burst, not a permission problem: the same URLs return
     * 200 on a direct call, and the run's own wave2 came back clean once the requests had spread
     * out. Until that run locums sat on the untuned defaults (fetchAllMax 20, batchDelayMs 100),
     * which is the fastest fan-out of any domain — the opposite of what an unfiltered history needs.
     *
     * Paced like canada, for the same reason: both enrich their whole history in one run.
     */
    locums: { fetchAllMax: 5, batchDelayMs: 500, maxRetries: 5, placementConcurrency: 2 },
  },
  /**
   * How many placements the UPDATE trigger refreshes in parallel.
   *
   * This is deliberately NOT fetchAllMax. fetchAllMax means "how many URLs go out in one chunk of a
   * single enrich wave" — it bounds a flat list of URLs. The update trigger's loop is a different
   * shape: each unit of work is one whole placement, and refreshing one placement costs ~13 Nexus
   * requests, not one:
   *
   *     1  /api/job-submittals/      (fetchSubmittalByPlacementId, resolveRefreshSeed)
   *     1  /api/deal-sheet-candidates/?job_id=...   (resolveRefreshSeed)
   *    11  wave1 enrich (deal-sheets, hours, revenue, rates, additionalCosts, travelAllowances,
   *        clientCosts, rateChanges, jobs, candidates, candidateTypes)
   *
   * So running the loop at fetchAllMax=10 did not mean 10 concurrent requests — it meant ~130, and
   * the first two of those 13 are issued BEFORE the enrich wave, so fetchAllMax's own chunking never
   * bounded them at all. That is the burst the edge answered with HTML 403s on 2026-09-11: six
   * distinct job_ids all 403-ing inside the same second, then the identical URLs returning 200 once
   * the backoff had spread them out (wave2 came back in 408ms in the same run).
   *
   * 3 placements x ~13 requests = ~39 in flight, which sits under the edge limit while keeping the
   * run well inside its timeout. Canada is already the throttle-sensitive domain (it runs unfiltered
   * over full history) so it gets 2.
   */
  updatePlacementConcurrency: parseInt(process.env.UPDATE_PLACEMENT_CONCURRENCY || "3", 10),
  /**
   * Per-request Nexus timeout. Without one, axios waits forever on a hung socket: a run on Aug 19
   * 2026 processed 9 submittal pages in 28 min at a steady ~3 min/page, then sat on page 10 for 22+
   * min against ECONNRESET retries until the 30-min function timeout killed it. A dead socket must
   * fail fast so the retry (and then the individual-URL fallback) can make progress instead of the
   * whole run's budget draining into one request.
   *
   * 45s is well above a healthy Nexus response and well below the function timeout, so a request that
   * hits it is genuinely stuck rather than merely slow.
   */
  requestTimeoutMs: parseInt(process.env.NEXUS_REQUEST_TIMEOUT_MS || "45000", 10),

  nexus: {
    baseUrl:
      process.env.NEXUS_BASE_URL ||
      "https://nexusapi.cynetcorp.com",
    username: process.env.NEXUS_USERNAME || "",
    password: process.env.NEXUS_PASSWORD || "",
    csrfToken:
      process.env.NEXUS_CSRF_TOKEN ||
      "We7tSedQczm55SseMel5niQnHkVbxDm6zsBeg5GckCjdzEFPamijsjYd38sXANYk",
  },

  bigQuery: {
    ignoreUnknownValues: true,
    skipInvalidRows: true,
    insertIdField: "DEAL_SHEET_ID",
  },

  serviceAccount: {
    type: "service_account",
    project_id: process.env.BQ_SERVICE_ACCOUNT_PROJECT_ID || "cynetdatabase",
    private_key_id: process.env.BQ_SERVICE_ACCOUNT_PRIVATE_KEY_ID || "",
    private_key: (process.env.BQ_SERVICE_ACCOUNT_PRIVATE_KEY || "").replace(/\\n/g, "\n"),
    client_email: process.env.BQ_SERVICE_ACCOUNT_CLIENT_EMAIL || "",
    token_uri: process.env.BQ_SERVICE_ACCOUNT_TOKEN_URI || "https://oauth2.googleapis.com/token",
  },

  /** Comma-separated Nexus organization_submittal_status_code values for /api/job-submittals/ list */
  submittalStatusCodes: process.env.SUBMITTAL_STATUS_CODES || "PERM_STARTS,ACTIVE,BOOKED",

  /**
   * When false, NEW_HIRE_DATE is not frozen on update-append and DEAL NEW_HIRE_DATE diffs trigger append
   * (one-time migration: set NEW_HIRE_DATE_FREEZE_ENABLED=false in Firebase env, run update sync, re-enable).
   */
  newHireDateFreezeEnabled: process.env.NEW_HIRE_DATE_FREEZE_ENABLED !== "false",

  /**
   * When false, EXTENSION_DATE is not frozen on update-append and EXTENSION EXTENSION_DATE diffs trigger append
   * (one-time migration: set EXTENSION_DATE_FREEZE_ENABLED=false in Firebase env, run update sync, re-enable).
   */
  extensionDateFreezeEnabled: process.env.EXTENSION_DATE_FREEZE_ENABLED !== "false",

  /**
   * When false, SUBMISSION_DATE is not frozen on update-append and SUBMISSION_DATE diffs trigger append
   * (one-time migration: set SUBMISSION_DATE_FREEZE_ENABLED=false in Firebase env, run update sync, re-enable).
   */
  submissionDateFreezeEnabled: process.env.SUBMISSION_DATE_FREEZE_ENABLED !== "false",

  /**
   * START_DATE swap (Nov 2026, see startDateSwap.js): cynet_health_deal_sheet and the Health run-rate
   * table store START_DATE = original start and EXTENSION_START_DATE = the placement's own start.
   * When false, rows are written in the old format again. Reads handle both formats either way.
   */
  startDateSwapWriteEnabled: process.env.START_DATE_SWAP_WRITE_ENABLED !== "false",

  /** Parent Firestore document for deal-sheet sync state (subcollections below) */
  firestoreWorkspace: {
    collection: process.env.FIRESTORE_WORKSPACE_COLLECTION || "workspaces",
    docId: process.env.FIRESTORE_WORKSPACE_DOC_ID || "run-rate-tool",
  },

  backfill: {
    /** Default pages per resume invocation (0 = no cap unless max_pages query is passed) */
    pageLimitPerRun: parseInt(process.env.BACKFILL_PAGE_LIMIT_PER_RUN || "0", 10),
    /** Firestore collection/doc for resume cursor state */
    checkpointCollection: process.env.BACKFILL_CHECKPOINT_COLLECTION || "dealSheetSyncCheckpoints",
    checkpointKey: process.env.BACKFILL_CURSOR_KEY || "active-records-default",
  },

  /**
   * Per-table prefixed CONTRACT_ID config (CHC/CAC/LOC + first sequence value).
   *
   * cynet health restarts at CHC23000 (Aug 2026) to leave the pre-reset CHC1000-range ids well
   * behind; canada and locums keep their original 1000 start. NOTE: startValue only applies when
   * the Firestore sequence doc does not exist yet — an existing doc's stored nextValue always wins
   * (see allocateContractIds). After a data reset, delete or reset the doc as well, otherwise the
   * old counter carries on: see sql/reset_contract_id_sequences.md.
   */
  contractIdByTable: {
    cynet_health_deal_sheet: { prefix: "CHC", startValue: 23000 },
    cynet_health_canada_deal_sheet: { prefix: "CAC", startValue: 1000 },
    cynet_locums_deal_sheet: { prefix: "LOC", startValue: 1000 },
    /** Cynet Systems (CEIPAL): one CONTRACT_ID per PLACEMENT_ID, minted on first insert. */
    cynet_systems_deal_sheet: { prefix: "CSC", startValue: 1000 },
  },

  /** Firestore collection for per-table CONTRACT_ID sequences (doc id = table id) */
  contractIdSequence: {
    collection: process.env.CONTRACT_ID_SEQUENCE_COLLECTION || "contractIdSequences",
  },

  /** Contract ids a person assigned at approve time; the sync never overrides them (contractIdOverride.js). */
  contractIdOverride: {
    collection: process.env.CONTRACT_ID_OVERRIDE_COLLECTION || "contractIdOverrides",
  },

  /** Employee directory used to resolve recruiter/hierarchy emp numbers by email */
  directoryEmployees: {
    datasetId: process.env.DIRECTORY_EMPLOYEES_DATASET || "MISC",
    tableId: process.env.DIRECTORY_EMPLOYEES_TABLE || "directory_employees",
  },

  /** Employee org-chart hierarchy snapshots, keyed by employee external_id, used to backfill
   * recruiter hierarchy (TEAM_LEAD, ATL, RM, etc.) on brand-new DEAL_TYPE=DEAL rows */
  directoryEmployeeHierarchy: {
    datasetId: process.env.DIRECTORY_EMPLOYEE_HIERARCHY_DATASET || "MISC",
    tableId: process.env.DIRECTORY_EMPLOYEE_HIERARCHY_TABLE || "directory_employee_hierarchy",
  },

  /** Employee master used to check STATUS (Active/Inactive) + IMMEDIATE_MANAGER + DESIGNATION by
   * name for EXTENSION inorganic hierarchy resolution. Table name contains a space ("Ph and India")
   * so it must be backtick-quoted in SQL. */
  departmentData: {
    datasetId: process.env.DEPARTMENT_DATA_DATASET || "Department_Data",
    tableId: process.env.DEPARTMENT_DATA_TABLE || "Ph and India",
  },

  /**
   * AITA candidate webhook (Health only, aitaWebhook.js). Off unless AITA_WEBHOOK_ENABLED=true, so a
   * deploy never starts sending on its own.
   */
  aitaWebhook: {
    enabled: String(process.env.AITA_WEBHOOK_ENABLED || "").trim().toLowerCase() === "true",
    url: process.env.AITA_WEBHOOK_URL || "",
    token: process.env.AITA_WEBHOOK_TOKEN || "",
    sourceTableId: process.env.AITA_WEBHOOK_SOURCE_TABLE || "cynet_health_deal_sheet",
    outboxTableId: process.env.AITA_WEBHOOK_OUTBOX_TABLE || "aita_webhook_outbox",
    knownCandidatesTableId:
      process.env.AITA_WEBHOOK_KNOWN_CANDIDATES_TABLE || "aita_webhook_known_candidates",
    timeoutMs: parseInt(process.env.AITA_WEBHOOK_TIMEOUT_MS || "10000", 10),
    concurrency: parseInt(process.env.AITA_WEBHOOK_CONCURRENCY || "5", 10),
    maxAttempts: parseInt(process.env.AITA_WEBHOOK_MAX_ATTEMPTS || "5", 10),
    maxEventsPerRun: parseInt(process.env.AITA_WEBHOOK_MAX_EVENTS_PER_RUN || "200", 10),
  },

  /**
   * Nexus client details history (nexusClientLogsService.js): every Nexus client + offering, one
   * row per change, then each client's current contacts. Weekdays 10:00 ET, resumed half-hourly up to
   * 13:30 until the day's run is done.
   * concurrency 20 / delay 150ms was clean on 300 calls from a laptop but drew edge HTML 403s on
   * ~0.7% of clients in the first live run (2026-12-17), so the default is 15 / 200ms, and the sync
   * halves it and cools down on a throttle; the RETRY phase picks up whatever still fails.
   */
  nexusClientLogs: {
    datasetId: process.env.NEXUS_CLIENT_LOGS_DATASET || "",
    tableId: process.env.NEXUS_CLIENT_LOGS_TABLE || "nexus_client_logs",
    stagingTableId: process.env.NEXUS_CLIENT_LOGS_STAGING_TABLE || "nexus_client_logs_staging",
    contactsTableId: process.env.NEXUS_CLIENT_CONTACTS_TABLE || "nexus_client_contacts",
    contactsStagingTableId: process.env.NEXUS_CLIENT_CONTACTS_STAGING_TABLE || "nexus_client_contacts_staging",
    concurrency: parseInt(process.env.NEXUS_CLIENT_LOGS_CONCURRENCY || "15", 10),
    batchDelayMs: parseInt(process.env.NEXUS_CLIENT_LOGS_BATCH_DELAY_MS || "200", 10),
  },

  peoplestrong: {
    authUrl:
      process.env.PS_AUTH_URL ||
      "https://auth.peoplestrong.com/auth/realms/1227/protocol/openid-connect/token",
    dataUrl:
      process.env.PS_DATA_URL ||
      "https://api.peoplestrong.com/api/integration/Outbound/CynetSystemsPrivateLimited_HRIS_EmployeeData",
    authBasicToken: process.env.PS_AUTH_BASIC_TOKEN || "",
    apiKey: process.env.PS_API_KEY || "",
    integrationMasterName: process.env.PS_INTEGRATION_MASTER_NAME || "EmployeeData",
    employeeDatasetId: process.env.PS_BQ_DATASET || "Department_Data",
    employeeTableId: process.env.PS_BQ_TABLE || "PS_Portal_Employee_Details",
  },
};

/**
 * The env/default tuning values as loaded at module start, before any domain override is applied.
 * applyDomainTuning mutates config.fetchAllMax and friends, so the fallbacks have to come from an
 * immutable snapshot or one domain's run would poison the next resolve() in the same process.
 */
const TUNING_BASELINE = Object.freeze({
  fetchAllMax: config.fetchAllMax,
  batchDelayMs: config.batchDelayMs,
  maxRetries: config.maxRetries,
  placementConcurrency: config.updatePlacementConcurrency,
});

/**
 * Nexus fan-out tuning for one sync domain.
 *
 * ONLY the request-pacing knobs vary by domain — how many Nexus GETs run in parallel, the gap
 * between batches, and how many times a transient failure is retried. Credentials (NEXUS_USERNAME /
 * NEXUS_PASSWORD / NEXUS_BASE_URL / NEXUS_CSRF_TOKEN) are the SAME for every domain and are never
 * touched here: all three pull from the same Nexus account.
 *
 * Precedence: an explicit env var always wins, then the per-domain entry, then the global default.
 * That keeps a one-off override possible without editing code.
 *
 * @param {string} [domain] - "health" | "canada" | "locums"
 * @returns {{fetchAllMax: number, batchDelayMs: number, maxRetries: number}}
 */
function resolveDomainTuning(domain) {
  const key = domain == null ? "" : String(domain).trim().toLowerCase();
  const perDomain = config.domainTuning[key] || {};
  const fromEnv = (name) => {
    const raw = process.env[name];
    if (raw == null || String(raw).trim() === "") return null;
    const n = parseInt(String(raw).trim(), 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  // Fall back to the BASELINE, never to config.* — applyDomainTuning mutates those, so reading them
  // here would let one domain's values leak into the next resolve() in the same process.
  return {
    fetchAllMax: fromEnv("FETCH_ALL_MAX") ?? perDomain.fetchAllMax ?? TUNING_BASELINE.fetchAllMax,
    batchDelayMs:
      fromEnv("BATCH_DELAY_MS") ?? perDomain.batchDelayMs ?? TUNING_BASELINE.batchDelayMs,
    maxRetries: fromEnv("MAX_RETRIES") ?? perDomain.maxRetries ?? TUNING_BASELINE.maxRetries,
    placementConcurrency:
      fromEnv("UPDATE_PLACEMENT_CONCURRENCY") ??
      perDomain.placementConcurrency ??
      TUNING_BASELINE.placementConcurrency,
  };
}

/**
 * Apply a domain's fan-out tuning to the live config, for the rest of this process.
 *
 * Each scheduled function runs exactly ONE domain (dealSheetSyncTriggerCanada only ever syncs
 * canada), so mutating the shared config at the start of a run is safe and keeps every downstream
 * batching site — nexusFetchAllJsonBatched, the enricher's note batches, the retry wrapper — on the
 * right values without threading a parameter through every call.
 *
 * Idempotent and logged, so a run's actual pacing is visible in the logs.
 *
 * @param {string} [domain]
 * @returns {{fetchAllMax: number, batchDelayMs: number, maxRetries: number}} the applied values
 */
function applyDomainTuning(domain) {
  const t = resolveDomainTuning(domain);
  config.fetchAllMax = t.fetchAllMax;
  config.batchDelayMs = t.batchDelayMs;
  config.maxRetries = t.maxRetries;
  config.updatePlacementConcurrency = t.placementConcurrency;
  return t;
}

module.exports = config;
module.exports.resolveDomainTuning = resolveDomainTuning;
module.exports.applyDomainTuning = applyDomainTuning;
