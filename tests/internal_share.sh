#!/usr/bin/env bash
# Internal shares: a folder shared with the team stays the owner's to see, also what a team member creates
# inside it (their subfolder and its files), and nobody outside the share gets in.
# Throwaway copy of cloud/ with its own DB on 127.0.0.1:8799. Run: bash tests/internal_share.sh
set -euo pipefail
SRC="$(cd "$(dirname "$0")/../cloud" && pwd)"
TMP="$(mktemp -d)"
DB=nyza_intshare
PORT=8799
B="http://127.0.0.1:$PORT"
fail=0
cleanup() { [ -n "${PID:-}" ] && kill "$PID" 2>/dev/null || true; mysql -uroot -e "DROP DATABASE IF EXISTS $DB" || true; rm -rf "$TMP"; }
trap cleanup EXIT

cp -R "$SRC" "$TMP/cloud"; cd "$TMP/cloud"; rm -rf storage
sed -i.bak 's/WHERE id = (SELECT MAX(id) FROM companies);/WHERE id = (SELECT m FROM (SELECT MAX(id) m FROM companies) t);/' migrations/mysql/034_companies.sql
sed -e "s/'name'    => 'nyza'/'name'    => '$DB'/" -e "s/'user'    => 'nyza'/'user'    => 'root'/" \
    -e "s/'pass'    => 'CHANGE_ME'/'pass'    => ''/" -e "s/CHANGE_ME_use_a_random/intshare_secret_abcdefghijklmnopqrstuvwxyz0123456789/" config.example.php > config.php
mkdir -p storage/files storage/temp
mysql -uroot -e "DROP DATABASE IF EXISTS $DB; CREATE DATABASE $DB CHARACTER SET utf8 COLLATE utf8_unicode_ci;"
cat > seed.php <<EOF
<?php
require __DIR__.'/vendor/autoload.php';
putenv('DB_NAME=$DB');
\$pdo = Nyza\Database::pdo();
\$pdo->exec("INSERT IGNORE INTO workspaces (id, name) VALUES (1, 'T')");
\$h = password_hash('pw12345678', PASSWORD_DEFAULT);
\$pdo->prepare("INSERT INTO users (id,email,name,password_hash,role,active,is_primary,workspace_id) VALUES (1,'o@t.local','O',?,'admin',1,1,1), (2,'m@t.local','M',?,'member',1,0,1), (3,'x@t.local','X',?,'member',1,0,1)")->execute([\$h, \$h, \$h]);
EOF
php -d display_errors=0 seed.php

php -d display_errors=0 -S 127.0.0.1:$PORT index.php >/dev/null 2>&1 & PID=$!
sleep 1
check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected $2, got $3"; fail=1; fi; }
j() { php -r '$d=json_decode(stream_get_contents(STDIN),true); echo '"$1"';'; }
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
login() { curl -s -X POST -H 'Content-Type: application/json' -d '{"email":"'$1'","password":"pw12345678"}' $B/api/auth/login | j '$d["token"]'; }
O=(-H "Authorization: Bearer $(login o@t.local)")
M=(-H "Authorization: Bearer $(login m@t.local)")
X=(-H "Authorization: Bearer $(login x@t.local)")
J=(-H 'Content-Type: application/json')

KUNDEN=$(curl -s "${O[@]}" "${J[@]}" -X POST -d '{"name":"Kunden","kind":"normal","tone":"violet"}' $B/api/folders | j '$d["folder"]["id"]')
curl -s "${O[@]}" "${J[@]}" -X POST -d '{"folder_id":'$KUNDEN',"target_user_id":2,"can_edit":true}' $B/api/internal-shares >/dev/null
# The team member makes a folder for a new client inside the shared one and puts a photo in it.
NEU=$(curl -s "${M[@]}" "${J[@]}" -X POST -d '{"name":"Neuer Kunde","kind":"normal","tone":"violet","parent_id":'$KUNDEN'}' $B/api/folders | j '$d["folder"]["id"]')
echo hallo > "$TMP/foto.jpg"
FOTO=$(curl -s "${M[@]}" -F "folder_id=$NEU" -F "file=@$TMP/foto.jpg;type=image/jpeg" $B/api/files | j '$d["file"]["id"]')

check "the owner sees the team member's folder in the shared one" "Neuer Kunde" "$(curl -s "${O[@]}" $B/api/folders/$KUNDEN | j 'implode(",", array_column($d["subfolders"], "name"))')"
check "the owner can open it" 200 "$(code "${O[@]}" $B/api/folders/$NEU)"
check "and the photo in it" 200 "$(code "${O[@]}" $B/api/files/$FOTO/raw)"
check "the team member still opens the shared folder" 200 "$(code "${M[@]}" $B/api/folders/$KUNDEN)"
check "someone it isn't shared with can't open the subfolder" 404 "$(code "${X[@]}" $B/api/folders/$NEU)"
check "nor the photo" 404 "$(code "${X[@]}" $B/api/files/$FOTO/raw)"
exit $fail
