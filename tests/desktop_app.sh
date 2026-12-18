#!/usr/bin/env bash
# Desktop app (desktop/): two clouds side by side, a big folder that survives a killed upload and a server that
# goes away mid-upload, files already there are skipped (no new versions), replace/skip/keep both on a taken name,
# Claude uploads and makes a link over MCP, everything else Claude may do (folders, move, copy, rename, trash,
# restore, download, search, links with password/expiry sent by mail, team shares, versions, favourites), and a
# deleted app password signs the app out. Builds desktop/ with cargo; two throwaway copies of cloud/ with
# their own DBs on 127.0.0.1:8794 and :8795. Uses the keychain (entries are removed again). Run: bash tests/desktop_app.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
NYZA="$ROOT/desktop/target/debug/nyza"
export NYZA_HOME="$TMP/home"
fail=0
(cd "$ROOT/desktop" && cargo build -q)

cleanup() {
  "$NYZA" remove-account o@t.local >/dev/null 2>&1 || true
  "$NYZA" remove-account p@t.local >/dev/null 2>&1 || true
  stop 1; stop 2
  [ -n "${UP:-}" ] && kill "$UP" 2>/dev/null || true
  [ -n "${SINK:-}" ] && { kill "$SINK" && wait "$SINK"; } 2>/dev/null || true
  mysql -uroot -e "DROP DATABASE IF EXISTS nyza_desk1; DROP DATABASE IF EXISTS nyza_desk2" || true
  rm -rf "$TMP"
}
trap cleanup EXIT

