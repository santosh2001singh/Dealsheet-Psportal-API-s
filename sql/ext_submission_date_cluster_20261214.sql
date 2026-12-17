-- 2026-12-14: EXTENSION SUBMISSION_DATE = the contract's date (one per CONTRACT_ID), then cluster/region recomputed.
-- Target per contract: DEAL row's SUBMISSION_DATE (earliest) > data-team run-rate row (PLACEMENT_ID NULL, earliest START_DATE)
--   > first extension (lowest PLACEMENT_ID) when the DEAL predates us (e.g. H12599 / CHC17867 -> 2026-01-23 17:44:03 UTC).
-- Result: deal sheet 341 rows / 137 DEAL_SHEET_IDs / 57 contracts; our run-rate rows 44. Cluster: ds 139 rows, rr 19 rows.
-- Rollback: UPDATE ... FROM bkp_20261214_ext_submission_deal_sheet / bkp_20261214_ext_submission_runrate ON ID.

-- ---------- step 1: plan ----------
CREATE TABLE `cynetdatabase.rr_project_data.fix_plan_20261214_ext_submission` AS
WITH ds AS (
  SELECT DEAL_SHEET_ID, PLACEMENT_ID, TRIM(CONTRACT_ID) cid, UPPER(TRIM(DEAL_TYPE)) dt, SUBMISSION_DATE sub,
         START_DATE, EXTENSION_DATE, PLACEMENT_STATUS
  FROM `cynetdatabase.rr_project_data.cynet_health_deal_sheet`
  WHERE TRIM(IFNULL(CONTRACT_ID,'')) != ''
),
deal_sub AS (
  SELECT cid, MIN(sub) s, COUNT(DISTINCT sub) n FROM ds WHERE dt='DEAL' AND sub IS NOT NULL GROUP BY cid
),
dt_sub AS (
  SELECT TRIM(CONTRACT_ID) cid, ARRAY_AGG(SUBMISSION_DATE IGNORE NULLS ORDER BY START_DATE LIMIT 1)[SAFE_OFFSET(0)] s
  FROM `cynetdatabase.rr_project_data.all_CH_data_runrate`
  WHERE PLACEMENT_ID IS NULL AND TRIM(IFNULL(CONTRACT_ID,'')) != '' GROUP BY cid
),
first_ext AS (
  SELECT cid, ARRAY_AGG(sub IGNORE NULLS ORDER BY CAST(PLACEMENT_ID AS INT64), EXTENSION_DATE LIMIT 1)[SAFE_OFFSET(0)] s
  FROM ds WHERE dt='EXTENSION' GROUP BY cid
),
tgt AS (
  SELECT c.cid,
    COALESCE(d.s, t.s, f.s) target,
    CASE WHEN d.s IS NOT NULL THEN 'DEAL' WHEN t.s IS NOT NULL THEN 'DATA_TEAM_RR' ELSE 'FIRST_EXT' END src
  FROM (SELECT DISTINCT cid FROM ds) c
  LEFT JOIN deal_sub d USING(cid) LEFT JOIN dt_sub t USING(cid) LEFT JOIN first_ext f USING(cid)
)
SELECT g.cid AS CONTRACT_ID, g.target AS TARGET_SUBMISSION_DATE, g.src AS TARGET_SOURCE
FROM tgt g
WHERE g.target IS NOT NULL AND EXISTS (
  SELECT 1 FROM ds e WHERE e.cid = g.cid AND e.dt='EXTENSION' AND (e.sub IS NULL OR e.sub != g.target)
) OR EXISTS (
  SELECT 1 FROM `cynetdatabase.rr_project_data.all_CH_data_runrate` r
  WHERE TRIM(r.CONTRACT_ID) = g.cid AND g.target IS NOT NULL AND r.PLACEMENT_ID IS NOT NULL
    AND UPPER(TRIM(r.DEAL_TYPE))='EXTENSION' AND (r.SUBMISSION_DATE IS NULL OR r.SUBMISSION_DATE != g.target)
)

-- ---------- step 2: backups + SUBMISSION_DATE ----------
CREATE TABLE `cynetdatabase.rr_project_data.bkp_20261214_ext_submission_deal_sheet` AS
SELECT d.*, CURRENT_TIMESTAMP() AS BACKED_UP_AT
FROM `cynetdatabase.rr_project_data.cynet_health_deal_sheet` d
WHERE TRIM(d.CONTRACT_ID) IN (SELECT CONTRACT_ID FROM `cynetdatabase.rr_project_data.fix_plan_20261214_ext_submission`)
  AND UPPER(TRIM(d.DEAL_TYPE)) = 'EXTENSION';

CREATE TABLE `cynetdatabase.rr_project_data.bkp_20261214_ext_submission_runrate` AS
SELECT r.*, CURRENT_TIMESTAMP() AS BACKED_UP_AT
FROM `cynetdatabase.rr_project_data.all_CH_data_runrate` r
WHERE TRIM(r.CONTRACT_ID) IN (SELECT CONTRACT_ID FROM `cynetdatabase.rr_project_data.fix_plan_20261214_ext_submission`)
  AND r.PLACEMENT_ID IS NOT NULL AND UPPER(TRIM(r.DEAL_TYPE)) = 'EXTENSION';

UPDATE `cynetdatabase.rr_project_data.cynet_health_deal_sheet` d
SET SUBMISSION_DATE = p.TARGET_SUBMISSION_DATE
FROM `cynetdatabase.rr_project_data.fix_plan_20261214_ext_submission` p
WHERE TRIM(d.CONTRACT_ID) = p.CONTRACT_ID AND UPPER(TRIM(d.DEAL_TYPE)) = 'EXTENSION'
  AND (d.SUBMISSION_DATE IS NULL OR d.SUBMISSION_DATE != p.TARGET_SUBMISSION_DATE);

UPDATE `cynetdatabase.rr_project_data.all_CH_data_runrate` r
SET SUBMISSION_DATE = p.TARGET_SUBMISSION_DATE
FROM `cynetdatabase.rr_project_data.fix_plan_20261214_ext_submission` p
WHERE TRIM(r.CONTRACT_ID) = p.CONTRACT_ID AND r.PLACEMENT_ID IS NOT NULL AND UPPER(TRIM(r.DEAL_TYPE)) = 'EXTENSION'
  AND (r.SUBMISSION_DATE IS NULL OR r.SUBMISSION_DATE != p.TARGET_SUBMISSION_DATE);

