-- One-off backfill of EXT_OR_REHIRE_BY_RMG_NEW, run 2026-12-02. Generated from
-- buildExtensionRehireNewSql() (functions/src/extensionRehireNew.js) so it is EXACTLY the job the sync
-- runs: after this, the post-sync pass has 0 rows left to change.
-- Column added the same day:
--   ALTER TABLE cynet_health_deal_sheet / all_CH_data_runrate ADD COLUMN EXT_OR_REHIRE_BY_RMG_NEW STRING
-- Backups: rr_project_data.bkp_20261202_ext_or_rehire_new_deal_sheet, bkp_20261202_ext_or_rehire_new_ch_runrate
-- Rollback (column only): UPDATE <table> SET EXT_OR_REHIRE_BY_RMG_NEW = NULL WHERE TRUE;  (or DROP COLUMN)
-- EXT_OR_REHIRE_BY_RMG_NEW: EXT_OR_REHIRE_BY_RMG with the 365-day gap rule (idempotent; see extensionRehireNew.js).
CREATE TEMP TABLE xr_rows AS
  SELECT * FROM (
    SELECT
      'cynet_health_deal_sheet' AS table_id,
      FALSE AS is_runrate,
      FALSE AS is_datateam,
      IFNULL(CASE
        WHEN DEAL_SHEET_ID IS NOT NULL THEN CONCAT('ds:', CAST(DEAL_SHEET_ID AS STRING))
        WHEN PLACEMENT_ID IS NOT NULL THEN CONCAT('pl:', CAST(PLACEMENT_ID AS STRING))
      END, '') AS row_key,
      CASE
        WHEN DEAL_SHEET_ID IS NOT NULL THEN CONCAT('ds:', CAST(DEAL_SHEET_ID AS STRING))
        WHEN PLACEMENT_ID IS NOT NULL THEN CONCAT('pl:', CAST(PLACEMENT_ID AS STRING))
      END AS unit_key,
      UPPER(TRIM(CAST(DEAL_TYPE AS STRING))) AS deal_type,
      IFNULL(UPPER(TRIM(CAST(PLACEMENT_STATUS AS STRING))) IN ('STARTED', 'ACTIVE', 'ENDED', 'ENDED<30'), FALSE) AS status_started,
      CASE
        WHEN CANDIDATE_ID IS NOT NULL THEN CONCAT('nx:', CAST(CANDIDATE_ID AS STRING))
        WHEN NULLIF(LOWER(TRIM(CAST(CANDIDATE_EMAIL AS STRING))), '') IS NOT NULL
          THEN CONCAT('em:', LOWER(TRIM(CAST(CANDIDATE_EMAIL AS STRING))))
      END AS candidate_key,
      CASE
        WHEN CLIENT_ID IS NOT NULL THEN CONCAT('cid:', CAST(CLIENT_ID AS STRING))
        WHEN NULLIF(LOWER(TRIM(CAST(PARENT_CLIENT_NAME AS STRING))), '') IS NOT NULL
          THEN CONCAT('pc:', LOWER(TRIM(CAST(PARENT_CLIENT_NAME AS STRING))))
      END AS client_key,
      NULLIF(TRIM(CAST(VMS_JOB_ID AS STRING)), '') AS vms_job_key,
      START_DATE AS own_start,
      INITIAL_START_DATE AS initial_start,
      COALESCE(END_DATE, TENTATIVE_END_DATE) AS end_key,
      LAST_UPDATED AS date_and_time,
      TRUE AS is_write,
      EXT_OR_REHIRE_BY_RMG AS old_value,
      EXT_OR_REHIRE_BY_RMG_NEW AS current_new_value
    FROM (SELECT * REPLACE (IF(PLACEMENT_ID IS NULL, START_DATE, COALESCE(EXTENSION_START_DATE, START_DATE)) AS START_DATE, IF(PLACEMENT_ID IS NULL, EXTENSION_START_DATE, IF(UPPER(TRIM(CAST(DEAL_TYPE AS STRING))) = 'EXTENSION', IF(PLACEMENT_ID IS NULL, START_DATE, COALESCE(EXTENSION_START_DATE, START_DATE)), CAST(NULL AS DATE))) AS EXTENSION_START_DATE) FROM `cynetdatabase.rr_project_data.cynet_health_deal_sheet`)
    UNION ALL
    SELECT
      'all_CH_data_runrate' AS table_id,
      TRUE AS is_runrate,
      PLACEMENT_ID IS NULL AND DEAL_SHEET_ID IS NULL AS is_datateam,
      IF(
        PLACEMENT_ID IS NULL AND DEAL_SHEET_ID IS NULL,
        CONCAT('dt:', IFNULL(CASE
        WHEN CANDIDATE_ID IS NOT NULL THEN CONCAT('nx:', CAST(CANDIDATE_ID AS STRING))
        WHEN NULLIF(LOWER(TRIM(CAST(CANDIDATE_EMAIL AS STRING))), '') IS NOT NULL
          THEN CONCAT('em:', LOWER(TRIM(CAST(CANDIDATE_EMAIL AS STRING))))
      END, '?'), '|', IFNULL(CAST(START_DATE AS STRING), '?')),
        IFNULL(CASE
        WHEN DEAL_SHEET_ID IS NOT NULL THEN CONCAT('ds:', CAST(DEAL_SHEET_ID AS STRING))
        WHEN PLACEMENT_ID IS NOT NULL THEN CONCAT('pl:', CAST(PLACEMENT_ID AS STRING))
      END, '')
      ) AS row_key,
      CASE
        WHEN DEAL_SHEET_ID IS NOT NULL THEN CONCAT('ds:', CAST(DEAL_SHEET_ID AS STRING))
        WHEN PLACEMENT_ID IS NOT NULL THEN CONCAT('pl:', CAST(PLACEMENT_ID AS STRING))
      END AS unit_key,
      UPPER(TRIM(CAST(DEAL_TYPE AS STRING))) AS deal_type,
      IFNULL(UPPER(TRIM(CAST(PLACEMENT_STATUS AS STRING))) IN ('STARTED', 'ACTIVE', 'ENDED', 'ENDED<30'), FALSE) AS status_started,
      CASE
        WHEN CANDIDATE_ID IS NOT NULL THEN CONCAT('nx:', CAST(CANDIDATE_ID AS STRING))
        WHEN NULLIF(LOWER(TRIM(CAST(CANDIDATE_EMAIL AS STRING))), '') IS NOT NULL
          THEN CONCAT('em:', LOWER(TRIM(CAST(CANDIDATE_EMAIL AS STRING))))
      END AS candidate_key,
      CASE
        WHEN CLIENT_ID IS NOT NULL THEN CONCAT('cid:', CAST(CLIENT_ID AS STRING))
        WHEN NULLIF(LOWER(TRIM(CAST(PARENT_CLIENT_NAME AS STRING))), '') IS NOT NULL
          THEN CONCAT('pc:', LOWER(TRIM(CAST(PARENT_CLIENT_NAME AS STRING))))
      END AS client_key,
      NULLIF(TRIM(CAST(VMS_JOB_ID AS STRING)), '') AS vms_job_key,
      START_DATE AS own_start,
      INITIAL_START_DATE AS initial_start,
      COALESCE(END_DATE, TENTATIVE_END_DATE) AS end_key,
      LAST_UPDATED AS date_and_time,
      TRUE AS is_write,
      EXT_OR_REHIRE_BY_RMG AS old_value,
      EXT_OR_REHIRE_BY_RMG_NEW AS current_new_value
    FROM (SELECT * REPLACE (IF(PLACEMENT_ID IS NULL, START_DATE, COALESCE(EXTENSION_START_DATE, START_DATE)) AS START_DATE, IF(PLACEMENT_ID IS NULL, EXTENSION_START_DATE, IF(UPPER(TRIM(CAST(DEAL_TYPE AS STRING))) = 'EXTENSION', IF(PLACEMENT_ID IS NULL, START_DATE, COALESCE(EXTENSION_START_DATE, START_DATE)), CAST(NULL AS DATE))) AS EXTENSION_START_DATE) FROM `cynetdatabase.rr_project_data.all_CH_data_runrate`)
    UNION ALL
    SELECT
      'cynet_health_ended_deal_sheet' AS table_id,
      FALSE AS is_runrate,
      FALSE AS is_datateam,
      IFNULL(CASE
        WHEN DEAL_SHEET_ID IS NOT NULL THEN CONCAT('ds:', CAST(DEAL_SHEET_ID AS STRING))
        WHEN PLACEMENT_ID IS NOT NULL THEN CONCAT('pl:', CAST(PLACEMENT_ID AS STRING))
      END, '') AS row_key,
      CASE
        WHEN DEAL_SHEET_ID IS NOT NULL THEN CONCAT('ds:', CAST(DEAL_SHEET_ID AS STRING))
        WHEN PLACEMENT_ID IS NOT NULL THEN CONCAT('pl:', CAST(PLACEMENT_ID AS STRING))
      END AS unit_key,
      UPPER(TRIM(CAST(DEAL_TYPE AS STRING))) AS deal_type,
      IFNULL(UPPER(TRIM(CAST(PLACEMENT_STATUS AS STRING))) IN ('STARTED', 'ACTIVE', 'ENDED', 'ENDED<30'), FALSE) AS status_started,
      CASE
        WHEN CANDIDATE_ID IS NOT NULL THEN CONCAT('nx:', CAST(CANDIDATE_ID AS STRING))
        WHEN NULLIF(LOWER(TRIM(CAST(CANDIDATE_EMAIL AS STRING))), '') IS NOT NULL
          THEN CONCAT('em:', LOWER(TRIM(CAST(CANDIDATE_EMAIL AS STRING))))
      END AS candidate_key,
      CASE
        WHEN CLIENT_ID IS NOT NULL THEN CONCAT('cid:', CAST(CLIENT_ID AS STRING))
        WHEN NULLIF(LOWER(TRIM(CAST(PARENT_CLIENT_NAME AS STRING))), '') IS NOT NULL
          THEN CONCAT('pc:', LOWER(TRIM(CAST(PARENT_CLIENT_NAME AS STRING))))
      END AS client_key,
      NULLIF(TRIM(CAST(VMS_JOB_ID AS STRING)), '') AS vms_job_key,
      START_DATE AS own_start,
      CAST(NULL AS DATE) AS initial_start,
      COALESCE(END_DATE, TENTATIVE_END_DATE) AS end_key,
      LAST_UPDATED AS date_and_time,
      FALSE AS is_write,
      EXT_OR_REHIRE_BY_RMG AS old_value,
      CAST(NULL AS STRING) AS current_new_value
    FROM `cynetdatabase.rr_project_data.cynet_health_ended_deal_sheet`
  );

