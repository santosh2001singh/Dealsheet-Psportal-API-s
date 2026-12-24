-- nexus_client_logs: CITY_ZIPCODE ("City, Zip") split into CITY and ZIPCODE, then dropped (2026-12-24).
-- The user wants City and Zip as separate columns only. Code: deal sheet nexusClientLogsService.js
-- (CITY / ZIPCODE from zipcode_data, no CITY_ZIPCODE) and RR nexusClientLogsTable.js / ClientLogsTab.jsx.
--
-- Values in the table on 2026-12-24: "City, Zip" 162,029 rows, a zip alone ("Unknown") 100 rows, NULL 10,681.
-- CITY_ZIPCODE was written as `${city}, ${zip}`, or the zip alone, or the city alone (formatCityZipcode),
-- so the part after the LAST ", " is the zip; a value with no ", " is a zip when it looks like one.

-- 1. Backup (done 2026-12-24).
CREATE TABLE IF NOT EXISTS `cynetdatabase.rr_project_data.bkp_20261224_nexus_client_logs_city_zip` AS
SELECT * FROM `cynetdatabase.rr_project_data.nexus_client_logs`;

-- 2. Split, every version row whose CITY and ZIPCODE are both still blank. Idempotent: run it again
--    after the deploy (step 3) to cover rows the old trigger wrote in between.
UPDATE `cynetdatabase.rr_project_data.nexus_client_logs`
SET
  CITY = CASE
    WHEN STRPOS(CITY_ZIPCODE, ', ') > 0 THEN NULLIF(TRIM(REGEXP_EXTRACT(CITY_ZIPCODE, r'^(.*), [^,]*$')), '')
    WHEN REGEXP_CONTAINS(TRIM(CITY_ZIPCODE), r'^(\d{4,5}(-\d{4})?|[A-Za-z]\d[A-Za-z] ?\d[A-Za-z]\d|Unknown)$') THEN NULL
    ELSE NULLIF(TRIM(CITY_ZIPCODE), '')
  END,
  ZIPCODE = CASE
    WHEN STRPOS(CITY_ZIPCODE, ', ') > 0 THEN NULLIF(TRIM(REGEXP_EXTRACT(CITY_ZIPCODE, r', ([^,]*)$')), '')
    WHEN REGEXP_CONTAINS(TRIM(CITY_ZIPCODE), r'^(\d{4,5}(-\d{4})?|[A-Za-z]\d[A-Za-z] ?\d[A-Za-z]\d|Unknown)$') THEN TRIM(CITY_ZIPCODE)
    ELSE NULL
  END
WHERE CITY_ZIPCODE IS NOT NULL
  AND CITY IS NULL
  AND ZIPCODE IS NULL;

-- 3. AFTER the deploy, in this order (the old trigger and the old runrateApi name CITY_ZIPCODE in
--    their INSERT / SELECT, so dropping it earlier breaks the daily run and the ERP API):
--    a) deploy deal-sheet nexusClientLogsSyncTrigger and RR rrfetchClientCluster + runrateApi + rrclientDocuments
--    b) re-run step 2
--    c) drop the column:
-- ALTER TABLE `cynetdatabase.rr_project_data.nexus_client_logs` DROP COLUMN IF EXISTS CITY_ZIPCODE;
-- ALTER TABLE `cynetdatabase.rr_project_data.nexus_client_logs_staging` DROP COLUMN IF EXISTS CITY_ZIPCODE;
--    d) deploy the RR frontend
