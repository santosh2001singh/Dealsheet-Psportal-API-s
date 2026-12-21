/**
 * Column Mappings
 * Transform Nexus API data to BigQuery schema
 */

const { normalizeNexusResourceId } = require("./nexusClient");
const {
  isCanadaDealSheetRow,
  computeCanadaDerivedPlacementFields,
} = require("./canadaDerivedPlacementFields");
const {
  isLocumsDealSheetRow,
  computeLocumsDerivedPlacementFields,
} = require("./locumsDerivedPlacementFields");
const { normalizeContractIdOrNull } = require("./contractIdFormat");
const { usesRegularHoursOtSplit, normalizeOvertimeId } = require("./w2PayRateNew");

/**
 * Convert value to number or null
 */
function toNumberOrNull(value) {
  if (value === "" || value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * Add two numbers, treating null as 0
 */
function addNumbersOrNull(a, b) {
  if (a == null && b == null) return null;
  return (a || 0) + (b || 0);
}

/**
 * Trim contact value
 */
function trimContactValue(v) {
  if (v == null) return null;
  const s = String(v).trim();
  return s === "" ? null : s;
}

/**
 * US state_code -> REGION mapping
 */
function mapUsStateCodeToRegion(stateCode) {
  if (stateCode == null || String(stateCode).trim() === "") return "Pacific West";
  const s = String(stateCode).trim().toUpperCase();
  
  const northEast = { VT: 1, ME: 1, NH: 1, NY: 1, MA: 1, CT: 1, RI: 1, NJ: 1 };
  const midAtlantic = { DE: 1, PA: 1, MD: 1, DC: 1, VA: 1, WV: 1 };
  const southEast = { NC: 1, SC: 1, GA: 1, FL: 1, TN: 1, MS: 1, AL: 1 };
  const midWest = { IN: 1, OH: 1, MI: 1, WI: 1, MN: 1, KY: 1, MO: 1, IA: 1, IL: 1, ND: 1, SD: 1, NE: 1, KS: 1 };
  const southWest = { AZ: 1, NM: 1, TX: 1, OK: 1, AR: 1, LA: 1 };
  
  if (northEast[s]) return "North East";
  if (midAtlantic[s]) return "Mid Atlantic";
  if (southEast[s]) return "South East";
  if (midWest[s]) return "Mid West";
  if (southWest[s]) return "South West";
  return "Pacific West";
}

/**
 * CITY_ZIPCODE as the business reads it: "New York City, 10016" (same as the CEIPAL mapping and the
 * data-team run-rate rows). Until 2026-12-21 the Nexus mapping wrote "10016 New York City".
 */
function formatCityZipcode(city, zip) {
  if (zip && city) return `${city}, ${zip}`;
  return zip || city || null;
}

// The old Nexus shape: zip first, then city. Zips Nexus actually sends: US 5-digit (+4), US with the
// leading zero dropped ("8629 Trenton"), Canadian postal codes with or without the space, "Unknown".
// 4+ digits only, so a zip-less Canadian city like "100 Mile House" is never split.
const ZIP_FIRST_CITY_ZIPCODE_RE = /^(\d{4,5}(?:-\d{4})?|[A-Za-z]\d[A-Za-z] ?\d[A-Za-z]\d|Unknown)\s+(\S.*)$/;

/**
 * "10016 New York City" → "New York City, 10016"; any other value comes back unchanged. Used when
 * comparing, so a stored row in the old shape is not seen as a client change (no new update row).
 */
function canonicalCityZipcode(value) {
  if (typeof value !== "string") return value;
  const m = ZIP_FIRST_CITY_ZIPCODE_RE.exec(value.trim());
  return m ? formatCityZipcode(m[2].trim(), m[1]) : value;
}

/**
 * Map client data to BigQuery schema
 */
function mapClientToBq(client, parentClientName) {
  if (!client) return {};
  const zd = client.zipcode_data;
  const zip = (zd?.zipcode ?? "").toString().trim();
  const city = (zd?.city ?? "").toString().trim();

  const cityZipcode = formatCityZipcode(city, zip);

  const stateCode = (zd?.state_code ?? "").toString().trim() || null;
  const region = mapUsStateCodeToRegion(stateCode);
  const facilityName =
    client.name == null || String(client.name).trim() === ""
      ? null
      : String(client.name).trim();
  const parentFromApi =
    parentClientName != null && String(parentClientName).trim() !== ""
      ? String(parentClientName).trim()
      : null;
  const parentName = parentFromApi ?? facilityName;
  
  // Independent facilities come back with parent_client null. Both parent columns then fall back to
  // the client's own identity — PARENT_CLIENT_NAME to its name (above) and NEXUS_PARENT_CLIENT_ID to
  // its id — so a facility is always its own parent rather than an unjoinable null.
  const rawParent = client?.parent_client;
  const rawParentId =
    rawParent != null && typeof rawParent === "object" && rawParent.id != null
      ? rawParent.id
      : rawParent;
  const parentIdNum = rawParentId == null || rawParentId === "" ? null : Number(rawParentId);
  const parentIdFromApi =
    parentIdNum != null && Number.isFinite(parentIdNum) ? Math.trunc(parentIdNum) : null;
  const ownIdNum = client?.id == null || client.id === "" ? null : Number(client.id);
  const ownId = ownIdNum != null && Number.isFinite(ownIdNum) ? Math.trunc(ownIdNum) : null;
  const nexusParentClientId = parentIdFromApi ?? ownId;
  
  return {
    FACILITY_NAME: client.name ?? null,
    CITY_ZIPCODE: cityZipcode,
    CLIENT_STATE: stateCode,
    REGION: region,
    NEXUS_PARENT_CLIENT_ID: nexusParentClientId,
    PARENT_CLIENT_NAME: parentName,
  };
}

/**
 * Map deal sheet candidate to BigQuery schema
 */
function resolveDealSheetStatusForBq(item, options = {}) {
  const persistFromCandidate = options.persistDealSheetStatusFromCandidate === true;
  if (!persistFromCandidate) return "FINAL";

  const raw = item?.deal_sheet_status_code ?? item?.deal_sheet_status ?? "";
  const key = String(raw).trim().toUpperCase();
  if (key === "VERBAL") return "VERBAL";
  if (key === "FINAL") return "FINAL";
  return "FINAL";
}

function mapDealSheetCandidateToBq(item, options = {}) {
  function truncId(str) {
    if (str == null || str === "") return null;
    const n = Number(str);
    return Number.isFinite(n) ? Math.trunc(n) : null;
  }
  const dsStr = normalizeNexusResourceId(item?.deal_sheet);
  const jobStr = normalizeNexusResourceId(item?.job);
  const candStr = normalizeNexusResourceId(item?.candidate);
  const cliStr = normalizeNexusResourceId(item?.client);
  const dealSheetStatus = resolveDealSheetStatusForBq(item, options);
  return {
    DEAL_SHEET_ID: truncId(dsStr),
    DEAL_SHEET_STATUS: dealSheetStatus,
    INTERNAL_JOB_ID: truncId(jobStr),
    CANDIDATE_ID: truncId(candStr),
    CLIENT_ID: truncId(cliStr),
  };
}

/**
 * Get VMS display value from deal sheet
 */
function dealSheetVmsDisplayValue(dealSheet) {
  const v = dealSheet?.vms;
  if (v != null && typeof v === "object" && v.value != null) {
    const s = String(v.value).trim();
    return s || null;
  }
  return null;
}

/**
 * Format Nexus billable_orientation for BigQuery (percent display string).
 * API "70.00" -> "70.00%"; null/blank -> "0.00%".
 */
function formatBillableOrientationPercent(value) {
  if (value == null || String(value).trim() === "") return "0.00%";
  const raw = String(value).trim().replace(/%/g, "");
  const n = Number(raw);
  if (!Number.isFinite(n)) return "0.00%";
  return `${n.toFixed(2)}%`;
}

/**
 * Map deal sheet detail to BigQuery schema
 */
function mapDealSheetDetailToBq(dealSheet) {
  const lodging = toNumberOrNull(dealSheet?.lodging_amount);
  const meal = toNumberOrNull(dealSheet?.meal_amount);
  const vmsFee = toNumberOrNull(dealSheet?.vms_fee);

  // Nexus sends an ISO instant ("2026-06-23T17:34:16Z"); pass it through as a trimmed string the way
  // SUBMISSION_DATE does and let BigQuery parse it into the TIMESTAMP column.
  const createdRaw = dealSheet?.created_date;
  const createdStr =
    createdRaw == null || String(createdRaw).trim() === "" ? null : String(createdRaw).trim();

  return {
    DEAL_SHEET_ID: dealSheet?.id ?? null,
    DEAL_SHEET_CREATED_DATE: createdStr,
    WEEKLY_PER_DIEM_NON_TAXED: addNumbersOrNull(lodging, meal),
    DEAL_TYPE: dealSheet?.type ?? null,
    GP_PERCENTAGE: toNumberOrNull(dealSheet?.gross_margin_percentage),
    CLIENT_MSP_FEE: vmsFee == null ? null : vmsFee / 100,
    NBO_HOURS: toNumberOrNull(dealSheet?.non_billable_orientation_hrs),
    BILLABLE_ORIENTATION_HRS: toNumberOrNull(dealSheet?.billable_orientation_hrs),
    BILLABLE_ORIENTATION: formatBillableOrientationPercent(dealSheet?.billable_orientation),
    PROJECT_DURATION: toNumberOrNull(dealSheet?.job_duration),
    VMS: dealSheetVmsDisplayValue(dealSheet),
  };
}

/**
 * Map user to full name
 */
function mapUserToFullName(user) {
  const first = (user?.first_name ?? "").toString().trim();
  const middle = (user?.middle_name ?? "").toString().trim();
  const last = (user?.last_name ?? "").toString().trim();
  return [first, middle, last].filter(Boolean).join(" ") || null;
}

/**
 * Convert id-like value to integer or null
 */
function toIntOrNull(value) {
  const n = value == null || value === "" ? null : Number(value);
  return n != null && Number.isFinite(n) ? Math.trunc(n) : null;
}

/**
 * Normalize recruiter object from job submittal payload
 */
function normalizeRecruiterFromSubmittal(submittalRow) {
  const raw = submittalRow?.recruiter;
  if (raw == null) return null;
  if (typeof raw === "object") {
    return {
      id: toIntOrNull(raw.id),
      first_name: raw.first_name ?? null,
      middle_name: raw.middle_name ?? null,
      last_name: raw.last_name ?? null,
      email: raw.email ?? null,
    };
  }
  return { id: toIntOrNull(raw), first_name: null, middle_name: null, last_name: null, email: null };
}

/**
 * Primary phone field mapping
 */
const PRIMARY_PHONE_FIELD = {
  CELL_PHONE: "cell_phone",
  HOME_PHONE: "home_phone",
  WORK_PHONE: "work_phone",
  LEAP_PHONE: "leap_phone",
  ADDITIONAL_PHONE: "additional_phone",
};

/**
 * Get primary phone from contact row
 */
function primaryPhoneFromContactRow(info) {
  if (!info || typeof info !== "object") return null;
  const key = (info.primary_phone ?? "").toString().trim().toUpperCase();
  const field = PRIMARY_PHONE_FIELD[key];
  if (field) {
    const v = trimContactValue(info[field]);
    if (v) return v;
  }
  return (
    trimContactValue(info.cell_phone) ??
    trimContactValue(info.home_phone) ??
    trimContactValue(info.work_phone) ??
    trimContactValue(info.leap_phone) ??
    trimContactValue(info.additional_phone) ??
    null
  );
}

/**
 * Get candidate email from contact info
 */
function candidateEmailFromContactInfo(candidate) {
  const rows = candidate?.candidate_contact_info;
  if (!Array.isArray(rows)) return null;
  for (const row of rows) {
    const e = trimContactValue(row?.primary_email);
    if (e) return e;
  }
  return null;
}

/**
 * Get candidate phone from contact info
 */
function candidatePhoneFromContactInfo(candidate) {
  const rows = candidate?.candidate_contact_info;
  if (!Array.isArray(rows)) return null;
  for (const row of rows) {
    const p = primaryPhoneFromContactRow(row);
    if (p) return p;
  }
  return null;
}

/**
 * Secondary email from contact info: secondary_email first, then leap_email.
 */
function secondaryEmailFromContactRow(info) {
  if (!info || typeof info !== "object") return null;
  return (
    trimContactValue(info.secondary_email) ?? trimContactValue(info.leap_email) ?? null
  );
}

/**
 * Get candidate secondary email from contact info.
 */
function candidateSecondaryEmailFromContactInfo(candidate) {
  const rows = candidate?.candidate_contact_info;
  if (!Array.isArray(rows)) return null;
  for (const row of rows) {
    const e = secondaryEmailFromContactRow(row);
    if (e) return e;
  }
  return null;
}

/**
 * Secondary phone from contact info: leap_phone first, then work_phone, then home_phone.
 * No dedupe against cell_phone — leap_phone is often the same number as the primary.
 */
function secondaryCellPhoneFromContactRow(info) {
  if (!info || typeof info !== "object") return null;
  return (
    trimContactValue(info.leap_phone) ??
    trimContactValue(info.work_phone) ??
    trimContactValue(info.home_phone) ??
    null
  );
}

/**
 * Get candidate secondary cell phone from contact info.
 */
function candidateSecondaryCellPhoneFromContactInfo(candidate) {
  const rows = candidate?.candidate_contact_info;
  if (!Array.isArray(rows)) return null;
  for (const row of rows) {
    const p = secondaryCellPhoneFromContactRow(row);
    if (p) return p;
  }
  return null;
}

/**
 * Map candidate to BigQuery schema
 */
function mapCandidateToBq(candidate) {
  const first = (candidate?.first_name ?? "").toString().trim();
  const middle = (candidate?.middle_name ?? "").toString().trim();
  const last = (candidate?.last_name ?? "").toString().trim();
  const name = [first, middle, last].filter(Boolean).join(" ") || null;
  const statusCode = candidate?.org_candidate_status?.code ?? null;
  
  return {
    CANDIDATE_NAME: name,
    CANDIDATE_STATUS: statusCode,
    CANDIDATE_EMAIL: candidateEmailFromContactInfo(candidate) ?? trimContactValue(candidate?.email),
    SECONDARY_EMAIL: candidateSecondaryEmailFromContactInfo(candidate),
    CELL_PHONE: candidatePhoneFromContactInfo(candidate) ?? trimContactValue(candidate?.phone),
    SECONDARY_CELL_PHN: candidateSecondaryCellPhoneFromContactInfo(candidate),
    // The person who referred the candidate. No fallback to referral_source.name: no referrer -> null.
    // Cynet Health only — the canada and locums sanitizers strip it.
    SOURCER_NAME: trimContactValue(candidate?.referrer_name),
  };
}

/**
 * Map candidate-candidate-types to BigQuery schema
 */
function mapCandidateCandidateTypesToBq(rows) {
  if (!rows || !rows.length) return {};
  const ct = rows[0]?.candidate_type;
  const val = ct?.value;
  if (val == null || String(val).trim() === "") return {};
  return { PROVIDER_TYPE: String(val).trim() };
}

/**
 * Map deal sheet users to BigQuery schema
 */
function mapDealSheetUsersToBq(dealSheet, recruiterUser, salesRepUser, submittalRow) {
  const recruiterFromSubmittal = normalizeRecruiterFromSubmittal(submittalRow);
  const recruiterIdFromDealSheet = toIntOrNull(dealSheet?.recruiter);
  // ASSIGNMENT_RECRUITER (current owner) = the DEAL-SHEET's recruiter (via /api/users), falling back
  // to the submittal's recruiter ONLY when the user lookup is missing (so the field is never blank).
  const recruiterObj = recruiterUser ?? recruiterFromSubmittal;
  const salesRepIdFromSubmittal = toIntOrNull(submittalRow?.sales_rep);

  // PREVIOUS_RECRUITER is not written to the deal sheet at all any more — the frontend derives it.
  // A recruiter change across an update-append is still captured in memory
  // (applyPreviousRecruiterOnRecruiterChange -> __PREV_RECRUITER_*) purely to emit the RECRUITER
  // ownership_change_logs row. Nothing is captured from the submittal here.

  return {
    RECRUITER_ID: recruiterIdFromDealSheet ?? recruiterFromSubmittal?.id ?? null,
    ASSIGNMENT_RECRUITER: mapUserToFullName(recruiterObj),
    ASSIGNMENT_RECRUITER_EMAIL: recruiterObj?.email ?? null,
    CLIENT_SALES_REP: mapUserToFullName(salesRepUser),
    CLIENT_SALES_REP_ID:
      toIntOrNull(dealSheet?.sales_rep) ?? salesRepIdFromSubmittal ?? null,
    ONSITE_AM: mapUserToFullName(salesRepUser),
    ONSITE_AM_EMAIL: salesRepUser?.email ?? null,
  };
}

/**
 * JOB_TYPE -> PLACEMENT_TYPE mapping
 */
function mapJobPlacementTypeFromJobType(job) {
  const jt = (job?.job_type ?? "").toString().trim().toUpperCase();
  if (jt === "PERMANENT" || jt === "PERM") return "FT";
  if (jt === "LOCAL" || jt === "LOCUM" || jt === "TRAVEL") return "CT";
  return null;
}

/** True for a permanent-hire row (PLACEMENT_TYPE "FT"). */
function isFtPlacementRow(row) {
  return row?.PLACEMENT_TYPE != null && String(row.PLACEMENT_TYPE).trim().toUpperCase() === "FT";
}

/**
 * FT bill amount (business rule, Oct 2026). A permanent-hire deal sheet has no hourly rates —
 * /api/deal-sheet-rates/ comes back all zero — so BILL_RATE ("BILL RATE (OR FT INVOICE AMT)") is
 * the invoice amount from /api/deal-sheet-perm-details/: gross_margin_dollar. Deal sheet 5256515
 * carries 11467.87 there. Empty when the API has no perm row, so the rates value stands.
 * @param {object|null} permRow first item of /api/deal-sheet-perm-details/?deal_sheet_id=
 */
function mapDealSheetPermDetailsToBq(permRow) {
  const amount = toNumberOrNull(permRow?.gross_margin_dollar);
  return amount == null ? {} : { BILL_RATE: round2(amount) };
}

/** Value CANDIDATE_PAYMENT_TERMS and INVOICE_CYCLE_TO_CLIENT always hold on an FT row. */
const FT_PAYMENT_TERMS = "FT";

/**
 * FT rows: CANDIDATE_PAYMENT_TERMS and INVOICE_CYCLE_TO_CLIENT are always "FT" (business rule,
 * Oct 2026). Both are manual columns, so this runs at the end of the insert pipeline, after the
 * baseline / run-rate / parent-DEAL carry tiers — nothing is picked from anywhere for FT.
 */
function applyFtPaymentTerms(row) {
  if (!row || typeof row !== "object" || !isFtPlacementRow(row)) return row;
  return { ...row, CANDIDATE_PAYMENT_TERMS: FT_PAYMENT_TERMS, INVOICE_CYCLE_TO_CLIENT: FT_PAYMENT_TERMS };
}

/**
 * FT DEAL NEW_HIRE_DATE fallback = the moment the placement first lands in BigQuery (business rule,
 * Dec 2026). The enricher gives FT the earliest OFFERED note (2026-12-14); permanent hires that skip
 * OFFERED (e.g. straight to OFFER_ACCEPTED / PERM_STARTS) come back null, and the first insert stamps
 * the time instead. BOOKED / OFFER_REJECTED notes are ignored for FT.
 *
 * Fill-if-empty, first insert only: an update-append (`__CARRIED_FORWARD_UPDATE`) carries the
 * baseline's value through applyNewHireDateFreeze and is never re-stamped. EXTENSION rows untouched.
 * @param {object} row
 * @param {string} insertTs ISO timestamp of this insert
 */
function applyFtNewHireDateOnFirstInsert(row, insertTs) {
  if (!row || typeof row !== "object" || !isFtPlacementRow(row)) return row;
  const dealType = row.DEAL_TYPE == null ? "" : String(row.DEAL_TYPE).trim().toUpperCase();
  if (dealType !== "DEAL") return row;
  if (row.__CARRIED_FORWARD_UPDATE === true) return row;
  const current = row.NEW_HIRE_DATE;
  if (current != null && !(typeof current === "string" && current.trim() === "")) return row;
  return { ...row, NEW_HIRE_DATE: insertTs };
}

/**
 * Parse date string to UTC milliseconds
 */
function parseDateStringForDiff(value) {
  if (value == null) return null;
  const t = String(value).trim();
  if (!t) return null;
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t);
  if (m) return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(t);
  if (m) return Date.UTC(Number(m[3]), Number(m[1]) - 1, Number(m[2]));
  return null;
}

/**
 * True when value parses to a calendar date on or after minUtcMs (UTC midnight comparison).
 */
function startDateOnOrAfterUtcMin(value, minUtcMs) {
  const ms = parseDateStringForDiff(value);
  return ms != null && ms >= minUtcMs;
}

/**
 * Date used for min-start-date filters: submittal START_DATE, else job OFFER_TIME_START_DATE.
 */
function effectiveMinFilterDate(row) {
  const s = row?.START_DATE;
  if (s != null && String(s).trim() !== "") return s;
  return row?.OFFER_TIME_START_DATE ?? null;
}

/**
 * Pad number to 2 digits
 */
function pad2(n) {
  return n < 10 ? "0" + n : String(n);
}

/**
 * Format date string for BigQuery DATE fields
 */
function formatDateStringForBq(value) {
  const ms = parseDateStringForDiff(value);
  if (ms == null) return null;
  const d = new Date(ms);
  return d.getUTCFullYear() + "-" + pad2(d.getUTCMonth() + 1) + "-" + pad2(d.getUTCDate());
}

/**
 * Get start of today in UTC milliseconds
 */
function startOfTodayMs() {
  const now = new Date();
  const ymd = `${now.getUTCFullYear()}-${pad2(now.getUTCMonth() + 1)}-${pad2(now.getUTCDate())}`;
  return parseDateStringForDiff(ymd);
}

/**
 * Resolve job status string from job object
 */
function resolveJobStatusString(job) {
  if (!job) return null;
  let js = job.job_status;
  if (js == null && job.org_job_status != null && typeof job.org_job_status === "object") {
    js = job.org_job_status.code ?? job.org_job_status.value ?? null;
  }
  if (js == null) return null;
  if (typeof js === "string") return js.trim() || null;
  if (typeof js === "object") {
    const v = js.value ?? js.code ?? js.name ?? null;
    if (v != null) return String(v).trim() || null;
  }
  return null;
}

/**
 * Compute BigQuery END_DATE from job
 */
function computeBqEndDateFromJob(job) {
  if (!job) return null;
  const statusRaw = resolveJobStatusString(job);
  const statusKey = statusRaw == null ? "" : String(statusRaw).trim();
  const norm = statusKey.toLowerCase();
  const isActive = norm === "active";
  const isBooked = norm === "booked";
  const isCancelled = norm === "cancelled" || norm === "canceled";

  const endStr = job.end_date ?? null;
  const startStr = job.start_date ?? null;
  const endMs = parseDateStringForDiff(endStr);
  const todayMs = startOfTodayMs();

  if ((isActive || isBooked) && endMs != null && todayMs != null && endMs <= todayMs) {
    return formatDateStringForBq(endStr);
  }
  if (!isActive && !isBooked && !isCancelled && statusKey !== "") {
    return formatDateStringForBq(endStr);
  }
  if (isCancelled) {
    return formatDateStringForBq(startStr);
  }
  return null;
}

/**
 * Get tentative date from job
 */
function tentativeDateFromJob(job) {
  const raw = job?.end_date ?? null;
  if (raw == null) return null;
  const iso = formatDateStringForBq(raw);
  if (iso != null) return iso;
  const t = String(raw).trim();
  return t === "" ? null : t;
}

/**
 * Map job to BigQuery schema
 */
function mapJobToBq(job) {
  return {
    VMS_JOB_ID: job?.ref_code ?? null,
    BILL_RATE: toNumberOrNull(job?.bill_rate),
    OFFER_TIME_START_DATE: formatDateStringForBq(job?.start_date) ?? null,
    TENTATIVE_END_DATE: job ? tentativeDateFromJob(job) : null,
    END_DATE: computeBqEndDateFromJob(job),
    OFFERING: job?.offering ?? null,
    JOB_TYPE: job?.job_type ?? null,
    PLACEMENT_TYPE: mapJobPlacementTypeFromJobType(job),
  };
}

/**
 * Normalize offering key for matching
 */
function normalizeOfferingKeyForMatch(v) {
  if (v == null || String(v).trim() === "") return "";
  return String(v).trim().toUpperCase();
}

function offeringKeyFromClientOfferingRow(row) {
  return normalizeOfferingKeyForMatch(row?.offering ?? row?.offering_id);
}

function subOfferingKeyFromClientOfferingRow(row) {
  return normalizeOfferingKeyForMatch(row?.sub_offering ?? row?.sub_offering_id);
}

/**
 * Pick client offering row for job
 */
function pickClientOfferingRowForJob(items, job) {
  if (!items || !items.length) return null;
  const jo = normalizeOfferingKeyForMatch(job?.offering);
  const js = normalizeOfferingKeyForMatch(job?.sub_offering);
  if (!jo) return items[0];

  for (const r of items) {
    if (offeringKeyFromClientOfferingRow(r) !== jo) continue;
    if (subOfferingKeyFromClientOfferingRow(r) === js) return r;
  }
  for (const r of items) {
    if (offeringKeyFromClientOfferingRow(r) === jo) return r;
  }
  return items[0];
}

/**
 * Prefer embedded submittal client offerings; fall back to the API list when there are none.
 * Used only for MSP_ID / MSP_NAME / LINE_OF_BUSINESS now — the old "merge client_setting_type from
 * the API row when the embedded one lacks it" step went away with CLIENT_TYPE becoming manual.
 */
function resolveClientOfferingForEnrich(submittalRow, clientOfferingsFromApi, job) {
  const embeddedClient = submittalRow?.client;
  const embeddedItems = Array.isArray(embeddedClient?.client_offerings)
    ? embeddedClient.client_offerings
    : [];
  const apiItems = Array.isArray(clientOfferingsFromApi) ? clientOfferingsFromApi : [];

  if (embeddedItems.length > 0) {
    return pickClientOfferingRowForJob(embeddedItems, job);
  }
  if (apiItems.length > 0) {
    return pickClientOfferingRowForJob(apiItems, job);
  }
  return null;
}

/**
 * Map MSP from client offering row.
 * Deliberately does NOT emit CLIENT_TYPE / TYPE_OF_CLIENT — those became MANUAL_COLUMNS in Aug 2026
 * and are owned by hand in BigQuery, so the enrich pipeline must leave them alone (see the note in
 * MANUAL_COLUMNS). The offering row is still read here for MSP_ID / MSP_NAME / LINE_OF_BUSINESS.
 */
function mapMspFromClientOfferingRow(row) {
  if (!row || typeof row !== "object") return {};

  const msp = row.msp;
  if (!msp || typeof msp !== "object") return {};

  const mid = msp.id;
  const n = mid == null || mid === "" ? null : Number(mid);
  const name = msp.name != null ? String(msp.name).trim() || null : null;

  return {
    MSP_ID: n != null && Number.isFinite(n) ? Math.trunc(n) : null,
    MSP_NAME: name,
    LINE_OF_BUSINESS: name,
  };
}

/**
 * Map job profession/specialty from job
 */
function mapJobProfessionSpecialtyFromJob(job) {
  if (!job) return {};
  const p = job.profession;
  const s = job.specialty;
  const profName = p != null && typeof p === "object" && p.name != null
    ? String(p.name).trim() || null : null;
  const specName = s != null && typeof s === "object" && s.name != null
    ? String(s.name).trim() || null : null;
  return {
    PROFESSION: profName,
    PROFESSION_ID: toIntOrNull(p?.id),
    SPECIALTY: specName,
    SPECIALTY_ID: toIntOrNull(s?.id),
  };
}

/**
 * Map deal sheet hours details to BigQuery schema.
 * SCHEDULE_HOURS_1 / SCHEDULE_HOURS_2 default to 0 when source value is null/blank
 * so BigQuery always stores a number (not NULL).
 * REGULAR_HOURS_* are populated when clientState is CA or AK, or the submittal carries a billing
 * overtime (regular-hours OT split); everything else (and blank/null state) gets 0 for those two.
 */
function mapDealSheetHoursDetailsToBq(hoursRow, clientState, overtimeId = null) {
  const useRegularHours = usesRegularHoursOtSplit(clientState, overtimeId);

  if (!hoursRow) {
    return {
      SCHEDULE_HOURS_1: 0,
      SCHEDULE_HOURS_2: 0,
      REGULAR_HOURS_1: 0,
      REGULAR_HOURS_2: 0,
    };
  }
  return {
    PO_HOURS: toNumberOrNull(hoursRow.total_assignment_hrs),
    SCHEDULE_HOURS_1: toNumberOrNull(hoursRow.scheduled_hrs_1) ?? 0,
    SCHEDULE_HOURS_2: toNumberOrNull(hoursRow.scheduled_hrs_2) ?? 0,
    REGULAR_HOURS_1: useRegularHours ? (toNumberOrNull(hoursRow.regular_hrs_1) ?? 0) : 0,
    REGULAR_HOURS_2: useRegularHours ? (toNumberOrNull(hoursRow.regular_hrs_2) ?? 0) : 0,
  };
}

/**
 * Map deal sheet revenue details to BigQuery schema
 */
function mapDealSheetRevenueDetailsToBq(revenueRow) {
  if (!revenueRow) return {};
  // MARGIN is the deal sheet's hourly revenue straight from the API — not a computed margin. Every
  // division takes it here, Locums included since Nov 2026 (same as Cynet Health): Locums'
  // GROSS_MARGIN is now the sheet's computed gross margin, and CALCULATED_MARGIN the sheet's MARGIN.
  const hourlyRevenue = toNumberOrNull(revenueRow.hourly_revenue);
  const gpPercentage = toNumberOrNull(revenueRow.gross_margin_percentage);
  return { GP_PERCENTAGE: gpPercentage, MARGIN: hourlyRevenue };
}

/**
 * Map deal sheet additional costs to BigQuery schema (BONUS category only).
 */
function mapDealSheetAdditionalCostsToBq(rows) {
  if (!rows || !rows.length) return { ADDITIONAL_BONUS: 0 };
  let sum = 0;
  for (const row of rows) {
    const category = row?.deal_sheet_cost_data?.deal_sheet_category_id;
    if (category !== "BONUS") continue;
    const v = toNumberOrNull(row?.value);
    if (v != null) sum += v;
  }
  return { ADDITIONAL_BONUS: sum };
}

/**
 * Build one audit log row per Nexus additional-cost line item (all categories).
 */
function mapAdditionalCostLogRowsForDealSheet(addCostRows, contextRow, captureTimestamp) {
  if (!addCostRows || !addCostRows.length) return [];
  const ts = captureTimestamp != null ? captureTimestamp : new Date().toISOString();
  const dealSheetId = toIntOrNull(contextRow?.DEAL_SHEET_ID);
  const placementId = toIntOrNull(contextRow?.PLACEMENT_ID);
  const startDate = formatDateStringForBq(contextRow?.START_DATE) ?? (
    contextRow?.START_DATE == null || String(contextRow.START_DATE).trim() === ""
      ? null
      : String(contextRow.START_DATE).trim()
  );
  const tentativeDate = formatDateStringForBq(contextRow?.TENTATIVE_END_DATE) ?? (
    contextRow?.TENTATIVE_END_DATE == null || String(contextRow.TENTATIVE_END_DATE).trim() === ""
      ? null
      : String(contextRow.TENTATIVE_END_DATE).trim()
  );
  const candidateName = contextRow?.CANDIDATE_NAME ?? null;
  const candidateEmail = contextRow?.CANDIDATE_EMAIL ?? null;
  const recruiterEmail = contextRow?.ASSIGNMENT_RECRUITER_EMAIL ?? null;

  const out = [];
  for (const item of addCostRows) {
    const costData = item?.deal_sheet_cost_data;
    const lineId = toIntOrNull(item?.id);
    const nameRaw = costData?.name;
    const name = nameRaw == null ? null : String(nameRaw).trim() || null;
    if (lineId == null && name == null && toNumberOrNull(item?.value) == null) continue;

    out.push({
      LAST_UPDATED: ts,
      DEAL_SHEET_ID: dealSheetId,
      PLACEMENT_ID: placementId,
      CANDIDATE_NAME: candidateName,
      CANDIDATE_EMAIL: candidateEmail,
      ASSIGNMENT_RECRUITER_EMAIL: recruiterEmail,
      START_DATE: startDate,
      TENTATIVE_END_DATE: tentativeDate,
      ADDITIONAL_COST_ID: lineId,
      ADDITIONAL_COST_NAME: name,
      CATEGORY:
        costData?.deal_sheet_category_id == null
          ? null
          : String(costData.deal_sheet_category_id).trim() || null,
      DURATION:
        costData?.deal_sheet_cost_duration_id == null
          ? null
          : String(costData.deal_sheet_cost_duration_id).trim() || null,
      VALUE: toNumberOrNull(item?.value) ?? 0,
      NOTES: item?.notes == null ? null : String(item.notes).trim() || null,
    });
  }
  return out;
}

/**
 * Sum travel allowance total_amount into ADDITIONAL_BONUS (BONUS category).
 */
function mapTravelAllowanceToAdditionalBonus(rows) {
  if (!rows || !rows.length) return { ADDITIONAL_BONUS: 0 };
  let sum = 0;
  for (const row of rows) {
    const v = toNumberOrNull(row?.total_amount);
    if (v != null) sum += v;
  }
  return { ADDITIONAL_BONUS: sum };
}

/** Nexus travel-allowance type meaning "no allowance was agreed". */
const TRAVEL_ALLOWANCE_TYPE_NONE = "NONE";

/**
 * True for the "no travel allowance" placeholder Nexus returns per deal sheet.
 *
 * Nexus emits a travel-allowance record for a deal sheet whether or not one was agreed; the empty
 * case looks like `{ deal_sheet_travel_allowance_type: "NONE", total_amount: 0.0, ... }` with every
 * amount zeroed. Those carry no information and would otherwise log one row per deal sheet.
 *
 * Both halves must hold — see the call site for why either on its own would discard real data.
 *
 * @param {Record<string, *>|null|undefined} item - a deal-sheet-travel-allowances API item
 * @returns {boolean}
 */
function isEmptyTravelAllowanceItem(item) {
  const type = String(item?.deal_sheet_travel_allowance_type ?? "")
    .trim()
    .toUpperCase();
  const total = toNumberOrNull(item?.total_amount) ?? 0;
  return type === TRAVEL_ALLOWANCE_TYPE_NONE && total === 0;
}

/**
 * Build one audit log row per deal-sheet travel allowance (synthetic BONUS line item).
 *
 * "No allowance" placeholders are skipped — see isEmptyTravelAllowanceItem.
 */
function mapTravelAllowanceLogRowsForDealSheet(travelRows, contextRow, captureTimestamp) {
  if (!travelRows || !travelRows.length) return [];
  const ts = captureTimestamp != null ? captureTimestamp : new Date().toISOString();
  const dealSheetId = toIntOrNull(contextRow?.DEAL_SHEET_ID);
  const placementId = toIntOrNull(contextRow?.PLACEMENT_ID);
  const startDate = formatDateStringForBq(contextRow?.START_DATE) ?? (
    contextRow?.START_DATE == null || String(contextRow.START_DATE).trim() === ""
      ? null
      : String(contextRow.START_DATE).trim()
  );
  const tentativeDate = formatDateStringForBq(contextRow?.TENTATIVE_END_DATE) ?? (
    contextRow?.TENTATIVE_END_DATE == null || String(contextRow.TENTATIVE_END_DATE).trim() === ""
      ? null
      : String(contextRow.TENTATIVE_END_DATE).trim()
  );
  const candidateName = contextRow?.CANDIDATE_NAME ?? null;
  const candidateEmail = contextRow?.CANDIDATE_EMAIL ?? null;
  const recruiterEmail = contextRow?.ASSIGNMENT_RECRUITER_EMAIL ?? null;

  const out = [];
  for (const item of travelRows) {
    const lineId = toIntOrNull(item?.id);
    const value = toNumberOrNull(item?.total_amount) ?? 0;
    if (lineId == null && value === 0) continue;
    // A "no travel allowance" placeholder: Nexus returns one row per deal sheet whether or not any
    // allowance was actually agreed, so type NONE with a zero total is the empty case, not a real
    // line item. Logging those put one meaningless VALUE=0 row in ch_additional_cost_logs for
    // practically every deal — pure volume with no financial meaning.
    //
    // BOTH conditions are required. Either alone would drop real data: a typed allowance (MILEAGE,
    // FLIGHT, …) can legitimately total 0 while still recording that it was agreed, and a row typed
    // NONE can still carry a non-zero total that has to be accounted for.
    if (isEmptyTravelAllowanceItem(item)) continue;
    const first = toNumberOrNull(item?.first_check_amount);
    const last = toNumberOrNull(item?.last_check_amount);
    const notes =
      `First check amount: ${first == null ? "0" : first}\n` +
      `Last check amount: ${last == null ? "0" : last}`;

    out.push({
      LAST_UPDATED: ts,
      DEAL_SHEET_ID: dealSheetId,
      PLACEMENT_ID: placementId,
      CANDIDATE_NAME: candidateName,
      CANDIDATE_EMAIL: candidateEmail,
      ASSIGNMENT_RECRUITER_EMAIL: recruiterEmail,
      START_DATE: startDate,
      TENTATIVE_END_DATE: tentativeDate,
      ADDITIONAL_COST_ID: lineId,
      ADDITIONAL_COST_NAME: "Travel Allowances",
      CATEGORY: "BONUS",
      DURATION: "ONE_TIME",
      VALUE: value,
      NOTES: notes,
    });
  }
  return out;
}

/**
 * Sum deal-sheet client costs into ADDITIONAL_BONUS (flat cost field, no duration multiplier).
 */
function mapDealSheetClientCostsToAdditionalBonus(rows) {
  if (!rows || !rows.length) return { ADDITIONAL_BONUS: 0 };
  let sum = 0;
  for (const row of rows) {
    const v = toNumberOrNull(row?.cost);
    if (v != null) sum += v;
  }
  return { ADDITIONAL_BONUS: sum };
}

/**
 * Build one audit log row per Nexus deal-sheet client cost (flat schema).
 */
function mapClientCostLogRowsForDealSheet(clientCostRows, contextRow, captureTimestamp) {
  if (!clientCostRows || !clientCostRows.length) return [];
  const ts = captureTimestamp != null ? captureTimestamp : new Date().toISOString();
  const dealSheetId = toIntOrNull(contextRow?.DEAL_SHEET_ID);
  const placementId = toIntOrNull(contextRow?.PLACEMENT_ID);
  const startDate = formatDateStringForBq(contextRow?.START_DATE) ?? (
    contextRow?.START_DATE == null || String(contextRow.START_DATE).trim() === ""
      ? null
      : String(contextRow.START_DATE).trim()
  );
  const tentativeDate = formatDateStringForBq(contextRow?.TENTATIVE_END_DATE) ?? (
    contextRow?.TENTATIVE_END_DATE == null || String(contextRow.TENTATIVE_END_DATE).trim() === ""
      ? null
      : String(contextRow.TENTATIVE_END_DATE).trim()
  );
  const candidateName = contextRow?.CANDIDATE_NAME ?? null;
  const candidateEmail = contextRow?.CANDIDATE_EMAIL ?? null;
  const recruiterEmail = contextRow?.ASSIGNMENT_RECRUITER_EMAIL ?? null;

  const out = [];
  for (const item of clientCostRows) {
    const lineId = toIntOrNull(item?.id);
    const nameRaw = item?.cost_name;
    const name = nameRaw == null ? null : String(nameRaw).trim() || null;
    if (lineId == null && name == null && toNumberOrNull(item?.cost) == null) continue;

    out.push({
      LAST_UPDATED: ts,
      DEAL_SHEET_ID: dealSheetId,
      PLACEMENT_ID: placementId,
      CANDIDATE_NAME: candidateName,
      CANDIDATE_EMAIL: candidateEmail,
      ASSIGNMENT_RECRUITER_EMAIL: recruiterEmail,
      START_DATE: startDate,
      TENTATIVE_END_DATE: tentativeDate,
      ADDITIONAL_COST_ID: lineId,
      ADDITIONAL_COST_NAME: name,
      CATEGORY:
        item?.deal_sheet_category == null
          ? null
          : String(item.deal_sheet_category).trim() || null,
      DURATION:
        item?.duration == null ? null : String(item.duration).trim() || null,
      VALUE: toNumberOrNull(item?.cost) ?? 0,
      NOTES: null,
    });
  }
  return out;
}

/**
 * Parse Nexus binary flag to boolean
 */
function nexusBinaryFlagToBoolean(v) {
  if (v === true) return true;
  if (v === false) return false;
  if (v === 1) return true;
  if (v === 0) return false;
  if (v == null) return false;
  const s = String(v);
  if (s.length === 1) {
    const c = s.charCodeAt(0);
    if (c === 1) return true;
    if (c === 0) return false;
  }
  if (s.indexOf("\u0001") !== -1 || s.indexOf("\\x01") !== -1) return true;
  if (s.indexOf("\u0000") !== -1 || s.indexOf("\\x00") !== -1) return false;
  const low = s.trim().toLowerCase();
  if (low === "true" || low === "t" || low === "yes" || low === "1") return true;
  if (low === "false" || low === "f" || low === "no" || low === "0") return false;
  return false;
}

/**
 * Canada tax type from Nexus deal sheet ten_ninty_nine_checked.
 * true (1099) -> T4A; false/null -> T4.
 */
function mapCanadaTypeFromTenNintyNine(dealSheet) {
  const is1099 = nexusBinaryFlagToBoolean(dealSheet?.ten_ninty_nine_checked);
  return is1099 ? "T4A" : "T4";
}

/**
 * Map deal sheet rate change to BigQuery schema
 */
function mapDealSheetRateChangeToBq(items, jobId) {
  if (jobId == null || String(jobId).trim() === "") return { RATE_CHANGE: null };
  const jid = String(jobId);
  if (!items || !items.length) return { RATE_CHANGE: "NO" };
  let row = null;
  for (const item of items) {
    if (String(item?.job) === jid) {
      row = item;
      break;
    }
  }
  if (!row) return { RATE_CHANGE: "NO" };
  return { RATE_CHANGE: nexusBinaryFlagToBoolean(row.is_rate_change) ? "YES" : "NO" };
}

/**
 * Map submittal status to placement status
 */
function mapSubmittalStatusToPlacementStatus(rawStatus) {
  if (rawStatus == null || String(rawStatus).trim() === "") return null;
  const s = String(rawStatus).trim();
  const key = s.toLowerCase();
  if (key === "offer rejected") return "DID NOT ACCEPT";
  if (key === "completed") return "ENDED";
  // ENDED vs ENDED<30 is decided later from INITIAL_START_DATE -> END_DATE
  // (applyEndedPlacementStatusByInitialStart), never from the submittal's Early Term status.
  if (key === "early term") return "ENDED";
  if (key === "active") return "STARTED";
  if (key === "perm starts") return "STARTED";
  if (key === "cancelled" || key === "canceled") return "DID NOT START";
  if (key === "booked") return "BOOKED";
  if (key === "offered/contract sent" || key === "offered") return "OFFERED";
  return s;
}

/**
 * Map organization_submittal_status.code to placement status
 */
function mapSubmittalCodeToPlacementStatus(rawCode, fallbackLabel = null) {
  if (rawCode == null || String(rawCode).trim() === "") {
    return mapSubmittalStatusToPlacementStatus(fallbackLabel);
  }
  const code = String(rawCode).trim().toUpperCase();
  if (code === "OFFER_REJECTED") return "DID NOT ACCEPT";
  if (code === "COMPLETED" || code === "EARLY_TERM") return "ENDED";
  if (code === "ACTIVE" || code === "PERM_STARTS") return "STARTED";
  if (code === "CANCELLED" || code === "CANCELED") return "DID NOT START";
  if (code === "BOOKED") return "BOOKED";
  if (code === "OFFERED") return "OFFERED";
  return mapSubmittalStatusToPlacementStatus(fallbackLabel != null ? fallbackLabel : code);
}

/**
 * Calculate date diff in days
 */
function dateDiffDaysEndMinusStart(startStr, endStr) {
  const startMs = parseDateStringForDiff(startStr);
  const endMs = parseDateStringForDiff(endStr);
  if (startMs == null || endMs == null) return null;
  return Math.floor((endMs - startMs) / 86400000);
}

/**
 * Round numeric value to 2 decimals
 */
function round2(value) {
  if (value == null || !Number.isFinite(value)) return null;
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/**
 * SAFE_DIVIDE behavior (BigQuery-like)
 */
function safeDivide(numerator, denominator) {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) return null;
  return numerator / denominator;
}

/**
 * Normalize CLIENT_MSP_FEE to fraction [0..1]
 */
function normalizeMspFeeFraction(value) {
  const fee = toNumberOrNull(value);
  if (fee == null) return 0;
  let out = fee;
  if (out > 1) out = out / 100;
  if (out < 0) out = 0;
  if (out > 1) out = 1;
  return out;
}

/**
 * Sum terms where any null term yields null
 */
function sumOrNull(values) {
  let total = 0;
  for (const v of values) {
    if (v == null || !Number.isFinite(v)) return null;
    total += v;
  }
  return total;
}

/**
 * GROSS_MARGIN for Cynet Health deal sheets (locums/canada carry their own MARGIN logic).
 *
 * Branch order mirrors the source sheet formula exactly — FT, then the Cynet Locum
 * dentist carve-out, then the missing-bill-rate guard:
 *   FT                            -> 0
 *   Cynet Locum + Dentist         -> FINAL_BILL_RATE - FINAL_COST
 *   FINAL_BILL_RATE "NA" / blank  -> 0
 *   otherwise                     -> FINAL_BILL_RATE - FINAL_PAY_RATE
 *
 * Computed from the old rate family only; the FINAL_*_NEW family feeds CALCULATED_MARGIN.
 * @param {Record<string, *>} row
 * @param {number|null} finalBillRate
 * @param {number|null} finalPayRate
 * @param {number|null} finalCost
 * @returns {number}
 */
function computeGrossMargin(row, finalBillRate, finalPayRate, finalCost) {
  const placementType = row?.PLACEMENT_TYPE == null
    ? ""
    : String(row.PLACEMENT_TYPE).trim().toUpperCase();
  if (placementType === "FT") return 0;

  const parentClientName = row?.PARENT_CLIENT_NAME == null
    ? ""
    : String(row.PARENT_CLIENT_NAME).trim();
  const position = row?.SPECIALTY == null ? "" : String(row.SPECIALTY).trim().toUpperCase();
  if (parentClientName === "Cynet Locum" && position === "DENTIST") {
    // Sheet parity: blank rates coerce to 0 here rather than falling through to the NA guard.
    return round2((finalBillRate ?? 0) - (finalCost ?? 0));
  }

  if (finalBillRate == null) return 0;
  return round2(finalBillRate - (finalPayRate ?? 0));
}

/** Placement statuses for which DAYS_WORKED = END_DATE - START_DATE is computed. */
const DAYS_WORKED_ELIGIBLE_STATUSES = new Set([
  "ENDED",
  "ENDED<30",
  "DID NOT START",
  "DID NOT ACCEPT",
]);

/**
 * Compute derived placement metrics for active sync rows
 */
function computeDerivedPlacementFields(row) {
  // Canada is decided by CLIENT_STATE (province), not by the recruiter's email domain.
  if (isCanadaDealSheetRow(row)) {
    return computeCanadaDerivedPlacementFields(row);
  }
  // Decided on the ROW, not the recruiter email: OFFERING=LOCUMS routes a GOV-desk row
  // (@cynethealth.com) into the locums table, so it must take the locums derivations too.
  if (isLocumsDealSheetRow(row)) {
    return computeLocumsDerivedPlacementFields(row);
  }

  const payRate = toNumberOrNull(row?.PAY_RATE);
  const typeVal = row?.PAYMENT_TYPE == null ? null : String(row.PAYMENT_TYPE).trim();
  const weeklyPerDiem = toNumberOrNull(row?.WEEKLY_PER_DIEM_NON_TAXED) ?? 0;
  const weeklyWalletMoney = toNumberOrNull(row?.WEEKLY_WALLET_MONEY) ?? 0;
  const scheduleHours1 = toNumberOrNull(row?.SCHEDULE_HOURS_1) ?? 0;
  const additionalBonus = toNumberOrNull(row?.ADDITIONAL_BONUS) ?? 0;
  const orientationHours = toNumberOrNull(row?.NBO_HOURS) ?? 0;
  const initialWeeks = toNumberOrNull(row?.PROJECT_DURATION) ?? 0;
  const billRate = toNumberOrNull(row?.BILL_RATE);
  const placementType = row?.PLACEMENT_TYPE == null ? "" : String(row.PLACEMENT_TYPE).trim().toUpperCase();
  const parentClientName = row?.PARENT_CLIENT_NAME == null ? "" : String(row.PARENT_CLIENT_NAME).trim();
  const otRate = toNumberOrNull(row?.OT_RATE);
  const clientOtRate = toNumberOrNull(row?.CLIENT_OT_RATE);
  const mspFeeFraction = normalizeMspFeeFraction(row?.CLIENT_MSP_FEE);

  let w2PayRate = null;
  if (payRate == null) {
    w2PayRate = null;
  } else if (!typeVal) {
    const ghBase = scheduleHours1 === 0 ? 40 : scheduleHours1;
    const spanBase = scheduleHours1 === 0 || initialWeeks === 0 ? 40 * 13 : scheduleHours1 * initialWeeks;
    const perDiemTerm = safeDivide(weeklyPerDiem + (weeklyWalletMoney * 1.14), ghBase);
    const bonusTerm = safeDivide(additionalBonus * 1.14, spanBase);
    const orientationPayTerm = safeDivide(orientationHours * (payRate * 1.14), spanBase);
    const orientationPerDiemTerm = scheduleHours1 === 0 || initialWeeks === 0
      ? safeDivide(
        orientationHours * (safeDivide(weeklyPerDiem, 40) ?? 0),
        (40 * 13) - 40
      )
      : safeDivide(
        orientationHours * (safeDivide(weeklyPerDiem, scheduleHours1 === 0 ? 1 : scheduleHours1) ?? 0),
        (scheduleHours1 * initialWeeks) - orientationHours
      );
    const sum = sumOrNull([
      payRate * 1.14,
      perDiemTerm,
      bonusTerm,
      orientationPayTerm,
      orientationPerDiemTerm,
    ]);
    w2PayRate = round2(sum);
  } else {
    const ghBase = scheduleHours1 === 0 ? 40 : scheduleHours1;
    const spanBase = scheduleHours1 === 0 || initialWeeks === 0 ? 40 * 13 : scheduleHours1 * initialWeeks;
    const sum = sumOrNull([
      payRate,
      safeDivide(weeklyPerDiem + weeklyWalletMoney, ghBase),
      safeDivide(additionalBonus, spanBase),
      safeDivide(orientationHours * payRate, spanBase),
    ]);
    w2PayRate = round2(sum);
  }

  let finalPayRate;
  if (w2PayRate == null || payRate == null) finalPayRate = round2(0);
  else if (parentClientName === "Cynet Locum") finalPayRate = round2(w2PayRate);
  else finalPayRate = round2(w2PayRate + 1);

  let finalBillRate = null;
  if (billRate != null && billRate !== 0) {
    finalBillRate = round2(billRate * (1 - mspFeeFraction));
  }

  let finalCost = null;
  if (finalPayRate != null && finalPayRate !== 0) {
    finalCost = round2(finalPayRate * 1.08);
  }

  let netMargin = null;
  if (placementType === "FT") netMargin = 0;
  else if (finalBillRate == null || finalBillRate === 0) netMargin = null;
  else if (finalPayRate == null || finalPayRate === 0) netMargin = null;
  else netMargin = round2(finalBillRate - round2(finalPayRate * 1.08));

  let gmOt = null;
  if (otRate == null || otRate === 0) gmOt = null;
  else if (clientOtRate != null && (otRate * clientOtRate) !== 0) {
    gmOt = round2((clientOtRate * (1 - mspFeeFraction)) - ((otRate * 1.15) + 1));
  }

  let daysWorked = 0;
  const statusRaw = row?.PLACEMENT_STATUS == null
    ? ""
    : String(row.PLACEMENT_STATUS).trim().toUpperCase();
  if (DAYS_WORKED_ELIGIBLE_STATUSES.has(statusRaw)) {
    const endDateRaw = row?.END_DATE == null ? "" : String(row.END_DATE).trim();
    const startDateRaw = row?.START_DATE == null ? "" : String(row.START_DATE).trim();
    if (endDateRaw && startDateRaw) {
      const diff = dateDiffDaysEndMinusStart(startDateRaw, endDateRaw);
      daysWorked = diff == null ? 0 : diff;
    }
  }

  return {
    W2_PAY_RATE: w2PayRate,
    FINAL_PAY_RATE: finalPayRate,
    FINAL_BILL_RATE: finalBillRate,
    FINAL_COST: finalCost,
    NET_MARGIN: netMargin,
    GROSS_MARGIN: computeGrossMargin(row, finalBillRate, finalPayRate, finalCost),
    GM_OT: gmOt,
    DAYS_WORKED: daysWorked,
  };
}

/**
 * Date-only "YYYY-MM-DD" from an API string, a BigQuery DATE ({ value }) or a Date; null otherwise.
 */
function toDateOnlyForEndedStatus(value) {
  if (value == null) return null;
  const raw =
    typeof value === "object" && !(value instanceof Date) && "value" in value ? value.value : value;
  if (raw == null) return null;
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? null : raw.toISOString().slice(0, 10);
  const s = String(raw).trim();
  if (!s) return null;
  const head = s.slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(head)) return head;
  const ms = parseDateStringForDiff(s);
  return ms == null ? null : new Date(ms).toISOString().slice(0, 10);
}

