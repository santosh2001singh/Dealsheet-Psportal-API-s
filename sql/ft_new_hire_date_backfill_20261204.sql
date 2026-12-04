-- FT DEAL NEW_HIRE_DATE = the placement's first LAST_UPDATED (day it first landed in BigQuery).
-- Business rule 2026-12-04: FT ignores BOOKED / OFFER_REJECTED notes. Health only (ended table has no FT rows).
-- Applied 2026-12-04: 81 rows / 28 placements.

CREATE TABLE `cynetdatabase.rr_project_data.bkp_20261204_ft_nhd_health` AS
SELECT * FROM `cynetdatabase.rr_project_data.cynet_health_deal_sheet`
WHERE UPPER(TRIM(PLACEMENT_TYPE)) = 'FT' AND UPPER(TRIM(DEAL_TYPE)) = 'DEAL';

UPDATE `cynetdatabase.rr_project_data.cynet_health_deal_sheet` t
SET NEW_HIRE_DATE = f.ins
FROM (
  SELECT PLACEMENT_ID, MIN(LAST_UPDATED) AS ins
  FROM `cynetdatabase.rr_project_data.cynet_health_deal_sheet`
  WHERE UPPER(TRIM(PLACEMENT_TYPE)) = 'FT' AND UPPER(TRIM(DEAL_TYPE)) = 'DEAL'
  GROUP BY PLACEMENT_ID
) f
WHERE t.PLACEMENT_ID = f.PLACEMENT_ID
  AND UPPER(TRIM(t.PLACEMENT_TYPE)) = 'FT' AND UPPER(TRIM(t.DEAL_TYPE)) = 'DEAL'
  AND (t.NEW_HIRE_DATE IS NULL OR t.NEW_HIRE_DATE != f.ins);
