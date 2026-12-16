const test = require("node:test");
const assert = require("node:assert/strict");
const m = require("./systemsCeipalMapping");

// PLC-13831 as returned by the CEIPAL report API on 2026-11-18.
const REC = {
  PlacementCode: "PLC-13831", ApplicantId: 445431, Email: "jaylgholson@gmail.com",
  ModifiedOn: "05/12/26 12:43:22", ApplicantName: "James Lance Gholson", MobileNumber: "6153007453",
  WorkAuthorization: "US Citizen", PaylocityID: "", JobCode: "JPC - 241318", JobTitle: "Content Writer",
  ClientJobID: "25-35753", Client: "GlobalLogic", ClientCategory: "System Integrator", JobCategory: "",
  EndClient: "Google", City: "", ZipCode: "42021", PlacementType: "Recurring Revenue",
  PlacementStatus: "Inactive", ProfileStatus: "Project Ended", ActualStartDate: "03/04/26",
  ActualEndDate: "04/13/26", TentativeStartDate: "", ProjectEndDate: "09/16/26", EffectiveDate: "03/04/26",
  SubmittedOn: "07/11/25 11:03:00", NotJoinedReason: "", EndReason: "Terminated - Contract Ended",
  ClientBillRate: "$29", NetBillRate: "$29", PayRateSalary: "$21", PayType: "Hourly",
  OTPayRateHour: "$0.00", OTBillRateHour: "$0.00", LoadedCost: "$23.94", LoadingCost: "",
  TaxTerms: "W2 - Profit Sharing", VMSMSPFee: "", PassThrough: "No", ProfitMargin: 27.586206896551722,
  PaymentTerms: "Net 45", InvoiceFrequency: "Calendar Month", PayrollCycle: "W2 BIWEEKLY", PONumber: "",
  RecruiterSalesExecutive: "Sonal Panwar", RecruiterSalesExecutiveEmailId: "sonal.p@cynetsystems.com",
  SubmittedByRecruiterEmployeeID: "CY1726", RecruitmentManager: "Test Account", TeamLeader: "Test Account",
  AccountManager: "Test Account", AssociateAccountManager: "Test Account", SecondarySalesManager: "Test Account",
  DeliveryHead: "Varun Gupta", DirectorSrDirector: "Avneesh Shukla", OnsiteClientManager: "Ron Bagga",
  OnsiteClientHead: "Test Account", MSP: "GlobalLogic", SKUNumber: "S10214_S10736", PerDiemHour: "$0.00",
  SupplierMobileNumber: "", SupplierEmailId: "", SupplierCompanyName: "NA", State: "Kentucky", CityState: "Kentucky",
  WeeklyWorkingHoursCount: "40", NetMargin: "7.25", LaborCategory: "",
};

