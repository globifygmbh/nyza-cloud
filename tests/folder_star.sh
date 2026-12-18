#!/usr/bin/env bash
# Copy / duplicate files and folders: bytes copied, free names, whole trees, no copy into
# itself, encrypted folders refused, PIN lock carried along, storage counted.
# Throwaway copy of cloud/ with its own DB on 127.0.0.1:8802. Run: MYSQL_HOST=127.0.0.1 bash tests/folder_star.sh
set -euo pipefail
SRC="$(cd "$(dirname "$0")/../cloud" && pwd)"
TMP="$(mktemp -d)"
DB=nyza_foldstar
PORT=8802
B="http://127.0.0.1:$PORT"
fail=0
cleanup() { [ -n "${PID:-}" ] && kill "$PID" 2>/dev/null || true; mysql -uroot -e "DROP DATABASE IF EXISTS $DB" || true; rm -rf "$TMP"; }
trap cleanup EXIT

cp -R "$SRC" "$TMP/cloud"; cd "$TMP/cloud"; rm -rf storage
sed -i.bak 's/WHERE id = (SELECT MAX(id) FROM companies);/WHERE id = (SELECT m FROM (SELECT MAX(id) m FROM companies) t);/' migrations/mysql/034_companies.sql
sed -e "s/'name'    => 'nyza'/'name'    => '$DB'/" -e "s/'user'    => 'nyza'/'user'    => 'root'/" \
    -e "s/'pass'    => 'CHANGE_ME'/'pass'    => ''/" -e "s/CHANGE_ME_use_a_random/foldstar_secret_abcdefghijklmnopqrstuvwxyz0123456789/" config.example.php > config.php
mkdir -p storage/files storage/temp
mysql -uroot -e "DROP DATABASE IF EXISTS $DB; CREATE DATABASE $DB CHARACTER SET utf8 COLLATE utf8_unicode_ci;"
cat > seed.php <<EOF
<?php
require __DIR__.'/vendor/autoload.php';
putenv('DB_NAME=$DB');
\$pdo = Nyza\Database::pdo();
\$pdo->exec("INSERT IGNORE INTO workspaces (id, name) VALUES (1, 'T')");
\$pdo->prepare("INSERT INTO users (email,name,password_hash,role,active,is_primary,workspace_id) VALUES ('o@t.local','O',?,'admin',1,1,1)")->execute([password_hash('pw12345678', PASSWORD_DEFAULT)]);
\$pdo->prepare("INSERT INTO users (email,name,password_hash,role,active,is_primary,workspace_id) VALUES ('k@t.local','K',?,'admin',1,0,1)")->execute([password_hash('pw12345678', PASSWORD_DEFAULT)]);
EOF
php -d display_errors=0 seed.php
php -d display_errors=0 -S 127.0.0.1:$PORT index.php >/dev/null 2>&1 & PID=$!
sleep 1

check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected $2, got $3"; fail=1; fi; }
tok() { curl -s -X POST -H 'Content-Type: application/json' -d '{"email":"'$1'","password":"pw12345678"}' $B/api/auth/login | php -r 'echo json_decode(stream_get_contents(STDIN),true)["token"];'; }
A=(-H "Authorization: Bearer $(tok o@t.local)" -H 'Content-Type: application/json')
K=(-H "Authorization: Bearer $(tok k@t.local)" -H 'Content-Type: application/json')
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
mk() { curl -s "${A[@]}" -X POST -d "$1" $B/api/folders | php -r 'echo json_decode(stream_get_contents(STDIN),true)["folder"]["id"];'; }
starred() { curl -s "$@" "$B/api/folders?starred=1" | php -r '$d=json_decode(stream_get_contents(STDIN),true); echo implode(",", array_map(fn($f)=>$f["name"].":".$f["starred"], $d["folders"]));'; }

F1=$(mk '{"name":"Kunde","kind":"normal","tone":"blue"}')
F2=$(mk '{"name":"Archiv","kind":"normal","tone":"blue"}')
SUB=$(mk '{"name":"Raw","kind":"normal","tone":"blue","parent_id":'$F1'}')
q() { mysql -uroot -N "$DB" -e "$1"; }
q "UPDATE folders SET updated_at = '2001-01-01 10:00:00' WHERE id=$SUB"
check "nothing starred yet" "" "$(starred "${A[@]}")"
check "star a folder" 200 "$(code "${A[@]}" -X POST -d '{"starred":true}' $B/api/folders/$F1/star)"
check "star a subfolder" 200 "$(code "${A[@]}" -X POST -d '{"starred":true}' $B/api/folders/$SUB/star)"
check "favourites list both, by name, with the flag" "Kunde:1,Raw:1" "$(starred "${A[@]}")"
check "a colleague can't star my folder" 404 "$(code "${K[@]}" -X POST -d '{"starred":true}' $B/api/folders/$F2/star)"
check "...and it stays unstarred" "" "$(starred "${K[@]}")"
check "starring doesn't count as a change (sort order and date stay)" 0 "$(q "SELECT updated_at > '2001-01-02' FROM folders WHERE id=$SUB")"
check "unstar" 200 "$(code "${A[@]}" -X POST -d '{"starred":false}' $B/api/folders/$SUB/star)"
check "unstarred one is gone from the list" "Kunde:1" "$(starred "${A[@]}")"
curl -s "${A[@]}" -X DELETE $B/api/folders/$F1 >/dev/null
check "a folder in the trash is no favourite" "" "$(starred "${A[@]}")"
[ $fail = 0 ] && echo "all ok" || exit 1
