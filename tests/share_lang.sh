#!/usr/bin/env bash
# English links: a share or portal switched to English hands "en" to its page (also when expired),
# mails come out in English, German stays the default, and API answers are never cached.
# Throwaway copy of cloud/ with its own DB on 127.0.0.1:8785. Run: bash tests/share_lang.sh
set -euo pipefail
SRC="$(cd "$(dirname "$0")/../cloud" && pwd)"
TMP="$(mktemp -d)"
DB=nyza_langtest
PORT=8785
B="http://127.0.0.1:$PORT"
fail=0
cleanup() { [ -n "${PID:-}" ] && kill "$PID" 2>/dev/null || true; mysql -uroot -e "DROP DATABASE IF EXISTS $DB" || true; rm -rf "$TMP"; }
trap cleanup EXIT

cp -R "$SRC" "$TMP/cloud"; cd "$TMP/cloud"; rm -rf storage
sed -i.bak 's/WHERE id = (SELECT MAX(id) FROM companies);/WHERE id = (SELECT m FROM (SELECT MAX(id) m FROM companies) t);/' migrations/mysql/034_companies.sql
sed -e "s/'name'    => 'nyza'/'name'    => '$DB'/" -e "s/'user'    => 'nyza'/'user'    => 'root'/" \
    -e "s/'pass'    => 'CHANGE_ME'/'pass'    => ''/" -e "s/CHANGE_ME_use_a_random/langtest_secret_abcdefghijklmnopqrstuvwxyz0123456789/" config.example.php > config.php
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
F=$(curl -s "${A[@]}" -X POST -d '{"name":"Wedding","kind":"gallery","tone":"pink"}' $B/api/folders | php -r 'echo json_decode(stream_get_contents(STDIN),true)["folder"]["id"];')
mkshare() { curl -s "${A[@]}" -X POST -d "$1" $B/api/shares | php -r '$d=json_decode(stream_get_contents(STDIN),true); $s=$d["share"] ?? $d; echo $s["token"], " ", $s["id"];'; }
read -r TEN IDEN <<<"$(mkshare '{"folder_id":'$F',"gallery":1,"lang":"en"}')"
read -r TDE IDDE <<<"$(mkshare '{"folder_id":'$F'}')"
lang() { curl -s $B/api/s/$1 | php -r 'echo json_decode(stream_get_contents(STDIN),true)["lang"] ?? "none";'; }
check "an English link says so to its page" en "$(lang $TEN)"
check "German is the default" de "$(lang $TDE)"
curl -s "${A[@]}" -X PATCH -d '{"lang":""}' $B/api/shares/$IDEN >/dev/null
check "switching back to German" de "$(lang $TEN)"
curl -s "${A[@]}" -X PATCH -d '{"lang":"en"}' $B/api/shares/$IDEN >/dev/null
q "UPDATE share_links SET expires_at = NOW() - INTERVAL 1 DAY WHERE id = $IDEN"
check "an expired English link still tells its language" "410 en" "$(curl -s -o "$TMP/x.json" -w '%{http_code}' $B/api/s/$TEN) $(php -r 'echo json_decode(file_get_contents($argv[1]),true)["lang"] ?? "";' "$TMP/x.json")"
check "API answers are never cached (a 410 must not stick after extending)" 1 "$(curl -s -D - -o /dev/null $B/api/s/$TEN | grep -ci 'cache-control: no-store')"
check "English mails: button note and html lang" "11" "$(php -d display_errors=0 -r 'require "vendor/autoload.php"; putenv("DB_NAME='$DB'"); Nyza\Config::load("config.php"); $h = Nyza\Mailer::html(["lang" => "en", "title" => "T", "cta_label" => "Open", "cta_url" => "https://x.test/s/a"]); echo (int)str_contains($h, "Or open this link"), (int)str_contains($h, "<html lang=\"en\">");' 2>/dev/null)"
P=$(curl -s "${A[@]}" -X POST -d '{"name":"Client","lang":"en","password":"geheim123"}' $B/api/portals | php -r '$d=json_decode(stream_get_contents(STDIN),true); echo $d["portal"]["lang"] ?? "";')
check "a portal can be English" en "$P"
exit $fail