-- ---------- step 3: tmp_20261214_ext_sub_resolved(_t) = buildClusterRegionResolvedSql + buildRegionTargetSql (overwrite: true), then scope ----------
-- Scope: extension DEAL_SHEET_IDs whose SUBMISSION_DATE was fixed (from the backup).
CREATE OR REPLACE TABLE `cynetdatabase.rr_project_data.tmp_20261214_ext_sub_cluster_scope` AS
SELECT t.DEAL_SHEET_ID, t.recruiter_code, t.client_code, t.client_cluster_type, t.placement_target, t.recruiter_target,
       t.as_of_date, t.as_of_date_source, t.why_blank
FROM `cynetdatabase.rr_project_data.tmp_20261214_ext_sub_resolved_t` t
WHERE t.DEAL_SHEET_ID IN (
  SELECT DISTINCT b.DEAL_SHEET_ID FROM `cynetdatabase.rr_project_data.bkp_20261214_ext_submission_deal_sheet` b
  JOIN `cynetdatabase.rr_project_data.fix_plan_20261214_ext_submission` p ON TRIM(b.CONTRACT_ID) = p.CONTRACT_ID
  WHERE b.SUBMISSION_DATE IS NULL OR b.SUBMISSION_DATE != p.TARGET_SUBMISSION_DATE
  UNION DISTINCT
  SELECT DISTINCT r.DEAL_SHEET_ID FROM `cynetdatabase.rr_project_data.bkp_20261214_ext_submission_runrate` r
  JOIN `cynetdatabase.rr_project_data.fix_plan_20261214_ext_submission` p ON TRIM(r.CONTRACT_ID) = p.CONTRACT_ID
  WHERE r.SUBMISSION_DATE IS NULL OR r.SUBMISSION_DATE != p.TARGET_SUBMISSION_DATE
);

-- ---------- step 4: cluster columns + targets (blank resolution keeps the stored value) ----------
UPDATE `cynetdatabase.rr_project_data.cynet_health_deal_sheet` d
SET RECRUITER_CLUSTER_REGION = IFNULL(s.recruiter_code, d.RECRUITER_CLUSTER_REGION),
    CLIENT_CLUSTER_REGION = IFNULL(s.client_code, d.CLIENT_CLUSTER_REGION),
    CLUSTER_TYPE = IFNULL(s.client_cluster_type, d.CLUSTER_TYPE),
    PLACEMENT_TARGET = s.placement_target,
    RECRUITER_TARGET = s.recruiter_target
FROM `cynetdatabase.rr_project_data.tmp_20261214_ext_sub_cluster_scope` s
WHERE d.DEAL_SHEET_ID = s.DEAL_SHEET_ID
  AND ((s.recruiter_code IS NOT NULL AND IFNULL(TRIM(d.RECRUITER_CLUSTER_REGION),'') != s.recruiter_code)
    OR (s.client_code IS NOT NULL AND IFNULL(TRIM(d.CLIENT_CLUSTER_REGION),'') != s.client_code)
    OR (s.client_cluster_type IS NOT NULL AND IFNULL(TRIM(d.CLUSTER_TYPE),'') != s.client_cluster_type)
    OR IFNULL(d.PLACEMENT_TARGET,'') != s.placement_target OR IFNULL(d.RECRUITER_TARGET,'') != s.recruiter_target);

UPDATE `cynetdatabase.rr_project_data.all_CH_data_runrate` d
SET RECRUITER_CLUSTER_REGION = IFNULL(s.recruiter_code, d.RECRUITER_CLUSTER_REGION),
    CLIENT_CLUSTER_REGION = IFNULL(s.client_code, d.CLIENT_CLUSTER_REGION),
    CLUSTER_TYPE = IFNULL(s.client_cluster_type, d.CLUSTER_TYPE),
    PLACEMENT_TARGET = s.placement_target,
    RECRUITER_TARGET = s.recruiter_target
FROM `cynetdatabase.rr_project_data.tmp_20261214_ext_sub_cluster_scope` s
WHERE d.DEAL_SHEET_ID = s.DEAL_SHEET_ID AND d.PLACEMENT_ID IS NOT NULL
  AND ((s.recruiter_code IS NOT NULL AND IFNULL(TRIM(d.RECRUITER_CLUSTER_REGION),'') != s.recruiter_code)
    OR (s.client_code IS NOT NULL AND IFNULL(TRIM(d.CLIENT_CLUSTER_REGION),'') != s.client_code)
    OR (s.client_cluster_type IS NOT NULL AND IFNULL(TRIM(d.CLUSTER_TYPE),'') != s.client_cluster_type)
    OR IFNULL(d.PLACEMENT_TARGET,'') != s.placement_target OR IFNULL(d.RECRUITER_TARGET,'') != s.recruiter_target);

