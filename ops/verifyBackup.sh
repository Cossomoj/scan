#!/bin/bash
# Run on the Docker host. Never mount the live database or a writable data volume.
set -euo pipefail
dir=$(docker volume inspect list-sign_sign_data --format '{{.Mountpoint}}')
test -f "$dir/yandex-backup-key"
test -f "$dir/yandex-backup-config"
docker run -i --rm --read-only --memory 512m --cpus .45 --cap-drop ALL --security-opt no-new-privileges \
  --network list-sign_internal --tmpfs /tmp:rw,noexec,nosuid,nodev,size=80m,mode=1777 \
  --mount "type=bind,source=$dir/yandex-backup-key,target=/check/yandex-backup-key,readonly" \
  --mount "type=bind,source=$dir/yandex-backup-config,target=/check/yandex-backup-config,readonly" \
  "${1:-list-sign-app}" node --input-type=module <<'JS'
import express from 'express';
import {setupYandexBackup} from './server/yandexBackup.js';
const service=setupYandexBackup(express(),{dataDir:'/check',schedule:false,auth:(_,r)=>r.end()});
try{
  const verified=await service.verifyLatest();
  console.log('Verified encrypted backup, checksum and SQLite integrity',verified);
}catch{
  console.error('Backup check failed');
  process.exitCode=1;
}finally{service.close()}
JS