/**
 * ENDED vs ENDED<30 (business rule, Oct 2026): INITIAL_START_DATE -> END_DATE.
 *
 * The split is the length of the CONTRACT, not of this one placement and not the submittal's
 * "Early Term" status — that status was never what decided it. An extension that ends two weeks
 * into its own segment of a contract that began months earlier is ENDED, not ENDED<30.
 *
 * Only rows already ENDED / ENDED<30 are touched (the submittal decides THAT the placement ended;
 * this only decides which of the two). INITIAL_START_DATE falls back to START_DATE when blank (a
 * brand-new DEAL before the insert pipeline fills it). When either date is missing the status is
 * left as it is.
 *
 * @param {object} row
 * @param {*} [initialStartOverride] INITIAL_START_DATE to use instead of the row's own — the
 *   baseline's value at the change gate, where the manual column has not been carried forward yet.
 */
function applyEndedPlacementStatusByInitialStart(row, initialStartOverride) {
  if (!row || typeof row !== "object") return row;
  const status = normalizePlacementStatusKey(row.PLACEMENT_STATUS);
  if (status !== "ENDED" && status !== "ENDED<30") return row;
  const initial =
    toDateOnlyForEndedStatus(initialStartOverride) ??
    toDateOnlyForEndedStatus(row.INITIAL_START_DATE) ??
    toDateOnlyForEndedStatus(row.START_DATE);
  const end = toDateOnlyForEndedStatus(row.END_DATE);
  const days = dateDiffDaysEndMinusStart(initial, end);
  if (days == null) return row;
  const next = days < 30 ? "ENDED<30" : "ENDED";
  return row.PLACEMENT_STATUS === next ? row : { ...row, PLACEMENT_STATUS: next };
}