-- ================= Part 2: blank CLUSTER_TYPE where CLIENT_CLUSTER_REGION is set =================
-- Gov codes -> Government; else new_cluster_model by client + code (state match, latest month on/before SUBMISSION_DATE/START_DATE).
-- Filled: deal sheet 37 rows, run-rate 66 rows. Unresolved (code only in health_system_cluster, no type): ds 129, rr 51 - left blank (user).
CREATE OR REPLACE TABLE `cynetdatabase.rr_project_data.tmp_20261214_cluster_type_plan` AS
WITH rows_ AS (
  SELECT 'ds' tbl, ID, DEAL_SHEET_ID, PLACEMENT_ID, TRIM(CLIENT_CLUSTER_REGION) code,
    UPPER(TRIM(PARENT_CLIENT_NAME)) client_up, UPPER(TRIM(IFNULL(CLIENT_STATE,''))) st,
    COALESCE(DATE(SUBMISSION_DATE), START_DATE) as_of
  FROM `cynetdatabase.rr_project_data.cynet_health_deal_sheet`
  WHERE TRIM(IFNULL(CLUSTER_TYPE,'')) = '' AND TRIM(IFNULL(CLIENT_CLUSTER_REGION,'')) NOT IN ('','NA')
  UNION ALL
  SELECT 'rr', ID, DEAL_SHEET_ID, PLACEMENT_ID, TRIM(CLIENT_CLUSTER_REGION),
    UPPER(TRIM(PARENT_CLIENT_NAME)), UPPER(TRIM(IFNULL(CLIENT_STATE,''))),
    COALESCE(DATE(SUBMISSION_DATE), START_DATE)
  FROM `cynetdatabase.rr_project_data.all_CH_data_runrate`
  WHERE TRIM(IFNULL(CLUSTER_TYPE,'')) = '' AND TRIM(IFNULL(CLIENT_CLUSTER_REGION,'')) NOT IN ('','NA')
),
aliased AS (
  SELECT r.*, CASE r.client_up WHEN 'NCDAC' THEN 'STATE OF NC' WHEN 'NCDPS' THEN 'STATE OF NC' ELSE r.client_up END model_client
  FROM rows_ r
),
model AS (
  SELECT TRIM(Cluster_Code) code, UPPER(TRIM(Client_Name)) client_up, UPPER(IFNULL(State,'')) states,
         DATE(Date) d, TRIM(Cluster_Type) type
  FROM `cynetdatabase.Cluster_Data.new_cluster_model`
  WHERE TRIM(IFNULL(Cluster_Type,'')) != ''
),
model_pick AS (
  SELECT a.tbl, a.ID,
    ARRAY_AGG(m.type ORDER BY
      IF(a.st != '' AND a.st IN UNNEST(SPLIT(m.states,'/')), 0, 1),
      IF(m.d <= a.as_of, 0, 1),
      IF(m.d <= a.as_of, DATE_DIFF(a.as_of, m.d, DAY), DATE_DIFF(m.d, a.as_of, DAY))
      LIMIT 1)[OFFSET(0)] type
  FROM aliased a JOIN model m ON m.code = a.code AND m.client_up = a.model_client
  GROUP BY 1,2
),
-- Same DEAL_SHEET_ID with the same client code and a stored type in the deal sheet (run-rate copies).
ds_known AS (
  SELECT DEAL_SHEET_ID, TRIM(CLIENT_CLUSTER_REGION) code,
    ARRAY_AGG(TRIM(CLUSTER_TYPE) ORDER BY LAST_UPDATED DESC LIMIT 1)[OFFSET(0)] type
  FROM `cynetdatabase.rr_project_data.cynet_health_deal_sheet`
  WHERE TRIM(IFNULL(CLUSTER_TYPE,'')) != '' AND DEAL_SHEET_ID IS NOT NULL
  GROUP BY 1,2
)
SELECT a.tbl, a.ID, a.DEAL_SHEET_ID, a.PLACEMENT_ID, a.code, a.client_up, a.st, a.as_of,
  CASE
    WHEN REGEXP_CONTAINS(a.code, r'^(Gov Region|EXC-|PGOV|Federal)') THEN 'Government'
    WHEN mp.type IS NOT NULL THEN mp.type
    WHEN k.type IS NOT NULL THEN k.type
  END AS new_type,
  CASE
    WHEN REGEXP_CONTAINS(a.code, r'^(Gov Region|EXC-|PGOV|Federal)') THEN 'gov code'
    WHEN mp.type IS NOT NULL THEN 'new_cluster_model client+code'
    WHEN k.type IS NOT NULL THEN 'deal sheet same DEAL_SHEET_ID'
    ELSE 'UNRESOLVED'
  END AS type_source
FROM aliased a
LEFT JOIN model_pick mp ON mp.tbl = a.tbl AND mp.ID = a.ID
LEFT JOIN ds_known k ON k.DEAL_SHEET_ID = a.DEAL_SHEET_ID AND k.code = a.code;

CREATE TABLE `cynetdatabase.rr_project_data.bkp_20261214_cluster_type_fill_deal_sheet` AS
SELECT d.ID, d.DEAL_SHEET_ID, d.PLACEMENT_ID, d.CLIENT_CLUSTER_REGION, d.CLUSTER_TYPE, CURRENT_TIMESTAMP() BACKED_UP_AT
FROM `cynetdatabase.rr_project_data.cynet_health_deal_sheet` d
WHERE d.ID IN (SELECT ID FROM `cynetdatabase.rr_project_data.tmp_20261214_cluster_type_plan` WHERE tbl='ds' AND new_type IS NOT NULL);

CREATE TABLE `cynetdatabase.rr_project_data.bkp_20261214_cluster_type_fill_runrate` AS
SELECT r.ID, r.DEAL_SHEET_ID, r.PLACEMENT_ID, r.CLIENT_CLUSTER_REGION, r.CLUSTER_TYPE, CURRENT_TIMESTAMP() BACKED_UP_AT
FROM `cynetdatabase.rr_project_data.all_CH_data_runrate` r
WHERE r.ID IN (SELECT ID FROM `cynetdatabase.rr_project_data.tmp_20261214_cluster_type_plan` WHERE tbl='rr' AND new_type IS NOT NULL);

UPDATE `cynetdatabase.rr_project_data.cynet_health_deal_sheet` d
SET CLUSTER_TYPE = p.new_type
FROM `cynetdatabase.rr_project_data.tmp_20261214_cluster_type_plan` p
WHERE p.tbl='ds' AND p.new_type IS NOT NULL AND d.ID = p.ID AND TRIM(IFNULL(d.CLUSTER_TYPE,'')) = '';

UPDATE `cynetdatabase.rr_project_data.all_CH_data_runrate` r
SET CLUSTER_TYPE = p.new_type
FROM `cynetdatabase.rr_project_data.tmp_20261214_cluster_type_plan` p
WHERE p.tbl='rr' AND p.new_type IS NOT NULL AND r.ID = p.ID AND TRIM(IFNULL(r.CLUSTER_TYPE,'')) = '';

-- ================= Part 3: client renames in new_cluster_model =================
-- NYCHH -> NYC Health + Hospitals; NY Presbyterian - C/-NH -> NewYork-Presbyterian Brooklyn Methodist Hospital - C/-NH.
-- Fresh resolver: tmp_20261214_resolved_v2(_t). Fill-if-empty only: deal sheet 1 row, our run-rate rows 7. Backup bkp_20261214_rename_fill.
-- 2026-12-14 Part 3: new_cluster_model now uses the real names (NYC Health + Hospitals,
-- NewYork-Presbyterian Brooklyn Methodist Hospital - C / - NH). Fill-if-empty from a fresh resolver run.
CREATE OR REPLACE TABLE `cynetdatabase.rr_project_data.tmp_20261214_rename_fill_plan` AS
WITH r AS (
  SELECT 'ds' tbl, ID, DEAL_SHEET_ID, RECRUITER_CLUSTER_REGION rec, CLIENT_CLUSTER_REGION cli, CLUSTER_TYPE ty, PLACEMENT_TARGET pt, RECRUITER_TARGET rt, PARENT_CLIENT_NAME c
  FROM `cynetdatabase.rr_project_data.cynet_health_deal_sheet`
  UNION ALL
  SELECT 'rr', ID, DEAL_SHEET_ID, RECRUITER_CLUSTER_REGION, CLIENT_CLUSTER_REGION, CLUSTER_TYPE, PLACEMENT_TARGET, RECRUITER_TARGET, PARENT_CLIENT_NAME
  FROM `cynetdatabase.rr_project_data.all_CH_data_runrate` WHERE PLACEMENT_ID IS NOT NULL
)
SELECT r.*, t.recruiter_code, t.client_code, t.client_cluster_type, t.placement_target, t.recruiter_target
FROM r JOIN `cynetdatabase.rr_project_data.tmp_20261214_resolved_v2_t` t USING (DEAL_SHEET_ID)
WHERE UPPER(TRIM(r.c)) IN ('NYC HEALTH + HOSPITALS', 'NEWYORK-PRESBYTERIAN BROOKLYN METHODIST HOSPITAL - C',
                           'NEWYORK-PRESBYTERIAN BROOKLYN METHODIST HOSPITAL - NH')
  AND ((TRIM(IFNULL(r.rec,'')) = '' AND t.recruiter_code IS NOT NULL)
    OR (TRIM(IFNULL(r.cli,'')) = '' AND t.client_code IS NOT NULL)
    OR (TRIM(IFNULL(r.ty,'')) = '' AND t.client_cluster_type IS NOT NULL)
    OR (TRIM(IFNULL(r.pt,'')) = '' AND t.placement_target IS NOT NULL)
    OR (TRIM(IFNULL(r.rt,'')) = '' AND t.recruiter_target IS NOT NULL));