CREATE TEMP TABLE xr_flagged AS
  WITH units AS (
    -- Pipeline units (one DEAL_SHEET_ID / PLACEMENT_ID). Shape from the deal sheet's latest row,
    -- run-rate only when the deal sheet has none. Started is sticky.
    SELECT
      unit_key,
      IFNULL(LOGICAL_OR(status_started), FALSE) AS ever_started,
      ARRAY_AGG(
        STRUCT(deal_type, candidate_key, client_key, vms_job_key, own_start, initial_start, end_key)
        ORDER BY is_runrate ASC, date_and_time DESC NULLS LAST, table_id ASC
        LIMIT 1
      )[SAFE_OFFSET(0)] AS latest
    FROM xr_rows
    WHERE NOT is_datateam AND unit_key IS NOT NULL
    GROUP BY unit_key
  ),
  units_flat AS (
    SELECT
      unit_key,
      ever_started,
      latest.deal_type AS deal_type,
      latest.candidate_key AS candidate_key,
      latest.own_start AS own_start,
      latest.initial_start AS initial_start,
      latest.end_key AS end_key,
      IF(
        latest.candidate_key IS NULL OR latest.client_key IS NULL,
        NULL,
        CONCAT(
          latest.candidate_key, '|', latest.client_key,
          IF(latest.vms_job_key IS NULL, '', CONCAT('|vms:', latest.vms_job_key))
        )
      ) AS chain_key
    FROM units
  ),
  spans AS (
    -- Every contract the candidate STARTED: pipeline units + data-team run-rate rows.
    SELECT candidate_key, own_start AS span_start, end_key AS span_end
    FROM units_flat
    WHERE ever_started AND candidate_key IS NOT NULL AND own_start IS NOT NULL
    UNION ALL
    SELECT candidate_key, own_start, end_key
    FROM xr_rows
    WHERE is_datateam AND status_started AND candidate_key IS NOT NULL AND own_start IS NOT NULL
  ),
  extension_parents AS (
    -- Same parent rule as extensionRehire.js: newest DEAL of the chain starting at or before it.
    SELECT
      e.unit_key,
      ARRAY_AGG(d.own_start ORDER BY d.own_start DESC NULLS LAST, d.unit_key DESC LIMIT 1)[SAFE_OFFSET(0)]
        AS parent_start
    FROM units_flat e
    JOIN units_flat d
      ON d.chain_key = e.chain_key
     AND d.deal_type = 'DEAL'
     AND (e.own_start IS NULL OR d.own_start IS NULL OR d.own_start <= e.own_start)
    WHERE e.deal_type = 'EXTENSION' AND e.chain_key IS NOT NULL
    GROUP BY e.unit_key
  ),
  anchors AS (
    SELECT
      u.unit_key AS row_key,
      u.candidate_key,
      CASE
        WHEN u.deal_type = 'EXTENSION' AND ep.unit_key IS NOT NULL THEN ep.parent_start
        WHEN u.deal_type = 'EXTENSION' THEN COALESCE(u.initial_start, u.own_start)
        ELSE u.own_start
      END AS anchor
    FROM units_flat u
    LEFT JOIN extension_parents ep USING (unit_key)
    UNION ALL
    SELECT DISTINCT row_key, candidate_key, own_start
    FROM xr_rows
    WHERE is_datateam
  ),
  gaps AS (
    SELECT
      a.row_key,
      ANY_VALUE(a.anchor) AS anchor,
      MAX(s.span_end) AS prev_end,
      LOGICAL_OR(s.span_start IS NOT NULL AND s.span_end IS NULL) AS open_prior
    FROM anchors a
    LEFT JOIN spans s
      ON s.candidate_key = a.candidate_key
     AND s.span_start < a.anchor
    WHERE a.candidate_key IS NOT NULL AND a.anchor IS NOT NULL AND a.row_key IS NOT NULL
    GROUP BY a.row_key
  )
  SELECT row_key, anchor, prev_end, DATE_DIFF(anchor, prev_end, DAY) AS gap_days
  FROM gaps
  WHERE prev_end IS NOT NULL
    AND NOT IFNULL(open_prior, FALSE)
    AND DATE_DIFF(anchor, prev_end, DAY) > 365;

