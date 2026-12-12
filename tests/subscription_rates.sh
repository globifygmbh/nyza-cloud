#!/usr/bin/env bash
# Abos as installments: after the last of N rates (or past the end date) no new period opens and
# the Abo is finished; the invoice says "Rate 2 von 3".
# Throwaway copy of cloud/ with its own DB on 127.0.0.1:8792. Run: bash tests/subscription_rates.sh
set -euo pipefail
SRC="$(cd "$(dirname "$0")/../cloud" && pwd)"
TMP="$(mktemp -d)"
DB=nyza_ratetest
PORT=8792
B="http://127.0.0.1:$PORT"
fail=0
cleanup() { [ -n "${PID:-}" ] && kill "$PID" 2>/dev/null || true; mysql -uroot -e "DROP DATABASE IF EXISTS $DB" || true; rm -rf "$TMP"; }
trap cleanup EXIT

cp -R "$SRC" "$TMP/cloud"; cd "$TMP/cloud"; rm -rf storage
sed -i.bak 's/WHERE id = (SELECT MAX(id) FROM companies);/WHERE id = (SELECT m FROM (SELECT MAX(id) m FROM companies) t);/' migrations/mysql/034_companies.sql
sed -e "s/'name'    => 'nyza'/'name'    => '$DB'/" -e "s/'user'    => 'nyza'/'user'    => 'root'/" \
    -e "s/'pass'    => 'CHANGE_ME'/'pass'    => ''/" -e "s/CHANGE_ME_use_a_random/ratetest_secret_abcdefghijklmnopqrstuvwxyz0123456789/" config.example.php > config.php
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
q() { mysql -uroot -N --default-character-set=utf8mb4 "$DB" -e "$1"; }
T=$(curl -s -X POST -H 'Content-Type: application/json' -d '{"email":"o@t.local","password":"pw12345678"}' $B/api/auth/login | php -r 'echo json_decode(stream_get_contents(STDIN),true)["token"];')
A=(-H "Authorization: Bearer $T" -H 'Content-Type: application/json')
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
j() { php -r '$d=json_decode(stream_get_contents(STDIN),true); echo '"$1"';'; }
S=$(curl -s "${A[@]}" -X POST -d '{"name":"Imagefilm","interval_unit":"monthly","net_price":100,"tax_rate":20,"start_date":"2026-01-01","max_periods":3}' $B/api/subscriptions | j '$d["subscription"]["id"]')
open() { q "SELECT id FROM subscription_periods WHERE subscription_id=$S AND paid_at IS NULL ORDER BY id DESC LIMIT 1"; }
curl -s "${A[@]}" -X POST -d '{}' $B/api/periods/$(open)/mark-paid >/dev/null
P2=$(open)
check "rate 2 opens after rate 1 is paid" "2026-02-01" "$(q "SELECT due_date FROM subscription_periods WHERE id=$P2")"
DOC=$(curl -s "${A[@]}" -X POST -d '{}' $B/api/periods/$P2/invoice | j '$d["invoice_id"]')
check "the invoice says which rate it is" "Imagefilm — Rate 2 von 3" "$(q "SELECT description FROM document_items WHERE document_id=$DOC")"
curl -s "${A[@]}" -X POST -d '{}' $B/api/periods/$P2/mark-paid >/dev/null
curl -s "${A[@]}" -X POST -d '{}' $B/api/periods/$(open)/mark-paid >/dev/null
check "after the 3rd rate no 4th opens" 3 "$(q "SELECT COUNT(*) FROM subscription_periods WHERE subscription_id=$S")"
check "and the Abo is finished" 0 "$(q "SELECT active FROM subscriptions WHERE id=$S")"
S2=$(curl -s "${A[@]}" -X POST -d '{"name":"Wartung","interval_unit":"monthly","net_price":50,"tax_rate":20,"start_date":"2026-01-01","end_date":"2026-02-15"}' $B/api/subscriptions | j '$d["subscription"]["id"]')
o2() { q "SELECT id FROM subscription_periods WHERE subscription_id=$S2 AND paid_at IS NULL ORDER BY id DESC LIMIT 1"; }
curl -s "${A[@]}" -X POST -d '{}' $B/api/periods/$(o2)/mark-paid >/dev/null
curl -s "${A[@]}" -X POST -d '{}' $B/api/periods/$(o2)/mark-paid >/dev/null
check "an end date stops it (no March period)" "2 0" "$(q "SELECT COUNT(*) FROM subscription_periods WHERE subscription_id=$S2") $(q "SELECT active FROM subscriptions WHERE id=$S2")"
S3=$(curl -s "${A[@]}" -X POST -d '{"name":"Hosting","interval_unit":"monthly","net_price":10,"tax_rate":20,"start_date":"2026-01-01"}' $B/api/subscriptions | j '$d["subscription"]["id"]')
for i in 1 2 3 4; do curl -s "${A[@]}" -X POST -d '{}' $B/api/periods/$(q "SELECT id FROM subscription_periods WHERE subscription_id=$S3 AND paid_at IS NULL LIMIT 1")/mark-paid >/dev/null; done
check "an Abo without end keeps going" "5 1" "$(q "SELECT COUNT(*) FROM subscription_periods WHERE subscription_id=$S3") $(q "SELECT active FROM subscriptions WHERE id=$S3")"
exit $fail
