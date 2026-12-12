#!/usr/bin/env bash
# Copy / duplicate files and folders: bytes copied, free names, whole trees, no copy into
# itself, encrypted folders refused, PIN lock carried along, storage counted.
# Throwaway copy of cloud/ with its own DB on 127.0.0.1:8798. Run: bash tests/copy_paste.sh
set -euo pipefail
SRC="$(cd "$(dirname "$0")/../cloud" && pwd)"
TMP="$(mktemp -d)"
DB=nyza_copytest
PORT=8798
B="http://127.0.0.1:$PORT"
fail=0
cleanup() { [ -n "${PID:-}" ] && kill "$PID" 2>/dev/null || true; mysql -uroot -e "DROP DATABASE IF EXISTS $DB" || true; rm -rf "$TMP"; }
trap cleanup EXIT

cp -R "$SRC" "$TMP/cloud"; cd "$TMP/cloud"; rm -rf storage
sed -i.bak 's/WHERE id = (SELECT MAX(id) FROM companies);/WHERE id = (SELECT m FROM (SELECT MAX(id) m FROM companies) t);/' migrations/mysql/034_companies.sql
sed -e "s/'name'    => 'nyza'/'name'    => '$DB'/" -e "s/'user'    => 'nyza'/'user'    => 'root'/" \
    -e "s/'pass'    => 'CHANGE_ME'/'pass'    => ''/" -e "s/CHANGE_ME_use_a_random/copytest_secret_abcdefghijklmnopqrstuvwxyz0123456789/" config.example.php > config.php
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
mk() { curl -s "${A[@]}" -X POST -d "$1" $B/api/folders | php -r 'echo json_decode(stream_get_contents(STDIN),true)["folder"]["id"];'; }

F1=$(mk '{"name":"Kunde","kind":"normal","tone":"blue"}')
SUB=$(mk '{"name":"Raw","kind":"normal","tone":"blue","parent_id":'$F1'}')
F2=$(mk '{"name":"Lieferung","kind":"normal","tone":"green"}')
printf 'hallo welt' > "$TMP/a.txt"
FILE=$(curl -s -H "Authorization: Bearer $T" -F "folder_id=$F1" -F "file=@$TMP/a.txt;filename=a.txt" $B/api/files | php -r 'echo json_decode(stream_get_contents(STDIN),true)["file"]["id"];')
curl -s -H "Authorization: Bearer $T" -F "folder_id=$SUB" -F "file=@$TMP/a.txt;filename=clip.mov" $B/api/files >/dev/null
USED0=$(q "SELECT storage_used FROM users WHERE id=1")

check "copy a file into another folder" 200 "$(code "${A[@]}" -X POST -d '{"file_ids":['$FILE'],"folder_id":'$F2'}' $B/api/files/copy)"
NEW=$(q "SELECT id FROM files WHERE folder_id=$F2 AND name='a.txt'")
check "copy has its own bytes, same content" "hallo welt" "$(cat "storage/files/$(q "SELECT storage_path FROM files WHERE id=$NEW")")"
check "copy uses a different stored file" 1 "$(q "SELECT COUNT(DISTINCT storage_path) = 2 FROM files WHERE id IN ($FILE,$NEW)")"
check "storage counts the copy" $((USED0 + 10)) "$(q "SELECT storage_used FROM users WHERE id=1")"
curl -s "${A[@]}" -X POST -d '{"file_ids":['$FILE'],"folder_id":'$F1'}' $B/api/files/copy >/dev/null
check "duplicate in the same folder gets a free name" "a (2).txt" "$(q "SELECT name FROM files WHERE folder_id=$F1 AND name LIKE 'a (%'")"

check "copy a folder with everything below it" 201 "$(code "${A[@]}" -X POST -d '{"parent_id":'$F2'}' $B/api/folders/$F1/copy)"
CP=$(q "SELECT id FROM folders WHERE parent_id=$F2 AND name='Kunde'")
check "subfolder came along" 1 "$(q "SELECT COUNT(*) FROM folders WHERE parent_id=$CP AND name='Raw'")"
check "files in the subfolder came along" 1 "$(q "SELECT COUNT(*) FROM files f JOIN folders d ON d.id=f.folder_id WHERE d.parent_id=$CP AND f.name='clip.mov'")"
curl -s "${A[@]}" -X POST -d '{"parent_id":null}' $B/api/folders/$F1/copy >/dev/null
check "duplicate folder next to itself is named (Kopie)" 1 "$(q "SELECT COUNT(*) FROM folders WHERE parent_id IS NULL AND name='Kunde (Kopie)'")"
check "no copy into its own subfolder" 422 "$(code "${A[@]}" -X POST -d '{"parent_id":'$SUB'}' $B/api/folders/$F1/copy)"

curl -s "${A[@]}" -X POST -d '{"password":"1234"}' $B/api/folders/$F2/lock >/dev/null
curl -s "${A[@]}" -X POST -d '{"parent_id":null}' $B/api/folders/$F2/copy >/dev/null
check "a PIN-locked folder stays locked as a copy" 1 "$(q "SELECT lock_hash IS NOT NULL FROM folders WHERE name='Lieferung (Kopie)'")"
ENC=$(mk '{"name":"Privat","kind":"normal","tone":"pink","encrypt_password":"geheim-ordner-1"}')
check "encrypted folders are not copied" 422 "$(code "${A[@]}" -X POST -d '{"parent_id":null}' $B/api/folders/$ENC/copy)"
check "nothing is copied into an encrypted folder" 422 "$(code "${A[@]}" -X POST -d '{"file_ids":['$FILE'],"folder_id":'$ENC'}' $B/api/files/copy)"

# Search: the LIKE ESCAPE clause must be valid MySQL (it was a syntax error, every search answered 500)
check "file search answers" 200 "$(code "${A[@]}" "$B/api/files/search?q=a.t")"
check "global search answers" 200 "$(code "${A[@]}" "$B/api/search?q=Kunde")"
check "an underscore is searched literally" 0 "$(curl -s "${A[@]}" "$B/api/files/search?q=a_txt" | php -r "echo count(json_decode(stream_get_contents(STDIN),true)[\"files\"]);")"
exit $fail
