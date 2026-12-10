-- 2026-12-10: Systems tables follow the Health deal sheet column names; four columns dropped.
--   CEIPAL_APPLICANT_ID    -> CANDIDATE_ID
--   JOB_CODE               -> INTERNAL_JOB_ID   (STRING: CEIPAL codes look like "JPC - 282095")
--   CLIENT_JOB_ID          -> CLIENT_ID         (STRING: e.g. "CYKY00244"); renamed again to VMS_JOB_ID below
--   CATEG_OF_POS           -> PROFESSION
--   CLIENT                 -> PARENT_CLIENT_NAME
--   END_CLIENT_OR_FACILITY -> FACILITY_NAME
--   POSITION               -> SPECIALTY
--   CANDIDATE_NO           -> CELL_PHONE
--   dropped: CEIPAL_RECRUITER_EMP_NO, DATA_SOURCE, CURRENCY, CEIPAL_MODIFIED_ON
-- Backups taken first: bkp_20261210_colrename_<table>.

CREATE TABLE `cynetdatabase.rr_project_data.bkp_20261210_colrename_cynet_systems_deal_sheet` AS
SELECT * FROM `cynetdatabase.rr_project_data.cynet_systems_deal_sheet`;
CREATE TABLE `cynetdatabase.rr_project_data.bkp_20261210_colrename_all_CS_data_runrate` AS
SELECT * FROM `cynetdatabase.rr_project_data.all_CS_data_runrate`;

ALTER TABLE `cynetdatabase.rr_project_data.cynet_systems_deal_sheet`
  RENAME COLUMN CEIPAL_APPLICANT_ID TO CANDIDATE_ID,
  RENAME COLUMN JOB_CODE TO INTERNAL_JOB_ID,
  RENAME COLUMN CLIENT_JOB_ID TO CLIENT_ID,
  RENAME COLUMN CATEG_OF_POS TO PROFESSION,
  RENAME COLUMN CLIENT TO PARENT_CLIENT_NAME,
  RENAME COLUMN END_CLIENT_OR_FACILITY TO FACILITY_NAME,
  RENAME COLUMN POSITION TO SPECIALTY,
  RENAME COLUMN CANDIDATE_NO TO CELL_PHONE;
ALTER TABLE `cynetdatabase.rr_project_data.cynet_systems_deal_sheet`
  DROP COLUMN CEIPAL_RECRUITER_EMP_NO,
  DROP COLUMN DATA_SOURCE,
  DROP COLUMN CURRENCY,
  DROP COLUMN CEIPAL_MODIFIED_ON;

ALTER TABLE `cynetdatabase.rr_project_data.all_CS_data_runrate`
  RENAME COLUMN CEIPAL_APPLICANT_ID TO CANDIDATE_ID,
  RENAME COLUMN JOB_CODE TO INTERNAL_JOB_ID,
  RENAME COLUMN CLIENT_JOB_ID TO CLIENT_ID,
  RENAME COLUMN CATEG_OF_POS TO PROFESSION,
  RENAME COLUMN CLIENT TO PARENT_CLIENT_NAME,
  RENAME COLUMN END_CLIENT_OR_FACILITY TO FACILITY_NAME,
  RENAME COLUMN POSITION TO SPECIALTY,
  RENAME COLUMN CANDIDATE_NO TO CELL_PHONE;
ALTER TABLE `cynetdatabase.rr_project_data.all_CS_data_runrate`
  DROP COLUMN CEIPAL_RECRUITER_EMP_NO,
  DROP COLUMN DATA_SOURCE,
  DROP COLUMN CURRENCY,
  DROP COLUMN CEIPAL_MODIFIED_ON;

-- Check: both tables should list the new names and none of the old ones.
SELECT table_name, column_name
FROM `cynetdatabase.rr_project_data.INFORMATION_SCHEMA.COLUMNS`
WHERE table_name IN ('cynet_systems_deal_sheet', 'all_CS_data_runrate')
  AND column_name IN ('CANDIDATE_ID','INTERNAL_JOB_ID','CLIENT_ID','PROFESSION','PARENT_CLIENT_NAME','FACILITY_NAME',
                      'SPECIALTY','CELL_PHONE','CEIPAL_APPLICANT_ID','JOB_CODE','CLIENT_JOB_ID','CATEG_OF_POS','CLIENT',
                      'END_CLIENT_OR_FACILITY','POSITION','CANDIDATE_NO','CEIPAL_RECRUITER_EMP_NO','DATA_SOURCE',
                      'CURRENCY','CEIPAL_MODIFIED_ON')
ORDER BY 1, 2;

-- 2026-12-10 (later, user): EMAIL_ID -> CANDIDATE_EMAIL (Health name). Backups: bkp_20261210_email_<table>.
CREATE TABLE `cynetdatabase.rr_project_data.bkp_20261210_email_cynet_systems_deal_sheet` AS
SELECT * FROM `cynetdatabase.rr_project_data.cynet_systems_deal_sheet`;
CREATE TABLE `cynetdatabase.rr_project_data.bkp_20261210_email_all_CS_data_runrate` AS
SELECT * FROM `cynetdatabase.rr_project_data.all_CS_data_runrate`;
ALTER TABLE `cynetdatabase.rr_project_data.cynet_systems_deal_sheet` RENAME COLUMN EMAIL_ID TO CANDIDATE_EMAIL;
ALTER TABLE `cynetdatabase.rr_project_data.all_CS_data_runrate` RENAME COLUMN EMAIL_ID TO CANDIDATE_EMAIL;

-- 2026-12-10 (later, user): client job id is Health's VMS_JOB_ID, not CLIENT_ID (CS_TABLE_RUNRATE has its own
-- numeric CLIENT_ID). Renaming only; the column was backed up by the bkp_20261210_email_* copies just above.
ALTER TABLE `cynetdatabase.rr_project_data.cynet_systems_deal_sheet` RENAME COLUMN CLIENT_ID TO VMS_JOB_ID;
ALTER TABLE `cynetdatabase.rr_project_data.all_CS_data_runrate` RENAME COLUMN CLIENT_ID TO VMS_JOB_ID;

-- 2026-12-10 (later, user): recruiter columns take the Health names too.
ALTER TABLE `cynetdatabase.rr_project_data.cynet_systems_deal_sheet`
  RENAME COLUMN RECRUITER TO ASSIGNMENT_RECRUITER,
  RENAME COLUMN RECRUITER_EMAIL_ID TO ASSIGNMENT_RECRUITER_EMAIL;
ALTER TABLE `cynetdatabase.rr_project_data.all_CS_data_runrate`
  RENAME COLUMN RECRUITER TO ASSIGNMENT_RECRUITER,
  RENAME COLUMN RECRUITER_EMAIL_ID TO ASSIGNMENT_RECRUITER_EMAIL;