CREATE TABLE `cynetdatabase.rr_project_data.bkp_20261214_rename_fill` AS
SELECT tbl, ID, DEAL_SHEET_ID, rec, cli, ty, pt, rt, CURRENT_TIMESTAMP() BACKED_UP_AT
FROM `cynetdatabase.rr_project_data.tmp_20261214_rename_fill_plan`;

UPDATE `cynetdatabase.rr_project_data.cynet_health_deal_sheet` d
SET RECRUITER_CLUSTER_REGION = IF(TRIM(IFNULL(d.RECRUITER_CLUSTER_REGION,''))='', IFNULL(p.recruiter_code, d.RECRUITER_CLUSTER_REGION), d.RECRUITER_CLUSTER_REGION),
    CLIENT_CLUSTER_REGION    = IF(TRIM(IFNULL(d.CLIENT_CLUSTER_REGION,''))='', IFNULL(p.client_code, d.CLIENT_CLUSTER_REGION), d.CLIENT_CLUSTER_REGION),
    CLUSTER_TYPE             = IF(TRIM(IFNULL(d.CLUSTER_TYPE,''))='', IFNULL(p.client_cluster_type, d.CLUSTER_TYPE), d.CLUSTER_TYPE),
    PLACEMENT_TARGET         = IF(TRIM(IFNULL(d.PLACEMENT_TARGET,''))='', IFNULL(p.placement_target, d.PLACEMENT_TARGET), d.PLACEMENT_TARGET),
    RECRUITER_TARGET         = IF(TRIM(IFNULL(d.RECRUITER_TARGET,''))='', IFNULL(p.recruiter_target, d.RECRUITER_TARGET), d.RECRUITER_TARGET)
FROM `cynetdatabase.rr_project_data.tmp_20261214_rename_fill_plan` p
WHERE p.tbl = 'ds' AND d.ID = p.ID;

UPDATE `cynetdatabase.rr_project_data.all_CH_data_runrate` d
SET RECRUITER_CLUSTER_REGION = IF(TRIM(IFNULL(d.RECRUITER_CLUSTER_REGION,''))='', IFNULL(p.recruiter_code, d.RECRUITER_CLUSTER_REGION), d.RECRUITER_CLUSTER_REGION),
    CLIENT_CLUSTER_REGION    = IF(TRIM(IFNULL(d.CLIENT_CLUSTER_REGION,''))='', IFNULL(p.client_code, d.CLIENT_CLUSTER_REGION), d.CLIENT_CLUSTER_REGION),
    CLUSTER_TYPE             = IF(TRIM(IFNULL(d.CLUSTER_TYPE,''))='', IFNULL(p.client_cluster_type, d.CLUSTER_TYPE), d.CLUSTER_TYPE),
    PLACEMENT_TARGET         = IF(TRIM(IFNULL(d.PLACEMENT_TARGET,''))='', IFNULL(p.placement_target, d.PLACEMENT_TARGET), d.PLACEMENT_TARGET),
    RECRUITER_TARGET         = IF(TRIM(IFNULL(d.RECRUITER_TARGET,''))='', IFNULL(p.recruiter_target, d.RECRUITER_TARGET), d.RECRUITER_TARGET)
FROM `cynetdatabase.rr_project_data.tmp_20261214_rename_fill_plan` p
WHERE p.tbl = 'rr' AND d.ID = p.ID;

-- ================= Part 4: pre-2025 submission -> no cluster =================
-- Result: deal sheet 508 rows, all_CH_data_runrate 293 rows (ours 37 + data-team). Code: clusterRegionResolver.js Step 0.
-- 2026-12-14 Part 4: SUBMISSION_DATE before 2025-01-01 -> no cluster (user rule). Blank RECRUITER_CLUSTER_REGION
-- (cluster codes only: data-team rows that hold a recruiter EMAIL there are left alone), CLIENT_CLUSTER_REGION,
-- CLUSTER_TYPE; PLACEMENT_TARGET / RECRUITER_TARGET -> 'NA'. Deal sheet + all_CH_data_runrate (ours + data-team).
CREATE TABLE `cynetdatabase.rr_project_data.bkp_20261214_pre2025_cluster_deal_sheet` AS
SELECT ID, DEAL_SHEET_ID, PLACEMENT_ID, SUBMISSION_DATE, RECRUITER_CLUSTER_REGION, CLIENT_CLUSTER_REGION, CLUSTER_TYPE,
       PLACEMENT_TARGET, RECRUITER_TARGET, CURRENT_TIMESTAMP() BACKED_UP_AT
FROM `cynetdatabase.rr_project_data.cynet_health_deal_sheet`
WHERE DATE(SUBMISSION_DATE) < DATE '2025-01-01'
  AND ((TRIM(IFNULL(RECRUITER_CLUSTER_REGION,'')) != '' AND STRPOS(RECRUITER_CLUSTER_REGION,'@') = 0)
    OR TRIM(IFNULL(CLIENT_CLUSTER_REGION,'')) != '' OR TRIM(IFNULL(CLUSTER_TYPE,'')) != ''
    OR TRIM(IFNULL(PLACEMENT_TARGET,'NA')) NOT IN ('NA','') OR TRIM(IFNULL(RECRUITER_TARGET,'NA')) NOT IN ('NA',''));

CREATE TABLE `cynetdatabase.rr_project_data.bkp_20261214_pre2025_cluster_runrate` AS
SELECT ID, DEAL_SHEET_ID, PLACEMENT_ID, SUBMISSION_DATE, RECRUITER_CLUSTER_REGION, CLIENT_CLUSTER_REGION, CLUSTER_TYPE,
       PLACEMENT_TARGET, RECRUITER_TARGET, CURRENT_TIMESTAMP() BACKED_UP_AT
