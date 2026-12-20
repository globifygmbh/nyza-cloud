#!/usr/bin/env bash
# Share links: a folder of folders isn't "0 Dateien" – subfolder counts include files in deeper subfolders (links and
# portals) – and a link can show file names under its pictures (show_names, off by default, folders only).
# Throwaway copy of cloud/ with its own DB on 127.0.0.1:8804. Run: MYSQL_HOST=127.0.0.1 bash tests/share_names_counts.sh
set -euo pipefail
SRC="$(cd "$(dirname "$0")/../cloud" && pwd)"
TMP="$(mktemp -d)"
DB=nyza_sharecounts
PORT=8804
B="http://127.0.0.1:$PORT"
fail=0
cleanup() { [ -n "${PID:-}" ] && kill "$PID" 2>/dev/null || true; mysql -uroot -e "DROP DATABASE IF EXISTS $DB" || true; rm -rf "$TMP"; }
trap cleanup EXIT

cp -R "$SRC" "$TMP/cloud"; cd "$TMP/cloud"; rm -rf storage
sed -i.bak 's/WHERE id = (SELECT MAX(id) FROM companies);/WHERE id = (SELECT m FROM (SELECT MAX(id) m FROM companies) t);/' migrations/mysql/034_companies.sql
sed -e "s/'name'    => 'nyza'/'name'    => '$DB'/" -e "s/'user'    => 'nyza'/'user'    => 'root'/" \
    -e "s/'pass'    => 'CHANGE_ME'/'pass'    => ''/" -e "s/CHANGE_ME_use_a_random/sharecounts_secret_abcdefghijklmnopqrstuvwxyz0123456789/" config.example.php > config.php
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
printf 'x%.0s' $(seq 1 100) > "$TMP/a.txt"
php -d display_errors=0 -S 127.0.0.1:$PORT index.php >/dev/null 2>&1 & PID=$!
sleep 1

check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected $2, got $3"; fail=1; fi; }
q() { mysql -uroot -N "$DB" -e "$1"; }
j() { php -r '$d=json_decode(stream_get_contents(STDIN),true); echo '"$1"';'; }
T=$(curl -s -X POST -H 'Content-Type: application/json' -d '{"email":"o@t.local","password":"pw12345678"}' $B/api/auth/login | j '$d["token"]')
A=(-H "Authorization: Bearer $T" -H 'Content-Type: application/json')
mk() { curl -s "${A[@]}" -X POST -d "{\"name\":\"$1\",\"kind\":\"normal\",\"tone\":\"violet\",\"parent_id\":$2}" $B/api/folders | j '$d["folder"]["id"]'; }
up() { curl -s -H "Authorization: Bearer $T" -F "folder_id=$1" -F "file=@$TMP/a.txt;type=text/plain;filename=$2" $B/api/files | j '$d["file"]["id"]'; }

# Event/ (1 file) → Tag 1/ (nothing directly) → Raw/ (2 files), Edits/ (1 file); Leer/ (empty)
ROOT=$(mk Event null); DAY=$(mk "Tag 1" $ROOT); RAW=$(mk Raw $DAY); ED=$(mk Edits $DAY); mk Leer $ROOT >/dev/null
up $ROOT cover.txt >/dev/null; R1=$(up $RAW r1.txt); up $RAW r2.txt >/dev/null; up $ED e1.txt >/dev/null

S=$(curl -s "${A[@]}" -X POST -d '{"folder_id":'$ROOT'}' $B/api/shares | j '$d["share"]["token"]')
pub() { curl -s "$B/api/s/$S"; }
sub() { php -r '$d=json_decode(stream_get_contents(STDIN),true); foreach ($d["subfolders"] as $f) if ($f["name"]==="'"$1"'") echo $f["item_count"]." ".$f["total_size"];'; }
check "a folder of folders counts the files below" "3 300" "$(pub | sub "Tag 1")"
check "an empty folder stays 0" "0 0" "$(pub | sub Leer)"
check "the header still counts the whole tree" 4 "$(pub | j '$d["total_files"]')"
check "one level down counts per folder" "2 1" "$(curl -s "$B/api/s/$S/folder/$DAY" | php -r '$d=json_decode(stream_get_contents(STDIN),true); $c=array_column($d["subfolders"],"item_count","name"); echo $c["Raw"]." ".$c["Edits"];')"
curl -s -o /dev/null "${A[@]}" -X DELETE $B/api/files/$R1
check "files in the trash don't count" "2 200" "$(pub | sub "Tag 1")"

# Names under the pictures: off by default, on per link, folders only.
check "names hidden by default" 0 "$(pub | j '(int)$d["show_names"]')"
N=$(curl -s "${A[@]}" -X POST -d '{"folder_id":'$ROOT',"show_names":true}' $B/api/shares | j '$d["share"]["id"]." ".$d["share"]["token"]')
NID=${N% *}; NT=${N#* }
check "a link can show names" 1 "$(curl -s "$B/api/s/$NT" | j '(int)$d["show_names"]')"
check "and turn them off again" 0 "$(curl -s "${A[@]}" -X PATCH -d '{"show_names":false}' $B/api/shares/$NID >/dev/null; curl -s "$B/api/s/$NT" | j '(int)$d["show_names"]')"
FILE=$(up $ROOT single.txt)
check "a single-file link ignores it" 0 "$(curl -s "${A[@]}" -X POST -d '{"file_id":'$FILE',"show_names":true}' $B/api/shares | j '(int)$d["share"]["show_names"]')"

# Portals list their upload folders the same way.
P=$(curl -s "${A[@]}" -X POST -d '{"name":"Kunde","upload_folder_ids":['$DAY']}' $B/api/portals | j '$d["portal"]["token"]')
check "portal upload folders count deeper files" 2 "$(curl -s "$B/api/portal/$P/upload-folders" | j '$d["folders"][0]["item_count"]')"
check "and one level down too" "1 1" "$(curl -s "$B/api/portal/$P/upload-folder/$DAY" | php -r '$d=json_decode(stream_get_contents(STDIN),true); $c=array_column($d["subfolders"],"item_count","name"); echo $c["Raw"]." ".$c["Edits"];')"

[ $fail = 0 ] && echo "all ok" || { echo "FAILURES"; exit 1; }