/**
 * Compute END_DATE from submittal status + dates.
 * Submittal organization_submittal_status is reliable; job.job_status is often null.
 * Falls back to computeBqEndDateFromJob when submittal status is unknown.
 */
function computeBqEndDateFromSubmittal(submittalRow, jobObj) {
  if (!submittalRow) return computeBqEndDateFromJob(jobObj);

  const orgStatus = submittalRow.organization_submittal_status;
  const codeRaw = orgStatus?.code;
  const labelRaw = orgStatus?.submittal_status;
  const code = codeRaw == null ? "" : String(codeRaw).trim().toUpperCase();
  const label = labelRaw == null ? "" : String(labelRaw).trim().toLowerCase();

  const isEnded =
    code === "COMPLETED" ||
    code === "EARLY_TERM" ||
    label === "completed" ||
    label === "early term";
  const isCancelled =
    code === "CANCELLED" ||
    code === "CANCELED" ||
    code === "OFFER_REJECTED" ||
    label === "cancelled" ||
    label === "canceled" ||
    label === "offer rejected";
  const isActiveBooked =
    code === "ACTIVE" ||
    code === "PERM_STARTS" ||
    code === "BOOKED" ||
    code === "OFFERED" ||
    label === "active" ||
    label === "perm starts" ||
    label === "booked" ||
    label === "offered/contract sent" ||
    label === "offered";

  const nonBlank = (...vals) => {
    for (const v of vals) {
      if (v == null) continue;
      if (String(v).trim() !== "") return v;
    }
    return null;
  };
  // START is submittal-first, job as fallback — it MUST use the same precedence as START_DATE in
  // mapJobSubmittalToBq. A cancelled row's END_DATE mirrors START_DATE, so job-first here made
  // END_DATE disagree with START_DATE on any start-date pushback (job 06-01 -> submittal 06-15):
  // DAYS_WORKED came out negative, and the change-gate saw the pre-override END_DATE differ from the
  // stored (overridden) one on every refresh, re-appending a 0-diff row forever.
  // For END_DATE the ACTUAL end lives on the SUBMITTAL (early-term / completion date) — the job
  // carries only the planned/tentative end (which becomes TENTATIVE_END_DATE elsewhere). So the ended
  // date is submittal-first, job as fallback.
  const startRaw = nonBlank(submittalRow?.start_date, jobObj?.start_date);
  const endedDate = nonBlank(submittalRow?.end_date, jobObj?.end_date);

  // END_DATE is populated ONLY once the placement has actually ended (ENDED / ENDED<30) — then it is
  // the submittal's real end date. While STARTED/BOOKED/ACTIVE it stays null (not ended yet); the
  // planned end is captured as TENTATIVE_END_DATE, not END_DATE.
  if (isEnded) return formatDateStringForBq(endedDate);
  if (isCancelled) return formatDateStringForBq(startRaw); // DID NOT ACCEPT/START: never worked -> end = start
  if (isActiveBooked) return null;

  return computeBqEndDateFromJob(jobObj);
}