test("maps the API sample record to the CS_TABLE_RUNRATE columns", () => {
  const r = m.mapCeipalRecordToRow(REC, { todayIso: "2026-11-18" });
  assert.equal(r.PLACEMENT_ID, "PLC-13831");
  assert.equal(r.PLACEMENT_TYPE, "CT");
  assert.equal(r.PLACEMENT_STATUS, "ENDED");
  assert.equal(r.START_DATE, "2026-03-04");
  assert.equal(r.END_DATE, "2026-04-13");
  assert.equal(r.TENTATIVE_END_DATE, "2026-09-16");
  assert.equal(r.SUBMISSION_DATE, "2025-07-11 11:03:00");
  assert.equal(r.CELL_PHONE, "615-300-7453");
  assert.equal(r.CANDIDATE_NO, undefined);
  assert.equal(r.TYPE, "W2");
  assert.equal(r.CLIENT_TYPE, "SI");
  assert.equal(r.INV_CYC_TO_CLT, "Monthly");
  assert.equal(r.CLT_PYMT_TERM, "NET 45");
  assert.equal(r.CLIENT_STATE, "KY");
  assert.equal(r.CITY_ZIPCODE, "42021");
  assert.equal(r.PASSTHROUGH, "N");
  assert.equal(r.VISA_STATUS, "U.S. Citizen");
  assert.equal(r.VENDOR_NAME, null, '"NA" supplier is null');
  assert.equal(r.ONSITE_GROUP_HEAD, null, '"Test Account" is null');
  assert.equal("DELIVERY_POC" in r, false, "DELIVERY_POC is set by the sync from the final hierarchy");
  assert.equal(r.ENTITY, "SYSTEMS");
  assert.equal("CURRENCY" in r, false);
  assert.equal(r.GP_PERCENTAGE, 27.59);
  assert.equal(r.MARGIN, 7.25, "MARGIN = CEIPAL Net Margin as sent");
  assert.equal(r.SCHEDULE_HOURS_1, 40, "SCHEDULE_HOURS_1 = Weekly Working Hours Count");
  assert.equal(r.PROJECT_DURATION, 13);
  assert.equal(r.__CEIPAL_RECRUITER_EMP_NO, "CY1726");
  for (const gone of ["CEIPAL_RECRUITER_EMP_NO", "CEIPAL_MODIFIED_ON", "DATA_SOURCE", "CEIPAL_APPLICANT_ID", "JOB_CODE",
    "CLIENT_JOB_ID", "CATEG_OF_POS", "CLIENT", "END_CLIENT_OR_FACILITY", "POSITION", "EMAIL_ID", "RECRUITER", "RECRUITER_EMAIL_ID", "LOCATION", "GROSS_MARGIN"]) {
    assert.equal(gone in r, false, `${gone} is no longer written`);
  }
  for (const col of ["CANDIDATE_ID", "INTERNAL_JOB_ID", "VMS_JOB_ID", "PROFESSION", "PARENT_CLIENT_NAME", "FACILITY_NAME", "SPECIALTY", "CANDIDATE_EMAIL", "ASSIGNMENT_RECRUITER", "ASSIGNMENT_RECRUITER_EMAIL", "CLIENT_STATE"]) {
    assert.equal(col in r, true, `${col} is written`);
  }
});

test("sheet formulas: FINAL BILL RATE, MARGIN, DELIVERY VALUE, DAYS WORKED", () => {
  const f = m.computeRunrateFormulas({
    type: "W2", payRate: 19.75, perDiem: 0, billRate: 28.67, mspFee: 0.025,
    startDate: "2026-08-17", endDate: "2026-09-25",
  });
  assert.equal(f.FINAL_PAY_RATE, 22.515); // 19.75 x 1.14
  assert.equal(f.FINAL_COST, 24.2925); // + 19.75 x 0.09
  assert.equal(f.FINAL_BILL_RATE, 27.95325); // 28.67 - 28.67 x 0.025
  assert.equal(f.NET_MARGIN, 3.66075); // FINAL BILL RATE - FINAL COST
  assert.equal(f.CALCULATED_MARGIN, 5.43825); // FINAL BILL RATE - FINAL PAY RATE
  assert.equal("GROSS_MARGIN" in f, false, "GROSS_MARGIN dropped 2026-12-14");
  assert.equal(f.DAYS_WORKED, 39);
});

test("C2C uses 0% loading and 7% overhead; no end date -> DAYS_WORKED null", () => {
  const f = m.computeRunrateFormulas({ type: "C2C", payRate: 60, perDiem: 0, billRate: 80, mspFee: 0.05, startDate: "2026-01-05", endDate: null });
  assert.equal(f.FINAL_PAY_RATE, 60);
  assert.equal(f.FINAL_COST, 64.2);
  assert.equal(f.FINAL_BILL_RATE, 76);
  assert.equal(f.DAYS_WORKED, null);
});

test("Full Time rows get no hourly formulas", () => {
  const f = m.computeRunrateFormulas({ type: "FT", payRate: 185000, billRate: 0 });
  assert.equal(f.FINAL_BILL_RATE, null);
  assert.equal(f.CALCULATED_MARGIN, null);
});

