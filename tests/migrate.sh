#!/usr/bin/env bash
# Server-to-server move between two throwaway instances: source (with data, files,
# an encrypted folder, 1500 small files, a 70 MB file) → empty target. Checks rows,
# file bytes (incl. a big file in 32 MB slices resumed from a half-done .part),
# login with the old password, the encrypted folder, and catching up files that
# were uploaded on the old server after the move.
# Needs: php (sodium), mysql CLI with passwordless local root. Run: bash tests/migrate.sh
set -euo pipefail
SRC="$(cd "$(dirname "$0")/../cloud" && pwd)"
TMP="$(mktemp -d)"
fail=0
cleanup() { kill ${PIDS:-} 2>/dev/null || true; mysql -uroot -e "DROP DATABASE IF EXISTS nyza_mig_src; DROP DATABASE IF EXISTS nyza_mig_dst" || true; rm -rf "$TMP"; }
trap cleanup EXIT

setup() { # dir db port secret adminpw
  cp -R "$SRC" "$TMP/$1"; cd "$TMP/$1"; rm -rf storage
  sed -i.bak 's/WHERE id = (SELECT MAX(id) FROM companies);/WHERE id = (SELECT m FROM (SELECT MAX(id) m FROM companies) t);/' migrations/mysql/034_companies.sql
  sed -e "s/'name'    => 'nyza'/'name'    => '$2'/" -e "s/'user'    => 'nyza'/'user'    => 'root'/" -e "s/'pass'    => 'CHANGE_ME'/'pass'    => ''/" \
      -e "s/CHANGE_ME_use_a_random/$4/" config.example.php > config.php
  mkdir -p storage/files storage/temp
  mysql -uroot -e "DROP DATABASE IF EXISTS $2; CREATE DATABASE $2 CHARACTER SET utf8 COLLATE utf8_unicode_ci;"
  cat > seed.php <<EOF
<?php
require __DIR__.'/vendor/autoload.php';
putenv('DB_NAME=$2');
\$pdo = Nyza\Database::pdo();
\$pdo->exec("INSERT INTO workspaces (name) VALUES ('T')");
\$pdo->prepare("INSERT INTO users (email,name,password_hash,role,active,is_primary,workspace_id) VALUES ('o@t.local','O',?,'admin',1,1,1)")->execute([password_hash('$5', PASSWORD_DEFAULT)]);
EOF
  php -d display_errors=0 seed.php
  php -d display_errors=0 -S 127.0.0.1:$3 index.php >/dev/null 2>&1 & PIDS="${PIDS:-} $!"
  cd - >/dev/null
}
setup src nyza_mig_src 8795 source_secret_abcdefghijklmnopqrstuvwxyz0123456789 oldpass123
setup dst nyza_mig_dst 8796 target_secret_zyxwvutsrqponmlkjihgfedcba9876543210 newpass123
sleep 1
check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected $2, got $3"; fail=1; fi; }
tok() { curl -s -X POST -H 'Content-Type: application/json' -d '{"email":"o@t.local","password":"'$2'"}' http://127.0.0.1:$1/api/auth/login | php -r '$d=json_decode(stream_get_contents(STDIN),true); echo $d["token"] ?? "";'; }
j() { php -r '$d=json_decode(stream_get_contents(STDIN),true); foreach(explode(".",$argv[1]) as $k) $d=$d[$k] ?? null; echo is_array($d)?json_encode($d):$d;' "$1"; }

S=$(tok 8795 oldpass123); A=(-H "Authorization: Bearer $S")
FID=$(curl -s "${A[@]}" -H 'Content-Type: application/json' -X POST -d '{"name":"Kunden","kind":"normal","tone":"blue"}' http://127.0.0.1:8795/api/folders | j folder.id)
head -c 300000 /dev/urandom > "$TMP/big.bin"; printf 'hallo welt' > "$TMP/a.txt"
curl -s "${A[@]}" -F "folder_id=$FID" -F "file=@$TMP/big.bin;filename=video.bin" http://127.0.0.1:8795/api/files >/dev/null
curl -s "${A[@]}" -F "file=@$TMP/a.txt;filename=Notiz.txt" http://127.0.0.1:8795/api/files >/dev/null
EID=$(curl -s "${A[@]}" -H 'Content-Type: application/json' -X POST -d '{"name":"Privat","kind":"normal","tone":"pink","encrypt_password":"geheim-ordner-1"}' http://127.0.0.1:8795/api/folders | j folder.id)
ETOK=$(curl -s "${A[@]}" -H 'Content-Type: application/json' -X POST -d '{"password":"geheim-ordner-1"}' http://127.0.0.1:8795/api/folders/$EID/open | j token)
curl -s "${A[@]}" -H "X-Folder-Key: $EID:$ETOK" -F "folder_id=$EID" -F "file=@$TMP/a.txt;filename=Tagebuch.txt" http://127.0.0.1:8795/api/files >/dev/null
CODE=$(curl -s "${A[@]}" -X POST -H 'Content-Type: application/json' -d '{}' http://127.0.0.1:8795/api/migrate/code | j code)
# Bulk + big files straight into the source storage (the move copies the whole storage tree).
mkdir -p "$TMP/src/storage/files/bulk" "$TMP/dst/storage/files/bulk"
for i in $(seq 1 1500); do printf "file-$i" > "$TMP/src/storage/files/bulk/f$i.txt"; done
head -c 73400320 /dev/urandom > "$TMP/src/storage/files/bulk/big.bin"
head -c 10485760 "$TMP/src/storage/files/bulk/big.bin" > "$TMP/dst/storage/files/bulk/big.bin.part" # an earlier, cut-off attempt

D=$(tok 8796 newpass123); B=(-H "Authorization: Bearer $D" -H 'Content-Type: application/json')
check "wrong code refused" 403 "$(curl -s -o /dev/null -w '%{http_code}' "${B[@]}" -X POST -d '{"url":"http://127.0.0.1:8795","code":"falsch"}' http://127.0.0.1:8796/api/migrate/start)"
START=$(curl -s "${B[@]}" -X POST -d '{"url":"http://127.0.0.1:8795","code":"'$CODE'"}' http://127.0.0.1:8796/api/migrate/start)
KEY=$(echo "$START" | j step_key)
check "step without the key refused" 403 "$(curl -s -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -X POST -d '{}' http://127.0.0.1:8796/api/migrate/step)"
steps() { for i in $(seq 1 60); do # no login on purpose: the step key alone must carry the move
  P=$(curl -s -H 'Content-Type: application/json' -H "X-Migrate-Step: $KEY" -X POST -d '{}' http://127.0.0.1:8796/api/migrate/step | j job.phase)
  [ "$P" = "done" ] && break
done; }
steps
check "move finished" done "$P"
for t in users folders files; do
  check "rows in $t" "$(mysql -uroot -N nyza_mig_src -e "SELECT COUNT(*) FROM $t")" "$(mysql -uroot -N nyza_mig_dst -e "SELECT COUNT(*) FROM $t")"
done
check "file bytes identical" "$(cd "$TMP/src/storage/files" && find . -type f -exec shasum {} \; | sort | shasum)" "$(cd "$TMP/dst/storage/files" && find . -type f -exec shasum {} \; | sort | shasum)"
N=$(tok 8796 oldpass123)
check "login on new server with the old password" yes "$([ -n "$N" ] && echo yes || echo no)"
NT=$(curl -s -H "Authorization: Bearer $N" -H 'Content-Type: application/json' -X POST -d '{"password":"geheim-ordner-1"}' http://127.0.0.1:8796/api/folders/$EID/open | j token)
check "encrypted folder opens on new server" "Tagebuch.txt" "$(curl -s -H "Authorization: Bearer $N" -H "X-Folder-Key: $EID:$NT" http://127.0.0.1:8796/api/folders/$EID | j files.0.name)"
curl -s "${A[@]}" -F "file=@$TMP/a.txt;filename=Nachzuegler.txt" http://127.0.0.1:8795/api/files >/dev/null
check "catch-up refused without the key" 403 "$(curl -s -o /dev/null -w '%{http_code}' -X POST http://127.0.0.1:8796/api/migrate/resync)"
curl -s -H "X-Migrate-Step: $KEY" -X POST http://127.0.0.1:8796/api/migrate/resync >/dev/null; steps
check "catch-up copies files uploaded after the move" "$(cd "$TMP/src/storage/files" && find . -type f | sort | shasum)" "$(cd "$TMP/dst/storage/files" && find . -type f | sort | shasum)"
check "second move into a non-empty server refused" 409 "$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $N" -H 'Content-Type: application/json' -X POST -d '{"url":"http://127.0.0.1:8795","code":"'$CODE'"}' http://127.0.0.1:8796/api/migrate/start)"
exit $fail