/**
 * Resolve placement status from submittal
 */
function resolvePlacementStatusFromSubmittal(submittalRow) {
  const jobStatusRaw = submittalRow?.organization_submittal_status?.submittal_status ?? null;
  if (jobStatusRaw == null || String(jobStatusRaw).trim() === "") return null;
  return mapSubmittalStatusToPlacementStatus(jobStatusRaw);
}

/**
 * Map job submittal to BigQuery schema
 */
function mapJobSubmittalToBq(submittalRow, jobObj) {
  if (!submittalRow) return {};
  function firstNonEmptyDate(...values) {
    for (const value of values) {
      if (value == null) continue;
      const s = String(value).trim();
      if (s !== "") return s;
    }
    return null;
  }
  const id = submittalRow.id;
  const n = id == null || id === "" ? null : Number(id);
  const submitted = submittalRow.submitted_date;
  const submittedStr = submitted == null || String(submitted).trim() === ""
    ? null : String(submitted).trim();
  // START_DATE: the submittal's start_date wins, falling back to the job's start_date only when the
  // submittal has none/blank. (Business rule: START_DATE + END_DATE come from the job-submittal API;
  // the job is only a fallback for START.) END_DATE stays submittal-first too (see
  // computeBqEndDateFromSubmittal) and is populated only once the placement has actually ENDED.
  const startRaw = firstNonEmptyDate(submittalRow?.start_date, jobObj?.start_date);
  const startDate =
    startRaw == null ? null : (formatDateStringForBq(startRaw) ?? String(startRaw).trim());
  // TENTATIVE_END_DATE (planned/tentative end): the SUBMITTAL's end_date, job end_date as fallback
  // only when the submittal has none/blank. (Business rule changed Sep 2026: tentative end is the
  // submittal's end date, followed while OFFERED/BOOKED/STARTED and held after — see
  // applyTentativeDateFreeze. It was previously the job's end_date only.) The status-based capture /
  // freeze lives downstream; this mapper just surfaces the current API value.
  const tentativeRaw = firstNonEmptyDate(submittalRow?.end_date, jobObj?.end_date);
  const tentativeDate = tentativeRaw == null
    ? null
    : (formatDateStringForBq(tentativeRaw) ?? String(tentativeRaw).trim());
  return {
    PLACEMENT_ID: n != null && Number.isFinite(n) ? Math.trunc(n) : null,
    SUBMISSION_DATE: submittedStr,
    PLACEMENT_STATUS: resolvePlacementStatusFromSubmittal(submittalRow),
    START_DATE: startDate,
    TENTATIVE_END_DATE: tentativeDate,
    END_DATE: computeBqEndDateFromSubmittal(submittalRow, jobObj || null),
    // /api/billing-overtimes/ id; any id switches the NEW-rate family to the regular-hours split.
    OVERTIME_ID: normalizeOvertimeId(submittalRow?.overtime),
  };
}

