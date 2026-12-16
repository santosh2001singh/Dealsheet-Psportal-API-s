/**
 * Cynet Systems runrate: maps one record of the CEIPAL "Runrate Tool" report (placements-daily-sync)
 * to a cynet_systems_deal_sheet row, and computes the formula columns.
 *
 * Pure functions only (no I/O), so the whole mapping can be unit-tested and replayed against an
 * export. Column names follow cynetdatabase.cynet_Data.CS_TABLE_RUNRATE so rows line up with
 * all_CS_data_runrate (the copied history).
 *
 * Formula columns, from the Systems runrate Google Sheet:
 *   FINAL BILL RATE  = BILL RATE - BILL RATE x CLIENT MSP FEE
 *   NET_MARGIN       = FINAL BILL RATE - FINAL COST
 *   CALCULATED_MARGIN = FINAL BILL RATE - FINAL PAY RATE (sheet DELIVERY VALUE; GROSS_MARGIN dropped 2026-12-14)
 *   DAYS WORKED      = END DATE - START DATE (blank while there is no end date)
 * FINAL PAY RATE / FINAL COST were read off the existing BQ data (1342/1343 and 1333/1343 rows):
 *   FINAL PAY RATE   = PAY RATE x (1 + loading) + PER DIEM  (loading 14% W2, 0% C2C/INC)
 *   FINAL COST       = FINAL PAY RATE + PAY RATE x overhead (overhead 9% W2, 7% C2C/INC)
 * Rows of all three CEIPAL businesses are written, told apart by ENTITY: SYSTEMS, HEALTH
 * (LabCorp/Quest, H-SKUs) and CANADA (CAD rates; own FINAL_PAY_RATE / FINAL_COST rule, see
 * computeRunrateFormulas). HEALTH rows take Cynet Health's CALCULATED_MARGIN instead: the Health deal
 * sheet's old-family gross margin, with SCHEDULE_HOURS_1 = CEIPAL Weekly Working Hours Count and
 * PROJECT_DURATION = 13 weeks (see healthCalculatedMargin).
 * MARGIN holds CEIPAL's Net Margin as sent (2026-12-14), the way Health's MARGIN holds Nexus's
 * hourly revenue; GP_PERCENTAGE holds CEIPAL's Profit Margin %.
 */

const { computeDerivedPlacementFields } = require("./columnMappings");
const { DEFAULT_RULES, DEFAULT_ENTITY, resolveEntity } = require("./systemsEntityRules");

/** Cynet Health's default initial project duration (weeks), used by its W2 pay rate formula. */
const DEFAULT_PROJECT_DURATION_WEEKS = 13;

const DEFAULT_RATES = Object.freeze({
  w2Loading: 0.14,
  w2Overhead: 0.09,
  c2cLoading: 0,
  c2cOverhead: 0.07,
  canadaCostFactor: 1.08,
});


/** CEIPAL placeholders that mean "nobody / nothing". */
const EMPTY_TOKENS = new Set(["", "na", "n/a", "null", "none", "test account", "0000-00-00", "."]);

const { STATE_CODES } = require("./stateCodes");

const TAX_TERMS_TO_TYPE = Object.freeze({
  "w2 - profit sharing": "W2",
  "w-2": "W2",
  w2: "W2",
  c2c: "C2C",
  inc: "C2C",
  "full time": "FT",
  "1099": "1099",
  t4: "T4",
});

const CLIENT_CATEGORY_TO_CLIENT_TYPE = Object.freeze({
  msp: "Commercial",
  "system integrator": "SI",
  public: "Government",
  direct: "Direct",
});

const INVOICE_FREQUENCY_TO_CYCLE = Object.freeze({
  "per week": "Weekly",
  "bi-weekly": "Weekly",
  "calendar month": "Monthly",
});

const VISA_STATUS_MAP = Object.freeze({
  "us citizen": "U.S. Citizen",
  citizen: "U.S. Citizen",
  "us authorized": "U.S. Citizen",
  h1b: "H-1B",
  "h1 visa": "H-1B",
  "h-1b": "H-1B",
  "gc ead": "Green Card / EAD",
});

