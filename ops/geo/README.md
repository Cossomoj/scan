# Локальная база стран для статистики WAF

[IP Geolocation by DB-IP](https://db-ip.com). [DB-IP IP to Country Lite](https://db-ip.com/db/download/ip-to-country-lite) опубликована по лицензии [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). [Исходный CSV](https://db-ip.com/db/format/ip-to-country-lite/csv.html) преобразуется в двоичный индекс IPv4 и IPv6. На каждой странице с результатами нужны ссылка на DB-IP, указание лицензии и отметка о преобразовании. Страна определяется приблизительно и относится к сетевому адресу. Код `ZZ` означает, что страна неизвестна.

## Установка на хосте с systemd

Запустить из корня проекта с правами администратора. Требуется Python 3.9 или новее с системным хранилищем корневых сертификатов. Ключ API не требуется.

```sh
install -d -m 0755 /opt/kontorka-geo
install -m 0644 ops/geo/update.py /opt/kontorka-geo/update.py
install -m 0644 ops/geo/kontorka-geo.service ops/geo/kontorka-geo.timer /etc/systemd/system/
systemctl daemon-reload
systemctl start kontorka-geo.service
systemctl enable --now kontorka-geo.timer
systemctl list-timers kontorka-geo.timer
journalctl -u kontorka-geo.service -n 10 --no-pager
```

При первом запуске [systemd создаёт каталог состояния](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html) для динамического пользователя. После успешного запуска подключить `/var/lib/kontorka-geo` целиком как [каталог только для чтения](https://docs.docker.com/engine/storage/bind-mounts/) в контейнер, которому нужна геолокация. При замене отдельного файла его старый дескриптор остаётся привязан к прежней версии. Проверить чтение `country.bin` от имени процесса контейнера. Другим проектам доступ к каталогу не требуется.

## Подключение к Конторке

Подготовить каталоги до применения `ops/production.override.yaml`. Для контейнеров проекта используется UID 1000.

```sh
test -s /var/lib/kontorka-geo/country.bin
install -d -m 0700 /var/lib/kontorka-waf
install -d -m 0700 -o 1000 -g 1000 /var/lib/kontorka-waf/settings /var/lib/kontorka-waf/status
docker compose -p list-sign -f compose.yaml -f ops/production.override.yaml config -q
```

Файл `settings/geo.json` записывает приложение. Шлюз читает его и публикует действующие правила и дату базы в `status/geo-status.json`. Каждый контейнер читает каталог соседа только для сверки. Отсутствие файла настроек включает оба ограничения. Проверяйте состояние в «Защита WAF» и по полям `ready`, `degraded`, `month`, `blocked` и времени `at` в миллисекундах Unix. Состояние старше 75 секунд считается неподтверждённым. Обновите также скрипты монитора из `ops/monitor`.

Для аварийного восстановления доступа при смене страны администратора оператор сервера может временно снять оба ограничения. Сохраните прежний файл настроек в закрытом каталоге, если он существует. Команды ниже заменяют только правила этого проекта. После входа задайте нужные ограничения в кабинете.

```sh
set -eu
umask 077
dir=/var/lib/kontorka-waf/settings
tmp=$(mktemp "$dir/.geo.XXXXXX")
printf '{"revision":"%s","blocked":[]}\n' "$(cat /proc/sys/kernel/random/uuid)" > "$tmp"
chown 1000:1000 "$tmp"
mv -f "$tmp" "$dir/geo.json"
```

## Обновление и формат

Таймер проверяет страницу DB-IP ежедневно в промежутке 04:45–05:15 по Москве и после пропущенного запуска. При целой структуре индекса за тот же месяц архив повторно не загружается. Обновляющий процесс использует HTTPS только для страницы версии на `db-ip.com` и месячного архива на `download.db-ip.com`. Адреса посетителей остаются в локальной системе.

Контрольная сумма SHA-1 на странице относится к распакованному CSV. Она позволяет обнаружить ошибки загрузки, но не является цифровой подписью источника. Проверяются размер архива и распакованных данных, число записей, границы и порядок диапазонов. При сбое рабочий файл остаётся на месте до следующей попытки. Внеплановая проверка запускается командой `systemctl start kontorka-geo.service`.

Первые 128 байт `country.bin` содержат ASCII JSON с полями `version` (1), `month` (ГГГГ-ММ), `v4` и `v6` (число диапазонов). Остаток заголовка заполнен пробелами. Сначала идут 10-байтные записи IPv4, затем 34-байтные IPv6. Каждая запись содержит два адреса в сетевом порядке байтов и двухбуквенный код страны ASCII. Обе границы входят в диапазон.

Для проверки без сети выполнить `python3 -B -m unittest discover -s ops/geo -v`.
