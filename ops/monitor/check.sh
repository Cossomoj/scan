#!/bin/bash
# Host-side project check. No Docker socket in any application container.
set -eu
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
problem=0
alert() { printf '<3>kontorka %s\n' "$1"; problem=1; }
for name in list-sign-app-1 list-sign-pdf-worker-1 list-sign-converter-1 list-sign-signature-processor-1 kontorka-waf-engine-1; do
  status=$(docker inspect --type container -f '{{.State.Health.Status}}' "$name" 2>/dev/null || true)
  if [[ "$status" != healthy ]]; then alert "health:$name"; fi
done
host=xn--80ataleboo.xn--p1ai
for path in /api/health /admin; do
  status=$(curl --silent --max-time 8 --noproxy '*' --resolve "$host:443:127.0.0.1" --output /dev/null --write-out '%{http_code}' "https://$host$path" || true)
  if [[ "$status" != 200 ]]; then alert "https:$path"; fi
done
if ! docker exec list-sign-app-1 node --input-type=module -e 'import {backupHealthy} from "./server/yandexBackup.js";process.exit(backupHealthy(process.env.DATA_DIR)?0:1)' >/dev/null 2>&1; then
  alert 'backup:check-last-success-or-size'
fi
if [[ $(df -P /opt/list-sign | awk 'END {print $5+0}') -ge 85 ]]; then alert 'disk:high-usage'; fi
# Count only constant markers. Never relay raw logs, IP addresses or request parameters.
if ! docker logs --since 5m --tail 2000 list-sign-app-1 2>&1 | awk '
  /backup_folder_public|appsec_unavailable|request_failed|assets_rate_limit|YooKassa .*failed|YooKassa .*manual|YooKassa .*rejected|YooKassa .*timed out/ { faults++ }
  /request_guard/ { guard++ }
  /admin.request/ && /"status":(401|403|429)/ { login++ }
  END { if (faults>0 || guard>=40 || login>=5) exit 1 }
'; then alert 'events:review-application-log'; fi
exit "$problem"