const JOB_CATEGORY_TO_CATEG = Object.freeze({
  "it application": "IT",
  "it infrastructure": "IT",
  it: "IT",
  information: "IT",
  "light industrial": "LI",
  "manufacturing-li": "LI",
  "heavy industrial": "LI",
  industrial: "LI",
  "industrial/manufacturing": "LI",
  "general administration": "Administration",
  "admin-clerical": "Admin/Clerical",
  "admin/clerical": "Admin/Clerical",
  "office/administration": "Admin/Clerical",
});


/** Records that are never real placements. */
const EXCLUDED_PLACEMENT_IDS = new Set(["PLC-16180"]);

// ---------------------------------------------------------------- value parsing

function str(v) {
  if (v == null) return null;
  const s = String(v).replace(/\s+/g, " ").trim();
  return EMPTY_TOKENS.has(s.toLowerCase()) ? null : s;
}

/** A person's name with CEIPAL's "(Inactive User)" / "(User Deleted)" suffix removed. */
function personName(v) {
  const s = str(v);
  if (s == null) return null;
  return str(s.replace(/\s*\((Inactive User|User Deleted)\)\s*$/i, ""));
}

/** "$1,234.50" / "CAD58" / 27.5 -> number; anything unparseable -> null. */
function money(v) {
  if (v == null) return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const t = String(v).replace(/CAD|USD|\$|,|%/gi, "").trim();
  if (t === "" || !/^-?\d+(\.\d+)?$/.test(t)) return null;
  return Number(t);
}

function isCad(v) {
  return typeof v === "string" && /CAD/i.test(v);
}

/**
 * CEIPAL "VMS/MSP Fee" stored as CEIPAL sends it, as a fraction (2.75% = 0.0275), like Cynet Health:
 *   - a bare number is already a fraction and is kept as is: "0.0275" -> 0.0275, "0.02" -> 0.02;
 *   - text with a "%" sign is a percent: "7.99%", "2.11 %", "5% of the Bill rate" -> / 100;
 *   - a bare number of 0.1 or more cannot be a fee fraction (fees are 0-10%), so it is read as a
 *     percent too: "2" -> 0.02, "0.75" -> 0.0075 (otherwise FINAL BILL RATE would collapse).
 * No rounding, so the stored fee is exactly CEIPAL's. Until 2026-12-11 every number was divided
 * by 100 and rounded to 4 decimals, so "0.0275" was stored as 0.0003.
 */
function mspFeeFraction(v) {
  if (v == null) return 0;
  const text = String(v);
  const m = text.replace(/\$/g, "").match(/(\d+(?:\.\d+)?)/);
  if (!m) return 0;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return 0;
  const isPercent = text.includes("%") || n >= 0.1;
  return isPercent ? Number((n / 100).toPrecision(12)) : n;
}

function round(n, digits = 2) {
  if (n == null || !Number.isFinite(n)) return null;
  const f = 10 ** digits;
  return Math.round((n + Number.EPSILON) * f) / f;
}

/**
 * CEIPAL "MM/DD/YY" (optionally with " HH:MM:SS") -> { date: "YYYY-MM-DD", dateTime: "YYYY-MM-DD HH:MM:SS" }.
 * "0000-00-00", blanks and nonsense years (CEIPAL emits "12/31/69" for an unset date) -> nulls.
 */
function parseCeipalDate(v) {
  const s = str(v);
  if (s == null) return { date: null, dateTime: null };
  let m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  let y;
  let mo;
  let d;
  let hh = "00";
  let mi = "00";
  let ss = "00";
  if (m) {
    [, mo, d, y] = m;
    y = y.length === 2 ? 2000 + Number(y) : Number(y);
    if (m[4] != null) {
      hh = m[4].padStart(2, "0");
      mi = m[5];
      ss = m[6] ?? "00";
    }
  } else {
    m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/);
    if (!m) return { date: null, dateTime: null };
    [, y, mo, d] = m;
    y = Number(y);
    if (m[4] != null) {
      hh = m[4];
      mi = m[5];
      ss = m[6] ?? "00";
    }
  }
  if (y < 1990 || y > 2050) return { date: null, dateTime: null };
  const date = `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  if (Number.isNaN(Date.parse(`${date}T00:00:00Z`))) return { date: null, dateTime: null };
  return { date, dateTime: `${date} ${hh}:${mi}:${ss}` };
}

function daysBetween(startDate, endDate) {
  if (!startDate || !endDate) return null;
  const ms = Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`);
  return Number.isFinite(ms) ? Math.round(ms / 86400000) : null;
}

