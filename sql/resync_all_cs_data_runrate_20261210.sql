-- 2026-12-10: reload rr_project_data.all_CS_data_runrate from cynet_Data.CS_TABLE_RUNRATE and move
-- PLACEMENT_STATUS to the Health deal sheet vocabulary (same rule as systemsCeipalMapping.js):
--   PLACED / STARTED/ PLACED -> STARTED
--   BOOKED/CONFIRMED / ONBOARDING -> BOOKED
--   NOT JOINED               -> DID NOT START
--   PROJECT ENDED / TERMINATED / TERMINATED<30 DAYS
--                            -> ENDED, or ENDED<30 when END_DATE - START_DATE < 30 days
--                               (no dates: TERMINATED<30 DAYS -> ENDED<30, the others -> ENDED)
--   anything else            -> unchanged
-- The reload keeps all_CS_data_runrate's schema: CS_TABLE_RUNRATE's columns are copied by name,
-- CALCULATED_MARGIN = MARGIN (DATA_SOURCE was set too until the column was dropped on 2026-12-10; see
-- create_systems_deal_sheet_and_runrate_tables.sql); every CEIPAL-only column stays NULL.
-- Run the steps one at a time.

-- ---------------------------------------------------------------- 0) preview (read-only)
SELECT PLACEMENT_STATUS, COUNT(*) AS n
FROM `cynetdatabase.cynet_Data.CS_TABLE_RUNRATE`
GROUP BY 1 ORDER BY n DESC;

SELECT column_name, data_type
FROM `cynetdatabase.cynet_Data.INFORMATION_SCHEMA.COLUMNS`
WHERE table_name = 'CS_TABLE_RUNRATE' AND column_name IN ('PLACEMENT_STATUS', 'START_DATE', 'END_DATE');

-- ---------------------------------------------------------------- 1) backup + 2) reload (one script; DECLAREs must come first)
DECLARE start_type STRING DEFAULT (
  SELECT data_type FROM `cynetdatabase.cynet_Data.INFORMATION_SCHEMA.COLUMNS`
  WHERE table_name = 'CS_TABLE_RUNRATE' AND column_name = 'START_DATE');
DECLARE end_type STRING DEFAULT (
  SELECT data_type FROM `cynetdatabase.cynet_Data.INFORMATION_SCHEMA.COLUMNS`
  WHERE table_name = 'CS_TABLE_RUNRATE' AND column_name = 'END_DATE');
DECLARE cols ARRAY<STRING>;
DECLARE start_expr STRING;
DECLARE end_expr STRING;
DECLARE status_expr STRING;
DECLARE col_list STRING;
DECLARE select_list STRING;

-- Backup (created 2026-12-10 on the first attempt; IF NOT EXISTS keeps that original copy on reruns).
CREATE TABLE IF NOT EXISTS `cynetdatabase.rr_project_data.bkp_20261210_all_CS_data_runrate` AS
SELECT * FROM `cynetdatabase.rr_project_data.all_CS_data_runrate`;

-- Columns present in both tables (CS_TABLE_RUNRATE order). Source columns renamed in
-- all_CS_data_runrate on 2026-12-10 (systems_column_rename_drop_20261210.sql) map to the new name.
SET cols = (
  SELECT ARRAY_AGG(s.column_name ORDER BY s.ordinal_position)
  FROM `cynetdatabase.cynet_Data.INFORMATION_SCHEMA.COLUMNS` s
  JOIN `cynetdatabase.rr_project_data.INFORMATION_SCHEMA.COLUMNS` t
    ON t.table_name = 'all_CS_data_runrate'
   AND t.column_name = CASE s.column_name
       WHEN 'CANDIDATE_NO' THEN 'CELL_PHONE'
       WHEN 'EMAIL_ID' THEN 'CANDIDATE_EMAIL'
       WHEN 'RECRUITER' THEN 'ASSIGNMENT_RECRUITER'
       WHEN 'RECRUITER_EMAIL_ID' THEN 'ASSIGNMENT_RECRUITER_EMAIL'
       WHEN 'POSITION' THEN 'SPECIALTY'
       WHEN 'CLIENT' THEN 'PARENT_CLIENT_NAME'
       WHEN 'END_CLIENT_OR_FACILITY' THEN 'FACILITY_NAME'
       WHEN 'CATEG_OF_POS' THEN 'PROFESSION'
       WHEN 'JOB_CODE' THEN 'INTERNAL_JOB_ID'
       WHEN 'CLIENT_JOB_ID' THEN 'VMS_JOB_ID'
       ELSE s.column_name END
  WHERE s.table_name = 'CS_TABLE_RUNRATE'
    AND s.column_name NOT IN ('CALCULATED_MARGIN', 'DATA_SOURCE'));

