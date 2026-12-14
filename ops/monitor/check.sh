#!/bin/bash
# Host-side project check. No Docker socket in any application container.
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 077
exec 9>/var/lib/kontorka-monitor/monitor.lock
flock -n 9 || exit 0
dir=/opt/list-sign-monitor
alerts=()
check_container() {
  local status
  status=$(timeout 3s docker inspect --type container -f '{{.State.Health.Status}}' "$1" 2>/dev/null || true)
  if [[ "$status" != healthy ]]; then alerts+=("$2"); fi
}
check_container list-sign-app-1 health_app
check_container list-sign-pdf-worker-1 health_pdf
check_container list-sign-converter-1 health_converter
check_container list-sign-signature-processor-1 health_signature
check_container kontorka-waf-engine-1 health_waf
check_container list-sign-gateway-1 health_edge
if [[ "${KONTORKA_CHECK_CRS:-0}" == 1 ]]; then check_container kontorka-crs-engine-1 health_crs; fi
host=xn--80ataleboo.xn--p1ai
for path in /api/health /admin; do
  status=$(curl --disable --silent --max-time 8 --noproxy '*' --resolve "$host:443:127.0.0.1" --output /dev/null --write-out '%{http_code}' "https://$host$path" || true)
  if [[ "$status" != 200 ]]; then
    if [[ "$path" == /admin ]]; then alerts+=(https_admin); else alerts+=(https_api); fi
  fi
done
if ! timeout 6s docker exec list-sign-app-1 node --input-type=module -e 'import {backupHealthy} from "./server/yandexBackup.js";process.exit(backupHealthy(process.env.DATA_DIR)?0:1)' >/dev/null 2>&1; then
  alerts+=(backup)
fi
if ! df -P /opt/list-sign | awk 'END {exit !($5+0<85 && NR>1)}'; then alerts+=(disk); fi
rc=0
/usr/bin/python3 -B -E -s "$dir/aggregate.py" "${alerts[@]}" || rc=$?
# Report unhealthy checks too. Never send a stale snapshot after a failed aggregation.
if [[ "${1:-}" == --notify && "$rc" -le 1 ]]; then
  /usr/bin/python3 -B -E -s "$dir/notify.py" || rc=1
fi
exit "$rc"
