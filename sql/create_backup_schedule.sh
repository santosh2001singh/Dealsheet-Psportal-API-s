#!/bin/bash
# One-time: create the nightly scheduled query for the tiered rr_project_data backup.
# Runs every day 07:00 UTC = 2:00 AM EST (3:00 AM EDT).
# bq will print a URL: open it, allow with your Google account, paste the code back here.
set -e
cd "$(dirname "$0")/.."
bq mk --transfer_config \
  --project_id=cynetdatabase \
  --location=US \
  --data_source=scheduled_query \
  --display_name="rr_project_data_tiered_backup" \
  --schedule="every day 07:00" \
  --params="$(python3 -c 'import json;print(json.dumps({"query":open("sql/backup_rr_project_data_tiered.sql").read()}))')"