FROM `cynetdatabase.rr_project_data.all_CH_data_runrate`
WHERE DATE(SUBMISSION_DATE) < DATE '2025-01-01'
  AND ((TRIM(IFNULL(RECRUITER_CLUSTER_REGION,'')) != '' AND STRPOS(RECRUITER_CLUSTER_REGION,'@') = 0)
    OR TRIM(IFNULL(CLIENT_CLUSTER_REGION,'')) != '' OR TRIM(IFNULL(CLUSTER_TYPE,'')) != ''
    OR TRIM(IFNULL(PLACEMENT_TARGET,'NA')) NOT IN ('NA','') OR TRIM(IFNULL(RECRUITER_TARGET,'NA')) NOT IN ('NA',''));

UPDATE `cynetdatabase.rr_project_data.cynet_health_deal_sheet`
SET RECRUITER_CLUSTER_REGION = IF(STRPOS(IFNULL(RECRUITER_CLUSTER_REGION,''),'@') > 0, RECRUITER_CLUSTER_REGION, NULL),
    CLIENT_CLUSTER_REGION = NULL,
    CLUSTER_TYPE = NULL,
    PLACEMENT_TARGET = IF(PLACEMENT_TARGET IS NULL, NULL, 'NA'),
    RECRUITER_TARGET = IF(RECRUITER_TARGET IS NULL, NULL, 'NA')
WHERE ID IN (SELECT ID FROM `cynetdatabase.rr_project_data.bkp_20261214_pre2025_cluster_deal_sheet`);

UPDATE `cynetdatabase.rr_project_data.all_CH_data_runrate`
SET RECRUITER_CLUSTER_REGION = IF(STRPOS(IFNULL(RECRUITER_CLUSTER_REGION,''),'@') > 0, RECRUITER_CLUSTER_REGION, NULL),
    CLIENT_CLUSTER_REGION = NULL,
    CLUSTER_TYPE = NULL,
    PLACEMENT_TARGET = IF(PLACEMENT_TARGET IS NULL, NULL, 'NA'),
    RECRUITER_TARGET = IF(RECRUITER_TARGET IS NULL, NULL, 'NA')
WHERE ID IN (SELECT ID FROM `cynetdatabase.rr_project_data.bkp_20261214_pre2025_cluster_runrate`);

-- ================= Part 5 (2026-12-15): pre-2025 start/submission -> September 2025 cluster =================
-- Replaces Part 4's blanks (user rule 2026-12-15). Result: deal sheet 505 rows, all_CH_data_runrate 292 rows
-- (36 ours + 256 data-team); CHC8644 rows with original start 2026-07-05 (3 ds + 1 rr) held. Targets 'NA'.
-- Resolver SQL (tmp_20261215_pre2025_resolved) = buildClusterRegionResolvedSql('tmp_20261215_pre2025_src').
-- 2026-12-15: deal-sheet-shaped source for the rows blanked on 2026-12-14 (pre-2025 submission).
-- Key = 'ds:'/'rr:' + row ID. START_DATE = own start, INITIAL_START_DATE = original start (internal format).
CREATE OR REPLACE TABLE `cynetdatabase.rr_project_data.tmp_20261215_pre2025_src` AS
WITH cols AS (
  SELECT 'ds' AS t, d.ID, d.PLACEMENT_ID, d.RECRUITER_CLUSTER_REGION, d.CLIENT_CLUSTER_REGION, d.CLUSTER_TYPE,
    d.ASSIGNMENT_RECRUITER_EMAIL, d.PARENT_CLIENT_NAME, d.NEXUS_PARENT_CLIENT_ID, d.MSP_NAME, d.CLIENT_STATE, d.OFFERING,
    d.DEAL_TYPE, d.SUBMISSION_DATE, d.START_DATE, d.EXTENSION_START_DATE, d.INITIAL_START_DATE, d.EXTENSION_DATE, d.LAST_UPDATED, d.EDIT_DATE
  FROM `cynetdatabase.rr_project_data.cynet_health_deal_sheet` d
  WHERE d.ID IN (SELECT ID FROM `cynetdatabase.rr_project_data.bkp_20261214_pre2025_cluster_deal_sheet`)
  UNION ALL
  SELECT 'rr', d.ID, d.PLACEMENT_ID, d.RECRUITER_CLUSTER_REGION, d.CLIENT_CLUSTER_REGION, d.CLUSTER_TYPE,
    d.ASSIGNMENT_RECRUITER_EMAIL, d.PARENT_CLIENT_NAME, d.NEXUS_PARENT_CLIENT_ID, d.MSP_NAME, d.CLIENT_STATE, d.OFFERING,
    d.DEAL_TYPE, d.SUBMISSION_DATE, d.START_DATE, d.EXTENSION_START_DATE, d.INITIAL_START_DATE, d.EXTENSION_DATE, d.LAST_UPDATED, d.EDIT_DATE
  FROM `cynetdatabase.rr_project_data.all_CH_data_runrate` d
  WHERE d.ID IN (SELECT ID FROM `cynetdatabase.rr_project_data.bkp_20261214_pre2025_cluster_runrate`)
)
SELECT
  CONCAT(t, ':', ID) AS DEAL_SHEET_ID, t AS SRC, ID AS ROW_ID, PLACEMENT_ID,
  RECRUITER_CLUSTER_REGION, CLIENT_CLUSTER_REGION, CLUSTER_TYPE,
  ASSIGNMENT_RECRUITER_EMAIL, PARENT_CLIENT_NAME, NEXUS_PARENT_CLIENT_ID, MSP_NAME, CLIENT_STATE, OFFERING,
  -- data-team rows: an EXTENSION_START_DATE marks an extension (as in the 2026-12-02 fill)
  IF(PLACEMENT_ID IS NULL AND EXTENSION_START_DATE IS NOT NULL, 'EXTENSION', DEAL_TYPE) AS DEAL_TYPE,
  SUBMISSION_DATE,
  COALESCE(EXTENSION_START_DATE, START_DATE) AS START_DATE,
  IF(PLACEMENT_ID IS NULL, START_DATE, INITIAL_START_DATE) AS INITIAL_START_DATE,
  EXTENSION_DATE, LAST_UPDATED, EDIT_DATE
FROM cols;