# setup <n> <port> <email>: a cloud with one user
setup() {
  local D="$TMP/cloud$1" DB="nyza_desk$1"
  cp -R "$ROOT/cloud" "$D"; rm -rf "$D/storage"
  sed -i.bak 's/WHERE id = (SELECT MAX(id) FROM companies);/WHERE id = (SELECT m FROM (SELECT MAX(id) m FROM companies) t);/' "$D/migrations/mysql/034_companies.sql"
  sed -e "s/'name'    => 'nyza'/'name'    => '$DB'/" -e "s/'user'    => 'nyza'/'user'    => 'root'/" \
      -e "s/'pass'    => 'CHANGE_ME'/'pass'    => ''/" -e "s/CHANGE_ME_use_a_random/desktoptest_secret_abcdefghijklmnopqrstuvwxyz0123456789/" \
      -e "s/'host'   => '',/'host'   => '127.0.0.1',/" -e "s/'port'   => 587,/'port'   => 8793,/" -e "s/'secure' => 'tls',/'secure' => 'none',/" \
      "$D/config.example.php" > "$D/config.php" # mail goes to the catcher in step 7
  mkdir -p "$D/storage/files" "$D/storage/temp"
  mysql -uroot -e "DROP DATABASE IF EXISTS $DB; CREATE DATABASE $DB CHARACTER SET utf8 COLLATE utf8_unicode_ci;"
  cat > "$D/seed.php" <<EOF
<?php
require __DIR__.'/vendor/autoload.php';
putenv('DB_NAME=$DB');
\$pdo = Nyza\Database::pdo();
\$pdo->exec("INSERT IGNORE INTO workspaces (id, name) VALUES (1, 'T')");
\$pdo->prepare("INSERT INTO users (email,name,password_hash,role,active,is_primary,workspace_id) VALUES ('$3','User $1',?,'admin',1,1,1)")->execute([password_hash('pw12345678', PASSWORD_DEFAULT)]);
EOF
  (cd "$D" && php -d display_errors=0 seed.php 2>/dev/null)
  serve "$1" "$2"
}
serve() { (cd "$TMP/cloud$1" && PHP_CLI_SERVER_WORKERS=4 exec php -d display_errors=0 -S 127.0.0.1:$2 index.php >/dev/null 2>&1) & eval "SRV$1=$!"; sleep 1; }
stop() { local p; eval "p=\${SRV$1:-}"; [ -n "$p" ] || return 0; pkill -P "$p" 2>/dev/null || true; kill "$p" 2>/dev/null || true; wait "$p" 2>/dev/null || true; }
check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected $2, got $3"; fail=1; fi; }
q() { mysql -uroot -N "nyza_desk$1" -e "$2"; }
# app password for <port> <email>, made like in the web settings
apppw() {
  local T; T=$(curl -s -X POST -H 'Content-Type: application/json' -d '{"email":"'$2'","password":"pw12345678"}' http://127.0.0.1:$1/api/auth/login | php -r 'echo json_decode(stream_get_contents(STDIN),true)["token"];')
  curl -s -H "Authorization: Bearer $T" -H 'Content-Type: application/json' -X POST -d '{"name":"Test"}' http://127.0.0.1:$1/api/app-passwords | php -r 'echo json_decode(stream_get_contents(STDIN),true)["password"];'
}
setup 1 8794 o@t.local
setup 2 8795 p@t.local

echo "$(apppw 8794 o@t.local)" | "$NYZA" add-account http://127.0.0.1:8794 o@t.local >/dev/null
echo pw12345678 | "$NYZA" add-account http://127.0.0.1:8795/ p@t.local >/dev/null # the account password: the app makes its own app password
check "signing in with the account password stores an app password, not the password" "nyza Desktop (" "$(q 2 "SELECT LEFT(name, 14) FROM app_passwords")"
check "two accounts on two clouds" 2 "$("$NYZA" accounts | grep -c '@t.local')"
echo pw12345678 | "$NYZA" add-account http://127.0.0.1:8795 P@t.local >/dev/null
check "signing in to the same cloud again renews it, no second copy" 2 "$("$NYZA" accounts | grep -c '@t.local')"

# A big folder: large files, a nested folder of small ones, an empty file, Finder junk.
S="$TMP/data/Shooting"; mkdir -p "$S/RAW"
for i in 1 2 3; do dd if=/dev/urandom of="$S/clip$i.mov" bs=1048576 count=20 2>/dev/null; done
dd if=/dev/urandom of="$S/big.mov" bs=1048576 count=45 2>/dev/null
for i in $(seq 1 30); do dd if=/dev/urandom of="$S/RAW/img$i.cr3" bs=1024 count=$((100 + i)) 2>/dev/null; done
: > "$S/leer.txt"; echo junk > "$S/.DS_Store"; echo junk > "$S/RAW/._img1.cr3"
N=$(find "$S" -type f ! -name '.DS_Store' ! -name '._*' | wc -l | tr -d ' ')

# 1) killed in the middle (like a crash or a closed lid without power)
"$NYZA" upload "$S" -a 8794 >/dev/null 2>&1 & UP=$!
for _ in $(seq 1 100); do [ "$(q 1 "SELECT COALESCE(SUM(received),0) > 30000000 FROM upload_sessions")" = 1 ] && break; sleep 0.2; done
kill -9 $UP 2>/dev/null || true; wait $UP 2>/dev/null || true; UP=
check "the killed upload left a partial file on the server" 1 "$(q 1 "SELECT COUNT(*) > 0 FROM upload_sessions WHERE status='open' AND received > 0")"

# 2) run again; the server goes away in the middle and comes back: the upload waits and carries on by itself
"$NYZA" upload "$S" -a 8794 > "$TMP/out" 2>&1 & UP=$!
for _ in $(seq 1 100); do [ "$(q 1 "SELECT COUNT(*) FROM files")" -gt 3 ] && break; sleep 0.2; done
stop 1; sleep 4; serve 1 8794
(sleep 300; kill $UP 2>/dev/null) & WD=$! # a hang fails the test instead of blocking it
wait $UP && rc=0 || rc=$?; UP=; { kill $WD && wait $WD; } 2>/dev/null || true
check "the upload finished after the server outage" "0" "$rc"
check "it reported the outage instead of giving up" yes "$(grep -q 'neuer Versuch' "$TMP/out" && echo yes || echo no)"
check "every file is there once" "$N $N" "$(q 1 "SELECT COUNT(*), COUNT(DISTINCT name) FROM files WHERE deleted_at IS NULL" | tr '\t' ' ')"
check "no Finder junk" 0 "$(q 1 "SELECT COUNT(*) FROM files WHERE name LIKE '.%'")"
check "the folder structure: RAW sits in Shooting" "Shooting" "$(q 1 "SELECT p.name FROM folders f JOIN folders p ON p.id = f.parent_id WHERE f.name = 'RAW'")"
check "each folder made once (the retries did not make copies)" 2 "$(q 1 "SELECT COUNT(*) FROM folders")"
bad=0
while IFS= read -r f; do
  want=$(shasum -a 256 < "$f" | cut -d' ' -f1)
  sp=$(q 1 "SELECT storage_path FROM files WHERE name = '$(basename "$f")' AND deleted_at IS NULL")
  got=$(shasum -a 256 < "$TMP/cloud1/storage/files/$sp" | cut -d' ' -f1)
  [ "$want" = "$got" ] || { bad=$((bad + 1)); echo "  differs: $f"; }
done < <(find "$S" -type f ! -name '.DS_Store' ! -name '._*')
check "every file is byte for byte the original" 0 "$bad"

# 3) the same folder again: everything is already there, nothing is sent, no new versions
check "uploading it again skips everything" "Fertig: $N Dateien" "$("$NYZA" upload "$S" -a 8794 2>/dev/null)"
check "… and makes no new versions" 0 "$(q 1 "SELECT COUNT(*) FROM file_versions")"

# 4) the second cloud next to it
echo hallo > "$TMP/data/notiz.txt"
"$NYZA" upload "$TMP/data/notiz.txt" -a 8795 >/dev/null 2>&1
check "the second account uploads to its own cloud" "1 0" "$(q 2 "SELECT COUNT(*) FROM files WHERE name='notiz.txt'") $(q 1 "SELECT COUNT(*) FROM files WHERE name='notiz.txt'")"
check "a cloud name that fits both is refused, not guessed" "mehrere" "$("$NYZA" ls -a 127.0.0.1 2>&1 | grep -o mehrere)"
check "nyza ls shows a cloud folder" "RAW/ leer.txt" "$("$NYZA" ls Shooting -a 8794 | grep -E '^(RAW/|leer.txt)' | cut -d' ' -f1 | sort | tr '\n' ' ' | sed 's/ $//')"

# 5) Claude over MCP: upload into a folder, wait for it, make a link
echo "von claude" > "$TMP/data/claude.txt"
OUT=$({
  echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}'
  echo '{"jsonrpc":"2.0","method":"notifications/initialized"}'
  echo '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
  echo '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"upload","arguments":{"paths":["'"$TMP/data/claude.txt"'"],"to":"Shooting/RAW","account":"8794"}}}'
  sleep 3
  echo '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"status","arguments":{}}}'
  echo '{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"link","arguments":{"path":"Shooting/RAW","account":"8794"}}}'
} | "$NYZA" mcp)
j() { echo "$OUT" | php -r '$id='"$1"'; foreach (explode("\n", stream_get_contents(STDIN)) as $l) { $d = json_decode($l, true); if (($d["id"] ?? 0) == $id) { '"$2"'; } }'; }
check "MCP lists its tools" "accounts,copy,delete,download,favorite,link,links,list,mkdir,move,rename,restore,restore_version,search,share_user,status,trash,unlink,upload,users,versions" "$(j 2 '$n = array_column($d["result"]["tools"], "name"); sort($n); echo implode(",", $n);')"
check "MCP upload is done" "Nichts mehr offen." "$(j 4 'echo substr($d["result"]["content"][0]["text"], -18);')"
check "… and the file sits in Shooting/RAW" "RAW" "$(q 1 "SELECT f.name FROM files x JOIN folders f ON f.id = x.folder_id WHERE x.name = 'claude.txt'")"
URL=$(j 5 'echo $d["result"]["content"][0]["text"];')
check "MCP makes a link that opens" 200 "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:8794/api/s/${URL##*/s/}")"
check "the link carries Claude's name" "Claude" "$(q 1 "SELECT label FROM share_links")"