CREATE TEMP TABLE xr_target AS
  SELECT
    r.table_id,
    r.is_datateam,
    r.old_value,
    r.current_new_value,
    IF(f.row_key IS NOT NULL, CASE
      WHEN REGEXP_REPLACE(UPPER(r.old_value), r'\s', '') = 'REBOOKED' THEN CAST(NULL AS STRING)
      WHEN REGEXP_REPLACE(UPPER(r.old_value), r'\s', '') = 'REBOOKED/EXTENSION' THEN 'EXTENSION'
      ELSE r.old_value
    END, r.old_value) AS new_value
  FROM xr_rows r
  LEFT JOIN xr_flagged f USING (row_key)
  WHERE r.is_write;

CREATE TEMP TABLE xr_pending AS
  SELECT t AS table_id, IFNULL(c.changed_rows, 0) AS changed_rows
  FROM UNNEST(['cynet_health_deal_sheet', 'all_CH_data_runrate']) AS t
  LEFT JOIN (
    SELECT table_id, COUNT(*) AS changed_rows
    FROM xr_target
    WHERE current_new_value IS DISTINCT FROM new_value
    GROUP BY table_id
  ) c ON c.table_id = t;

UPDATE `cynetdatabase.rr_project_data.cynet_health_deal_sheet` t
SET EXT_OR_REHIRE_BY_RMG_NEW = CASE
      WHEN REGEXP_REPLACE(UPPER(t.EXT_OR_REHIRE_BY_RMG), r'\s', '') = 'REBOOKED' THEN CAST(NULL AS STRING)
      WHEN REGEXP_REPLACE(UPPER(t.EXT_OR_REHIRE_BY_RMG), r'\s', '') = 'REBOOKED/EXTENSION' THEN 'EXTENSION'
      ELSE t.EXT_OR_REHIRE_BY_RMG
    END