-- 2026-12-15 plan: Sept-2025 cluster for the rows blanked 2026-12-14 (pre-2025 submission).
-- Resolver (Step 0: start or submission < 2025-01-01 -> 2025-09-30) + renamed-client alias on the 2025-09-01 snapshot.
-- CHC8644 rows with original start 2026-07-05 (submission 2022) are held for the user.
CREATE OR REPLACE TABLE `cynetdatabase.rr_project_data.tmp_20261215_pre2025_plan` AS
WITH alias AS (
  SELECT * FROM UNNEST([
    STRUCT('NYCHH' AS old_up, 'NYC Health + Hospitals' AS new_name),
    STRUCT('NY PRESBYTERIAN - C', 'NewYork-Presbyterian Brooklyn Methodist Hospital - C'),
    STRUCT('NY PRESBYTERIAN - NH', 'NewYork-Presbyterian Brooklyn Methodist Hospital - NH')])
),
sep AS (
  SELECT Client_Name, State, TRIM(Cluster_Code) code, TRIM(Cluster_Type) ctype
  FROM `cynetdatabase.Cluster_Data.new_cluster_model` WHERE Date = '2025-09-01'
),
alias_fill AS (
  SELECT s.DEAL_SHEET_ID, ANY_VALUE(sp.code) code, ANY_VALUE(sp.ctype) ctype, COUNT(DISTINCT sp.code) n_codes
  FROM `cynetdatabase.rr_project_data.tmp_20261215_pre2025_src` s
  JOIN alias a ON a.old_up = UPPER(TRIM(s.PARENT_CLIENT_NAME))
  JOIN sep sp ON sp.Client_Name = a.new_name
    AND UPPER(TRIM(s.CLIENT_STATE)) IN UNNEST(SPLIT(UPPER(REPLACE(sp.State, ' ', '')), '/'))
  GROUP BY 1
),
ids AS (
  SELECT ID, CONTRACT_ID FROM `cynetdatabase.rr_project_data.cynet_health_deal_sheet`
  UNION DISTINCT
  SELECT ID, CONTRACT_ID FROM `cynetdatabase.rr_project_data.all_CH_data_runrate`
)
SELECT
  s.SRC, s.ROW_ID AS ID, s.PLACEMENT_ID, i.CONTRACT_ID, s.PARENT_CLIENT_NAME, s.CLIENT_STATE,
  DATE(s.SUBMISSION_DATE) AS SUB, s.INITIAL_START_DATE, s.START_DATE AS OWN_START,
  r.recruiter_code AS NEW_RECRUITER_CLUSTER_REGION,
  IF(r.client_code IS NULL AND af.n_codes = 1, af.code, r.client_code) AS NEW_CLIENT_CLUSTER_REGION,
  IF(r.client_code IS NULL AND af.n_codes = 1, af.ctype, r.client_cluster_type) AS NEW_CLUSTER_TYPE,
  'NA' AS NEW_PLACEMENT_TARGET, 'NA' AS NEW_RECRUITER_TARGET,
  r.recruiter_code_source, IF(r.client_code IS NULL AND af.n_codes = 1, 'new_cluster_model 2025-09-01 (renamed client)', r.client_code_source) AS client_code_source,
  r.programme, r.why_blank,
  IFNULL(i.CONTRACT_ID = 'CHC8644' AND s.INITIAL_START_DATE >= '2025-01-01', FALSE) AS HELD
FROM `cynetdatabase.rr_project_data.tmp_20261215_pre2025_src` s
JOIN `cynetdatabase.rr_project_data.tmp_20261215_pre2025_resolved` r USING (DEAL_SHEET_ID)
LEFT JOIN alias_fill af USING (DEAL_SHEET_ID)
LEFT JOIN (SELECT ID, ANY_VALUE(CONTRACT_ID) CONTRACT_ID FROM ids GROUP BY ID) i ON i.ID = s.ROW_ID;

-- 2026-12-15 backup of the current (blank) state of the rows about to be filled.
CREATE TABLE `cynetdatabase.rr_project_data.bkp_20261215_pre2025_sept_deal_sheet` AS
SELECT ID, DEAL_SHEET_ID, PLACEMENT_ID, SUBMISSION_DATE, START_DATE, RECRUITER_CLUSTER_REGION, CLIENT_CLUSTER_REGION, CLUSTER_TYPE,
       PLACEMENT_TARGET, RECRUITER_TARGET, CURRENT_TIMESTAMP() BACKED_UP_AT
FROM `cynetdatabase.rr_project_data.cynet_health_deal_sheet`
WHERE ID IN (SELECT ID FROM `cynetdatabase.rr_project_data.bkp_20261214_pre2025_cluster_deal_sheet`);
CREATE TABLE `cynetdatabase.rr_project_data.bkp_20261215_pre2025_sept_runrate` AS
SELECT ID, DEAL_SHEET_ID, PLACEMENT_ID, SUBMISSION_DATE, START_DATE, RECRUITER_CLUSTER_REGION, CLIENT_CLUSTER_REGION, CLUSTER_TYPE,
       PLACEMENT_TARGET, RECRUITER_TARGET, CURRENT_TIMESTAMP() BACKED_UP_AT
FROM `cynetdatabase.rr_project_data.all_CH_data_runrate`
WHERE ID IN (SELECT ID FROM `cynetdatabase.rr_project_data.bkp_20261214_pre2025_cluster_runrate`);

-- 2026-12-15 apply: fill-if-empty from tmp_20261215_pre2025_plan (HELD rows skipped). Targets -> 'NA'.
UPDATE `cynetdatabase.rr_project_data.cynet_health_deal_sheet` t
SET RECRUITER_CLUSTER_REGION = IF(TRIM(IFNULL(t.RECRUITER_CLUSTER_REGION, '')) = '', p.NEW_RECRUITER_CLUSTER_REGION, t.RECRUITER_CLUSTER_REGION),
    CLIENT_CLUSTER_REGION    = IF(TRIM(IFNULL(t.CLIENT_CLUSTER_REGION, '')) = '', p.NEW_CLIENT_CLUSTER_REGION, t.CLIENT_CLUSTER_REGION),
    CLUSTER_TYPE             = IF(TRIM(IFNULL(t.CLUSTER_TYPE, '')) = '', p.NEW_CLUSTER_TYPE, t.CLUSTER_TYPE),
    PLACEMENT_TARGET = p.NEW_PLACEMENT_TARGET,
    RECRUITER_TARGET = p.NEW_RECRUITER_TARGET
FROM `cynetdatabase.rr_project_data.tmp_20261215_pre2025_plan` p
WHERE p.SRC = 'ds' AND NOT p.HELD AND t.ID = p.ID;