test("Canada: ENTITY, own TYPE, FINAL_PAY_RATE = Loaded Cost, FINAL_COST = x1.08", () => {
  const r = m.mapCeipalRecordToRow(
    { ...REC, ClientBillRate: "CAD58", NetBillRate: "CAD58", PayRateSalary: "CAD40", LoadedCost: "CAD47.84", PerDiemHour: "CAD0.00", TaxTerms: "T4", VMSMSPFee: "", State: "Ontario" },
    { todayIso: "2026-11-18" }
  );
  assert.equal(r.ENTITY, "CANADA");
  assert.equal(r.TYPE, "T4");
  assert.equal(r.CLIENT_STATE, "ON");
  assert.equal(r.FINAL_PAY_RATE, 47.84);
  assert.equal(r.FINAL_COST, 51.6672);
  assert.equal(r.FINAL_BILL_RATE, 58);
});

test("Health rows: Systems rate columns, Cynet Health CALCULATED_MARGIN", () => {
  const r = m.mapCeipalRecordToRow({ ...REC, Client: "Quest Diagnostics", SKUNumber: "H134224_H14493" });
  assert.equal(r.ENTITY, "HEALTH");
  assert.equal(r.FINAL_PAY_RATE, 23.94);
  // Health: FBR 29 - (21 x 1.14 + 1 = 24.94) = 4.06; the Systems formula would give 29 - 23.94 = 5.06.
  assert.equal(r.CALCULATED_MARGIN, 4.06);
  assert.equal(r.MARGIN, 7.25);
});

test("Health CALCULATED_MARGIN: hourly per diem, contractor types unloaded, FT blank", () => {
  const base = { type: "W2", payRate: 60, perDiem: 0, billRate: 98.34, mspFee: 0.025, scheduleHours: 40, projectDurationWeeks: 13 };
  assert.equal(m.healthCalculatedMargin(base), 26.48); // 95.88 - (68.40 + 1)
  assert.equal(m.healthCalculatedMargin({ ...base, perDiem: 5 }), 21.48); // per diem stays $5/hr
  assert.equal(m.healthCalculatedMargin({ ...base, perDiem: 5, scheduleHours: null }), 21.48); // blank hours -> 40
  assert.equal(m.healthCalculatedMargin({ ...base, type: "C2C" }), 34.88); // 95.88 - (60 + 1)
  assert.equal(m.healthCalculatedMargin({ ...base, type: "FT" }), null);
});

test("PROFESSION falls back to Labor Category when Job Category is blank", () => {
  assert.equal(m.mapCeipalRecordToRow({ ...REC, JobCategory: "", LaborCategory: "IT Application" }).PROFESSION, "IT");
  assert.equal(m.mapCeipalRecordToRow({ ...REC, JobCategory: "", LaborCategory: "Nursing" }).PROFESSION, "Nursing");
  assert.equal(m.mapCeipalRecordToRow({ ...REC, JobCategory: "Light Industrial", LaborCategory: "Nursing" }).PROFESSION, "LI");
  assert.equal(m.mapCeipalRecordToRow({ ...REC, NetMargin: "" }).MARGIN, null);
});

test("classification tells the three businesses apart", () => {
  assert.equal(m.classifyCeipalRecord(REC), "SYSTEMS");
  assert.equal(m.classifyCeipalRecord({ ...REC, ClientBillRate: "CAD58" }), "CANADA");
  assert.equal(m.classifyCeipalRecord({ ...REC, Client: "Quest Diagnostics" }), "HEALTH");
  assert.equal(m.classifyCeipalRecord({ ...REC, SKUNumber: "H134224_H14493" }), "HEALTH");
  assert.equal(m.classifyCeipalRecord({ ...REC, PlacementCode: "PLC-16180" }), "excluded");
});