WHERE IFNULL(CASE
        WHEN t.DEAL_SHEET_ID IS NOT NULL THEN CONCAT('ds:', CAST(t.DEAL_SHEET_ID AS STRING))
        WHEN t.PLACEMENT_ID IS NOT NULL THEN CONCAT('pl:', CAST(t.PLACEMENT_ID AS STRING))
      END, '') IN (SELECT row_key FROM xr_flagged)
  AND t.EXT_OR_REHIRE_BY_RMG_NEW IS DISTINCT FROM CASE
      WHEN REGEXP_REPLACE(UPPER(t.EXT_OR_REHIRE_BY_RMG), r'\s', '') = 'REBOOKED' THEN CAST(NULL AS STRING)
      WHEN REGEXP_REPLACE(UPPER(t.EXT_OR_REHIRE_BY_RMG), r'\s', '') = 'REBOOKED/EXTENSION' THEN 'EXTENSION'
      ELSE t.EXT_OR_REHIRE_BY_RMG
    END;

UPDATE `cynetdatabase.rr_project_data.cynet_health_deal_sheet` t
SET EXT_OR_REHIRE_BY_RMG_NEW = t.EXT_OR_REHIRE_BY_RMG
WHERE IFNULL(CASE
        WHEN t.DEAL_SHEET_ID IS NOT NULL THEN CONCAT('ds:', CAST(t.DEAL_SHEET_ID AS STRING))
        WHEN t.PLACEMENT_ID IS NOT NULL THEN CONCAT('pl:', CAST(t.PLACEMENT_ID AS STRING))
      END, '') NOT IN (SELECT row_key FROM xr_flagged)
  AND t.EXT_OR_REHIRE_BY_RMG_NEW IS DISTINCT FROM t.EXT_OR_REHIRE_BY_RMG;