/**
 * Map deal sheet rates list to BigQuery schema.
 * CA and AK use PR_GREATER_THAN_EIGHT / BR_GREATER_THAN_EIGHT for OT rates
 * (same states as the regular-hours OT split); all other states use
 * PR_GREATER_THAN_FOURTY / BR_GREATER_THAN_FOURTY.
 */
function mapDealSheetRatesListToBq(rateRows, clientState, jobRateRows = null) {
  if ((!rateRows || !rateRows.length) && (!jobRateRows || !jobRateRows.length)) return {};
  const byCode = {};
  for (const r of rateRows || []) {
    const code = r?.bill_rate_code;
    if (code == null || String(code).trim() === "") continue;
    const key = String(code);
    if (byCode[key] === undefined) byCode[key] = toNumberOrNull(r?.rate);
  }
  // Client-side (BR_*) fallback from the JOB's rates, for codes the deal sheet does not carry.
  //
  // A locums deal sheet routinely lists only a few rates — deal sheet 5161506 had six, none of them
  // BR_GREATER_THAN_FOURTY or BR_HOLIDAY_RATE — while /api/job-rates/ for the same job carried
  // BR_GREATER_THAN_FOURTY 338 and BR_HOLIDAY_RATE 390, matching the run-rate row. Without this the
  // client rates land null and GM_OT, which divides by CLIENT_OT_RATE, never computes.
  //
  // Fill-if-absent, never overwrite: a rate the deal sheet states is the agreed one for THIS
  // placement, and the job's rate is only the posting's default. Pay-side (PR_*) codes are ignored
  // here — job-rates carries none of them.
  for (const r of jobRateRows || []) {
    const code = r?.bill_rate_code;
    if (code == null || String(code).trim() === "") continue;
    const key = String(code);
    if (!key.startsWith("BR_")) continue;
    if (byCode[key] === undefined) byCode[key] = toNumberOrNull(r?.rate);
  }

  function pick(code) {
    const v = byCode[code];
    return v === undefined ? null : v;
  }

  const useEightHourOtRates = usesRegularHoursOtSplit(clientState);
  const otCode = useEightHourOtRates ? "PR_GREATER_THAN_EIGHT" : "PR_GREATER_THAN_FOURTY";
  const clientOtCode = useEightHourOtRates ? "BR_GREATER_THAN_EIGHT" : "BR_GREATER_THAN_FOURTY";

  return {
    CLIENT_HOLIDAY_RATE: pick("BR_HOLIDAY_RATE"),
    OT_RATE: pick(otCode),
    PAY_RATE: pick("PR_REGULAR_PAY_RATE"),
    HOLIDAY_RATE: pick("PR_HOLIDAY_RATE"),
    ON_CALL_RATE: pick("PR_ON_CALL_RATE"),
    CLIENT_OT_RATE: pick(clientOtCode),
    CLIENT_ON_CALL_RATE: pick("BR_ON_CALL_RATE"),
    BILL_RATE: pick("BR_REGULAR_BILL_RATE"),
    CALL_BACK_RATE: pick("PR_CALL_BACK_RATE"),
    CLIENT_CALL_BACK_RATE: pick("BR_CALL_BACK_RATE"),
  };
}

