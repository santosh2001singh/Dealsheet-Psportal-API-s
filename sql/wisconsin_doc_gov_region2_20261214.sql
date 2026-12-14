-- 2026-12-14 (user approved): Wisconsin Department of Corrections was missing from client_alignment_enriched,
-- so its placements resolved Regional R3N. Add it as Government / Gov Region 2 (row as the user gave it) and
-- set the client side on the deal sheet + run-rate: CLIENT_CLUSTER_REGION Gov Region 2, CLUSTER_TYPE Government,
-- targets NA (non-Regional). Recruiter region untouched.
-- Rollback: DELETE the inserted alignment row (CLIENT_ID 3917050, REGION_CODE Gov Region 2);
--           UPDATE the 4 columns FROM bkp_20261214_wi_doc_ds / bkp_20261214_wi_doc_rr ON ID.

INSERT INTO `cynetdatabase.rr_project_data.client_alignment_enriched`
  (ID, REGION_CODE, CLIENT_NAME, REGION_NAME, STATE, DIVISION, CLIENT_ID, EFFECTIVE_DATE, END_DATE)
SELECT GENERATE_UUID(), 'Gov Region 2', 'Wisconsin Department of Corrections', 'Gov Region 2',
       'MI/IN/IL/WI/MN/IA/MO/ND/SD/NE/KS/KY/TN/MS/AR/LA/OK/TX', 'Government', 3917050, NULL, NULL
FROM (SELECT 1)
WHERE NOT EXISTS (
  SELECT 1 FROM `cynetdatabase.rr_project_data.client_alignment_enriched`
  WHERE TRIM(CLIENT_NAME) = 'Wisconsin Department of Corrections');

CREATE TABLE `cynetdatabase.rr_project_data.bkp_20261214_wi_doc_ds` AS
SELECT ID, DEAL_SHEET_ID, PLACEMENT_ID, CLIENT_CLUSTER_REGION, CLUSTER_TYPE, PLACEMENT_TARGET, RECRUITER_TARGET,
       CURRENT_TIMESTAMP() AS BACKED_UP_AT
FROM `cynetdatabase.rr_project_data.cynet_health_deal_sheet`
WHERE TRIM(PARENT_CLIENT_NAME) = 'Wisconsin Department of Corrections' AND START_DATE >= DATE '2026-06-01';

CREATE TABLE `cynetdatabase.rr_project_data.bkp_20261214_wi_doc_rr` AS
SELECT ID, DEAL_SHEET_ID, PLACEMENT_ID, CLIENT_CLUSTER_REGION, CLUSTER_TYPE, PLACEMENT_TARGET, RECRUITER_TARGET,
       CURRENT_TIMESTAMP() AS BACKED_UP_AT
FROM `cynetdatabase.rr_project_data.all_CH_data_runrate`
WHERE TRIM(PARENT_CLIENT_NAME) = 'Wisconsin Department of Corrections' AND START_DATE >= DATE '2026-06-01';

UPDATE `cynetdatabase.rr_project_data.cynet_health_deal_sheet`
SET CLIENT_CLUSTER_REGION = 'Gov Region 2', CLUSTER_TYPE = 'Government', PLACEMENT_TARGET = 'NA', RECRUITER_TARGET = 'NA'
WHERE ID IN (SELECT ID FROM `cynetdatabase.rr_project_data.bkp_20261214_wi_doc_ds`);

UPDATE `cynetdatabase.rr_project_data.all_CH_data_runrate`
SET CLIENT_CLUSTER_REGION = 'Gov Region 2', CLUSTER_TYPE = 'Government', PLACEMENT_TARGET = 'NA', RECRUITER_TARGET = 'NA'
WHERE ID IN (SELECT ID FROM `cynetdatabase.rr_project_data.bkp_20261214_wi_doc_rr`);