test("placement status rules", () => {
  const st = (o, s, e) => m.derivePlacementStatus({ ...REC, NotJoinedReason: "", ...o }, s, e, "2026-11-18");
  const active = { PlacementStatus: "Active", EndReason: "" };
  assert.equal(st({ ...active, ProfileStatus: "Placed" }, "2026-01-05", null), "STARTED");
  assert.equal(st({ ...active, ProfileStatus: "Placed" }, "2026-12-01", null), "BOOKED");
  assert.equal(st({ ...active, ProfileStatus: "Booked/Confirmed" }, "2026-01-05", null), "BOOKED");
  assert.equal(st({ ...active, ProfileStatus: "Booked / Confirmed" }, "2026-12-01", null), "BOOKED");
  assert.equal(st({ ...active, ProfileStatus: "Not Joined" }, "2026-01-05", null), "DID NOT START");
  assert.equal(st({ EndReason: "Did Not Start/Back-Out - Candidate Declined Offer" }, "2026-01-05", "2026-01-05"), "DID NOT START");
  // Same-day end with a Termination reason is <30, not DNS.
  assert.equal(st({ EndReason: "Termination - Candidate Resigned" }, "2026-10-26", "2026-10-26"), "ENDED<30");
  assert.equal(st({ EndReason: "Termination - Contract Ended" }, "2026-08-17", "2026-09-15"), "ENDED<30");
  // Exactly 30 days is ENDED, as in the Health deal sheet.
  assert.equal(st({ EndReason: "Termination - Contract Ended" }, "2026-08-17", "2026-09-16"), "ENDED");
  assert.equal(st({ EndReason: "Termination - Contract Ended" }, "2026-08-17", "2026-09-25"), "ENDED");
  assert.equal(st({ ...active, ProfileStatus: "Terminated" }, "2026-08-17", "2026-08-20"), "ENDED<30");
  // Anything else is stored exactly as CEIPAL sends it.
  assert.equal(st({ ...active, ProfileStatus: "Offer Accepted" }, "2026-01-05", null), "Offer Accepted");
  assert.equal(st({ PlacementStatus: "Inactive", ProfileStatus: "On Hold", EndReason: "Termination - Contract Ended" }, "2026-01-05", "2026-01-10"), "On Hold");
  assert.equal(st({ ...active, ProfileStatus: "" }, "2026-01-05", null), null);
});

test("value parsing edge cases", () => {
  assert.equal(m.mspFeeFraction("5% of the Bill rate"), 0.05);
  assert.equal(m.mspFeeFraction("2.11 %"), 0.0211);
  assert.equal(m.mspFeeFraction(""), 0);
  // A bare number is CEIPAL's fraction, kept as is (PLC-9988 "0.02" = 2%; "0.0275" = 2.75%).
  assert.equal(m.mspFeeFraction("0.02"), 0.02);
  assert.equal(m.mspFeeFraction("0.0275"), 0.0275);
  assert.equal(m.mspFeeFraction("0.0596"), 0.0596);
  assert.equal(m.mspFeeFraction(0.025), 0.025);
  // "%" text is a percent; so is a bare number too big to be a fee fraction.
  assert.equal(m.mspFeeFraction("7.99%"), 0.0799);
  assert.equal(m.mspFeeFraction("2"), 0.02);
  assert.equal(m.mspFeeFraction("0.75"), 0.0075);
  assert.equal(m.mspFeeFraction("0"), 0);
  assert.equal(m.mspFeeFraction("NA"), 0);
  assert.equal(m.money("$185,000"), 185000);
  assert.equal(m.money("CAD47.84"), 47.84);
  assert.equal(m.parseCeipalDate("0000-00-00").date, null);
  assert.equal(m.parseCeipalDate("12/31/69").date, null);
  assert.equal(m.personName("Mayank Ahuja (Inactive User)"), "Mayank Ahuja");
  assert.equal(m.stateCode("New York"), "NY");
  assert.equal(m.mapCeipalRecordToRow({ ...REC, State: "", CityState: "Texas" }).CLIENT_STATE, "TX");
});
