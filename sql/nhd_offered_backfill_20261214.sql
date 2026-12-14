-- NEW_HIRE_DATE = earliest OFFERED status time (Rupert job submittal status history, created_date UTC)
-- for DEAL rows that are FT (any status) or DID NOT ACCEPT. Business rule 2026-12-14.
-- FT with no OFFERED record: keep the insert time already stored (no change).
-- EXTENSION rows untouched. Run-rate: our rows only (PLACEMENT_ID NOT NULL; data-team rows never touched).

-- ---------- backups ----------
CREATE TABLE `cynetdatabase.rr_project_data.bkp_20261214_nhd_offered_health` AS
SELECT * FROM `cynetdatabase.rr_project_data.cynet_health_deal_sheet`
WHERE UPPER(TRIM(DEAL_TYPE)) = 'DEAL'
  AND (UPPER(TRIM(PLACEMENT_TYPE)) = 'FT' OR UPPER(TRIM(PLACEMENT_STATUS)) = 'DID NOT ACCEPT');

CREATE TABLE `cynetdatabase.rr_project_data.bkp_20261214_nhd_offered_locums` AS
SELECT * FROM `cynetdatabase.rr_project_data.cynet_locums_deal_sheet`
WHERE UPPER(TRIM(DEAL_TYPE)) = 'DEAL'
  AND (UPPER(TRIM(PLACEMENT_TYPE)) = 'FT' OR UPPER(TRIM(PLACEMENT_STATUS)) = 'DID NOT ACCEPT');

CREATE TABLE `cynetdatabase.rr_project_data.bkp_20261214_nhd_offered_runrate_ch` AS
SELECT * FROM `cynetdatabase.rr_project_data.all_CH_data_runrate`
WHERE PLACEMENT_ID IS NOT NULL AND UPPER(TRIM(DEAL_TYPE)) = 'DEAL'
  AND (UPPER(TRIM(PLACEMENT_TYPE)) = 'FT' OR UPPER(TRIM(PLACEMENT_STATUS)) = 'DID NOT ACCEPT');

CREATE TABLE `cynetdatabase.rr_project_data.bkp_20261214_nhd_offered_runrate_locums` AS
SELECT * FROM `cynetdatabase.rr_project_data.all_locums_runrate`
WHERE PLACEMENT_ID IS NOT NULL AND UPPER(TRIM(DEAL_TYPE)) = 'DEAL'
  AND (UPPER(TRIM(PLACEMENT_TYPE)) = 'FT' OR UPPER(TRIM(PLACEMENT_STATUS)) = 'DID NOT ACCEPT');

-- ---------- updates (same statement per table) ----------
UPDATE `cynetdatabase.rr_project_data.cynet_health_deal_sheet` t
SET NEW_HIRE_DATE = o.offered_at
FROM (
  SELECT CAST(submittal_id AS STRING) sid, MIN(created_date) offered_at
  FROM `cynetdatabase.RupertSync.cynet_nexus_job_submittal_status_history`
  WHERE org_submittal_status_code = 'OFFERED' GROUP BY 1
) o
WHERE CAST(t.PLACEMENT_ID AS STRING) = o.sid
  AND UPPER(TRIM(t.DEAL_TYPE)) = 'DEAL'
  AND (UPPER(TRIM(t.PLACEMENT_TYPE)) = 'FT' OR UPPER(TRIM(t.PLACEMENT_STATUS)) = 'DID NOT ACCEPT')
  AND (t.NEW_HIRE_DATE IS NULL OR t.NEW_HIRE_DATE != o.offered_at);

UPDATE `cynetdatabase.rr_project_data.cynet_locums_deal_sheet` t
SET NEW_HIRE_DATE = o.offered_at
FROM (
  SELECT CAST(submittal_id AS STRING) sid, MIN(created_date) offered_at
  FROM `cynetdatabase.RupertSync.cynet_nexus_job_submittal_status_history`
  WHERE org_submittal_status_code = 'OFFERED' GROUP BY 1
) o
WHERE CAST(t.PLACEMENT_ID AS STRING) = o.sid
  AND UPPER(TRIM(t.DEAL_TYPE)) = 'DEAL'
  AND (UPPER(TRIM(t.PLACEMENT_TYPE)) = 'FT' OR UPPER(TRIM(t.PLACEMENT_STATUS)) = 'DID NOT ACCEPT')
  AND (t.NEW_HIRE_DATE IS NULL OR t.NEW_HIRE_DATE != o.offered_at);

UPDATE `cynetdatabase.rr_project_data.all_CH_data_runrate` t
SET NEW_HIRE_DATE = o.offered_at
FROM (
  SELECT CAST(submittal_id AS STRING) sid, MIN(created_date) offered_at
  FROM `cynetdatabase.RupertSync.cynet_nexus_job_submittal_status_history`
  WHERE org_submittal_status_code = 'OFFERED' GROUP BY 1
) o
WHERE t.PLACEMENT_ID IS NOT NULL AND CAST(t.PLACEMENT_ID AS STRING) = o.sid
  AND UPPER(TRIM(t.DEAL_TYPE)) = 'DEAL'
  AND (UPPER(TRIM(t.PLACEMENT_TYPE)) = 'FT' OR UPPER(TRIM(t.PLACEMENT_STATUS)) = 'DID NOT ACCEPT')
  AND (t.NEW_HIRE_DATE IS NULL OR t.NEW_HIRE_DATE != o.offered_at);

UPDATE `cynetdatabase.rr_project_data.all_locums_runrate` t
SET NEW_HIRE_DATE = o.offered_at
FROM (
  SELECT CAST(submittal_id AS STRING) sid, MIN(created_date) offered_at
  FROM `cynetdatabase.RupertSync.cynet_nexus_job_submittal_status_history`
  WHERE org_submittal_status_code = 'OFFERED' GROUP BY 1
) o
WHERE t.PLACEMENT_ID IS NOT NULL AND CAST(t.PLACEMENT_ID AS STRING) = o.sid
  AND UPPER(TRIM(t.DEAL_TYPE)) = 'DEAL'
  AND (UPPER(TRIM(t.PLACEMENT_TYPE)) = 'FT' OR UPPER(TRIM(t.PLACEMENT_STATUS)) = 'DID NOT ACCEPT')
  AND (t.NEW_HIRE_DATE IS NULL OR t.NEW_HIRE_DATE != o.offered_at);
