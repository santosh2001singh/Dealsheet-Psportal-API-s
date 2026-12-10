-- 2026-12-10 (user): ONBOARDING -> BOOKED in all_CS_data_runrate (Health vocabulary has no ONBOARDING;
-- the CEIPAL sync writes BOOKED for a Placed placement whose start date is still in the future).
CREATE TABLE `cynetdatabase.rr_project_data.bkp_20261210_runrate_onboarding` AS
SELECT * FROM `cynetdatabase.rr_project_data.all_CS_data_runrate`
WHERE UPPER(TRIM(PLACEMENT_STATUS)) = 'ONBOARDING';

UPDATE `cynetdatabase.rr_project_data.all_CS_data_runrate`
SET PLACEMENT_STATUS = 'BOOKED'
WHERE UPPER(TRIM(PLACEMENT_STATUS)) = 'ONBOARDING';

SELECT PLACEMENT_STATUS, COUNT(*) AS n
FROM `cynetdatabase.rr_project_data.all_CS_data_runrate`
GROUP BY 1 ORDER BY n DESC;
