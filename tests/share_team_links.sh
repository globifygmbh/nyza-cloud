#!/usr/bin/env bash
# Share links in a team: an admin sees and edits the links a teammate made to a folder the admin can open (with who
# made it); others can't. Nobody can link a folder they can't open.
# Throwaway copy of cloud/ with its own DB on 127.0.0.1:8805. Run: MYSQL_HOST=127.0.0.1 bash tests/share_team_links.sh
set -euo pipefail
SRC="$(cd "$(dirname "$0")/../cloud" && pwd)"
TMP="$(mktemp -d)"
DB=nyza_teamlinks
PORT=8805
B="http://127.0.0.1:$PORT"
fail=0
cleanup() { [ -n "${PID:-}" ] && kill "$PID" 2>/dev/null || true; mysql -uroot -e "DROP DATABASE IF EXISTS $DB" || true; rm -rf "$TMP"; }
trap cleanup EXIT

cp -R "$SRC" "$TMP/cloud"; cd "$TMP/cloud"; rm -rf storage
sed -i.bak 's/WHERE id = (SELECT MAX(id) FROM companies);/WHERE id = (SELECT m FROM (SELECT MAX(id) m FROM companies) t);/' migrations/mysql/034_companies.sql
sed -e "s/'name'    => 'nyza'/'name'    => '$DB'/" -e "s/'user'    => 'nyza'/'user'    => 'root'/" \
    -e "s/'pass'    => 'CHANGE_ME'/'pass'    => ''/" -e "s/CHANGE_ME_use_a_random/teamlinks_secret_abcdefghijklmnopqrstuvwxyz0123456789ab/" config.example.php > config.php
mkdir -p storage/files storage/temp
mysql -uroot -e "DROP DATABASE IF EXISTS $DB; CREATE DATABASE $DB CHARACTER SET utf8 COLLATE utf8_unicode_ci;"
cat > seed.php <<EOF
<?php
require __DIR__.'/vendor/autoload.php';
putenv('DB_NAME=$DB');
\$pdo = Nyza\Database::pdo();
\$pdo->exec("INSERT IGNORE INTO workspaces (id, name) VALUES (1, 'Team'), (2, 'Andere')");
\$ins = \$pdo->prepare("INSERT INTO users (email,name,password_hash,role,active,is_primary,workspace_id) VALUES (?,?,?,?,1,?,?)");
foreach ([['a@t.local','Nic','admin',1,1], ['m@t.local','Lisa','user',0,1], ['n@t.local','Tom','user',0,1], ['x@t.local','Fremd','admin',0,2]] as \$u)
  \$ins->execute([\$u[0], \$u[1], password_hash('pw12345678', PASSWORD_DEFAULT), \$u[2], \$u[3], \$u[4]]);
EOF
php -d display_errors=0 seed.php
php -d display_errors=0 -S 127.0.0.1:$PORT index.php >/dev/null 2>&1 & PID=$!
sleep 1

check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected $2, got $3"; fail=1; fi; }
j() { php -r '$d=json_decode(stream_get_contents(STDIN),true); echo '"$1"';'; }
login() { curl -s -X POST -H 'Content-Type: application/json' -d '{"email":"'$1'","password":"pw12345678"}' $B/api/auth/login | j '$d["token"]'; }
A=$(login a@t.local); M=$(login m@t.local); N=$(login n@t.local); X=$(login x@t.local)
as() { local t=$1; shift; curl -s -H "Authorization: Bearer $t" -H 'Content-Type: application/json' "$@"; }
code() { local t=$1; shift; curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $t" -H 'Content-Type: application/json' "$@"; }
MID=$(mysql -uroot -N $DB -e "SELECT id FROM users WHERE email='m@t.local'")

# Nic's team folder, shared with Lisa inside the app; Lisa makes the client link.
F=$(as $A -X POST -d '{"name":"Hochzeit","kind":"normal","tone":"violet"}' $B/api/folders | j '$d["folder"]["id"]')
as $A -X POST -d '{"folder_id":'$F',"target_user_id":'$MID'}' $B/api/internal-shares >/dev/null
L=$(as $M -X POST -d '{"folder_id":'$F',"label":"Brautpaar"}' $B/api/shares | j '$d["share"]["id"]." ".$d["share"]["token"]')
LID=${L% *}; LT=${L#* }
check "a teammate links the shared folder" 1 "$([ -n "$LT" ] && echo 1 || echo 0)"
check "nobody links a folder they can't open" "404 404" "$(code $X -X POST -d '{"folder_id":'$F'}' $B/api/shares) $(code $N -X POST -d '{"folder_id":'$F'}' $B/api/shares)"

# The admin sees it in the share dialog, with who made it, and can change it.
check "the admin sees the teammate's link" "1 Lisa 0" "$(as $A "$B/api/shares?folder_id=$F" | j 'count($d["shares"])." ".$d["shares"][0]["creator_name"]." ".(int)$d["shares"][0]["mine"]')"
check "the admin's own list stays his own" 0 "$(as $A $B/api/shares | j 'count($d["shares"])')"
check "the admin edits it" "200 1" "$(code $A -X PATCH -d '{"show_names":true}' $B/api/shares/$LID) $(curl -s $B/api/s/$LT | j '(int)$d["show_names"]')"
check "and sees its statistics" 200 "$(code $A $B/api/shares/$LID/events)"
check "Lisa still sees it as hers" "1 1" "$(as $M "$B/api/shares?folder_id=$F" | j 'count($d["shares"])." ".(int)$d["shares"][0]["mine"]')"

# Not for a teammate without admin rights or access, nor an admin of another team.
check "a non-admin teammate doesn't see it" 0 "$(as $N "$B/api/shares?folder_id=$F" | j 'count($d["shares"])')"
check "nor can change it" "404 404" "$(code $N -X PATCH -d '{"allow_download":false}' $B/api/shares/$LID) $(code $X -X PATCH -d '{"allow_download":false}' $B/api/shares/$LID)"
check "another team's admin doesn't see it" 0 "$(as $X "$B/api/shares?folder_id=$F" | j 'count($d["shares"])')"
as $X -X DELETE $B/api/shares/$LID >/dev/null
check "nor delete it" 200 "$(curl -s -o /dev/null -w '%{http_code}' $B/api/s/$LT)"
as $A -X DELETE $B/api/shares/$LID >/dev/null
check "the admin can delete it" 404 "$(curl -s -o /dev/null -w '%{http_code}' $B/api/s/$LT)"

[ $fail = 0 ] && echo "all ok" || { echo "FAILURES"; exit 1; }
