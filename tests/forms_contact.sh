#!/usr/bin/env bash
# Forms: "Kontaktdaten anfragen" creates the contact (company or person) and updates it on the next
# submission; with Turnstile keys saved, a submission without a token is refused.
# Throwaway copy of cloud/ with its own DB on 127.0.0.1:8787. Run: bash tests/forms_contact.sh
set -euo pipefail
SRC="$(cd "$(dirname "$0")/../cloud" && pwd)"
TMP="$(mktemp -d)"
DB=nyza_formtest
PORT=8787
B="http://127.0.0.1:$PORT"
fail=0
cleanup() { [ -n "${PID:-}" ] && kill "$PID" 2>/dev/null || true; mysql -uroot -e "DROP DATABASE IF EXISTS $DB" || true; rm -rf "$TMP"; }
trap cleanup EXIT

cp -R "$SRC" "$TMP/cloud"; cd "$TMP/cloud"; rm -rf storage
sed -i.bak 's/WHERE id = (SELECT MAX(id) FROM companies);/WHERE id = (SELECT m FROM (SELECT MAX(id) m FROM companies) t);/' migrations/mysql/034_companies.sql
sed -e "s/'name'    => 'nyza'/'name'    => '$DB'/" -e "s/'user'    => 'nyza'/'user'    => 'root'/" \
    -e "s/'pass'    => 'CHANGE_ME'/'pass'    => ''/" -e "s/CHANGE_ME_use_a_random/formtest_secret_abcdefghijklmnopqrstuvwxyz0123456789/" config.example.php > config.php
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
q() { mysql -uroot -N --default-character-set=utf8mb4 "$DB" -e "$1"; }
F='[{"key":"contact_first","type":"text","label":"Vorname","required":true},{"key":"contact_last","type":"text","label":"Nachname","required":true},{"key":"contact_company","type":"text","label":"Firma"},{"key":"contact_street","type":"text","label":"Straße","required":true},{"key":"contact_zip","type":"text","label":"PLZ","required":true},{"key":"contact_city","type":"text","label":"Ort","required":true},{"key":"contact_email","type":"email","label":"E-Mail"},{"key":"contact_uid","type":"text","label":"UID"}]'
TOK=$(curl -s "${A[@]}" -X POST -d '{"title":"Kontaktdaten","fields":'"$F"',"active":1}' $B/api/forms | php -r '$d=json_decode(stream_get_contents(STDIN),true); echo $d["form"]["token"] ?? "";')
send() { curl -s -o /dev/null -w '%{http_code}' -X POST "$B/api/form/$TOK" "$@"; }
check "the form takes a submission" 201 "$(send -F field_contact_first=Anna -F field_contact_last=Müller -F field_contact_company="Müller Events GmbH" -F field_contact_street="Hauptstraße 1" -F field_contact_zip=1010 -F field_contact_city=Wien -F field_contact_email=anna@mueller.test -F field_contact_uid=ATU12345678)"
check "a company contact is created with the person as contact" "company|Müller Events GmbH|Anna Müller|Hauptstraße 1|1010|Wien|ATU12345678|1" "$(q "SELECT CONCAT_WS('|', kind, name, contact_person, street, zip, city, vat_id, is_customer) FROM contacts WHERE email='anna@mueller.test'")"
send -F field_contact_first=Anna -F field_contact_last=Müller -F field_contact_company="Müller Events GmbH" -F field_contact_street="Neubaugasse 7" -F field_contact_zip=1070 -F field_contact_city=Wien -F field_contact_email=anna@mueller.test >/dev/null
check "the same e-mail updates instead of duplicating" "1 Neubaugasse 7" "$(q "SELECT CONCAT_WS(' ', COUNT(*), MAX(street)) FROM contacts WHERE email='anna@mueller.test'")"
send -F field_contact_first=Max -F field_contact_last=Huber -F field_contact_street="Ring 2" -F field_contact_zip=8010 -F field_contact_city=Graz >/dev/null
check "without a company it's a person" "person|Max Huber" "$(q "SELECT CONCAT_WS('|', kind, name) FROM contacts WHERE city='Graz'")"
check "required fields stay required" 422 "$(send -F field_contact_first=Ohne)"
curl -s "${A[@]}" -X PUT -d '{"site_key":"1x00000000000000000000AA","secret_key":"1x0000000000000000000000000000000AA"}' $B/api/form-settings >/dev/null
check "the public form hands out the site key" "1x00000000000000000000AA" "$(curl -s $B/api/form/$TOK | php -r 'echo json_decode(stream_get_contents(STDIN),true)["form"]["turnstile"] ?? "";')"
check "with spam protection on, no token = refused" 422 "$(send -F field_contact_first=Bot -F field_contact_last=Bot -F field_contact_street=x -F field_contact_zip=1 -F field_contact_city=x)"
curl -s "${A[@]}" -X PUT -d '{"site_key":""}' $B/api/form-settings >/dev/null
check "switching it off removes both keys" "0" "$(q "SELECT COUNT(*) FROM app_kv WHERE k LIKE 'turnstile_%'")"
exit $fail
