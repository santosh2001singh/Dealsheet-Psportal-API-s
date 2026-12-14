-- ch_rate_change_logs.CANDIDATE_EMAIL (column added 2026-12-14): fill blanks from the placement's
-- latest non-blank CANDIDATE_EMAIL on the Health deal sheet (active + ended). Only blanks are
-- written; rows without PLACEMENT_ID are not touched. Undo: SET CANDIDATE_EMAIL = NULL.

UPDATE `cynetdatabase.rr_project_data.ch_rate_change_logs` l
SET CANDIDATE_EMAIL = src.CANDIDATE_EMAIL
FROM (
  SELECT pid, CANDIDATE_EMAIL FROM (
    SELECT CAST(PLACEMENT_ID AS STRING) AS pid, TRIM(CANDIDATE_EMAIL) AS CANDIDATE_EMAIL, LAST_UPDATED
    FROM `cynetdatabase.rr_project_data.cynet_health_deal_sheet`
    WHERE PLACEMENT_ID IS NOT NULL AND NULLIF(TRIM(CANDIDATE_EMAIL), '') IS NOT NULL
    UNION ALL
    SELECT CAST(PLACEMENT_ID AS STRING), TRIM(CANDIDATE_EMAIL), LAST_UPDATED
    FROM `cynetdatabase.rr_project_data.cynet_health_ended_deal_sheet`
    WHERE PLACEMENT_ID IS NOT NULL AND NULLIF(TRIM(CANDIDATE_EMAIL), '') IS NOT NULL
  )
  QUALIFY ROW_NUMBER() OVER (PARTITION BY pid ORDER BY LAST_UPDATED DESC NULLS LAST) = 1
) src
WHERE CAST(l.PLACEMENT_ID AS STRING) = src.pid
  AND NULLIF(TRIM(l.CANDIDATE_EMAIL), '') IS NULL;