# 6) a taken name: skip keeps the old one, keep_both adds "Name (2)", replace makes a version
n() { "$NYZA" -a 8794 "$@" 2>&1; }
mkdir -p "$TMP/v" && echo eins > "$TMP/v/bericht.txt"
n upload "$TMP/v/bericht.txt" --to Shooting >/dev/null
echo zwei-und-laenger > "$TMP/v/bericht.txt"
n upload "$TMP/v/bericht.txt" --to Shooting --mode skip >/dev/null
check "skip leaves the file in the cloud as it was" "5 0" "$(q 1 "SELECT size, (SELECT COUNT(*) FROM file_versions) FROM files WHERE name='bericht.txt'" | tr '\t' ' ')"
n upload "$TMP/v/bericht.txt" --to Shooting --mode keep_both >/dev/null
check "keep_both saves it next to it" "bericht (2).txt" "$(q 1 "SELECT name FROM files WHERE name LIKE 'bericht (%'")"
n upload "$TMP/v/bericht.txt" --to Shooting --mode replace >/dev/null
check "replace makes the old one a version" "17 1" "$(q 1 "SELECT size, (SELECT COUNT(*) FROM file_versions) FROM files WHERE name='bericht.txt'" | tr '\t' ' ')"
check "versions lists it" "1" "$(n versions Shooting/bericht.txt | grep -c '^#')"
n restore-version Shooting/bericht.txt "$(n versions Shooting/bericht.txt | grep '^#' | cut -d' ' -f1)" >/dev/null
check "restore-version brings back the old content" 5 "$(q 1 "SELECT size FROM files WHERE name='bericht.txt'")"

