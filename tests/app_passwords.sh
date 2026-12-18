#!/usr/bin/env bash
# App passwords for WebDAV: work in Finder (with or without dashes), stop working once deleted, the
# account password still works, disabled accounts are refused, wrong passwords get slowed down.
# The desktop app trades one for an API token (only an app password, not the account password), which dies with it.
# Throwaway copy of cloud/ with its own DB on 127.0.0.1:8789. Run: bash tests/app_passwords.sh
set -euo pipefail
SRC="$(cd "$(dirname "$0")/../cloud" && pwd)"
TMP="$(mktemp -d)"
DB=nyza_apppwtest
PORT=8789
B="http://127.0.0.1:$PORT"
fail=0
cleanup() { [ -n "${PID:-}" ] && kill "$PID" 2>/dev/null || true; mysql -uroot -e "DROP DATABASE IF EXISTS $DB" || true; rm -rf "$TMP"; }
trap cleanup EXIT

cp -R "$SRC" "$TMP/cloud"; cd "$TMP/cloud"; rm -rf storage
sed -i.bak 's/WHERE id = (SELECT MAX(id) FROM companies);/WHERE id = (SELECT m FROM (SELECT MAX(id) m FROM companies) t);/' migrations/mysql/034_companies.sql
sed -e "s/'name'    => 'nyza'/'name'    => '$DB'/" -e "s/'user'    => 'nyza'/'user'    => 'root'/" \
    -e "s/'pass'    => 'CHANGE_ME'/'pass'    => ''/" -e "s/CHANGE_ME_use_a_random/apppwtest_secret_abcdefghijklmnopqrstuvwxyz0123456789/" config.example.php > config.php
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
dav() { curl -s -o /dev/null -w '%{http_code}' -u "o@t.local:$1" -X PROPFIND -H 'Depth: 0' "$B/webdav/"; }
PW=$(curl -s "${A[@]}" -X POST -d '{"name":"MacBook Finder"}' $B/api/app-passwords | php -r 'echo json_decode(stream_get_contents(STDIN),true)["password"];')
check "an app password looks like XXXX-XXXX-XXXX-XXXX" 1 "$(echo "$PW" | grep -cE '^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$')"
check "Finder logs in with it" 207 "$(dav "$PW")"
check "also when pasted without dashes" 207 "$(dav "$(echo "$PW" | tr -d -)")"
check "only a hash is stored" 0 "$(q "SELECT COUNT(*) FROM app_passwords WHERE secret_hash LIKE '%$(echo "$PW" | tr -d - | cut -c1-6)%'")"
check "last use is recorded" 1 "$(q "SELECT last_used_at IS NOT NULL FROM app_passwords")"
check "the account password still works (existing mounts)" 207 "$(dav pw12345678)"
apptoken() { curl -s -X POST -H 'Content-Type: application/json' -d '{"email":"o@t.local","password":"'"$1"'"}' $B/api/auth/app-token; }
DT=$(apptoken "$PW" | php -r 'echo json_decode(stream_get_contents(STDIN),true)["token"] ?? "";')
check "the desktop app gets an API token for the app password" 200 "$(code -H "Authorization: Bearer $DT" $B/api/folders)"
check "but not for the account password (that one has 2FA)" 401 "$(code -X POST -H 'Content-Type: application/json' -d '{"email":"o@t.local","password":"pw12345678"}' $B/api/auth/app-token)"
ID=$(q "SELECT id FROM app_passwords LIMIT 1")
curl -s "${A[@]}" -X DELETE $B/api/app-passwords/$ID >/dev/null
check "a deleted app password is refused" 401 "$(dav "$PW")"
check "and the desktop app's token stops working with it" 401 "$(code -H "Authorization: Bearer $DT" $B/api/folders)"
check "the web login keeps working" 200 "$(code -H "Authorization: Bearer $T" $B/api/folders)"
q "UPDATE users SET active = 0 WHERE email = 'o@t.local'"
check "a disabled account can't use WebDAV" 401 "$(dav pw12345678)"
q "UPDATE users SET active = 1 WHERE email = 'o@t.local'"
for i in $(seq 1 30); do dav "falsch$i" >/dev/null; done
check "after 30 wrong tries even the right password waits" 401 "$(dav pw12345678)"
exit $fail
