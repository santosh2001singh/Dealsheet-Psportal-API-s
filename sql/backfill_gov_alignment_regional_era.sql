-- 2026-12-01: Regional-era Government clients from the Client Region tab
-- (rr_project_data.client_alignment_enriched, DIVISION = Government).
--
-- These 11 deal sheets (client lookup date >= 2026-06-01) are at clients that are Government in
-- client_alignment_enriched but absent from Cluster_Data.new_cluster_model, so they were stored as
-- Regional with the commercial R1N / R2N region. clusterRegionResolver.js now resolves them to
-- Government / Gov School (verified: old vs new resolver output differs on exactly these 11).
-- Non-Regional rows carry PLACEMENT_TARGET / RECRUITER_TARGET = 'NA' (resolver Step 4).
-- RECRUITER_CLUSTER_REGION is already 'Gov School' on every row and is not touched.

DECLARE ids ARRAY<INT64> DEFAULT [5246245, 5282030, 5253110, 5287250, 5251581, 5277718, 5273598, 5277950, 5272017, 5283882, 5261905];

CREATE TABLE `cynetdatabase.rr_project_data.bkp_20261201_gov_alignment_ds` AS
SELECT * FROM `cynetdatabase.rr_project_data.cynet_health_deal_sheet` WHERE DEAL_SHEET_ID IN UNNEST(ids);

CREATE TABLE `cynetdatabase.rr_project_data.bkp_20261201_gov_alignment_runrate` AS
SELECT * FROM `cynetdatabase.rr_project_data.all_CH_data_runrate` WHERE DEAL_SHEET_ID IN UNNEST(ids);

UPDATE `cynetdatabase.rr_project_data.cynet_health_deal_sheet`
SET CLIENT_CLUSTER_REGION = 'Gov School', CLUSTER_TYPE = 'Government', PLACEMENT_TARGET = 'NA', RECRUITER_TARGET = 'NA'
WHERE DEAL_SHEET_ID IN UNNEST(ids);

UPDATE `cynetdatabase.rr_project_data.all_CH_data_runrate`
SET CLIENT_CLUSTER_REGION = 'Gov School', CLUSTER_TYPE = 'Government', PLACEMENT_TARGET = 'NA', RECRUITER_TARGET = 'NA'
WHERE DEAL_SHEET_ID IN UNNEST(ids);
