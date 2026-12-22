-- 2026-12-22: Kim Reasons (cand 20537925, Kimeagle@hotmail.com), extension 1478087 (ask: Shubham).
-- 1478087 (BOOKED, ext start 2026-12-27, inserted 12-19) inherited CHC23713 from Retracted DEAL 1469410
-- (fetchContractIdsForExtensions picks the latest DEAL regardless of status), plus START/ISD 2026-10-12,
-- blank SKU, NHD of the retracted DEAL, cluster R5A/R1N/Regional, and none of the run-rate carried columns.
-- RR rejected it as "CONTRACT ID ERROR". Real contract = CHC20863 (ISD 2025-12-15, SKU H14236), same as
-- siblings 1448650/1453507/1457707/1470519/1474420 (the latter two restored 2026-12-10).
-- Source for copied values = sibling 1474420's latest deal sheet row (equal to the CHC20863 run-rate row).
-- Not in all_CH_Deal_sheet_data / all_CH_data_runrate (not approved). Rate logs: none for 1478087.
-- ownership_change_logs: 2 CONTRACT_CHAIN rows compared against the retracted DEAL's owners; on CHC20863
-- the owners did not change -> deleted. aita_webhook_outbox left alone (as on 12-10).

-- 1) Backups
CREATE TABLE `cynetdatabase.rr_project_data.bkp_20261222_kim_1478087_deal_sheet` AS
SELECT * FROM `cynetdatabase.rr_project_data.cynet_health_deal_sheet`
WHERE CAST(PLACEMENT_ID AS STRING) = '1478087';
CREATE TABLE `cynetdatabase.rr_project_data.bkp_20261222_kim_1478087_ownership_change_logs` AS
SELECT * FROM `cynetdatabase.rr_project_data.ownership_change_logs`
WHERE CAST(PLACEMENT_ID AS STRING) = '1478087';

-- 2) Deal sheet
UPDATE `cynetdatabase.rr_project_data.cynet_health_deal_sheet` t
SET CONTRACT_ID = s.CONTRACT_ID,
    START_DATE = s.INITIAL_START_DATE,
    INITIAL_START_DATE = s.INITIAL_START_DATE,
    SKU_NUMBER = s.SKU_NUMBER,
    NEW_HIRE_DATE = s.NEW_HIRE_DATE,
    CLIENT_CLUSTER_REGION = s.CLIENT_CLUSTER_REGION,
    RECRUITER_CLUSTER_REGION = s.RECRUITER_CLUSTER_REGION,
    CLUSTER_TYPE = s.CLUSTER_TYPE,
    PLACEMENT_TARGET = s.PLACEMENT_TARGET,
    RECRUITER_TARGET = s.RECRUITER_TARGET,
    -- run-rate carried columns, fill-if-empty
    ACCOUNT_MANAGER = COALESCE(t.ACCOUNT_MANAGER, s.ACCOUNT_MANAGER),
    ACCOUNT_MANAGER_EMP_NO = COALESCE(t.ACCOUNT_MANAGER_EMP_NO, s.ACCOUNT_MANAGER_EMP_NO),
    ATL = COALESCE(t.ATL, s.ATL),
    ATL_EMP_NO = COALESCE(t.ATL_EMP_NO, s.ATL_EMP_NO),
    AVP = COALESCE(t.AVP, s.AVP),
    AVP_EMP_NO = COALESCE(t.AVP_EMP_NO, s.AVP_EMP_NO),
    DELIVERY_DIRECTOR = COALESCE(t.DELIVERY_DIRECTOR, s.DELIVERY_DIRECTOR),
    DELIVERY_DIRECTOR_EMP_NO = COALESCE(t.DELIVERY_DIRECTOR_EMP_NO, s.DELIVERY_DIRECTOR_EMP_NO),
    RM = COALESCE(t.RM, s.RM),
    RM_EMP_NO = COALESCE(t.RM_EMP_NO, s.RM_EMP_NO),
    SECONDARY_AM = COALESCE(t.SECONDARY_AM, s.SECONDARY_AM),
    SECONDARY_AM_EMP_NO = COALESCE(t.SECONDARY_AM_EMP_NO, s.SECONDARY_AM_EMP_NO),
    TEAM_LEAD = COALESCE(t.TEAM_LEAD, s.TEAM_LEAD),
    TEAM_LEAD_EMP_NO = COALESCE(t.TEAM_LEAD_EMP_NO, s.TEAM_LEAD_EMP_NO),
    PRIMARY_SALES_PERSON = COALESCE(t.PRIMARY_SALES_PERSON, s.PRIMARY_SALES_PERSON),
    SECONDARY_SALES_PERSON = COALESCE(t.SECONDARY_SALES_PERSON, s.SECONDARY_SALES_PERSON),
    CLIENT_RECRUITER = COALESCE(t.CLIENT_RECRUITER, s.CLIENT_RECRUITER),
    CLIENT_PAYMENT_TERMS = COALESCE(t.CLIENT_PAYMENT_TERMS, s.CLIENT_PAYMENT_TERMS),
    CANDIDATE_PAYMENT_TERMS = COALESCE(t.CANDIDATE_PAYMENT_TERMS, s.CANDIDATE_PAYMENT_TERMS),
    INVOICE_CYCLE_TO_CLIENT = COALESCE(t.INVOICE_CYCLE_TO_CLIENT, s.INVOICE_CYCLE_TO_CLIENT),
    CREDENTIALING_SPECIALIST = COALESCE(t.CREDENTIALING_SPECIALIST, s.CREDENTIALING_SPECIALIST),
    CREDENTIALING_LEAD = COALESCE(t.CREDENTIALING_LEAD, s.CREDENTIALING_LEAD),
    TYPE_OF_CLIENT = COALESCE(t.TYPE_OF_CLIENT, s.TYPE_OF_CLIENT),
    -- rejected only for the wrong contract id -> back in the approve queue
    IS_REJECTED = 'False',
    REJECTION_REASON = NULL
FROM (
  SELECT * FROM `cynetdatabase.rr_project_data.cynet_health_deal_sheet`
  WHERE CAST(PLACEMENT_ID AS STRING) = '1474420'
  QUALIFY ROW_NUMBER() OVER (ORDER BY LAST_UPDATED DESC) = 1
) s
WHERE CAST(t.PLACEMENT_ID AS STRING) = '1478087'
  AND s.CONTRACT_ID = 'CHC20863';

-- 3) Ownership logs (false CONTRACT_CHAIN changes)
DELETE FROM `cynetdatabase.rr_project_data.ownership_change_logs`
WHERE CAST(PLACEMENT_ID AS STRING) = '1478087' AND CONTRACT_ID = 'CHC23713';

-- 4) Verify
-- SELECT PLACEMENT_ID, CONTRACT_ID, START_DATE, INITIAL_START_DATE, SKU_NUMBER, NEW_HIRE_DATE, CLUSTER_TYPE, IS_REJECTED
-- FROM `cynetdatabase.rr_project_data.cynet_health_deal_sheet` WHERE CAST(PLACEMENT_ID AS STRING) = '1478087';
