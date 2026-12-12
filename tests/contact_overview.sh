#!/usr/bin/env bash
# Customer page: overview totals (paid, open, overdue, hours), tasks linked to a customer,
# and no linking or viewing customers of another Kontogruppe.
# Throwaway copy of cloud/ with its own DB on 127.0.0.1:8794. Run: bash tests/contact_overview.sh
set -euo pipefail
SRC="$(cd "$(dirname "$0")/../cloud" && pwd)"
TMP="$(mktemp -d)"
DB=nyza_contacttest
PORT=8794
B="http://127.0.0.1:$PORT"
fail=0
cleanup() { [ -n "${PID:-}" ] && kill "$PID" 2>/dev/null || true; mysql -uroot -e "DROP DATABASE IF EXISTS $DB" || true; rm -rf "$TMP"; }
trap cleanup EXIT

cp -R "$SRC" "$TMP/cloud"; cd "$TMP/cloud"; rm -rf storage
sed -i.bak 's/WHERE id = (SELECT MAX(id) FROM companies);/WHERE id = (SELECT m FROM (SELECT MAX(id) m FROM companies) t);/' migrations/mysql/034_companies.sql
sed -e "s/'name'    => 'nyza'/'name'    => '$DB'/" -e "s/'user'    => 'nyza'/'user'    => 'root'/" \
    -e "s/'pass'    => 'CHANGE_ME'/'pass'    => ''/" -e "s/CHANGE_ME_use_a_random/contacttest_secret_abcdefghijklmnopqrstuvwxyz0123456789/" config.example.php > config.php
mkdir -p storage/files storage/temp
mysql -uroot -e "DROP DATABASE IF EXISTS $DB; CREATE DATABASE $DB CHARACTER SET utf8 COLLATE utf8_unicode_ci;"
cat > seed.php <<EOF
<?php
require __DIR__.'/vendor/autoload.php';
putenv('DB_NAME=$DB');
\$pdo = Nyza\Database::pdo();
\$pdo->exec("INSERT IGNORE INTO workspaces (id, name) VALUES (1, 'T')");
\$pdo->exec("INSERT IGNORE INTO workspaces (id, name) VALUES (2, 'Andere')");
\$h = password_hash('pw12345678', PASSWORD_DEFAULT);
\$pdo->prepare("INSERT INTO users (email,name,password_hash,role,active,is_primary,workspace_id) VALUES ('o@t.local','O',?,'admin',1,1,1), ('x@t.local','X',?,'admin',1,0,2)")->execute([\$h, \$h]);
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
X=$(curl -s -X POST -H 'Content-Type: application/json' -d '{"email":"x@t.local","password":"pw12345678"}' $B/api/auth/login | php -r 'echo json_decode(stream_get_contents(STDIN),true)["token"];')
XA=(-H "Authorization: Bearer $X" -H 'Content-Type: application/json')
C=$(curl -s "${A[@]}" -X POST -d '{"kind":"company","name":"Peak GmbH","is_customer":1}' $B/api/contacts | php -r 'echo json_decode(stream_get_contents(STDIN),true)["contact"]["id"];')
CO=$(q "SELECT company_id FROM contacts WHERE id=$C")
q "INSERT INTO documents (user_id, company_id, contact_id, type, number, status, doc_date, gross, paid_at) VALUES (1,$CO,$C,'invoice','RE-1','open','2026-01-01',100,NOW()), (1,$CO,$C,'invoice','RE-2','open','2026-01-01',250,NULL), (1,$CO,$C,'invoice','RE-3','open',CURDATE(),40,NULL), (1,$CO,$C,'invoice','RE-4','draft','2026-01-01',999,NULL)"
q "INSERT INTO time_entries (user_id, workspace_id, contact_id, task, started_at, ended_at) VALUES (1,1,$C,'Dreh','2026-01-02 08:00:00','2026-01-02 10:30:00')"
T1=$(curl -s "${A[@]}" -X POST -d '{"title":"Rohschnitt","contact_id":'$C'}' $B/api/tasks | php -r 'echo json_encode(json_decode(stream_get_contents(STDIN),true)["task"]["contact_name"]);')
check "a task can belong to a customer" '"Peak GmbH"' "$T1"
O() { curl -s "${A[@]}" $B/api/contacts/$C/overview | php -r '$d=json_decode(stream_get_contents(STDIN),true); echo '"$1"';'; }
check "paid total" 100 "$(O '$d["totals"]["paid"]')"
check "open total (not drafts)" 290 "$(O '$d["totals"]["open"]')"
check "overdue part" 250 "$(O '$d["totals"]["overdue"]')"
check "hours in minutes" 150 "$(O '$d["totals"]["minutes"]')"
check "the task shows on the customer page" Rohschnitt "$(O '$d["tasks"][0]["title"]')"
T2=$(curl -s "${XA[@]}" -X POST -d '{"title":"Fremd","contact_id":'$C'}' $B/api/tasks | php -r 'echo json_encode(json_decode(stream_get_contents(STDIN),true)["task"]["contact_id"]);')
check "another group can't link this customer" null "$T2"
check "another group can't open the customer page" 404 "$(code "${XA[@]}" $B/api/contacts/$C/overview)"
exit $fail
