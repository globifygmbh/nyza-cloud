#!/usr/bin/env bash
# Checks the public share endpoints' guards: password-guess cap, picks max,
# reopen-on-change, emoji, no empty rows. Builds a throwaway copy of cloud/ with
# its own database, runs it on 127.0.0.1:8792, and removes everything after.
# Needs: php, mysql CLI with a passwordless local root. Run: bash tests/share_selection.sh
set -euo pipefail
SRC="$(cd "$(dirname "$0")/../cloud" && pwd)"
TMP="$(mktemp -d)"
DB=nyza_selftest
PORT=8792
B="http://127.0.0.1:$PORT/api/s/gal1/selection"
K=abcdefghijklmnop1234
fail=0

cleanup() { [ -n "${PID:-}" ] && kill "$PID" 2>/dev/null || true; mysql -uroot -e "DROP DATABASE IF EXISTS $DB" || true; rm -rf "$TMP"; }
trap cleanup EXIT

cp -R "$SRC" "$TMP/cloud"
cd "$TMP/cloud"
rm -rf storage
# MySQL 8 refuses migration 034's self-referencing UPDATE; same rewrite as on the hosts that need it.
sed -i.bak 's/WHERE id = (SELECT MAX(id) FROM companies);/WHERE id = (SELECT m FROM (SELECT MAX(id) m FROM companies) t);/' migrations/mysql/034_companies.sql
sed -e "s/'name'    => 'nyza'/'name'    => '$DB'/" -e "s/'user'    => 'nyza'/'user'    => 'root'/" \
    -e "s/'pass'    => 'CHANGE_ME'/'pass'    => ''/" -e "s/CHANGE_ME_use_a_random/selftest_secret_abcdefghijklmnopqrstuvwxyz0123456789/" \
    config.example.php > config.php
mkdir -p storage/files storage/temp
mysql -uroot -e "DROP DATABASE IF EXISTS $DB; CREATE DATABASE $DB CHARACTER SET utf8 COLLATE utf8_unicode_ci;"
cat > seed.php <<EOF
<?php
require __DIR__.'/vendor/autoload.php';
putenv('DB_NAME=$DB');
\$pdo = Nyza\Database::pdo();
\$pdo->exec("INSERT INTO workspaces (name) VALUES ('T')");
\$pdo->prepare("INSERT INTO users (email,name,password_hash,role,active,is_primary,workspace_id) VALUES ('o@t.local','O',?,'admin',1,1,1)")->execute([password_hash('x', PASSWORD_DEFAULT)]);
\$pdo->exec("INSERT INTO folders (user_id,name,kind,tone) VALUES (1,'G','gallery','violet')");
\$pdo->exec("INSERT INTO files (user_id,folder_id,name,size,mime_type,storage_path,kind) VALUES (1,1,'a.jpg',1,'image/jpeg','a','image'),(1,1,'b.jpg',1,'image/jpeg','b','image')");
\$pdo->prepare("INSERT INTO share_links (user_id,folder_id,token,allow_download,gallery,selection,selection_max,password_hash) VALUES (1,1,'gal1',1,1,1,1,?)")->execute([password_hash('pw', PASSWORD_DEFAULT)]);
EOF
php -d display_errors=0 seed.php
php -d display_errors=0 -S 127.0.0.1:$PORT index.php >/dev/null 2>&1 & PID=$!
sleep 1

check() { # name, expected, actual
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected $2, got $3"; fail=1; fi
}
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
put() { curl -s -X PUT -H 'Content-Type: application/json' -d "$1" "$B"; }
q() { mysql -uroot -N "$DB" -e "$1"; }

for i in $(seq 1 30); do code "$B?key=$K&p=bad$i" >/dev/null; done
check "31st wrong password is blocked" 429 "$(code "$B?key=$K&p=bad31")"
check "right password is blocked too while the cap holds (no oracle)" 429 "$(code "$B?key=$K&p=pw")"
find storage/temp/rl -type f -delete

put '{"key":"'$K'","password":"pw","file_ids":[]}' >/dev/null
check "empty save creates no row" 0 "$(q 'SELECT COUNT(*) FROM share_selections')"
put '{"key":"'$K'","password":"pw","file_ids":[1]}' >/dev/null
check "over max is refused" selection_max "$(put '{"key":"'$K'","password":"pw","file_ids":[1,2]}' | sed -n 's/.*"code":"\([a-z_]*\)".*/\1/p')"
put '{"key":"'$K'","password":"pw","file_ids":[1],"submit":true,"name":"Anna 😊","note":"Danke 🙏"}' >/dev/null
check "emoji stripped, submit stored" "Anna" "$(q 'SELECT name FROM share_selections WHERE submitted_at IS NOT NULL')"
put '{"key":"'$K'","password":"pw","file_ids":[2]}' >/dev/null
check "changing a submitted pick reopens it" NULL "$(q 'SELECT IFNULL(submitted_at,"NULL") FROM share_selections')"
q "UPDATE share_links SET selection_max = 0"; put '{"key":"'$K'","password":"pw","file_ids":[1,2]}' >/dev/null; q "UPDATE share_links SET selection_max = 1"
check "removing still works after the owner lowered the max" '[2]' "$(put '{"key":"'$K'","password":"pw","file_ids":[2]}' | sed -n 's/.*"file_ids":\(\[[0-9,]*\]\).*/\1/p')"
check "wrong password on the selection endpoint" 401 "$(code "$B?key=$K&p=nope")"

# Video in pieces: a player's open range gets 4 MB, not the whole file (whole-file answers held a PHP worker per
# video tile until the cloud hung), the next pieces don't count as more downloads, a download stays one piece,
# and the portal answers ranges too.
head -c 10485760 /dev/zero > storage/files/big
q "INSERT INTO files (id,user_id,folder_id,name,size,mime_type,storage_path,kind) VALUES (9,1,1,'clip.mp4',10485760,'video/mp4','big','video')"
q "INSERT INTO portals (id,user_id,name,token) VALUES (1,1,'P','port1'); INSERT INTO portal_items (portal_id,file_id) VALUES (1,9)"
F="http://127.0.0.1:$PORT/api/s/gal1/file/9?p=pw"
hdr() { curl -s -o /dev/null -D - "$@" | tr -d '\r' | grep -i -E '^(HTTP/|content-range:)' | sed -E 's/^HTTP\/[0-9.]+ //; s/^[Cc]ontent-[Rr]ange: //' | tr '\n' ' '; }
check "an open range gets the first 4 MB" "206 Partial Content bytes 0-4194303/10485760 " "$(hdr -H 'Range: bytes=0-' "$F")"
check "the next piece follows on" "206 Partial Content bytes 4194304-8388607/10485760 " "$(hdr -H 'Range: bytes=4194304-' "$F")"
check "the end of the file is answered as asked" "206 Partial Content bytes 9437184-10485759/10485760 " "$(hdr -H 'Range: bytes=9437184-' "$F")"
check "pieces after the first don't count as downloads" 1 "$(q "SELECT COUNT(*) FROM share_events WHERE type='download' AND file_id=9")"
check "a download with a range is not cut" "206 Partial Content bytes 0-10485759/10485760 " "$(hdr -H 'Range: bytes=0-' "$F&dl=1")"
check "the portal answers ranges in pieces too" "206 Partial Content bytes 0-4194303/10485760 " "$(hdr -H 'Range: bytes=0-' "http://127.0.0.1:$PORT/api/portal/port1/file/9")"

exit $fail
