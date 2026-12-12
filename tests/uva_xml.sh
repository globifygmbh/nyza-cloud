#!/usr/bin/env bash
# UVA as XML for FinanzOnline: the file validates against the official BMF schema (U30 ab 07/2026,
# tests/fixtures), carries the right Kennzahlen, leaves 0 % out with a hint, and refuses without Steuernummer.
# Throwaway copy of cloud/ with its own DB on 127.0.0.1:8786. Run: bash tests/uva_xml.sh
set -euo pipefail
SRC="$(cd "$(dirname "$0")/../cloud" && pwd)"
XSD="$(cd "$(dirname "$0")" && pwd)/fixtures/BMF_U30_07_2026.xsd"
TMP="$(mktemp -d)"
DB=nyza_uvatest
PORT=8786
B="http://127.0.0.1:$PORT"
fail=0
cleanup() { [ -n "${PID:-}" ] && kill "$PID" 2>/dev/null || true; mysql -uroot -e "DROP DATABASE IF EXISTS $DB" || true; rm -rf "$TMP"; }
trap cleanup EXIT

cp -R "$SRC" "$TMP/cloud"; cd "$TMP/cloud"; rm -rf storage
sed -i.bak 's/WHERE id = (SELECT MAX(id) FROM companies);/WHERE id = (SELECT m FROM (SELECT MAX(id) m FROM companies) t);/' migrations/mysql/034_companies.sql
sed -e "s/'name'    => 'nyza'/'name'    => '$DB'/" -e "s/'user'    => 'nyza'/'user'    => 'root'/" \
    -e "s/'pass'    => 'CHANGE_ME'/'pass'    => ''/" -e "s/CHANGE_ME_use_a_random/uvatest_secret_abcdefghijklmnopqrstuvwxyz0123456789/" config.example.php > config.php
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
CID=$(q "SELECT MIN(id) FROM companies")
check "without a Steuernummer there is no file" no_tax_number "$(curl -s "${A[@]}" "$B/api/reports/uva-xml?year=2026&month=11" | php -r 'echo json_decode(stream_get_contents(STDIN),true)["code"] ?? "";')"
curl -s "${A[@]}" -X PUT -d '{"tax_number":"12 345/6789"}' $B/api/companies/$CID/profile >/dev/null
q "INSERT INTO documents (id, user_id, company_id, type, number, status, doc_date, net, tax, gross) VALUES (900, 1, $CID, 'invoice', 'RE-1', 'open', '2026-11-10', 1300, 210, 1510)"
q "INSERT INTO document_items (document_id, description, quantity, unit, unit_price_net, tax_rate) VALUES (900, 'Dreh', 1, 'Stk', 1000, 20), (900, 'Buch', 1, 'Stk', 100, 10), (900, 'Leistung EU (Reverse Charge)', 1, 'Stk', 200, 0)"
q "INSERT INTO expenses (user_id, company_id, exp_date, vendor, net, tax_rate, tax, gross, deductible, paid_at) VALUES (1, $CID, '2026-11-05', 'Foto Haas', 100, 20, 20, 120, 1, '2026-11-05'), (1, $CID, '2026-11-06', 'Essen', 50, 10, 5, 55, 0, '2026-11-06')"
curl -s "${A[@]}" -D "$TMP/h.txt" -o "$TMP/u30.xml" "$B/api/reports/uva-xml?year=2026&month=11"
check "the file validates against the BMF schema" ok "$(xmllint --noout --schema "$XSD" "$TMP/u30.xml" 2>/dev/null && echo ok || echo invalid)"
x() { xmllint --xpath "string($1)" "$TMP/u30.xml"; }
check "period" "2026-11 2026-11" "$(x //ZRVON) $(x //ZRBIS)"
check "Steuernummer as FASTNR" 123456789 "$(x //FASTNR)"
check "KZ 022 = 20 % base" 1000.00 "$(x //KZ022)"
check "KZ 029 = 10 % base" 100.00 "$(x //KZ029)"
check "KZ 000 = taxable total (0 % left out)" 1100.00 "$(x //KZ000)"
check "KZ 060 = only deductible input tax" 20.00 "$(x //KZ060)"
check "no empty Kennzahlen (zero is not allowed)" 0 "$(grep -c '<KZ006' "$TMP/u30.xml")"
check "the 0 % part is pointed out" 1 "$(grep -ci 'x-uva-hinweis: 200' "$TMP/h.txt")"
check "a whole year is refused (UVA is monthly or quarterly)" 422 "$(code "${A[@]}" "$B/api/reports/uva-xml?year=2026")"
curl -s "${A[@]}" -o "$TMP/q.xml" "$B/api/reports/uva-xml?year=2026&quarter=4"
check "a quarter works too" "2026-10 2026-12 ok" "$(xmllint --xpath 'string(//ZRVON)' "$TMP/q.xml") $(xmllint --xpath 'string(//ZRBIS)' "$TMP/q.xml") $(xmllint --noout --schema "$XSD" "$TMP/q.xml" 2>/dev/null && echo ok)"
check "the Auswertung itself still answers (month, quarter, year)" "200 200 200" "$(code "${A[@]}" "$B/api/reports?year=2026&month=11") $(code "${A[@]}" "$B/api/reports?year=2026&quarter=4") $(code "${A[@]}" "$B/api/reports?year=2026")"
check "and its UVA figures match the file" "1100 1000" "$(curl -s "${A[@]}" "$B/api/reports?year=2026&month=11" | php -r '$d=json_decode(stream_get_contents(STDIN),true); $r=array_column($d["income_by_rate"], "net", "rate"); echo ($r["20"] ?? 0) + ($r["10"] ?? 0), " ", $r["20"] ?? 0;')"
exit $fail
