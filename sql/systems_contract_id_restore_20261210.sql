-- 2026-12-10: the refetch after emptying cynet_systems_deal_sheet minted NEW contract ids (CSC1305+) for
-- every placement instead of keeping the ids they already had (CSC1000..CSC16391 from the 2026-11-18 pull).
-- Source of the old ids: the nightly tier backup taken 2026-12-10 07:02 UTC, before the table was emptied
-- (15,392 placements, one id each). It is overwritten by the next nightly run, so this must run the same day.
-- Run ONLY after the sync has finished (completedCycle: true).

-- 0) preview
WITH o AS (
  SELECT PLACEMENT_ID, ANY_VALUE(CONTRACT_ID) AS old_cid
  FROM `cynetdatabase.rr_project_data_backup.cynet_systems_deal_sheet__1day`
  GROUP BY 1
)
SELECT
  COUNT(*) AS rows_now,
  COUNTIF(o.old_cid IS NOT NULL AND o.old_cid != d.CONTRACT_ID) AS will_restore,
  COUNTIF(o.old_cid IS NULL) AS new_placements_to_remint,
  MAX(d.LAST_UPDATED) AS last_write
FROM `cynetdatabase.rr_project_data.cynet_systems_deal_sheet` d
LEFT JOIN o USING (PLACEMENT_ID);

-- 1) backup of the current state
CREATE TABLE `cynetdatabase.rr_project_data.bkp_20261210_systems_cid_restore` AS
SELECT * FROM `cynetdatabase.rr_project_data.cynet_systems_deal_sheet`;

-- 2) restore each placement's old id
UPDATE `cynetdatabase.rr_project_data.cynet_systems_deal_sheet` d
SET CONTRACT_ID = o.old_cid
FROM (
  SELECT PLACEMENT_ID, ANY_VALUE(CONTRACT_ID) AS old_cid
  FROM `cynetdatabase.rr_project_data_backup.cynet_systems_deal_sheet__1day`
  WHERE CONTRACT_ID IS NOT NULL
  GROUP BY 1
) o
WHERE d.PLACEMENT_ID = o.PLACEMENT_ID AND d.CONTRACT_ID != o.old_cid;

-- 3) placements that were not in the old table: their fresh ids (CSC1305...) clash with restored ids,
--    so number them right after the old maximum (CSC16391), in PLACEMENT_ID order, one id per placement.
UPDATE `cynetdatabase.rr_project_data.cynet_systems_deal_sheet` d
SET CONTRACT_ID = n.new_cid
FROM (
  SELECT PLACEMENT_ID,
         CONCAT('CSC', CAST((SELECT MAX(SAFE_CAST(REGEXP_EXTRACT(CONTRACT_ID, r'^CSC(\d+)$') AS INT64))
                             FROM `cynetdatabase.rr_project_data_backup.cynet_systems_deal_sheet__1day`)
                            + ROW_NUMBER() OVER (ORDER BY PLACEMENT_ID) AS STRING)) AS new_cid
  FROM (SELECT DISTINCT PLACEMENT_ID FROM `cynetdatabase.rr_project_data.cynet_systems_deal_sheet`)
  WHERE PLACEMENT_ID NOT IN (SELECT PLACEMENT_ID FROM `cynetdatabase.rr_project_data_backup.cynet_systems_deal_sheet__1day`)
) n
WHERE d.PLACEMENT_ID = n.PLACEMENT_ID;

-- 4) checks: one id per placement, no id shared by two placements, next value for the Firestore sequence
SELECT
  COUNT(*) AS rows_now,
  COUNT(DISTINCT PLACEMENT_ID) AS placements,
  COUNT(DISTINCT CONTRACT_ID) AS contract_ids,
  (SELECT COUNT(*) FROM (SELECT CONTRACT_ID FROM `cynetdatabase.rr_project_data.cynet_systems_deal_sheet`
                         GROUP BY 1 HAVING COUNT(DISTINCT PLACEMENT_ID) > 1)) AS shared_ids,
  (SELECT COUNT(*) FROM (SELECT PLACEMENT_ID FROM `cynetdatabase.rr_project_data.cynet_systems_deal_sheet`
                         GROUP BY 1 HAVING COUNT(DISTINCT CONTRACT_ID) > 1)) AS placements_with_two_ids,
  MAX(SAFE_CAST(REGEXP_EXTRACT(CONTRACT_ID, r'^CSC(\d+)$') AS INT64)) AS max_id,
  MAX(SAFE_CAST(REGEXP_EXTRACT(CONTRACT_ID, r'^CSC(\d+)$') AS INT64)) + 1 AS next_value
FROM `cynetdatabase.rr_project_data.cynet_systems_deal_sheet`;