function formatPhone(v) {
  const s = str(v);
  if (s == null) return null;
  const digits = s.replace(/\D/g, "");
  if (digits.length === 10 || (digits.length === 11 && digits.startsWith("1"))) {
    const d = digits.slice(-10);
    return `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}`;
  }
  return s;
}

function stateCode(v) {
  const s = str(v);
  if (s == null) return null;
  if (STATE_CODES[s]) return STATE_CODES[s];
  if (/^[A-Z]{2}$/.test(s)) return s;
  const hit = Object.keys(STATE_CODES).find((k) => k.toLowerCase() === s.toLowerCase());
  return hit ? STATE_CODES[hit] : null;
}

function mapLookup(map, v) {
  const s = str(v);
  if (s == null) return null;
  return map[s.toLowerCase()] ?? s;
}

// ---------------------------------------------------------------- classification

/**
 * Which business (ENTITY) a CEIPAL record belongs to: "invalid" (no placement code), "excluded"
 * (a test record), or the ENTITY written on the row. CAD rates -> CANADA first; then the super
 * admin's Client Name / SKU Starts-With / State rules (systemsEntityRules.js; the defaults send SKU "H..."
 * and LabCorp / Quest Diagnostics / Fortrea Health to HEALTH); otherwise SYSTEMS. Every entity goes
 * to cynet_systems_deal_sheet; ENTITY tells them apart.
 * @param {object} rec
 * @param {object} [rules] normalizeEntityRules() output; the defaults when omitted
 */
function classifyCeipalRecord(rec, rules = DEFAULT_RULES) {
  const code = str(rec?.PlacementCode);
  if (!code) return "invalid";
  if (EXCLUDED_PLACEMENT_IDS.has(code)) return "excluded";
  if ([rec.ClientBillRate, rec.PayRateSalary, rec.NetBillRate].some(isCad)) return "CANADA";
  const state = stateCode(rec.State) || stateCode(rec.CityState);
  return resolveEntity({ client: str(rec.Client), sku: str(rec.SKUNumber), state }, rules) ?? DEFAULT_ENTITY;
}

const DNS_REASON_RE = /did not start|back[- ]?out|\bdns\b|no show|declin/i;

/**
 * PLACEMENT_STATUS in the Health deal sheet vocabulary, from CEIPAL's ProfileStatus (2026-12-10):
 *   Placed           -> STARTED (BOOKED while the start date is still in the future)
 *   Booked/Confirmed -> BOOKED
 *   Not Joined       -> DID NOT START
 *   Project Ended / Terminated -> ENDED, or ENDED<30 when END_DATE - START_DATE < 30 days (Health's rule:
 *                       exactly 30 days is ENDED); a Did-Not-Start / Back-Out End Reason makes it
 *                       DID NOT START instead
 * Any other ProfileStatus is stored exactly as the API sends it (user, 2026-12-10).
 */
function derivePlacementStatus(rec, startDate, endDate, todayIso) {
  const raw = str(rec.ProfileStatus);
  const profileStatus = (raw || "").toLowerCase().replace(/\s+/g, " ");

  if (profileStatus === "not joined") return "DID NOT START";

  if (profileStatus === "project ended" || profileStatus === "terminated") {
    const endReason = str(rec.EndReason);
    const dnsReason = endReason
      ? DNS_REASON_RE.test(endReason)
      : DNS_REASON_RE.test(str(rec.NotJoinedReason) || "");
    if (dnsReason) return "DID NOT START";
    const days = daysBetween(startDate, endDate);
    return days != null && days < 30 ? "ENDED<30" : "ENDED";
  }

  if (/^booked ?\/ ?confirmed$/.test(profileStatus)) return "BOOKED";

  if (profileStatus === "placed") {
    return startDate && todayIso && startDate > todayIso ? "BOOKED" : "STARTED";
  }

  return raw;
}

// ---------------------------------------------------------------- formulas

/**
 * The runrate sheet's formula columns. Returns nulls for Full Time (one-time revenue) rows, which
 * carry a salary / invoice amount rather than hourly rates.
 */