UPDATE `cynetdatabase.rr_project_data.all_CH_data_runrate` t
SET EXT_OR_REHIRE_BY_RMG_NEW = CASE
      WHEN REGEXP_REPLACE(UPPER(t.EXT_OR_REHIRE_BY_RMG), r'\s', '') = 'REBOOKED' THEN CAST(NULL AS STRING)
      WHEN REGEXP_REPLACE(UPPER(t.EXT_OR_REHIRE_BY_RMG), r'\s', '') = 'REBOOKED/EXTENSION' THEN 'EXTENSION'
      ELSE t.EXT_OR_REHIRE_BY_RMG
    END
WHERE IF(
        t.PLACEMENT_ID IS NULL AND t.DEAL_SHEET_ID IS NULL,
        CONCAT('dt:', IFNULL(CASE
        WHEN t.CANDIDATE_ID IS NOT NULL THEN CONCAT('nx:', CAST(t.CANDIDATE_ID AS STRING))
        WHEN NULLIF(LOWER(TRIM(CAST(t.CANDIDATE_EMAIL AS STRING))), '') IS NOT NULL
          THEN CONCAT('em:', LOWER(TRIM(CAST(t.CANDIDATE_EMAIL AS STRING))))
      END, '?'), '|', IFNULL(CAST(t.START_DATE AS STRING), '?')),
        IFNULL(CASE
        WHEN t.DEAL_SHEET_ID IS NOT NULL THEN CONCAT('ds:', CAST(t.DEAL_SHEET_ID AS STRING))
        WHEN t.PLACEMENT_ID IS NOT NULL THEN CONCAT('pl:', CAST(t.PLACEMENT_ID AS STRING))
      END, '')
      ) IN (SELECT row_key FROM xr_flagged)
  AND t.EXT_OR_REHIRE_BY_RMG_NEW IS DISTINCT FROM CASE
      WHEN REGEXP_REPLACE(UPPER(t.EXT_OR_REHIRE_BY_RMG), r'\s', '') = 'REBOOKED' THEN CAST(NULL AS STRING)
      WHEN REGEXP_REPLACE(UPPER(t.EXT_OR_REHIRE_BY_RMG), r'\s', '') = 'REBOOKED/EXTENSION' THEN 'EXTENSION'
      ELSE t.EXT_OR_REHIRE_BY_RMG
    END;

UPDATE `cynetdatabase.rr_project_data.all_CH_data_runrate` t
SET EXT_OR_REHIRE_BY_RMG_NEW = t.EXT_OR_REHIRE_BY_RMG
WHERE IF(
        t.PLACEMENT_ID IS NULL AND t.DEAL_SHEET_ID IS NULL,
        CONCAT('dt:', IFNULL(CASE
        WHEN t.CANDIDATE_ID IS NOT NULL THEN CONCAT('nx:', CAST(t.CANDIDATE_ID AS STRING))
        WHEN NULLIF(LOWER(TRIM(CAST(t.CANDIDATE_EMAIL AS STRING))), '') IS NOT NULL
          THEN CONCAT('em:', LOWER(TRIM(CAST(t.CANDIDATE_EMAIL AS STRING))))
      END, '?'), '|', IFNULL(CAST(t.START_DATE AS STRING), '?')),
        IFNULL(CASE
        WHEN t.DEAL_SHEET_ID IS NOT NULL THEN CONCAT('ds:', CAST(t.DEAL_SHEET_ID AS STRING))
        WHEN t.PLACEMENT_ID IS NOT NULL THEN CONCAT('pl:', CAST(t.PLACEMENT_ID AS STRING))
      END, '')
      ) NOT IN (SELECT row_key FROM xr_flagged)
  AND t.EXT_OR_REHIRE_BY_RMG_NEW IS DISTINCT FROM t.EXT_OR_REHIRE_BY_RMG;

SELECT table_id, changed_rows FROM xr_pending ORDER BY table_id;