UPDATE `cynetdatabase.rr_project_data.all_CH_data_runrate` t
SET RECRUITER_CLUSTER_REGION = IF(TRIM(IFNULL(t.RECRUITER_CLUSTER_REGION, '')) = '', p.NEW_RECRUITER_CLUSTER_REGION, t.RECRUITER_CLUSTER_REGION),
    CLIENT_CLUSTER_REGION    = IF(TRIM(IFNULL(t.CLIENT_CLUSTER_REGION, '')) = '', p.NEW_CLIENT_CLUSTER_REGION, t.CLIENT_CLUSTER_REGION),
    CLUSTER_TYPE             = IF(TRIM(IFNULL(t.CLUSTER_TYPE, '')) = '', p.NEW_CLUSTER_TYPE, t.CLUSTER_TYPE),
    PLACEMENT_TARGET = p.NEW_PLACEMENT_TARGET,
    RECRUITER_TARGET = p.NEW_RECRUITER_TARGET
FROM `cynetdatabase.rr_project_data.tmp_20261215_pre2025_plan` p
WHERE p.SRC = 'rr' AND NOT p.HELD AND t.ID = p.ID;


-- =====================================================================================
-- Part 7 (2026-12-17): user rules
--   * pre-2025 (start or submission < 2025-01-01): recruiter = log as of 2025-10-31 (was 2025-09-30); client stays Sept 2025.
--   * Allied OFFERING whose client matched nothing (cluster era): client = new_cluster_model APC region row for the state,
--     type Allied Cluster. Non-Allied no-match stays blank. Client "Therapy" never matches.
-- Result: ds 234 Allied rows filled; rr 298 Allied + 2 recruiter (LOC-7 -> LOC-2). Backups bkp_20261217_cluster_rules_*.
-- Resolver SQL: buildClusterRegionResolvedSql("tmp_20261217_src") from functions/src/clusterRegionResolver.js.
-- =====================================================================================
-- 2026-12-17: rows the new rules can change.
--  A: pre-2025 rows filled with the Sept-2025 recruiter on 2026-12-15 (pre2025 plan, not held) + the email rows -> October 2025.
--  B: Allied rows with a blank CLIENT_CLUSTER_REGION -> APC region row for the state (resolver keeps it to the cluster era).
CREATE OR REPLACE TABLE `cynetdatabase.rr_project_data.tmp_20261217_src` AS
WITH a_ids AS (
  SELECT SRC, ID FROM `cynetdatabase.rr_project_data.tmp_20261215_pre2025_plan` WHERE NOT HELD
  UNION DISTINCT
  SELECT 'rr', ROW_ID FROM `cynetdatabase.rr_project_data.tmp_20261215_rcr_email_src`
),
cols AS (
  SELECT 'ds' AS t, d.ID, d.PLACEMENT_ID, d.CONTRACT_ID, d.RECRUITER_CLUSTER_REGION, d.CLIENT_CLUSTER_REGION, d.CLUSTER_TYPE,
    d.ASSIGNMENT_RECRUITER_EMAIL, d.PARENT_CLIENT_NAME, d.NEXUS_PARENT_CLIENT_ID, d.MSP_NAME, d.CLIENT_STATE, d.OFFERING,
    d.DEAL_TYPE, d.SUBMISSION_DATE, d.START_DATE, d.EXTENSION_START_DATE, d.INITIAL_START_DATE, d.EXTENSION_DATE, d.LAST_UPDATED, d.EDIT_DATE
  FROM `cynetdatabase.rr_project_data.cynet_health_deal_sheet` d
  UNION ALL
  SELECT 'rr', d.ID, d.PLACEMENT_ID, d.CONTRACT_ID, d.RECRUITER_CLUSTER_REGION, d.CLIENT_CLUSTER_REGION, d.CLUSTER_TYPE,
    d.ASSIGNMENT_RECRUITER_EMAIL, d.PARENT_CLIENT_NAME, d.NEXUS_PARENT_CLIENT_ID, d.MSP_NAME, d.CLIENT_STATE, d.OFFERING,
    d.DEAL_TYPE, d.SUBMISSION_DATE, d.START_DATE, d.EXTENSION_START_DATE, d.INITIAL_START_DATE, d.EXTENSION_DATE, d.LAST_UPDATED, d.EDIT_DATE
  FROM `cynetdatabase.rr_project_data.all_CH_data_runrate` d
)
SELECT
  CONCAT(c.t, ':', c.ID) AS DEAL_SHEET_ID, c.t AS SRC, c.ID AS ROW_ID, c.PLACEMENT_ID, c.CONTRACT_ID,
  a.ID IS NOT NULL AS IN_A,
  STRPOS(UPPER(IFNULL(c.OFFERING, '')), 'ALLIED') > 0 AND TRIM(IFNULL(c.CLIENT_CLUSTER_REGION, '')) = '' AS IN_B,
  c.RECRUITER_CLUSTER_REGION, c.CLIENT_CLUSTER_REGION, c.CLUSTER_TYPE,
  c.ASSIGNMENT_RECRUITER_EMAIL, c.PARENT_CLIENT_NAME, c.NEXUS_PARENT_CLIENT_ID, c.MSP_NAME, c.CLIENT_STATE, c.OFFERING,
  IF(c.PLACEMENT_ID IS NULL AND c.EXTENSION_START_DATE IS NOT NULL, 'EXTENSION', c.DEAL_TYPE) AS DEAL_TYPE,
  c.SUBMISSION_DATE,
  COALESCE(c.EXTENSION_START_DATE, c.START_DATE) AS START_DATE,
  IF(c.PLACEMENT_ID IS NULL, c.START_DATE, c.INITIAL_START_DATE) AS INITIAL_START_DATE,
  c.EXTENSION_DATE, c.LAST_UPDATED, c.EDIT_DATE
FROM cols c
LEFT JOIN a_ids a ON a.SRC = c.t AND a.ID = c.ID
WHERE a.ID IS NOT NULL
   OR (STRPOS(UPPER(IFNULL(c.OFFERING, '')), 'ALLIED') > 0 AND TRIM(IFNULL(c.CLIENT_CLUSTER_REGION, '')) = '');
SELECT SRC, COUNTIF(IN_A) a, COUNTIF(IN_B) b, COUNTIF(IN_A AND IN_B) both_, COUNT(*) n FROM `cynetdatabase.rr_project_data.tmp_20261217_src` GROUP BY 1;

-- (resolve) CREATE OR REPLACE TABLE tmp_20261217_resolved AS <buildClusterRegionResolvedSql("tmp_20261217_src")>;