function computeRunrateFormulas(
  { type, payRate, perDiem, billRate, mspFee, startDate, endDate, entity = "SYSTEMS", loadedCost = null },
  rates = DEFAULT_RATES
) {
  const days = daysBetween(startDate, endDate);
  const empty = {
    FINAL_PAY_RATE: null,
    FINAL_COST: null,
    FINAL_BILL_RATE: null,
    NET_MARGIN: null,
    CALCULATED_MARGIN: null,
    DAYS_WORKED: days,
  };
  if (type === "FT" || payRate == null || billRate == null) return empty;

  const w2 = type === "W2";
  const loading = w2 ? rates.w2Loading : rates.c2cLoading;
  const overhead = w2 ? rates.w2Overhead : rates.c2cOverhead;
  const pd = perDiem ?? 0;

  let finalPayRate;
  let finalCost;
  if (entity === "CANADA") {
    // Canada (cynet_Data.Cynet_Canada): the loading is per province, and CEIPAL's Loaded Cost already
    // carries it (59/61 rows equal FINAL_PAY_RATE); FINAL_COST = FINAL_PAY_RATE x 1.08 (155/155 rows).
    finalPayRate = (loadedCost != null && loadedCost > 0 ? loadedCost : payRate) + pd;
    finalCost = finalPayRate * rates.canadaCostFactor;
  } else {
    finalPayRate = payRate * (1 + loading) + pd;
    finalCost = finalPayRate + payRate * overhead;
  }
  const finalBillRate = billRate - billRate * (mspFee ?? 0);
  const netMargin = finalBillRate - finalCost;
  const deliveryValue = finalBillRate - finalPayRate;

  return {
    FINAL_PAY_RATE: round(finalPayRate, 6),
    FINAL_COST: round(finalCost, 6),
    FINAL_BILL_RATE: round(finalBillRate, 6),
    NET_MARGIN: round(netMargin, 6), // sheet "MARGIN"
    CALCULATED_MARGIN: round(deliveryValue, 6), // sheet "DELIVERY VALUE" (2026-12-14, was = NET_MARGIN)
    DAYS_WORKED: days,
  };
}

/**
 * CALCULATED_MARGIN for a HEALTH row: Cynet Health's old-family gross margin (FINAL_BILL_RATE -
 * FINAL_PAY_RATE, FINAL_PAY_RATE = W2_PAY_RATE + 1), run through the Health deal sheet's own code.
 * CEIPAL gives per diem per hour; Health takes it per week and divides by the weekly hours, so it is
 * handed over as hourly x weekly hours. W2 (and blank) pay is loaded x1.14 like Health's blank
 * PAYMENT_TYPE; C2C / 1099 / INC is not.
 */
function healthCalculatedMargin({ type, payRate, perDiem, billRate, mspFee, scheduleHours, projectDurationWeeks }) {
  if (type === "FT" || payRate == null || billRate == null) return null;
  const hours = scheduleHours ?? 0;
  const contractor = /^(C2C|1099|INC)$/i.test(String(type ?? "").trim());
  const health = computeDerivedPlacementFields({
    PLACEMENT_TYPE: "CT",
    PAYMENT_TYPE: contractor ? String(type).trim() : null,
    PAY_RATE: payRate,
    BILL_RATE: billRate,
    CLIENT_MSP_FEE: mspFee ?? 0,
    WEEKLY_PER_DIEM_NON_TAXED: (perDiem ?? 0) * (hours === 0 ? 40 : hours),
    SCHEDULE_HOURS_1: hours,
    PROJECT_DURATION: projectDurationWeeks ?? DEFAULT_PROJECT_DURATION_WEEKS,
  });
  return health.GROSS_MARGIN ?? null;
}

// ---------------------------------------------------------------- record -> row

/**
 * Map one CEIPAL report record to a cynet_systems_deal_sheet row (CEIPAL-owned columns only).
 * Hierarchy, manual and system columns are filled by the sync, not here.
 *
 * @param {object} rec       one element of the report's records array
 * @param {object} [opts]    { todayIso: "YYYY-MM-DD", rates }
 */