# 7) everything else Claude may do (the CLI runs the same tools as MCP)
n mkdir Kunden/Peak/2026 >/dev/null
check "mkdir makes the missing folders" "Kunden/Peak/2026" "$(q 1 "SELECT CONCAT(a.name,'/',b.name,'/',c.name) FROM folders c JOIN folders b ON b.id=c.parent_id JOIN folders a ON a.id=b.parent_id WHERE c.name='2026'")"
n mv Shooting/leer.txt Shooting/bericht.txt --to Kunden/Peak >/dev/null
check "mv moves files" "Peak Peak" "$(q 1 "SELECT f.name FROM files x JOIN folders f ON f.id=x.folder_id WHERE x.name IN ('leer.txt','bericht.txt') ORDER BY x.name" | tr '\n' ' ' | sed 's/ $//')"
n mv Kunden/Peak/2026 --to Kunden >/dev/null
check "mv moves folders" "Kunden" "$(q 1 "SELECT p.name FROM folders f JOIN folders p ON p.id=f.parent_id WHERE f.name='2026'")"
n cp Shooting/RAW --to Kunden >/dev/null
check "cp copies a folder with what is in it" "31" "$(q 1 "SELECT COUNT(*) FROM files x JOIN folders f ON f.id=x.folder_id JOIN folders p ON p.id=f.parent_id WHERE f.name='RAW' AND p.name='Kunden' AND x.deleted_at IS NULL")"
n rename Kunden/Peak/leer.txt notizen.txt >/dev/null
check "rename" 1 "$(q 1 "SELECT COUNT(*) FROM files WHERE name='notizen.txt'")"
n rm Kunden/Peak/notizen.txt Kunden/2026 >/dev/null
check "rm puts a file and a folder in the trash" "1 1" "$(q 1 "SELECT (SELECT deleted_at IS NOT NULL FROM files WHERE name='notizen.txt'), (SELECT deleted_at IS NOT NULL FROM folders WHERE name='2026')" | tr '\t' ' ')"
check "trash shows it" 1 "$(n trash | grep -c '^notizen.txt')"
n restore notizen.txt >/dev/null
check "restore brings it back" 0 "$(q 1 "SELECT deleted_at IS NOT NULL FROM files WHERE name='notizen.txt'")"
check "search finds it with its path" "Kunden/Peak/notizen.txt" "$(n search notizen | cut -d' ' -f1)"
n download Shooting/RAW --to "$TMP/dl" >/dev/null
check "download fetches a whole folder" 31 "$(find "$TMP/dl/RAW" -type f | wc -l | tr -d ' ')"
check "… byte for byte" "$(shasum -a 256 < "$S/RAW/img7.cr3")" "$(shasum -a 256 < "$TMP/dl/RAW/img7.cr3")"
n fav Shooting >/dev/null
check "fav marks a folder" 1 "$(q 1 "SELECT starred FROM folders WHERE name='Shooting'")"
q 1 "INSERT INTO users (email,name,password_hash,role,active,is_primary,workspace_id) VALUES ('team@t.local','Team',' ','user',1,0,1)"
n share Kunden team@t.local --edit >/dev/null
check "share gives a team member the folder" "1" "$(q 1 "SELECT s.can_edit FROM internal_shares s JOIN users u ON u.id=s.target_user_id WHERE u.email='team@t.local'")"
# a link with password and end date, sent by mail (to a local mail catcher)
python3 - "$TMP/mail" <<'PY' & SINK=$!
import socket, sys
s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); s.bind(('127.0.0.1', 8793)); s.listen(5)
out = open(sys.argv[1], 'ab')
while True:
    c, _ = s.accept(); f = c.makefile('rb'); c.sendall(b'220 sink\r\n'); data = False
    for l in f:
        if data:
            if l == b'.\r\n': data = False; c.sendall(b'250 ok\r\n'); out.flush()
            else: out.write(l)
            continue
        cmd = l[:4].upper()
        c.sendall({b'EHLO': b'250 sink\r\n', b'HELO': b'250 sink\r\n', b'DATA': b'354 go\r\n', b'QUIT': b'221 bye\r\n'}.get(cmd, b'250 ok\r\n'))
        if cmd == b'DATA': data = True
        if cmd == b'QUIT': break
    c.close()