/**
 * FLOAT64 columns sourced from Nexus that should store 0 in BigQuery when API value is null/blank.
 * Applied after computeDerivedPlacementFields so derived metrics still see null for missing inputs.
 */
const API_FLOAT_COLUMNS_DEFAULT_ZERO = [
  "BILL_RATE",
  "PAY_RATE",
  "OT_RATE",
  "HOLIDAY_RATE",
  "ON_CALL_RATE",
  "CALL_BACK_RATE",
  "CLIENT_OT_RATE",
  "CLIENT_HOLIDAY_RATE",
  "CLIENT_ON_CALL_RATE",
  "CLIENT_CALL_BACK_RATE",
  "CLIENT_MSP_FEE",
  "WEEKLY_PER_DIEM_NON_TAXED",
  "NBO_HOURS",
  "BILLABLE_ORIENTATION_HRS",
  "PROJECT_DURATION",
  "GP_PERCENTAGE",
  "MARGIN",
  "PO_HOURS",
  "TOTAL_BONUS_TAXABLE",
  "TOTAL_BONUS_NON_TAXABLE",
  "FIRST_WEEK_HOURS",
  "SECOND_WEEK_HOURS",
];

function coerceApiFloatNullsToZero(row) {
  if (!row || typeof row !== "object") return row;
  const out = { ...row };
  for (const key of API_FLOAT_COLUMNS_DEFAULT_ZERO) {
    const v = out[key];
    if (v == null || (typeof v === "number" && !Number.isFinite(v))) {
      out[key] = 0;
    }
  }
  if (out.BILLABLE_ORIENTATION == null || String(out.BILLABLE_ORIENTATION).trim() === "") {
    out.BILLABLE_ORIENTATION = "0.00%";
  }
  return out;
}

/** Placement statuses eligible for cancellation/termination detail API lookup. */
const TERMINATION_API_ELIGIBLE_PLACEMENT_STATUSES = new Set([
  "ENDED",
  "ENDED<30",
  "DID NOT START",
  "DID NOT ACCEPT",
  "CANCELLED",
  "CANCELED",
]);

function normalizePlacementStatusKeyForTermination(status) {
  if (status == null) return "";
  return String(status).trim().toUpperCase().replace(/\s+/g, " ");
}

/** Uppercase trimmed placement status key (e.g. DID NOT START). */
function normalizePlacementStatusKey(status) {
  return normalizePlacementStatusKeyForTermination(status);
}

function isDidNotStartPlacementStatus(status) {
  return normalizePlacementStatusKey(status) === "DID NOT START";
}

function isDidNotAcceptPlacementStatus(status) {
  return normalizePlacementStatusKey(status) === "DID NOT ACCEPT";
}

/**
 * START_DATE + OFFER_TIME_START_DATE for the enriched row (business rule, Oct 2026, all domains).
 *
 * DID NOT ACCEPT: both come from the JOB API's start_date, read live on every sync (the user chose
 * live over frozen, knowing a reused job moves the date). END_DATE is returned too, equal to that
 * start: the enricher must put it on the row BEFORE computeDerivedPlacementFields, because the
 * submittal-based END_DATE (computeBqEndDateFromSubmittal: the SUBMITTAL start) made DAYS_WORKED =
 * END - START non-zero whenever job and submittal starts differed (1450020: -14) — and DAYS_WORKED is
 * API-owned, so every sync appended a row. The submittal start is only the fallback when the job has
 * none.
 *
 * Every other status: START_DATE is the submittal's (job only as fallback, see mapJobSubmittalToBq)
 * and OFFER_TIME_START_DATE now takes that same submittal start instead of the job's. It is frozen
 * from the first insert by applyOfferTimeStartDateFreeze, except that a row TURNING into DID NOT
 * ACCEPT re-takes the job's date once.
 * @param {string|null|undefined} placementStatus
 * @param {string|null|undefined} submittalStartDate - mapJobSubmittalToBq START_DATE
 * @param {string|null|undefined} jobStartDate - mapJobToBq's job start_date
 * @returns {{ START_DATE: string|null, OFFER_TIME_START_DATE: string|null, END_DATE?: string|null }}
 *   END_DATE only for DID NOT ACCEPT; absent otherwise (the submittal's END_DATE stands).
 */
function resolveStartAndOfferTimeDates(placementStatus, submittalStartDate, jobStartDate) {
  const submittalStart = submittalStartDate ?? null;
  if (isDidNotAcceptPlacementStatus(placementStatus)) {
    const start = jobStartDate ?? submittalStart;
    return { START_DATE: start, OFFER_TIME_START_DATE: start, END_DATE: start };
  }
  return { START_DATE: submittalStart, OFFER_TIME_START_DATE: submittalStart };
}

/**
 * Live placement statuses: while the placement is in one of these, TENTATIVE_END_DATE follows the
 * submittal API on every sync (business rule, Oct 2026 — it was frozen at BOOKED before).
 */
const TENTATIVE_CAPTURE_PLACEMENT_STATUSES = new Set(["OFFERED", "BOOKED", "STARTED"]);

/**
 * True while TENTATIVE_END_DATE is still taken from the submittal API (OFFERED / BOOKED / STARTED).
 * Every other status holds the last stored value (DID NOT START clears it).
 * @param {string|null|undefined} status
 */
function isTentativeCapturePlacementStatus(status) {
  return TENTATIVE_CAPTURE_PLACEMENT_STATUSES.has(normalizePlacementStatusKey(status));
}

/**
 * TENTATIVE_END_DATE for the enriched row: the raw capture (submittal end_date, job end_date as
 * fallback), cleared for DID NOT START.
 *
 * The OFFERED/BOOKED/STARTED capture window and the hold at later statuses are NOT applied here —
 * the enrich stage has no access to the stored baseline. applyTentativeDateFreeze owns that. On a
 * first insert there is no baseline, so this captured value is what lands.
 *
 * `hasBaseline` lets a caller that DOES know the baseline apply the window here too; it defaults to
 * false so the enrich path keeps the raw capture.
 *
 * @param {string|null|undefined} placementStatus
 * @param {string|null|undefined} tentativeDate
 * @param {boolean} [hasBaseline=false] - true when a stored row exists to be frozen from
 * @returns {string|null}
 */
function resolveTentativeDateForPlacementRow(placementStatus, tentativeDate, hasBaseline = false) {
  if (isDidNotStartPlacementStatus(placementStatus)) return null;
  if (hasBaseline && !isTentativeCapturePlacementStatus(placementStatus)) return null;
  if (tentativeDate == null) return null;
  const s = String(tentativeDate).trim();
  return s === "" ? null : tentativeDate;
}

function isTerminationApiEligiblePlacementStatus(status) {
  const key = normalizePlacementStatusKeyForTermination(status);
  return key !== "" && TERMINATION_API_ELIGIBLE_PLACEMENT_STATUSES.has(key);
}

function submittalNoteStatusCode(note) {
  const code = note?.org_submittal_status?.code;
  return code == null ? "" : String(code).trim().toUpperCase();
}

function submittalNoteTimestampMs(note) {
  const raw = note?.modified_date ?? note?.created_date;
  if (raw == null || String(raw).trim() === "") return Number.POSITIVE_INFINITY;
  const ms = Date.parse(String(raw).trim());
  return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY;
}

/**
 * Earliest BOOKED job-submittal-note modified_date for NEW_HIRE_DATE.
 * @param {object[]} notes
 * @returns {string|null}
 */
function resolveNewHireDateFromSubmittalNotes(notes) {
  if (!notes || notes.length === 0) return null;
  let earliestMs = Number.POSITIVE_INFINITY;
  let earliestRaw = null;
  for (const note of notes) {
    if (submittalNoteStatusCode(note) !== "BOOKED") continue;
    const ms = submittalNoteTimestampMs(note);
    if (ms < earliestMs) {
      earliestMs = ms;
      const raw = note?.modified_date ?? note?.created_date;
      earliestRaw = raw == null ? null : String(raw).trim() || null;
    }
  }
  return earliestRaw;
}

/**
 * Earliest OFFER_REJECTED job-submittal-note created_date: the day the candidate turned the offer
 * down. created_date, like SUBMISSION_DATE's SENT_TO_CLIENT — it is the event time.
 * @param {object[]} notes
 * @returns {string|null}
 */
function resolveOfferRejectedDateFromSubmittalNotes(notes) {
  if (!notes || notes.length === 0) return null;
  let earliestMs = Number.POSITIVE_INFINITY;
  let earliestRaw = null;
  for (const note of notes) {
    if (submittalNoteStatusCode(note) !== "OFFER_REJECTED") continue;
    const raw = note?.created_date ?? note?.modified_date;
    if (raw == null || String(raw).trim() === "") continue;
    const ms = Date.parse(String(raw).trim());
    if (!Number.isFinite(ms) || ms >= earliestMs) continue;
    earliestMs = ms;
    earliestRaw = String(raw).trim();
  }
  return earliestRaw;
}

/**
 * Earliest OFFERED ("Offered/Contract Sent") job-submittal-note created_date: the moment the offer
 * went out. created_date, like OFFER_REJECTED / SENT_TO_CLIENT — it is the event time.
 * @param {object[]} notes
 * @returns {string|null}
 */
function resolveOfferedDateFromSubmittalNotes(notes) {
  if (!notes || notes.length === 0) return null;
  let earliestMs = Number.POSITIVE_INFINITY;
  let earliestRaw = null;
  for (const note of notes) {
    if (submittalNoteStatusCode(note) !== "OFFERED") continue;
    const raw = note?.created_date ?? note?.modified_date;
    if (raw == null || String(raw).trim() === "") continue;
    const ms = Date.parse(String(raw).trim());
    if (!Number.isFinite(ms) || ms >= earliestMs) continue;
    earliestMs = ms;
    earliestRaw = String(raw).trim();
  }
  return earliestRaw;
}

/**
 * NEW_HIRE_DATE from submittal notes for DEAL rows only; EXTENSION always null.
 * FT and DID NOT ACCEPT DEAL rows take the day the offer went out (earliest OFFERED note, business
 * rule Dec 2026). FT with no OFFERED note returns null, so the first insert stamps the insert time
 * (applyFtNewHireDateOnFirstInsert); BOOKED / OFFER_REJECTED are ignored for FT. DID NOT ACCEPT with
 * no OFFERED note falls back to the rejection (earliest OFFER_REJECTED, the Oct 2026 rule). A DID
 * NOT ACCEPT EXTENSION is untouched: it keeps the contract's hire date it inherited.
 * For DID NOT START (cancelled) DEAL rows without a BOOKED note, falls back to the
 * submittal top-level modified_date (fill-if-empty). This value is frozen thereafter
 * by applyNewHireDateFreeze once it lands on the baseline row.
 * @param {string|null|undefined} dealType
 * @param {object[]} notes
 * @param {string|null|undefined} placementStatus
 * @param {object|null|undefined} submittalRow
 * @returns {string|null}
 */
