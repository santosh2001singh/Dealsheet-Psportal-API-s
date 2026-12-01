-- Tiered backup of rr_project_data -> rr_project_data_backup
-- Runs daily (scheduled query "rr_project_data_tiered_backup", night ET).
--
-- Each table in the FIXED list below has 7 snapshot slots:
--   <table>__1day    refreshed every day
--   <table>__2day    every 2nd day
--   <table>__3day    every 3rd day
--   <table>__1week   every Sunday
--   <table>__2week   every 2nd Sunday
--   <table>__1month  1st of every month
--   <table>__2month  1st of Jan/Mar/May/Jul/Sep/Nov
-- A slot that is missing is (re)created on the next run regardless of schedule.
--
-- The table list is deliberately fixed: new tables (temp / bkp_* / *_backup_*)
-- are NOT picked up automatically. To back up a new real table, add it here
-- AND update the scheduled query.
-- Run log: rr_project_data_backup.backup_run_log

DECLARE d DATE DEFAULT CURRENT_DATE('America/New_York');
DECLARE tables ARRAY<STRING> DEFAULT [
  'Backfill_Ch_Data',
  'Department_Active_Employees',
  'Department_Inactive_Employees',
  'Department_PH_Active_Employees',
  'Department_PH_Hierarchy_Logs',
  'Department_PH_Inactive_Employees',
  'Department_US_Active_Employees',
  'Department_US_Hierarchy_Logs',
  'Department_US_Inactive_Employees',
  'Recruiter_Region_logs',
  'Region_alignment_enriched',
  'Region_alignment_enriched_logs',
  'activity_logs',
  'aita_webhook_known_candidates',
  'aita_webhook_outbox',
  'all_CH_Deal_sheet_data',
  'all_CH_data_runrate',
  'all_CH_data_runrate_merged',
  'all_CS_data_runrate',
  'all_Health_Canada_Deal_sheet_data',
  'all_Health_Canada_data_Runrate',
  'all_Locums_Deal_sheet_data',
  'all_locums_runrate',
  'candidate_edit_logs',
  'ch_additional_cost_logs',
  'ch_ended_records',
  'ch_rate_change_logs',
  'ch_termination_reason_logs',
  'client_alignment_enriched',
  'client_alignment_enriched_logs',
  'client_ownership',
  'client_region_change_logs',
  'cluster_edit_logs',
  'cynet_health_canada_deal_sheet',
  'cynet_health_canada_ended_deal_sheet',
  'cynet_health_deal_sheet',
  'cynet_health_ended_deal_sheet',
  'cynet_locums_deal_sheet',
  'cynet_locums_ended_deal_sheet',
  'cynet_systems_deal_sheet',
  'cynet_systems_deal_sheet_actions',
  'deal_sheet_cluster_trace',
  'deal_sheet_custom_fields_cynet_health',
  'deal_sheet_custom_fields_cynet_health_canada',
  'deal_sheet_custom_fields_cynet_locums',
  'deal_sheet_custom_fields_cynet_systems',
  'department_data_logs',
  'department_hierarchy_logs',
  'department_sheet_sync_queue',
  'dropdown_options',
  'health_system_cluster',
  'inorganic_hierarchy_logs',
  'ip_access_denied_logs',
  'new_cluster_model_copy',
  'ownership_change_logs',
  'rec_cluster',
  'rec_cluster_historical_data',
  'recruiter_hierarchy_ownership_copy',
  'recruiter_incentive_data'
];
DECLARE slots ARRAY<STRUCT<slot STRING, due BOOL>>;
DECLARE existing ARRAY<STRING>;
DECLARE logs ARRAY<STRUCT<table_name STRING, slot STRING, status STRING, error STRING>> DEFAULT [];
DECLARE errors INT64 DEFAULT 0;

SET slots = [
  STRUCT('1day' AS slot, TRUE AS due),
  ('2day',   MOD(UNIX_DATE(d), 2) = 0),
  ('3day',   MOD(UNIX_DATE(d), 3) = 0),
  ('1week',  EXTRACT(DAYOFWEEK FROM d) = 1),
  ('2week',  EXTRACT(DAYOFWEEK FROM d) = 1 AND MOD(DIV(UNIX_DATE(d), 7), 2) = 0),
  ('1month', EXTRACT(DAY FROM d) = 1),
  ('2month', EXTRACT(DAY FROM d) = 1 AND MOD(EXTRACT(MONTH FROM d), 2) = 1)
];

SET existing = IFNULL((
  SELECT ARRAY_AGG(table_name)
  FROM `cynetdatabase.rr_project_data_backup`.INFORMATION_SCHEMA.TABLES
), []);

FOR t IN (SELECT name FROM UNNEST(tables) AS name) DO
  FOR s IN (
    SELECT slot FROM UNNEST(slots)
    WHERE due OR CONCAT(t.name, '__', slot) NOT IN UNNEST(existing)
  ) DO
    BEGIN
      EXECUTE IMMEDIATE FORMAT(
        'DROP SNAPSHOT TABLE IF EXISTS `cynetdatabase.rr_project_data_backup.%s__%s`',
        t.name, s.slot);
      EXECUTE IMMEDIATE FORMAT("""
        CREATE SNAPSHOT TABLE `cynetdatabase.rr_project_data_backup.%s__%s`
        CLONE `cynetdatabase.rr_project_data.%s`
        OPTIONS(description = '%s slot of rr_project_data.%s, taken %s ET')""",
        t.name, s.slot, t.name, s.slot, t.name, FORMAT_DATE('%Y-%m-%d', d));
      SET logs = ARRAY_CONCAT(logs, [STRUCT(t.name, s.slot, 'OK', CAST(NULL AS STRING))]);
    EXCEPTION WHEN ERROR THEN
      SET errors = errors + 1;
      SET logs = ARRAY_CONCAT(logs, [STRUCT(t.name, s.slot, 'FAILED', @@error.message)]);
    END;
  END FOR;
END FOR;

CREATE TABLE IF NOT EXISTS `cynetdatabase.rr_project_data_backup.backup_run_log` (
  run_ts TIMESTAMP, run_date_et DATE, table_name STRING, slot STRING, status STRING, error STRING
);
INSERT INTO `cynetdatabase.rr_project_data_backup.backup_run_log`
SELECT CURRENT_TIMESTAMP(), d, l.table_name, l.slot, l.status, l.error FROM UNNEST(logs) AS l;

IF errors > 0 THEN
  RAISE USING MESSAGE = FORMAT('%d snapshot(s) failed on %t - see rr_project_data_backup.backup_run_log', errors, d);
END IF;