PY
sleep 0.5
OUT=$(n link Kunden --password geheim123 --expires 2030-01-31 --email kunde@example.com --message "Hier die Daten")
check "link with --email says it was sent" "Per Mail geschickt an kunde@example.com" "$(echo "$OUT" | tail -1)"
check "… the mail went out to that address" yes "$(grep -qi 'To: kunde@example.com' "$TMP/mail" && echo yes || echo no)"
check "… with password and end date" "1 2030-01-31 23:59:59" "$(q 1 "SELECT password_hash IS NOT NULL, expires_at FROM share_links WHERE notify_emails='kunde@example.com'" | tr '\t' ' ')"
check "links lists it" 1 "$(n links | grep -c 'mit Passwort, bis 2030-01-31')"
n unlink "$(echo "$OUT" | head -1)" >/dev/null
check "unlink deletes it" 0 "$(q 1 "SELECT COUNT(*) FROM share_links WHERE notify_emails='kunde@example.com'")"

# 8) the app password deleted in the web: the app is signed out with a clear message
q 2 "DELETE FROM app_passwords"
"$NYZA" ls -a 8795 > "$TMP/out" 2>&1 || true
check "a deleted app password signs the app out" "Abgemeldet" "$(cut -c1-10 "$TMP/out")"
exit $fail