function resolveNewHireDateForDealRow(dealType, notes, placementStatus, submittalRow, placementType) {
  const key = dealType == null ? "" : String(dealType).trim().toUpperCase();
  if (key !== "DEAL") return null;
  // FT: OFFERED only; without it the first insert stamps the insert time (applyFtNewHireDateOnFirstInsert).
  if (isFtPlacementRow({ PLACEMENT_TYPE: placementType })) return resolveOfferedDateFromSubmittalNotes(notes);
  if (isDidNotAcceptPlacementStatus(placementStatus)) {
    const offered = resolveOfferedDateFromSubmittalNotes(notes);
    if (offered != null) return offered;
    const rejected = resolveOfferRejectedDateFromSubmittalNotes(notes);
    if (rejected != null) return rejected;
  }
  const fromNotes = resolveNewHireDateFromSubmittalNotes(notes);
  if (fromNotes != null) return fromNotes;
  if (!isDidNotStartPlacementStatus(placementStatus)) return null;
  const raw = submittalRow?.modified_date;
  if (raw == null || String(raw).trim() === "") return null;
  const ms = Date.parse(String(raw).trim());
  return Number.isFinite(ms) ? new Date(ms).toISOString() : String(raw).trim();
}

/**
 * EXTENSION_DATE from earliest BOOKED job-submittal-note for EXTENSION rows only
 * (same notes source as NEW_HIRE_DATE for DEAL). DEAL rows always null.
 * @param {string|null|undefined} dealType
 * @param {object[]} notes
 * @returns {string|null}
 */
function resolveExtensionDateForExtensionRow(dealType, notes) {
  const key = dealType == null ? "" : String(dealType).trim().toUpperCase();
  if (key !== "EXTENSION") return null;
  return resolveNewHireDateFromSubmittalNotes(notes);
}

/**
 * Earliest SENT_TO_CLIENT job-submittal-note created_date: the moment the candidate was first sent
 * to the client. created_date, not modified_date — it is the event time we want, and a later edit
 * to the note must not move it.
 * @param {object[]} notes
 * @returns {string|null}
 */
function resolveSubmissionDateFromSubmittalNotes(notes) {
  if (!notes || notes.length === 0) return null;
  let earliestMs = Number.POSITIVE_INFINITY;
  let earliestRaw = null;
  for (const note of notes) {
    if (submittalNoteStatusCode(note) !== "SENT_TO_CLIENT") continue;
    const raw = note?.created_date ?? note?.modified_date;
    if (raw == null || String(raw).trim() === "") continue;
    const ms = Date.parse(String(raw).trim());
    if (!Number.isFinite(ms) || ms >= earliestMs) continue;
    earliestMs = ms;
    earliestRaw = String(raw).trim();
  }
  return earliestRaw;
}

/**
 * SUBMISSION_DATE for the enriched row (business rule, Oct 2026): when the DEAL was first SENT TO
 * CLIENT. The submittal's own submitted_date is when it entered AWAITING_APPROVAL — minutes to days
 * earlier (PLACEMENT_ID 1468833: submitted 20:33:37, sent to client 20:36:58).
 *
 * DEAL: the earliest SENT_TO_CLIENT note. A deal that was never sent to client (a direct offer)
 * stays null — submitted_date is deliberately NOT used as a fallback (business rule, Oct 2026).
 *
 * EXTENSION (anything not DEAL): always null, like NEW_HIRE_DATE. An extension is never sent to
 * client — it carries its contract's DEAL date, which applyExtensionInheritForInsertRows fills in
 * (parent DEAL -> prior EXTENSION -> run-rate). Returning the extension's own submitted_date here
 * would block that fill-if-empty inherit. applySubmissionDateFreeze then holds the stored value.
 * @param {string|null|undefined} dealType
 * @param {object[]} notes
 * @returns {string|null}
 */
function resolveSubmissionDateForPlacementRow(dealType, notes) {
  const key = dealType == null ? "" : String(dealType).trim().toUpperCase();
  if (key !== "DEAL") return null;
  return resolveSubmissionDateFromSubmittalNotes(notes);
}

/**
 * Pick display VALUE from cancellation/termination API item (priority order).
 */
function extractTerminationReasonValue(apiItem) {
  if (!apiItem || typeof apiItem !== "object") return null;
  const cr = apiItem.cancellation_reason;
  if (cr?.value != null && String(cr.value).trim() !== "") return String(cr.value).trim();
  const et = apiItem.early_term_reason;
  if (et?.value != null && String(et.value).trim() !== "") return String(et.value).trim();
  const ctr = apiItem.cancellation_termination_reason;
  if (ctr != null && typeof ctr === "object" && ctr.value != null && String(ctr.value).trim() !== "") {
    return String(ctr.value).trim();
  }
  if (typeof ctr === "string" && ctr.trim() !== "") return ctr.trim();
  return null;
}

function pickLatestTerminationDetailItem(items) {
  if (!items || items.length === 0) return null;
  if (items.length === 1) return items[0];
  const sorted = [...items].sort((a, b) => {
    const ma = Date.parse(a?.modified_date || a?.created_date || 0);
    const mb = Date.parse(b?.modified_date || b?.created_date || 0);
    return (Number.isFinite(mb) ? mb : 0) - (Number.isFinite(ma) ? ma : 0);
  });
  return sorted[0] ?? null;
}

/**
 * Build one termination-reason log row from Nexus cancellation/termination API item.
 */
function mapTerminationReasonLogRowForDealSheet(apiItem, contextRow, captureTimestamp) {
  if (!apiItem || typeof apiItem !== "object") return null;
  const detailId = toIntOrNull(apiItem.id);
  if (detailId == null) return null;
  const ts = captureTimestamp != null ? captureTimestamp : new Date().toISOString();
  const value = extractTerminationReasonValue(apiItem);
  const cancelledBy = apiItem.cancelled_by == null ? null : String(apiItem.cancelled_by).trim() || null;
  const notes = apiItem.notes == null ? null : String(apiItem.notes).trim() || null;
  const terminationType =
    apiItem.termination_type == null ? null : String(apiItem.termination_type).trim() || null;
  const dnrAt = apiItem.dnr_at == null ? null : String(apiItem.dnr_at).trim() || null;
  if (value == null && cancelledBy == null && notes == null && terminationType == null && dnrAt == null) {
    return null;
  }
  return {
    LAST_UPDATED: ts,
    DEAL_SHEET_ID: toIntOrNull(contextRow?.DEAL_SHEET_ID),
    PLACEMENT_ID: toIntOrNull(contextRow?.PLACEMENT_ID),
    CONTRACT_ID: normalizeContractIdOrNull(contextRow?.CONTRACT_ID),
    TERMINATION_DETAIL_ID: detailId,
    CANCELLED_BY: cancelledBy,
    NOTES: notes,
    VALUE: value,
    TERMINATION_TYPE: terminationType,
    DNR_AT: dnrAt,
  };
}

/**
 * Columns owned by the Nexus enrichment pipeline (updated from API on append).
 * Manual fields are listed explicitly in MANUAL_COLUMNS.
 */
const API_OWNED_COLUMNS = new Set([
  "FACILITY_NAME",
  "CITY_ZIPCODE",
  "CLIENT_STATE",
  "REGION",
  "NEXUS_PARENT_CLIENT_ID",
  "PARENT_CLIENT_NAME",
  "DEAL_SHEET_ID",
  // Nexus deal sheet's own created_date. API-owned: it is a fact about the deal sheet record, so it
  // is re-read on every sync rather than frozen (Nexus can back-date a correction).
  "DEAL_SHEET_CREATED_DATE",
  "DEAL_SHEET_STATUS",
  "INTERNAL_JOB_ID",
  "CANDIDATE_ID",
  "CLIENT_ID",
  "WEEKLY_PER_DIEM_NON_TAXED",
  "DEAL_TYPE",
  "GP_PERCENTAGE",
  "CLIENT_MSP_FEE",
  "NBO_HOURS",
  "BILLABLE_ORIENTATION_HRS",
  "BILLABLE_ORIENTATION",
  "PROJECT_DURATION",
  "VMS",
  "CANDIDATE_NAME",
  "CANDIDATE_STATUS",
  "CANDIDATE_EMAIL",
  // Nexus candidate_contact_info[].secondary_email, then leap_email.
  "SECONDARY_EMAIL",
  "CELL_PHONE",
  // Nexus candidate_contact_info[]: leap_phone, then work_phone, then home_phone.
  "SECONDARY_CELL_PHN",
  // Nexus candidate referrer_name. Cynet Health only (excluded for canada / locums).
  "SOURCER_NAME",
  "PROVIDER_TYPE",
  "RECRUITER_ID",
  "RECRUITER_EMP_NO",
  "ASSIGNMENT_RECRUITER",
  "ASSIGNMENT_RECRUITER_EMAIL",
  "CLIENT_SALES_REP",
  "CLIENT_SALES_REP_ID",
  "ONSITE_AM",
  "ONSITE_AM_EMAIL",
  "VMS_JOB_ID",
  "START_DATE",
  "END_DATE",
  "OFFERING",
  "JOB_TYPE",
  "PLACEMENT_TYPE",
  "PLACEMENT_ID",
  // SUBMISSION_DATE is NOT here (Oct 2026): like NEW_HIRE_DATE it is set once — DEAL from the first
  // SENT_TO_CLIENT note, EXTENSION inherited from its contract's DEAL — and frozen by
  // applySubmissionDateFreeze, so it must not drive an append on its own.
  "PLACEMENT_STATUS",
  "TERMINATION_REASON",
  "MSP_ID",
  "MSP_NAME",
  "LINE_OF_BUSINESS",
  // CLIENT_TYPE / TYPE_OF_CLIENT are NOT here — they moved to MANUAL_COLUMNS (Aug 2026). They used
  // to be enriched from the client offering's client_setting_type, but the offering pick could
  // swing between syncs (offering/sub_offering match vs items[0] fallback), rewriting the values
  // under the business. They are now hand-owned in BigQuery and frozen on every sync.
  "PROFESSION",
  "PROFESSION_ID",
  "SPECIALTY",
  "SPECIALTY_ID",
  "PO_HOURS",
  "SCHEDULE_HOURS_1",
  "SCHEDULE_HOURS_2",
  "REGULAR_HOURS_1",
  "REGULAR_HOURS_2",
  // Submittal billing overtime (id + /api/billing-overtimes/ label). Cynet Health only.
  "OVERTIME_ID",
  "OVERTIME",
  "MARGIN",
  "ADDITIONAL_BONUS",
  "RATE_CHANGE",
  "BILL_RATE",
  "PAY_RATE",
  "OT_RATE",
  "HOLIDAY_RATE",
  "ON_CALL_RATE",
  "CLIENT_HOLIDAY_RATE",
  "CLIENT_OT_RATE",
  "CLIENT_ON_CALL_RATE",
  "CALL_BACK_RATE",
  "CLIENT_CALL_BACK_RATE",
  "W2_PAY_RATE",
  "T4_PAY_RATE",
  "FINAL_PAY_RATE",
  "FINAL_BILL_RATE",
  "FINAL_COST",
  "FINAL_OT_PAY_RATE",
  "FINAL_HOLIDAY_PAY_RATE",
  "FINAL_DT_PAY_RATE",
  "FINAL_CALL_BACK_PAY_RATE",
  "NET_MARGIN",
  "GROSS_MARGIN",
  "GM_OT",
  "DAYS_WORKED",
  "W2_PAY_RATE_NEW",
  "FINAL_PAY_RATE_NEW",
  "FINAL_COST_NEW",
  "FINAL_BILL_RATE_NEW",
  "CALCULATED_MARGIN",
  "TOTAL_BONUS_TAXABLE",
  "TOTAL_BONUS_NON_TAXABLE",
  "FIRST_WEEK_HOURS",
  "SECOND_WEEK_HOURS",
  "CONTRACT_ID",
]);
Object.freeze(API_OWNED_COLUMNS);

/**
 * API-owned columns that never trigger an append on their own. They are still written from the API
 * on every row we append, so they pick up the latest value whenever something else changes (e.g.
 * PLACEMENT_STATUS); a change to only these leaves the deal sheet as it is. Users asked for this
 * because candidate status and provider type flip on the Nexus candidate record many times over a
 * placement's life and each flip was adding a new deal sheet line.
 */
const PASSIVE_API_OWNED_COLUMNS = new Set([
  "CANDIDATE_STATUS",
  "PROVIDER_TYPE",
]);
Object.freeze(PASSIVE_API_OWNED_COLUMNS);

