#!/usr/bin/env bash
# Resumable uploads: dropping the same file again continues the old session, a retried chunk is
# not appended twice, unfinished uploads can be listed and deleted, and vanish after 24 h.
# Throwaway copy of cloud/ with its own DB on 127.0.0.1:8793. Run: bash tests/upload_resume.sh
set -euo pipefail
SRC="$(cd "$(dirname "$0")/../cloud" && pwd)"
TMP="$(mktemp -d)"
DB=nyza_resumetest
PORT=8793
B="http://127.0.0.1:$PORT"
fail=0
cleanup() { [ -n "${PID:-}" ] && kill "$PID" 2>/dev/null || true; mysql -uroot -e "DROP DATABASE IF EXISTS $DB" || true; rm -rf "$TMP"; }
trap cleanup EXIT

cp -R "$SRC" "$TMP/cloud"; cd "$TMP/cloud"; rm -rf storage
sed -i.bak 's/WHERE id = (SELECT MAX(id) FROM companies);/WHERE id = (SELECT m FROM (SELECT MAX(id) m FROM companies) t);/' migrations/mysql/034_companies.sql
sed -e "s/'name'    => 'nyza'/'name'    => '$DB'/" -e "s/'user'    => 'nyza'/'user'    => 'root'/" \
    -e "s/'pass'    => 'CHANGE_ME'/'pass'    => ''/" -e "s/CHANGE_ME_use_a_random/resumetest_secret_abcdefghijklmnopqrstuvwxyz0123456789/" config.example.php > config.php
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
j() { php -r '$d=json_decode(stream_get_contents(STDIN),true); echo '"$1"';'; }
M=$((8 * 1024 * 1024))
dd if=/dev/urandom of="$TMP/clip.mov" bs=1048576 count=20 2>/dev/null
dd if="$TMP/clip.mov" of="$TMP/c0" bs=$M count=1 2>/dev/null
dd if="$TMP/clip.mov" of="$TMP/c1" bs=$M skip=1 count=1 2>/dev/null
dd if="$TMP/clip.mov" of="$TMP/c2" bs=$M skip=2 2>/dev/null
SIZE=$((20 * 1024 * 1024))
init() { curl -s "${A[@]}" -X POST -d '{"file_name":"clip.mov","total_size":'$SIZE',"chunk_size":'$M',"fingerprint":"'$1'"}' $B/api/files/chunk/init; }
put() { curl -s -H "Authorization: Bearer $T" -H 'Content-Type: application/octet-stream' --data-binary @"$TMP/$1" "$B/api/files/chunk/$2?offset=$3"; }

SID=$(init fp1 | j '$d["session_id"]')
check "first chunk stored" $M "$(put c0 $SID 0 | j '$d["received"]')"
check "the same chunk sent again (lost answer) is not appended twice" $M "$(put c0 $SID 0 | j '$d["received"]')"
check "a chunk from the future is refused" 409 "$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $T" -H 'Content-Type: application/octet-stream' --data-binary @"$TMP/c2" "$B/api/files/chunk/$SID?offset=$((2 * M))")"
R=$(init fp1)
check "dropping the same file again continues the old upload" "$SID $M 1" "$(echo "$R" | j '$d["session_id"] . " " . $d["received"] . " " . (int)!empty($d["resumed"])')"
check "a different file with the same name starts fresh" 1 "$(init fp2 | j '(int)($d["session_id"] !== "'$SID'")')"
q "UPDATE upload_sessions SET updated_at = NOW() - INTERVAL 5 MINUTE WHERE id = '$SID'"
check "the unfinished upload shows in its folder" "clip.mov" "$(curl -s "${A[@]}" "$B/api/files/chunk?folder_id=" | j 'implode(",", array_map(fn($u) => $u["file_name"], array_filter($d["uploads"], fn($u) => $u["id"] === "'$SID'")))')"
put c1 $SID $M >/dev/null; put c2 $SID $((2 * M)) >/dev/null
FID=$(curl -s "${A[@]}" -X POST -d '{}' $B/api/files/chunk/$SID/finalize | j '$d["file"]["id"]')
check "the finished file is byte for byte the original" "$(shasum -a 256 < "$TMP/clip.mov" | cut -d' ' -f1)" "$(shasum -a 256 < "storage/files/$(q "SELECT storage_path FROM files WHERE id=$FID")" | cut -d' ' -f1)"
OTHER=$(q "SELECT id FROM upload_sessions WHERE fingerprint='fp2'")
OPATH=$(q "SELECT temp_path FROM upload_sessions WHERE id='$OTHER'")
check "deleting an unfinished upload" 200 "$(curl -s -o /dev/null -w '%{http_code}' "${A[@]}" -X DELETE $B/api/files/chunk/$OTHER)"
check "its partial file is gone" no "$([ -e "$OPATH" ] && echo yes || echo no)"
OLD=$(init fp3 | j '$d["session_id"]'); OLDP=$(q "SELECT temp_path FROM upload_sessions WHERE id='$OLD'")
q "UPDATE upload_sessions SET updated_at = NOW() - INTERVAL 25 HOUR WHERE id = '$OLD'"
php -d display_errors=0 -r 'require "vendor/autoload.php"; putenv("DB_NAME='$DB'"); Nyza\Config::load("config.php"); Nyza\Routes\FileRoutes::cleanupUploads();' 2>/dev/null
check "after 24 h without progress the upload is cleaned up" "0 no" "$(q "SELECT COUNT(*) FROM upload_sessions WHERE id='$OLD'") $([ -e "$OLDP" ] && echo yes || echo no)"
exit $fail
