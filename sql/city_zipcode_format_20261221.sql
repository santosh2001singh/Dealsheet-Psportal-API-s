-- 2026-12-21 (user asked): CITY_ZIPCODE as the business reads it, "New York City, 10016", not the old
-- Nexus shape "10016 New York City". Code: columnMappings.formatCityZipcode (write) + canonicalCityZipcode
-- (compare, so the old shape is never seen as a change). This file rewrites stored values in place.
-- "No new updates": only CITY_ZIPCODE is set. LAST_UPDATED / UPDATED_AT / EDIT_DATE and logs are untouched.
--
-- The pattern is the same as ZIP_FIRST_CITY_ZIPCODE_RE in columnMappings.js: zip first (US 5-digit/+4, 4-digit
-- with the lost leading zero, Canadian postal code with or without the space, or "Unknown"), then the city.
-- Already "City, Zip", zip-only, city-only and free text ("Remote - CA", "Plaistow. 03865") are left alone.
--
-- ORDER:
--   PART A (run-rate) is safe any time: no backend process compares run-rate CITY_ZIPCODE.
--   PART B (deal sheets + nexus_client_logs) ONLY after the backend with formatCityZipcode is deployed:
--     the live code writes "zip city"; while it is live, a fixed deal-sheet row would read as a client
--     change on the next refresh (new update row), and nexus_client_logs would log every client UPDATED.
--   After PART B, run PART A again to catch rows approved into run-rate between the two.
--
-- Rollback: UPDATE t SET CITY_ZIPCODE = b.CITY_ZIPCODE FROM bkp_20261221_city_zip_<x> b WHERE t.ID = b.ID
--           (LOG_ID for nexus_client_logs).

-- ========================= PART A: run-rate =========================
CREATE TABLE IF NOT EXISTS `cynetdatabase.rr_project_data.bkp_20261221_city_zip_ch_rr` AS
SELECT ID, CITY_ZIPCODE, CURRENT_TIMESTAMP() AS BACKED_UP_AT
FROM `cynetdatabase.rr_project_data.all_CH_data_runrate`
WHERE REGEXP_CONTAINS(TRIM(CITY_ZIPCODE), r'^(\d{4,5}(?:-\d{4})?|[A-Za-z]\d[A-Za-z] ?\d[A-Za-z]\d|Unknown)\s+(\S.*)$');

CREATE TABLE IF NOT EXISTS `cynetdatabase.rr_project_data.bkp_20261221_city_zip_ca_rr` AS
SELECT ID, CITY_ZIPCODE, CURRENT_TIMESTAMP() AS BACKED_UP_AT
FROM `cynetdatabase.rr_project_data.all_Health_Canada_data_Runrate`
WHERE REGEXP_CONTAINS(TRIM(CITY_ZIPCODE), r'^(\d{4,5}(?:-\d{4})?|[A-Za-z]\d[A-Za-z] ?\d[A-Za-z]\d|Unknown)\s+(\S.*)$');

CREATE TABLE IF NOT EXISTS `cynetdatabase.rr_project_data.bkp_20261221_city_zip_lo_rr` AS
SELECT ID, CITY_ZIPCODE, CURRENT_TIMESTAMP() AS BACKED_UP_AT
FROM `cynetdatabase.rr_project_data.all_locums_runrate`
WHERE REGEXP_CONTAINS(TRIM(CITY_ZIPCODE), r'^(\d{4,5}(?:-\d{4})?|[A-Za-z]\d[A-Za-z] ?\d[A-Za-z]\d|Unknown)\s+(\S.*)$');

UPDATE `cynetdatabase.rr_project_data.all_CH_data_runrate`
SET CITY_ZIPCODE = REGEXP_REPLACE(TRIM(CITY_ZIPCODE), r'^(\d{4,5}(?:-\d{4})?|[A-Za-z]\d[A-Za-z] ?\d[A-Za-z]\d|Unknown)\s+(\S.*)$', r'\2, \1')
WHERE REGEXP_CONTAINS(TRIM(CITY_ZIPCODE), r'^(\d{4,5}(?:-\d{4})?|[A-Za-z]\d[A-Za-z] ?\d[A-Za-z]\d|Unknown)\s+(\S.*)$');

UPDATE `cynetdatabase.rr_project_data.all_Health_Canada_data_Runrate`
SET CITY_ZIPCODE = REGEXP_REPLACE(TRIM(CITY_ZIPCODE), r'^(\d{4,5}(?:-\d{4})?|[A-Za-z]\d[A-Za-z] ?\d[A-Za-z]\d|Unknown)\s+(\S.*)$', r'\2, \1')
WHERE REGEXP_CONTAINS(TRIM(CITY_ZIPCODE), r'^(\d{4,5}(?:-\d{4})?|[A-Za-z]\d[A-Za-z] ?\d[A-Za-z]\d|Unknown)\s+(\S.*)$');

UPDATE `cynetdatabase.rr_project_data.all_locums_runrate`
SET CITY_ZIPCODE = REGEXP_REPLACE(TRIM(CITY_ZIPCODE), r'^(\d{4,5}(?:-\d{4})?|[A-Za-z]\d[A-Za-z] ?\d[A-Za-z]\d|Unknown)\s+(\S.*)$', r'\2, \1')
WHERE REGEXP_CONTAINS(TRIM(CITY_ZIPCODE), r'^(\d{4,5}(?:-\d{4})?|[A-Za-z]\d[A-Za-z] ?\d[A-Za-z]\d|Unknown)\s+(\S.*)$');

-- ========================= PART B: deal sheets + client logs (after deploy) =========================
-- CREATE TABLE `cynetdatabase.rr_project_data.bkp_20261221_city_zip_ch_ds` AS
-- SELECT ID, CITY_ZIPCODE, CURRENT_TIMESTAMP() AS BACKED_UP_AT FROM `cynetdatabase.rr_project_data.cynet_health_deal_sheet`
-- WHERE REGEXP_CONTAINS(TRIM(CITY_ZIPCODE), r'^(\d{4,5}(?:-\d{4})?|[A-Za-z]\d[A-Za-z] ?\d[A-Za-z]\d|Unknown)\s+(\S.*)$');
-- (same backup for cynet_health_ended_deal_sheet → _ch_ended, cynet_health_canada_deal_sheet → _ca_ds,
--  cynet_locums_deal_sheet → _lo_ds, nexus_client_logs (LOG_ID) → _client_logs)
--
-- UPDATE <each of those 5 tables>
-- SET CITY_ZIPCODE = REGEXP_REPLACE(TRIM(CITY_ZIPCODE), r'^(\d{4,5}(?:-\d{4})?|[A-Za-z]\d[A-Za-z] ?\d[A-Za-z]\d|Unknown)\s+(\S.*)$', r'\2, \1')
-- WHERE REGEXP_CONTAINS(TRIM(CITY_ZIPCODE), r'^(\d{4,5}(?:-\d{4})?|[A-Za-z]\d[A-Za-z] ?\d[A-Za-z]\d|Unknown)\s+(\S.*)$');
--
-- Left as-is (legacy / rebuilt elsewhere): all_CH_data_runrate_merged (scheduled query rebuilds it from
-- all_CH_data_runrate), Backfill_Ch_Data, all_CH_Deal_sheet_data, all_Health_Canada_Deal_sheet_data,
-- all_Locums_Deal_sheet_data, nexus_client_logs_staging (per-run scratch).