function mapCeipalRecordToRow(rec, opts = {}) {
  const todayIso = opts.todayIso ?? new Date().toISOString().slice(0, 10);
  const rates = opts.rates ?? DEFAULT_RATES;

  const start = parseCeipalDate(rec.ActualStartDate).date;
  const end = parseCeipalDate(rec.ActualEndDate).date;
  const cls = classifyCeipalRecord(rec, opts.rules);
  const entity = cls === "invalid" || cls === "excluded" ? DEFAULT_ENTITY : cls;
  const placementType = str(rec.PlacementType);
  const ft = /one time/i.test(placementType || "");
  // Canada keeps its own tax terms (T4 / INC), as cynet_Data.Cynet_Canada does.
  const type = ft
    ? "FT"
    : entity === "CANADA" && str(rec.TaxTerms)
      ? str(rec.TaxTerms).toUpperCase()
      : mapLookup(TAX_TERMS_TO_TYPE, rec.TaxTerms);
  const payRate = money(rec.PayRateSalary);
  const billRate = money(rec.ClientBillRate);
  const perDiem = money(rec.PerDiemHour);
  const mspFee = mspFeeFraction(rec.VMSMSPFee);
  // Labor Category fills PROFESSION when Job Category is blank (2026-12-14).
  const category = mapLookup(JOB_CATEGORY_TO_CATEG, rec.JobCategory) ?? mapLookup(JOB_CATEGORY_TO_CATEG, rec.LaborCategory);
  const scheduleHours = money(rec.WeeklyWorkingHoursCount);
  const city = str(rec.City);
  const zip = str(rec.ZipCode);
  const zipNorm = zip && /^\d{4}$/.test(zip) ? zip.padStart(5, "0") : zip;
  const profitMargin = money(rec.ProfitMargin);

  const formulas = computeRunrateFormulas(
    { type, payRate, perDiem, billRate, mspFee, startDate: start, endDate: end, entity, loadedCost: money(rec.LoadedCost) },
    rates
  );
  if (entity === "HEALTH" && formulas.FINAL_BILL_RATE != null) {
    formulas.CALCULATED_MARGIN = healthCalculatedMargin({
      type, payRate, perDiem, billRate, mspFee, scheduleHours, projectDurationWeeks: DEFAULT_PROJECT_DURATION_WEEKS,
    });
  }

  return {
    PLACEMENT_ID: str(rec.PlacementCode),
    CANDIDATE_ID: rec.ApplicantId == null || rec.ApplicantId === "" ? null : Number(rec.ApplicantId) || null,
    PLACEMENT_TYPE: ft ? "FT" : placementType ? "CT" : null,
    PLACEMENT_STATUS: derivePlacementStatus(rec, start, end, todayIso),
    CEIPAL_PLACEMENT_STATUS: str(rec.PlacementStatus),
    CEIPAL_PROFILE_STATUS: str(rec.ProfileStatus),
    START_DATE: start,
    END_DATE: end,
    TENTATIVE_END_DATE: parseCeipalDate(rec.ProjectEndDate).date,
    TENTATIVE_START_DATE: parseCeipalDate(rec.TentativeStartDate).date,
    EFFECTIVE_DATE: parseCeipalDate(rec.EffectiveDate).date,
    SUBMISSION_DATE: parseCeipalDate(rec.SubmittedOn).dateTime,
    CANDIDATE_NAME: str(rec.ApplicantName),
    CANDIDATE_EMAIL: str(rec.Email) ? str(rec.Email).toLowerCase() : null,
    CELL_PHONE: formatPhone(rec.MobileNumber),
    // Health names (renamed 2026-12-10, were RECRUITER / RECRUITER_EMAIL_ID).
    ASSIGNMENT_RECRUITER: personName(rec.RecruiterSalesExecutive),
    ASSIGNMENT_RECRUITER_EMAIL: str(rec.RecruiterSalesExecutiveEmailId)
      ? str(rec.RecruiterSalesExecutiveEmailId).toLowerCase()
      : null,
    SKU_NUMBER: str(rec.SKUNumber),
    PAYLOCITY_ID: str(rec.PaylocityID),
    INTERNAL_JOB_ID: str(rec.JobCode),
    VMS_JOB_ID: str(rec.ClientJobID),
    PAY_TYPE: str(rec.PayType),
    INV_CYC_TO_CLT: mapLookup(INVOICE_FREQUENCY_TO_CYCLE, rec.InvoiceFrequency),
    CLT_PYMT_TERM: (() => {
      const t = str(rec.PaymentTerms);
      return t ? `NET ${t.replace(/net\s*/i, "").trim()}`.toUpperCase() : null;
    })(),
    VENDOR_INV_CYC_PAYMT_TERMS: str(rec.PayrollCycle) ? str(rec.PayrollCycle).toUpperCase() : null,
    SPECIALTY: str(rec.JobTitle),
    MSP: str(rec.MSP),
    PARENT_CLIENT_NAME: str(rec.Client),
    JOBDIVA_CLIENT_NAME: str(rec.Client),
    FACILITY_NAME: str(rec.EndClient),
    CLIENT_TYPE: mapLookup(CLIENT_CATEGORY_TO_CLIENT_TYPE, rec.ClientCategory),
    TYPE: type,
    CITY_ZIPCODE: city && zipNorm ? `${city}, ${zipNorm}` : city || zipNorm || null,
    // Health name (renamed 2026-12-11, was LOCATION).
    CLIENT_STATE: stateCode(rec.State) || stateCode(rec.CityState),
    PO_NUMBER: str(rec.PONumber),
    // Health names (2026-12-14): CEIPAL Weekly Working Hours Count; Health's default 13-week duration.
    SCHEDULE_HOURS_1: scheduleHours,
    PROJECT_DURATION: DEFAULT_PROJECT_DURATION_WEEKS,
    PAY_RATE: payRate,
    PER_DIEM_HOURLY: perDiem,
    BILL_RATE: billRate,
    CLIENT_MSP_FEE: mspFee,
    OT_RATE: money(rec.OTPayRateHour),
    CLIENT_OT_RATE: money(rec.OTBillRateHour),
    LOADING_COST_PERCENT: money(rec.LoadingCost),
    VENDOR_NAME: str(rec.SupplierCompanyName ?? rec.SupplierName),
    VENDOR_EMAIL: str(rec.SupplierEmailId),
    VENDOR_PHN_NO: str(rec.SupplierMobileNumber),
    PASSTHROUGH: str(rec.PassThrough) ? str(rec.PassThrough).charAt(0).toUpperCase() : null,
    VISA_STATUS: mapLookup(VISA_STATUS_MAP, rec.WorkAuthorization),
    GROUP_HEAD: personName(rec.DeliveryHead),
    GROUP_DIRECTOR: personName(rec.DirectorSrDirector),
    ONSITE_MANAGER: personName(rec.OnsiteClientManager),
    ONSITE_GROUP_HEAD: personName(rec.OnsiteClientHead),
    // DELIVERY_POC is set by the sync from the final hierarchy (systemsDealSheetSync
    // SYSTEMS_DELIVERY_POC_PRIORITY, 2026-12-16), not from CEIPAL's Director / Account Manager.
    BO_OR_END_REASON: str(rec.EndReason) || str(rec.NotJoinedReason),
    PROFESSION: category,
    PLACEMENT_INDUSTRY: category === "IT" ? "IT" : category === "LI" ? "LI" : category ? "Non-IT" : null,
    ENTITY: entity,
    // CEIPAL's Net Margin as sent (2026-12-14, was Bill - Pay): the Health MARGIN convention, where
    // MARGIN is Nexus's hourly revenue. GP_PERCENTAGE = Profit Margin%.
    MARGIN: money(rec.NetMargin),
    GP_PERCENTAGE: profitMargin == null ? null : round(profitMargin, 2),
    // "__" fields are used by the sync but never written to BigQuery (columns dropped 2026-12-10):
    // ModifiedOn picks the newest copy of a placement within a run; the CEIPAL recruiter emp no is the
    // RECRUITER_EMP_NO fallback when Google Workspace has no match.
    __CEIPAL_MODIFIED_ON: parseCeipalDate(rec.ModifiedOn).dateTime,
    __CEIPAL_RECRUITER_EMP_NO: str(rec.SubmittedByRecruiterEmployeeID),
    // CEIPAL's own hierarchy, kept as the fallback when the Google Workspace chain has no match.
    __CEIPAL_HIERARCHY: {
      ACCOUNT_MANAGER: personName(rec.AccountManager),
      ASSOCIATE_AM: personName(rec.AssociateAccountManager),
      RM: personName(rec.RecruitmentManager),
      TEAM_LEAD: personName(rec.TeamLeader),
      ATL: personName(rec.SecondarySalesManager),
    },
    ...formulas,
  };
}

module.exports = {
  DEFAULT_RATES,
  STATE_CODES,
  EXCLUDED_PLACEMENT_IDS,
  str,
  personName,
  money,
  mspFeeFraction,
  parseCeipalDate,
  daysBetween,
  formatPhone,
  stateCode,
  classifyCeipalRecord,
  derivePlacementStatus,
  computeRunrateFormulas,
  healthCalculatedMargin,
  DEFAULT_PROJECT_DURATION_WEEKS,
  mapCeipalRecordToRow,
};
