#!/usr/bin/env bash
# Encrypted folders: nothing readable on disk or in the DB, everything locked
# without the password, round trip intact, sharing/moving refused.
# Builds a throwaway copy of cloud/ with its own DB on 127.0.0.1:8793 and removes it after.
# Needs: php (with sodium), mysql CLI with passwordless local root. Run: bash tests/encrypted_folder.sh
set -euo pipefail
SRC="$(cd "$(dirname "$0")/../cloud" && pwd)"
TMP="$(mktemp -d)"
DB=nyza_enctest
PORT=8793
B="http://127.0.0.1:$PORT"
fail=0
cleanup() { [ -n "${PID:-}" ] && kill "$PID" 2>/dev/null || true; mysql -uroot -e "DROP DATABASE IF EXISTS $DB" || true; rm -rf "$TMP"; }
trap cleanup EXIT

cp -R "$SRC" "$TMP/cloud"; cd "$TMP/cloud"; rm -rf storage
sed -i.bak 's/WHERE id = (SELECT MAX(id) FROM companies);/WHERE id = (SELECT m FROM (SELECT MAX(id) m FROM companies) t);/' migrations/mysql/034_companies.sql
sed -e "s/'name'    => 'nyza'/'name'    => '$DB'/" -e "s/'user'    => 'nyza'/'user'    => 'root'/" \
    -e "s/'pass'    => 'CHANGE_ME'/'pass'    => ''/" -e "s/CHANGE_ME_use_a_random/selftest_secret_abcdefghijklmnopqrstuvwxyz0123456789/" config.example.php > config.php
mkdir -p storage/files storage/temp
mysql -uroot -e "DROP DATABASE IF EXISTS $DB; CREATE DATABASE $DB CHARACTER SET utf8 COLLATE utf8_unicode_ci;"
cat > seed.php <<EOF
<?php
require __DIR__.'/vendor/autoload.php';
putenv('DB_NAME=$DB');
\$pdo = Nyza\Database::pdo();
\$pdo->exec("INSERT INTO workspaces (name) VALUES ('T')");
\$pdo->prepare("INSERT INTO users (email,name,password_hash,role,active,is_primary,workspace_id) VALUES ('o@t.local','O',?,'admin',1,1,1)")->execute([password_hash('pw12345678', PASSWORD_DEFAULT)]);
EOF
php -d display_errors=0 seed.php
php -d display_errors=0 -S 127.0.0.1:$PORT index.php >/dev/null 2>&1 & PID=$!
sleep 1

check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected $2, got $3"; fail=1; fi; }
q() { mysql -uroot -N "$DB" -e "$1"; }
T=$(curl -s -X POST -H 'Content-Type: application/json' -d '{"email":"o@t.local","password":"pw12345678"}' $B/api/auth/login | php -r 'echo json_decode(stream_get_contents(STDIN),true)["token"];')
A=(-H "Authorization: Bearer $T" -H 'Content-Type: application/json')

FID=$(curl -s "${A[@]}" -X POST -d '{"name":"Privat","kind":"normal","tone":"violet","encrypt_password":"geheim-ordner-1"}' $B/api/folders | php -r 'echo json_decode(stream_get_contents(STDIN),true)["folder"]["id"];')
check "folder created encrypted" 1 "$(q "SELECT encrypted FROM folders WHERE id=$FID")"
check "subfolder refused" 422 "$(curl -s -o /dev/null -w '%{http_code}' "${A[@]}" -X POST -d '{"name":"x","kind":"normal","tone":"violet","parent_id":'$FID'}' $B/api/folders)"
check "listing locked without key" 423 "$(curl -s -o /dev/null -w '%{http_code}' "${A[@]}" $B/api/folders/$FID)"
check "wrong password" 403 "$(curl -s -o /dev/null -w '%{http_code}' "${A[@]}" -X POST -d '{"password":"nope"}' $B/api/folders/$FID/open)"
TOK=$(curl -s "${A[@]}" -X POST -d '{"password":"geheim-ordner-1"}' $B/api/folders/$FID/open | php -r 'echo json_decode(stream_get_contents(STDIN),true)["token"];')
K="$FID:$TOK"

printf 'TOPSECRET-%.0s' $(seq 1 20000) > "$TMP/photo.jpg"   # ~200 KB, several chunks
check "upload without key refused" 423 "$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $T" -F "folder_id=$FID" -F "file=@$TMP/photo.jpg;filename=Urlaub.jpg;type=image/jpeg" $B/api/files)"
check "no plaintext left behind after refusal" 0 "$(grep -rl TOPSECRET storage/files 2>/dev/null | wc -l | tr -d ' ')"
ID=$(curl -s -H "Authorization: Bearer $T" -H "X-Folder-Key: $K" -F "folder_id=$FID" -F "file=@$TMP/photo.jpg;filename=Urlaub.jpg;type=image/jpeg" $B/api/files | php -r 'echo json_decode(stream_get_contents(STDIN),true)["file"]["id"];')
P=$(q "SELECT storage_path FROM files WHERE id=$ID")
check "content not readable on disk" 0 "$(grep -c TOPSECRET "storage/files/$P" || true)"
check "real name not in DB" 0 "$(q "SELECT COUNT(*) FROM files WHERE name LIKE '%Urlaub%' OR mime_type='image/jpeg'")"
check "listing shows real name with key" "Urlaub.jpg" "$(curl -s "${A[@]}" -H "X-Folder-Key: $K" $B/api/folders/$FID | php -r 'echo json_decode(stream_get_contents(STDIN),true)["files"][0]["name"];')"
curl -s -H "Authorization: Bearer $T" "$B/api/files/$ID/raw?ek=$(php -r 'echo rawurlencode($argv[1]);' "$K")" -o "$TMP/back.jpg"
check "download decrypts to the original" "$(shasum -a 256 < "$TMP/photo.jpg")" "$(shasum -a 256 < "$TMP/back.jpg")"
check "download locked without key" 423 "$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $T" $B/api/files/$ID/raw)"
check "token for another folder id is useless" 423 "$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $T" -H "X-Folder-Key: 999:$TOK" $B/api/files/$ID/raw)"
check "share link refused" 422 "$(curl -s -o /dev/null -w '%{http_code}' "${A[@]}" -X POST -d '{"folder_id":'$FID'}' $B/api/shares)"
check "moving out refused" 422 "$(curl -s -o /dev/null -w '%{http_code}' "${A[@]}" -H "X-Folder-Key: $K" -X POST -d '{"file_ids":['$ID'],"folder_id":null}' $B/api/files/move)"
check "salt/check never sent to the browser" 0 "$(curl -s "${A[@]}" $B/api/folders | grep -c enc_check || true)"

exit $fail
