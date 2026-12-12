#!/usr/bin/env bash
# Calendar subscription + free reminders: the secret webcal feed (valid iCalendar, alarms from
# each event's reminder, renewable link) and the push reminder firing at the chosen time.
# Throwaway copy of cloud/ with its own DB on 127.0.0.1:8796. Run: bash tests/calendar_feed.sh
set -euo pipefail
SRC="$(cd "$(dirname "$0")/../cloud" && pwd)"
TMP="$(mktemp -d)"
DB=nyza_caltest
PORT=8796
B="http://127.0.0.1:$PORT"
fail=0
cleanup() { [ -n "${PID:-}" ] && kill "$PID" 2>/dev/null || true; mysql -uroot -e "DROP DATABASE IF EXISTS $DB" || true; rm -rf "$TMP"; }
trap cleanup EXIT

cp -R "$SRC" "$TMP/cloud"; cd "$TMP/cloud"; rm -rf storage
sed -i.bak 's/WHERE id = (SELECT MAX(id) FROM companies);/WHERE id = (SELECT m FROM (SELECT MAX(id) m FROM companies) t);/' migrations/mysql/034_companies.sql
sed -e "s/'name'    => 'nyza'/'name'    => '$DB'/" -e "s/'user'    => 'nyza'/'user'    => 'root'/" \
    -e "s/'pass'    => 'CHANGE_ME'/'pass'    => ''/" -e "s/CHANGE_ME_use_a_random/caltest_secret_abcdefghijklmnopqrstuvwxyz0123456789/" config.example.php > config.php
mkdir -p storage/files storage/temp
mysql -uroot -e "DROP DATABASE IF EXISTS $DB; CREATE DATABASE $DB CHARACTER SET utf8 COLLATE utf8_unicode_ci;"
cat > seed.php <<EOF
<?php
require __DIR__.'/vendor/autoload.php';
putenv('DB_NAME=$DB');
\$pdo = Nyza\Database::pdo();
\$pdo->exec("INSERT IGNORE INTO workspaces (id, name) VALUES (1, 'T')");
\$pdo->prepare("INSERT INTO users (email,name,password_hash,role,active,is_primary,workspace_id) VALUES ('o@t.local','O',?,'admin',1,1,1)")->execute([password_hash('pw12345678', PASSWORD_DEFAULT)]);
EOF
php -d display_errors=0 seed.php
php -d display_errors=0 -S 127.0.0.1:$PORT index.php >/dev/null 2>&1 & PID=$!
sleep 1

check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected $2, got $3"; fail=1; fi; }
q() { mysql -uroot -N "$DB" -e "$1"; }
T=$(curl -s -X POST -H 'Content-Type: application/json' -d '{"email":"o@t.local","password":"pw12345678"}' $B/api/auth/login | php -r 'echo json_decode(stream_get_contents(STDIN),true)["token"];')
A=(-H "Authorization: Bearer $T" -H 'Content-Type: application/json')
ev() { curl -s "${A[@]}" -X POST -d "$1" $B/api/calendar/events | php -r '$d=json_decode(stream_get_contents(STDIN),true); echo $d["event"]["id"] . " " . json_encode($d["event"]["remind_min"]);'; }

read -r E1 R1 <<<"$(ev '{"title":"Dreh Peak, Halle 3","starts_at":"2027-01-14 10:00","ends_at":"2027-01-14 14:00","location":"Wien; Halle 3","note":"Kamera A + B mitnehmen. Parken hinten beim Lieferanteneingang, Ansprechpartner vor Ort ist Herr Müller, Telefon steht im Kontakt."}')"
read -r E2 R2 <<<"$(ev '{"title":"Messe","all_day":1,"starts_at":"2027-01-20","ends_at":"2027-01-21 23:59"}')"
read -r E3 R3 <<<"$(ev '{"title":"Abgabe","starts_at":"2027-01-15 09:00","ends_at":"2027-01-15 09:30","remind_min":1440}')"
check "timed events keep 15 min by default" 15 "$R1"
check "all-day events have no reminder by default" null "$R2"
check "the reminder is free to choose" 1440 "$R3"

P=$(curl -s "${A[@]}" $B/api/calendar/feed-link | php -r 'echo json_decode(stream_get_contents(STDIN),true)["path"];')
curl -s -o feed.ics -w '%{http_code} %{content_type}' "$B$P" > head.txt
check "feed answers without login" "200 text/calendar; charset=utf-8" "$(cat head.txt)"
check "all three events are in it" 3 "$(grep -c 'BEGIN:VEVENT' feed.ics)"
check "15 min alarm" 1 "$(grep -c 'TRIGGER:-PT15M' feed.ics)"
check "1 day alarm" 1 "$(grep -c 'TRIGGER:-PT1440M' feed.ics)"
check "no alarm on the all-day event" 2 "$(grep -c 'BEGIN:VALARM' feed.ics)"
check "all-day end date is exclusive" 1 "$(grep -c 'DTEND;VALUE=DATE:20270122' feed.ics)"
check "times stay as entered (floating)" 1 "$(grep -c 'DTSTART:20270114T100000' feed.ics)"
check "commas and semicolons escaped" 1 "$(grep -c 'LOCATION:Wien\\; Halle 3' feed.ics)"
check "no line longer than 75 bytes (folded)" 0 "$(tr -d '\r' < feed.ics | awk 'length($0) > 75' | wc -l | tr -d ' ')"
check "lines end with CRLF" "$(wc -l < feed.ics | tr -d ' ')" "$(grep -c $'\r$' feed.ics)"
BAD=$(echo "$P" | sed -E 's#/[a-f0-9]{32}\.ics#/0123456789abcdef0123456789abcdef.ics#')
check "a wrong token is refused" 404 "$(curl -s -o /dev/null -w '%{http_code}' "$B$BAD")"
P2=$(curl -s "${A[@]}" -X POST -d '{}' $B/api/calendar/feed-link/reset | php -r 'echo json_decode(stream_get_contents(STDIN),true)["path"];')
check "after renewing, the old link is dead" 404 "$(curl -s -o /dev/null -w '%{http_code}' "$B$P")"
check "and the new one works" 200 "$(curl -s -o /dev/null -w '%{http_code}' "$B$P2")"

# Push reminder at the chosen time: an event in 1 day with "1 day before" is due now, one with 15 min is not.
SOON=$(date -v+1d -v+1M '+%Y-%m-%d %H:%M:00' 2>/dev/null || date -d '+1 day +1 min' '+%Y-%m-%d %H:%M:00')
q "UPDATE calendar_events SET starts_at='$SOON', ends_at='$SOON', remind_min=1440 WHERE id=$E3; UPDATE calendar_events SET starts_at='$SOON', ends_at='$SOON' WHERE id=$E1"
php -d display_errors=0 -r 'require "vendor/autoload.php"; putenv("DB_NAME='$DB'"); Nyza\Config::load("config.php"); $m = new ReflectionMethod(Nyza\Routes\PushRoutes::class, "checkCalendar"); $m->setAccessible(true); $m->invoke(null, 1, date("Y-m-d H:i:s", time() + 120));' 2>/dev/null
check "'1 day before' fires a day ahead" 1 "$(q "SELECT COUNT(*) FROM push_sent WHERE dedup_key LIKE 'cal:$E3:%'")"
check "'15 min before' does not fire a day ahead" 0 "$(q "SELECT COUNT(*) FROM push_sent WHERE dedup_key LIKE 'cal:$E1:%'")"
exit $fail