/**
 * Columns written by the insert pipeline itself (never carried forward from baseline).
 * `ID` is generated per insert, `LAST_UPDATED` is set at insert time,
 * `IS_REJECTED` is reset by applyIsRejectedResetForChangedUpdate,
 * `MOVE_RUNRATE` is gated by applyMoveRunrateAppendOverride,
 * `TENTATIVE_END_DATE` follows the submittal end_date while OFFERED / BOOKED / STARTED (a change there
 * appends on its own), holds the last stored value at every other status, and is cleared at
 * DID NOT START (applyTentativeDateFreeze),
 * `NEW_HIRE_DATE` is set from job-submittal-notes (earliest BOOKED modified_date) for DEAL rows when baseline is empty;
 * EXTENSION rows are not set from API on enrich; once baseline has a value it is frozen on update-append (DEAL or EXTENSION)
 * unless `NEW_HIRE_DATE_FREEZE_ENABLED=false` (one-time migration to rewrite legacy insert-time stamps).
 * `EXTENSION_DATE` is earliest BOOKED job-submittal-note date for EXTENSION rows (TIMESTAMP); frozen once set
 * unless `EXTENSION_DATE_FREEZE_ENABLED=false` (one-time migration to rewrite legacy submittal created_date stamps).
 * `EXTENSION_START_DATE` mirrors START_DATE for EXTENSION rows (null for DEAL); updates with START_DATE.
 * `OFFER_TIME_START_DATE` is set on first insert / empty baseline — from the SUBMITTAL start date, or the
 * JOB start date for a DID NOT ACCEPT row (resolveStartAndOfferTimeDates, Oct 2026); once baseline has a
 * value it is frozen on update-append (DEAL or EXTENSION) even when START_DATE changes, except once when
 * the row turns DID NOT ACCEPT (applyOfferTimeStartDateFreeze) — never re-compared as API-owned.
 */
const SYSTEM_CONTROLLED_COLUMNS = new Set([
  "ID",
  "LAST_UPDATED",
  "IS_REJECTED",
  "MOVE_RUNRATE",
  "TENTATIVE_END_DATE",
  "NEW_HIRE_DATE",
  "EXTENSION_DATE",
  "EXTENSION_START_DATE",
  "OFFER_TIME_START_DATE",
]);
Object.freeze(SYSTEM_CONTROLLED_COLUMNS);

/**
 * Manual BigQuery-edited columns (see sql/create_domain_deal_sheet_tables.sql).
 * Carried forward from baseline on update-append; never overwritten by Nexus enrich.
 * Ops fields CLIENT_RECRUITER / CREDENTIALING_* / PRIMARY_SALES_PERSON / SECONDARY_SALES_PERSON /
 * RECRUITMENT_MENTOR / INVOICE_CYCLE_TO_CLIENT / CLIENT_PAYMENT_TERMS / CANDIDATE_PAYMENT_TERMS / SECONDARY_RECRUITER*
 * are intentionally frozen this way (fill-if-empty on first EXTENSION inherit only).
 * LEVEL_2_CSM/LEVEL_3_CSM/LEVEL_4_CSM are intentionally NOT here even though they used to be
 * manual — they're now recomputed on every insert from ONSITE_AM_EMAIL's manager chain (see
 * applyOnsiteAmCsmHierarchyForRows in bigQueryClient.js), so they must never be carried forward.
 * ACC_DIR_OR_VERT_HEAD is not here either (Oct 2026): the business moved to the Level 1-4 CSM
 * hierarchy (ONSITE_AM + LEVEL_2/3/4_CSM), so it is no longer carried from the baseline, the run-rate
 * row or a parent DEAL, and new rows land with it empty.
 */
const MANUAL_COLUMNS = new Set([
  "AGENCY_SWITCH",
  "ASSOCIATE_AM",
  "ASSOCIATE_AM_EMP_NO",
  "ASSOCIATE_JUNIOR_CSM",
  "ASSOCIATE_SALES_PERSON",
  "ACCOUNT_MANAGER",
  "ACCOUNT_MANAGER_EMP_NO",
  "ATL",
  "ATL_EMP_NO",
  "BACKOUT_OR_TERMINATION",
  "BGC_AGENCY_NAME",
  "BGC_AMOUNT1",
  "BGC_AMOUNT2",
  "BGC_AMOUNT3",
  "BGC_CATEGORY1",
  "BGC_CATEGORY2",
  "BGC_CATEGORY3",
  "BGC_TOTAL_BGV_COST",
  "BOOKING_DATE",
  "CANDIDATE_PAYMENT_TERMS",
  // Canada sheet columns with no API source — hand-edited in BigQuery and frozen on every sync.
  // Present on the canada tables only (see sql/migrate_canada_deal_sheet_schema.sql); harmless to
  // list here because a column the target table does not have is never written.
  "CLIENT_AVERAGING_AGREEMENT",
  "CANDIDATE_AVERAGING_AGREEMENT",
  "NO_OF_TIME_EXTENSION_RECEIVED",
  // Client-side counterpart of RECRUITER_CLUSTER_REGION (was PLACEMENT_CLUSTER). Hand-edited only.
  "CLIENT_CLUSTER_REGION",
  "CLIENT_CREATED_DATE",
  "CLIENT_NAME_IN_CONREP",
  "CLIENT_OWNER",
  "CLIENT_RECRUITER",
  "CLIENT_START_DATE",
  // CLIENT_TYPE + its derived bucket TYPE_OF_CLIENT: manual since Aug 2026 (previously enriched
  // from the client offering's client_setting_type). Hand-edited in BigQuery and carried forward
  // unchanged on every sync — the enrich pipeline no longer writes either column.
  "CLIENT_TYPE",
  "TYPE_OF_CLIENT",
  "CLIENT_PAYMENT_TERMS",
  "COMMENTS",
  "CREDENTIALING_LEAD",
  "CREDENTIALING_SPECIALIST",
  "DELIVERY_DIRECTOR",
  "DELIVERY_DIRECTOR_EMP_NO",
  // DELIVERY_POC + companions are auto-derived from the hierarchy on first insert
  // (applyDeliveryPocForInsertRows) then frozen — carried forward like any manual column and only
  // computed when currently empty, so a set value (derived or hand-edited) is never overwritten.
  "DELIVERY_POC",
  "DELIVERY_POC_EMP_NO",
  "DELIVERY_POC_EMAIL",
  "DIRECTOR_CLIENT_PARTNERSHIP",
  "DIVERSITY_STATUS",
  "DT_RATE",
  "CLIENT_DT_RATE",
  "EDIT_DATE",
  "EDITED_BY",
  "OWNERSHIP_EFFECTIVE_DATE",
  "ENTITY",
  // "Extension/Rehire" — derived, but owned by the post-sync recompute pass (extensionRehire.js), not
  // by enrich. Listed here only so an update-append carries the last computed value forward instead of
  // blanking the row until the next pass runs.
  "EXT_OR_REHIRE_BY_RMG",
  // Same idea for the 365-day-gap helper column (extensionRehireNew.js, Health tables only).
  "EXT_OR_REHIRE_BY_RMG_NEW",
  "FIFTYTWO_TENURE_CANDIDATE_STATUS",
  "FIFTYTWO_TENURE_RTO_LASTDATE",
  "GROUP_DIRECTOR",
  "ASSOCIATE_DELIVERY_DIRECTOR",
  "ASSOCIATE_DELIVERY_DIRECTOR_EMP_NO",
  "HOURLY_GP",
  "INVOICE_CYCLE_TO_CLIENT",
  "IS_DELETED",
  // Locums-only manual override (cynet_locums_deal_sheet). When set, it replaces the
  // 1.08 / 1.00 / 1.09 FINAL_PAY_RATE ladder with (1 + LOADING_COST_EXCEPTION). Manual so the sync
  // never blanks what the user typed — see computeLocumsFinalPayRate.
  "LOADING_COST_EXCEPTION",
  "ONB_CAND_DOB",
  "ONB_E_VERIFY",
  "ONB_I9_RECIEVED",
  "ONB_SUPP_DOC1",
  "ONB_SUPP_DOC1_EXP_DT",
  "ONB_SUPP_DOC2",
  "ONB_SUPP_DOC2_EXP_DT",
  "ONSITE_CLIENT_OWNER",
  "ONSITE_OWNER",
  "ONSITE_VP_AVP",
  "INITIAL_START_DATE",
  "PAYLOCITY_ID",
  "PO_RECEIVED",
  "PRIMARY_SALES_PERSON",
  "RECRUITER_CLUSTER_REGION",
  // Regional target flags — derived, but owned by the post-sync cluster/region pass
  // (clusterRegionResolver.js Step 4). Listed so an update-append carries the last value forward.
  "PLACEMENT_TARGET",
  "RECRUITER_TARGET",
  "RECRUITMENT_MENTOR",
  "REJECTION_REASON",
  "RM",
  "RM_EMP_NO",
  "SECONDARY_AM",
  "SECONDARY_AM_EMP_NO",
  "SECONDARY_RECRUITER",
  "SECONDARY_RECRUITER_EMP_NO",
  "SECONDARY_SALES_PERSON",
  "SKU_NUMBER",
  // VP holds the combined VP/Sr. VP name resolved from the hierarchy; SR_VP is filled by hand when
  // a separate Sr. VP is needed. Nothing derives it, so it stays manual and frozen.
  "SR_VP",
  "ST_DT_PUSHBACK_REASON",
  "TEAM_LEAD",
  "TEAM_LEAD_EMP_NO",
  "PAYMENT_TYPE",
  "UPDATED_AT",
  "AVP",
  "AVP_EMP_NO",
  "VP",
  "VP_EMP_NO",
  "WEEKLY_WALLET_MONEY",
  // No longer written by the sync (the frontend derives previous recruiter itself). Kept as a manual
  // column so values already stored on existing rows still carry forward instead of going blank.
  // PREVIOUS_RECRUITER_EMAIL and PREVIOUS_RECRUITER_EMP_NO are dropped from the deal-sheet schema.
  "PREVIOUS_RECRUITER_NAME",
]);
Object.freeze(MANUAL_COLUMNS);

module.exports = {
  toNumberOrNull,
  mapJobPlacementTypeFromJobType,
  isFtPlacementRow,
  mapDealSheetPermDetailsToBq,
  applyFtPaymentTerms,
  addNumbersOrNull,
  trimContactValue,
  mapUsStateCodeToRegion,
  mapClientToBq,
  formatCityZipcode,
  canonicalCityZipcode,
  mapDealSheetCandidateToBq,
  mapDealSheetDetailToBq,
  formatBillableOrientationPercent,
  mapUserToFullName,
  mapCandidateToBq,
  mapCandidateCandidateTypesToBq,
  mapDealSheetUsersToBq,
  mapJobToBq,
  pickClientOfferingRowForJob,
  resolveClientOfferingForEnrich,
  mapMspFromClientOfferingRow,
  mapJobProfessionSpecialtyFromJob,
  mapDealSheetHoursDetailsToBq,
  mapDealSheetRevenueDetailsToBq,
  mapDealSheetAdditionalCostsToBq,
  mapAdditionalCostLogRowsForDealSheet,
  mapTravelAllowanceToAdditionalBonus,
  mapTravelAllowanceLogRowsForDealSheet,
  isEmptyTravelAllowanceItem,
  TRAVEL_ALLOWANCE_TYPE_NONE,
  mapDealSheetClientCostsToAdditionalBonus,
  mapClientCostLogRowsForDealSheet,
  mapDealSheetRateChangeToBq,
  mapJobSubmittalToBq,
  computeBqEndDateFromSubmittal,
  mapDealSheetRatesListToBq,
  mapCanadaTypeFromTenNintyNine,
  nexusBinaryFlagToBoolean,
  mapSubmittalStatusToPlacementStatus,
  mapSubmittalCodeToPlacementStatus,
  applyEndedPlacementStatusByInitialStart,
  computeDerivedPlacementFields,
  startDateOnOrAfterUtcMin,
  effectiveMinFilterDate,
  formatDateStringForBq,
  coerceApiFloatNullsToZero,
  isTerminationApiEligiblePlacementStatus,
  normalizePlacementStatusKey,
  isDidNotStartPlacementStatus,
  isTentativeCapturePlacementStatus,
  resolveTentativeDateForPlacementRow,
  resolveNewHireDateFromSubmittalNotes,
  resolveNewHireDateForDealRow,
  applyFtNewHireDateOnFirstInsert,
  resolveOfferRejectedDateFromSubmittalNotes,
  resolveOfferedDateFromSubmittalNotes,
  resolveStartAndOfferTimeDates,
  isDidNotAcceptPlacementStatus,
  resolveExtensionDateForExtensionRow,
  resolveSubmissionDateFromSubmittalNotes,
  resolveSubmissionDateForPlacementRow,
  extractTerminationReasonValue,
  pickLatestTerminationDetailItem,
  mapTerminationReasonLogRowForDealSheet,
  API_OWNED_COLUMNS,
  PASSIVE_API_OWNED_COLUMNS,
  SYSTEM_CONTROLLED_COLUMNS,
  MANUAL_COLUMNS,
};