SET start_expr = CASE start_type
  WHEN 'DATE' THEN 'src.START_DATE'
  WHEN 'STRING' THEN "COALESCE(SAFE.PARSE_DATE('%m/%d/%Y', src.START_DATE), SAFE_CAST(src.START_DATE AS DATE))"
  ELSE 'SAFE_CAST(src.START_DATE AS DATE)' END;
SET end_expr = CASE end_type
  WHEN 'DATE' THEN 'src.END_DATE'
  WHEN 'STRING' THEN "COALESCE(SAFE.PARSE_DATE('%m/%d/%Y', src.END_DATE), SAFE_CAST(src.END_DATE AS DATE))"
  ELSE 'SAFE_CAST(src.END_DATE AS DATE)' END;

SET status_expr = FORMAT("""
  CASE REGEXP_REPLACE(REGEXP_REPLACE(UPPER(TRIM(src.PLACEMENT_STATUS)), r'\\s*/\\s*', '/'), r'\\s+', ' ')
    WHEN 'PLACED' THEN 'STARTED'
    WHEN 'STARTED/PLACED' THEN 'STARTED'
    WHEN 'BOOKED/CONFIRMED' THEN 'BOOKED'
    WHEN 'ONBOARDING' THEN 'BOOKED'
    WHEN 'NOT JOINED' THEN 'DID NOT START'
    WHEN 'PROJECT ENDED' THEN %s
    WHEN 'TERMINATED' THEN %s
    WHEN 'TERMINATED<30 DAYS' THEN %s
    ELSE src.PLACEMENT_STATUS
  END""",
  FORMAT("COALESCE(IF(DATE_DIFF(%s, %s, DAY) < 30, 'ENDED<30', 'ENDED'), 'ENDED')", end_expr, start_expr),
  FORMAT("COALESCE(IF(DATE_DIFF(%s, %s, DAY) < 30, 'ENDED<30', 'ENDED'), 'ENDED')", end_expr, start_expr),
  FORMAT("COALESCE(IF(DATE_DIFF(%s, %s, DAY) < 30, 'ENDED<30', 'ENDED'), 'ENDED<30')", end_expr, start_expr));

-- Backtick every name: CS_TABLE_RUNRATE has ONB_E-VERIFY. DATA_SOURCE was dropped 2026-12-10.
SET col_list = ARRAY_TO_STRING(ARRAY(
  SELECT CONCAT('`', CASE c
      WHEN 'CANDIDATE_NO' THEN 'CELL_PHONE' WHEN 'EMAIL_ID' THEN 'CANDIDATE_EMAIL' WHEN 'RECRUITER' THEN 'ASSIGNMENT_RECRUITER'
      WHEN 'RECRUITER_EMAIL_ID' THEN 'ASSIGNMENT_RECRUITER_EMAIL' WHEN 'POSITION' THEN 'SPECIALTY' WHEN 'CLIENT' THEN 'PARENT_CLIENT_NAME'
      WHEN 'END_CLIENT_OR_FACILITY' THEN 'FACILITY_NAME' WHEN 'CATEG_OF_POS' THEN 'PROFESSION'
      WHEN 'JOB_CODE' THEN 'INTERNAL_JOB_ID' WHEN 'CLIENT_JOB_ID' THEN 'VMS_JOB_ID' ELSE c END, '`')
  FROM UNNEST(ARRAY_CONCAT(cols, ['CALCULATED_MARGIN'])) c WITH OFFSET o ORDER BY o), ', ');
SET select_list = ARRAY_TO_STRING(ARRAY_CONCAT(
  ARRAY(SELECT IF(c = 'PLACEMENT_STATUS', status_expr, CONCAT('src.`', c, '`')) FROM UNNEST(cols) c WITH OFFSET o ORDER BY o),
  ['src.MARGIN']), ',\n  ');

BEGIN TRANSACTION;
DELETE FROM `cynetdatabase.rr_project_data.all_CS_data_runrate` WHERE TRUE;
EXECUTE IMMEDIATE FORMAT("""
INSERT INTO `cynetdatabase.rr_project_data.all_CS_data_runrate` (%s)
SELECT
  %s
FROM `cynetdatabase.cynet_Data.CS_TABLE_RUNRATE` AS src""", col_list, select_list);
COMMIT TRANSACTION;

-- ---------------------------------------------------------------- 3) checks
SELECT
  (SELECT COUNT(*) FROM `cynetdatabase.cynet_Data.CS_TABLE_RUNRATE`)        AS source_rows,
  (SELECT COUNT(*) FROM `cynetdatabase.rr_project_data.all_CS_data_runrate`) AS runrate_rows,
  (SELECT COUNT(*) FROM `cynetdatabase.rr_project_data.bkp_20261210_all_CS_data_runrate`) AS backup_rows;

SELECT PLACEMENT_STATUS, COUNT(*) AS n
FROM `cynetdatabase.rr_project_data.all_CS_data_runrate`
GROUP BY 1 ORDER BY n DESC;