CREATE OR REPLACE TABLE `cynetdatabase.rr_project_data.tmp_20261217_plan` AS
WITH sept AS (
  SELECT CONCAT(SRC, ':', ID) k, NEW_RECRUITER_CLUSTER_REGION v FROM `cynetdatabase.rr_project_data.tmp_20261215_pre2025_plan` WHERE NOT HELD
  UNION ALL
  SELECT DEAL_SHEET_ID, recruiter_code FROM `cynetdatabase.rr_project_data.tmp_20261215_rcr_email_resolved`
)
SELECT
  s.SRC, s.ROW_ID AS ID, s.PLACEMENT_ID, s.CONTRACT_ID, s.PARENT_CLIENT_NAME, s.CLIENT_STATE, s.OFFERING,
  DATE(s.SUBMISSION_DATE) SUB, s.INITIAL_START_DATE, s.IN_A, s.IN_B,
  s.RECRUITER_CLUSTER_REGION AS CUR_RCR, sp.v AS SEPT_RCR, r.recruiter_code AS OCT_RCR, r.recruiter_code_source,
  s.CLIENT_CLUSTER_REGION AS CUR_CCR, s.CLUSTER_TYPE AS CUR_CT,
  r.client_code, r.client_cluster_type, r.client_code_source, r.programme,
  -- A: recruiter moves Sept -> Oct where the row still holds what 2026-12-15 wrote
  s.IN_A AND r.recruiter_code IS NOT NULL
    AND TRIM(IFNULL(s.RECRUITER_CLUSTER_REGION, '')) = TRIM(IFNULL(sp.v, ''))
    AND TRIM(IFNULL(s.RECRUITER_CLUSTER_REGION, '')) != r.recruiter_code AS DO_RCR,
  -- B: Allied state fallback on a blank client
  s.IN_B AND r.client_code_source = 'Allied state fallback (APC region row for the state)'
    AND NOT IFNULL(s.CONTRACT_ID = 'CHC8644' AND s.INITIAL_START_DATE >= '2025-01-01', FALSE) AS DO_CCR
FROM `cynetdatabase.rr_project_data.tmp_20261217_src` s
JOIN `cynetdatabase.rr_project_data.tmp_20261217_resolved` r USING (DEAL_SHEET_ID)
LEFT JOIN sept sp ON sp.k = s.DEAL_SHEET_ID;
SELECT SRC, COUNTIF(DO_RCR) do_rcr, COUNTIF(IN_A AND NOT DO_RCR AND OCT_RCR IS NOT NULL AND TRIM(IFNULL(CUR_RCR,''))!=OCT_RCR) a_skipped_changed_since,
  COUNTIF(DO_CCR) do_ccr, COUNTIF(IN_B AND NOT DO_CCR) b_no_fallback FROM `cynetdatabase.rr_project_data.tmp_20261217_plan` GROUP BY 1;

-- 2026-12-17: backup, then apply tmp_20261217_plan (recruiter Sept->Oct 2025 for pre-2025 rows; Allied state fallback APC).
CREATE TABLE `cynetdatabase.rr_project_data.bkp_20261217_cluster_rules_deal_sheet` AS
SELECT * FROM `cynetdatabase.rr_project_data.cynet_health_deal_sheet`
WHERE ID IN (SELECT ID FROM `cynetdatabase.rr_project_data.tmp_20261217_plan` WHERE SRC = 'ds' AND (DO_RCR OR DO_CCR));
CREATE TABLE `cynetdatabase.rr_project_data.bkp_20261217_cluster_rules_runrate` AS
SELECT * FROM `cynetdatabase.rr_project_data.all_CH_data_runrate`
WHERE ID IN (SELECT ID FROM `cynetdatabase.rr_project_data.tmp_20261217_plan` WHERE SRC = 'rr' AND (DO_RCR OR DO_CCR));

UPDATE `cynetdatabase.rr_project_data.cynet_health_deal_sheet` t
SET RECRUITER_CLUSTER_REGION = IF(p.DO_RCR, p.OCT_RCR, t.RECRUITER_CLUSTER_REGION),
    CLIENT_CLUSTER_REGION    = IF(p.DO_CCR, p.client_code, t.CLIENT_CLUSTER_REGION),
    CLUSTER_TYPE             = IF(p.DO_CCR AND TRIM(IFNULL(t.CLUSTER_TYPE, '')) = '', p.client_cluster_type, t.CLUSTER_TYPE)
FROM `cynetdatabase.rr_project_data.tmp_20261217_plan` p
WHERE p.SRC = 'ds' AND (p.DO_RCR OR p.DO_CCR) AND t.ID = p.ID;

UPDATE `cynetdatabase.rr_project_data.all_CH_data_runrate` t
SET RECRUITER_CLUSTER_REGION = IF(p.DO_RCR, p.OCT_RCR, t.RECRUITER_CLUSTER_REGION),
    CLIENT_CLUSTER_REGION    = IF(p.DO_CCR, p.client_code, t.CLIENT_CLUSTER_REGION),
    CLUSTER_TYPE             = IF(p.DO_CCR AND TRIM(IFNULL(t.CLUSTER_TYPE, '')) = '', p.client_cluster_type, t.CLUSTER_TYPE)
FROM `cynetdatabase.rr_project_data.tmp_20261217_plan` p
WHERE p.SRC = 'rr' AND (p.DO_RCR OR p.DO_CCR) AND t.ID = p.ID;

SELECT 'ds' t, (SELECT COUNT(*) FROM `cynetdatabase.rr_project_data.bkp_20261217_cluster_rules_deal_sheet`) backed_up,
  COUNTIF(p.DO_CCR AND (d.CLIENT_CLUSTER_REGION != p.client_code OR d.CLUSTER_TYPE != p.client_cluster_type)) ccr_mismatch,
  COUNTIF(p.DO_RCR AND d.RECRUITER_CLUSTER_REGION != p.OCT_RCR) rcr_mismatch, COUNT(*) planned
FROM `cynetdatabase.rr_project_data.tmp_20261217_plan` p JOIN `cynetdatabase.rr_project_data.cynet_health_deal_sheet` d ON d.ID = p.ID
WHERE p.SRC = 'ds' AND (p.DO_RCR OR p.DO_CCR)
UNION ALL
SELECT 'rr', (SELECT COUNT(*) FROM `cynetdatabase.rr_project_data.bkp_20261217_cluster_rules_runrate`),
  COUNTIF(p.DO_CCR AND (d.CLIENT_CLUSTER_REGION != p.client_code OR d.CLUSTER_TYPE != p.client_cluster_type)),
  COUNTIF(p.DO_RCR AND d.RECRUITER_CLUSTER_REGION != p.OCT_RCR), COUNT(*)
FROM `cynetdatabase.rr_project_data.tmp_20261217_plan` p JOIN `cynetdatabase.rr_project_data.all_CH_data_runrate` d ON d.ID = p.ID
WHERE p.SRC = 'rr' AND (p.DO_RCR OR p.DO_CCR);
