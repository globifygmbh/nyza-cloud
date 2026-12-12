#!/usr/bin/env bash
# Notification centre: only the FIRST open and the FIRST download of a link show up, invoices due
# within 2 days or overdue (not drafts, not paid, not later ones), and read/unread.
# Throwaway copy of cloud/ with its own DB on 127.0.0.1:8795. Run: bash tests/notifications.sh
set -euo pipefail
SRC="$(cd "$(dirname "$0")/../cloud" && pwd)"
TMP="$(mktemp -d)"
DB=nyza_notiftest
PORT=8795
B="http://127.0.0.1:$PORT"
fail=0
cleanup() { [ -n "${PID:-}" ] && kill "$PID" 2>/dev/null || true; mysql -uroot -e "DROP DATABASE IF EXISTS $DB" || true; rm -rf "$TMP"; }
trap cleanup EXIT

cp -R "$SRC" "$TMP/cloud"; cd "$TMP/cloud"; rm -rf storage
sed -i.bak 's/WHERE id = (SELECT MAX(id) FROM companies);/WHERE id = (SELECT m FROM (SELECT MAX(id) m FROM companies) t);/' migrations/mysql/034_companies.sql
sed -e "s/'name'    => 'nyza'/'name'    => '$DB'/" -e "s/'user'    => 'nyza'/'user'    => 'root'/" \
    -e "s/'pass'    => 'CHANGE_ME'/'pass'    => ''/" -e "s/CHANGE_ME_use_a_random/notiftest_secret_abcdefghijklmnopqrstuvwxyz0123456789/" config.example.php > config.php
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
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
q() { mysql -uroot -N "$DB" -e "$1"; }
N() { curl -s "${A[@]}" $B/api/notifications | php -r '$d=json_decode(stream_get_contents(STDIN),true); echo '"$1"';'; }

FID=$(curl -s "${A[@]}" -X POST -d '{"name":"Hochzeit Müller","kind":"normal","tone":"blue"}' $B/api/folders | php -r 'echo json_decode(stream_get_contents(STDIN),true)["folder"]["id"];')
SID=$(curl -s "${A[@]}" -X POST -d '{"folder_id":'$FID'}' $B/api/shares | php -r '$d=json_decode(stream_get_contents(STDIN),true); echo $d["share"]["id"] ?? $d["id"];')
q "INSERT INTO share_events (share_id, type, created_at) VALUES ($SID,'view',UTC_TIMESTAMP() - INTERVAL 2 HOUR), ($SID,'view',UTC_TIMESTAMP() - INTERVAL 1 HOUR), ($SID,'zip',UTC_TIMESTAMP() - INTERVAL 50 MINUTE), ($SID,'download',UTC_TIMESTAMP() - INTERVAL 10 MINUTE)"
d() { date -v"$1"d +%Y-%m-%d 2>/dev/null || date -d "$1 days" +%Y-%m-%d; }
# Payment term 14 days: doc_date today-13 → due tomorrow; today-20 → overdue; today-5 → due in 9 days.
inv() { q "INSERT INTO documents (user_id, type, number, status, doc_date, gross, paid_at) VALUES (1,'invoice','$1','$2','$3',100,$4)"; }
inv RE-SOON open "$(d -13)" NULL
inv RE-LATE open "$(d -20)" NULL
inv RE-LATER open "$(d -5)" NULL
inv RE-PAID open "$(d -20)" "NOW()"
inv RE-DRAFT draft "$(d -20)" NULL

check "two opens count once" 1 "$(N 'count(array_filter($d["items"], fn($i) => $i["kind"] === "open"))')"
check "ZIP and download count once" 1 "$(N 'count(array_filter($d["items"], fn($i) => $i["kind"] === "download"))')"
check "the first open is the one shown" "„Hochzeit Müller“ wurde zum ersten Mal geöffnet" "$(N 'implode("", array_map(fn($i) => $i["title"], array_filter($d["items"], fn($i) => $i["kind"] === "open")))')"
check "invoice due tomorrow shows" "Rechnung RE-SOON ist am $(date -v+1d +%d.%m. 2>/dev/null || date -d '+1 day' +%d.%m.) fällig" "$(N 'implode("", array_map(fn($i) => $i["title"], array_filter($d["items"], fn($i) => $i["kind"] === "due")))')"
check "overdue invoice shows" "Rechnung RE-LATE ist überfällig" "$(N 'implode("", array_map(fn($i) => $i["title"], array_filter($d["items"], fn($i) => $i["kind"] === "overdue")))')"
check "nothing about invoices due later, paid ones or drafts" 4 "$(N 'count($d["items"])')"
check "all unread at first" 4 "$(N '$d["unread"]')"
curl -s "${A[@]}" -X POST -d '{}' $B/api/notifications/seen >/dev/null
check "opening the bell marks them read" 0 "$(N '$d["unread"]')"
q "INSERT INTO share_events (share_id, type, created_at) VALUES ($SID,'view',UTC_TIMESTAMP())"
check "a later open is not a new notification" 0 "$(N '$d["unread"]')"
exit $fail
