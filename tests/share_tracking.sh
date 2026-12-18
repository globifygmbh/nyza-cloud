#!/usr/bin/env bash
# Several tracking links to one folder: each link has its own name and counts its own opens, visitors and
# downloads; a new link can keep the first one's password; the client never sees the name; notifications say
# which link was opened.
# Throwaway copy of cloud/ with its own DB on 127.0.0.1:8801. Run: bash tests/share_tracking.sh
set -euo pipefail
SRC="$(cd "$(dirname "$0")/../cloud" && pwd)"
TMP="$(mktemp -d)"
DB=nyza_sharetrack
PORT=8801
B="http://127.0.0.1:$PORT"
fail=0
cleanup() { [ -n "${PID:-}" ] && kill "$PID" 2>/dev/null || true; mysql -uroot -e "DROP DATABASE IF EXISTS $DB" || true; rm -rf "$TMP"; }
trap cleanup EXIT

cp -R "$SRC" "$TMP/cloud"; cd "$TMP/cloud"; rm -rf storage
sed -i.bak 's/WHERE id = (SELECT MAX(id) FROM companies);/WHERE id = (SELECT m FROM (SELECT MAX(id) m FROM companies) t);/' migrations/mysql/034_companies.sql
sed -e "s/'name'    => 'nyza'/'name'    => '$DB'/" -e "s/'user'    => 'nyza'/'user'    => 'root'/" \
    -e "s/'pass'    => 'CHANGE_ME'/'pass'    => ''/" -e "s/CHANGE_ME_use_a_random/sharetrack_secret_abcdefghijklmnopqrstuvwxyz0123456789/" config.example.php > config.php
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
j() { php -r '$d=json_decode(stream_get_contents(STDIN),true); echo '"$1"';'; }
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
T=$(curl -s -X POST -H 'Content-Type: application/json' -d '{"email":"o@t.local","password":"pw12345678"}' $B/api/auth/login | j '$d["token"]')
A=(-H "Authorization: Bearer $T" -H 'Content-Type: application/json')
F=$(curl -s "${A[@]}" -X POST -d '{"name":"Portfolio","kind":"normal","tone":"violet"}' $B/api/folders | j '$d["folder"]["id"]')
echo hallo > "$TMP/a.jpg"
FILE=$(curl -s -H "Authorization: Bearer $T" -F "folder_id=$F" -F "file=@$TMP/a.jpg;type=image/jpeg" $B/api/files | j '$d["file"]["id"]')

read -r TA IA <<<"$(curl -s "${A[@]}" -X POST -d '{"folder_id":'$F',"label":"  Agentur Müller  ","password":"geheim123"}' $B/api/shares | j '$d["share"]["token"]." ".$d["share"]["id"]')"
read -r TB IB <<<"$(curl -s "${A[@]}" -X POST -d '{"folder_id":'$F',"label":"Instagram","password_from":'$IA'}' $B/api/shares | j '$d["share"]["token"]." ".$d["share"]["id"]')"
check "both links point at the folder, each with its name (trimmed)" 2 "$(curl -s "${A[@]}" $B/api/shares | j 'count(array_filter($d["shares"], fn($s) => $s["folder_id"] == '$F' && in_array($s["label"], ["Agentur Müller", "Instagram"], true)))')"
check "the second link keeps the first one's password" "401 200" "$(code $B/api/s/$TB) $(code "$B/api/s/$TB?p=geheim123")"

# Link A: opened twice from one place, once from another, one file downloaded. Link B: opened once.
curl -s -o /dev/null "$B/api/s/$TA?p=geheim123"
curl -s -o /dev/null "$B/api/s/$TA?p=geheim123"
curl -s -o /dev/null -H 'X-Forwarded-For: 203.0.113.9' -H 'User-Agent: Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' "$B/api/s/$TA?p=geheim123"
curl -s -o /dev/null "$B/api/s/$TA/file/$FILE?p=geheim123"
q "UPDATE share_events SET ip = '203.0.113.9' WHERE share_id = $IA AND user_agent LIKE '%iPhone%'" # the test server may not trust the proxy header
stats() { curl -s "${A[@]}" $B/api/shares/$1/events | j '$d["summary"]["views"]."/".$d["summary"]["visitors"]."/".$d["summary"]["downloads"]."/".(int)!empty($d["summary"]["first_view"]).(int)!empty($d["summary"]["last_view"])'; }
check "link A counts its own opens, visitors and downloads" "3/2/1/11" "$(stats $IA)"
check "link B counts only its own" "1/1/0/11" "$(stats $IB)"
lst() { curl -s "${A[@]}" $B/api/shares | j 'implode(" ", array_map(fn($s) => $s["download_count"]."/".(int)!empty($s["last_view_at"]), array_filter($d["shares"], fn($s) => $s["id"] == '$1')))'; }
check "the list shows each link's downloads and last open" "1/1 0/1" "$(lst $IA) $(lst $IB)"
check "the history names the device" 1 "$(curl -s "${A[@]}" $B/api/shares/$IA/events | j 'count(array_filter($d["events"], fn($e) => str_contains((string)($e["user_agent"] ?? ""), "iPhone")))')"

check "renaming a link" "Newsletter" "$(curl -s "${A[@]}" -X PATCH -d '{"label":"Newsletter"}' $B/api/shares/$IB | j '$d["share"]["label"]')"
check "an empty name clears it" "null" "$(curl -s "${A[@]}" -X PATCH -d '{"label":"  "}' $B/api/shares/$IB | j 'json_encode($d["share"]["label"])')"
check "the client never sees the link's name" 0 "$(curl -s "$B/api/s/$TA?p=geheim123" | grep -c 'Müller' || true)"
check "the notification says which link was opened" 1 "$(curl -s "${A[@]}" $B/api/notifications | j 'count(array_filter($d["items"], fn($i) => $i["title"] === "„Portfolio · Agentur Müller“ wurde zum ersten Mal geöffnet"))')"
exit $fail
