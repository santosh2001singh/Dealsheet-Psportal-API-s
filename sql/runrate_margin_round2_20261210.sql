-- 2026-12-10 (user): margins in all_CS_data_runrate rounded to 2 decimals (float noise like 13.800000000000011).
-- Ran 2026-12-10: 13,912 rows updated; backup bkp_20261210_runrate_margin_round.
CREATE TABLE `cynetdatabase.rr_project_data.bkp_20261210_runrate_margin_round` AS
SELECT * FROM `cynetdatabase.rr_project_data.all_CS_data_runrate`;

UPDATE `cynetdatabase.rr_project_data.all_CS_data_runrate`
SET MARGIN = ROUND(MARGIN, 2),
    NET_MARGIN = ROUND(NET_MARGIN, 2),
    GROSS_MARGIN = ROUND(GROSS_MARGIN, 2),
    CALCULATED_MARGIN = ROUND(CALCULATED_MARGIN, 2)
WHERE MARGIN != ROUND(MARGIN, 2)
   OR NET_MARGIN != ROUND(NET_MARGIN, 2)
   OR GROSS_MARGIN != ROUND(GROSS_MARGIN, 2)
   OR CALCULATED_MARGIN != ROUND(CALCULATED_MARGIN, 2);

-- Check: nothing left with more than 2 decimals; totals unchanged apart from rounding.
SELECT
  COUNTIF(MARGIN != ROUND(MARGIN, 2)) AS margin_left,
  COUNTIF(NET_MARGIN != ROUND(NET_MARGIN, 2)) AS net_margin_left,
  COUNTIF(GROSS_MARGIN != ROUND(GROSS_MARGIN, 2)) AS gross_margin_left,
  COUNTIF(CALCULATED_MARGIN != ROUND(CALCULATED_MARGIN, 2)) AS calc_margin_left,
  ROUND(SUM(MARGIN), 2) AS sum_margin_now,
  (SELECT ROUND(SUM(MARGIN), 2) FROM `cynetdatabase.rr_project_data.bkp_20261210_runrate_margin_round`) AS sum_margin_before,
  COUNT(*) AS rows_now
FROM `cynetdatabase.rr_project_data.all_CS_data_runrate`;
