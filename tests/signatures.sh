#!/usr/bin/env bash
# Signing a PDF in place: the drawn signature lands in the marked box on the original (plus an audit
# page), saved next to it; mail problems are reported, a signed request can't be reminded.
# Throwaway copy of cloud/ with its own DB on 127.0.0.1:8784. Run: bash tests/signatures.sh
set -euo pipefail
SRC="$(cd "$(dirname "$0")/../cloud" && pwd)"
TMP="$(mktemp -d)"
DB=nyza_signtest
PORT=8784
B="http://127.0.0.1:$PORT"
fail=0
cleanup() { [ -n "${PID:-}" ] && kill "$PID" 2>/dev/null || true; mysql -uroot -e "DROP DATABASE IF EXISTS $DB" || true; rm -rf "$TMP"; }
trap cleanup EXIT

cp -R "$SRC" "$TMP/cloud"; cd "$TMP/cloud"; rm -rf storage
sed -i.bak 's/WHERE id = (SELECT MAX(id) FROM companies);/WHERE id = (SELECT m FROM (SELECT MAX(id) m FROM companies) t);/' migrations/mysql/034_companies.sql
sed -e "s/'name'    => 'nyza'/'name'    => '$DB'/" -e "s/'user'    => 'nyza'/'user'    => 'root'/" \
    -e "s/'pass'    => 'CHANGE_ME'/'pass'    => ''/" -e "s/CHANGE_ME_use_a_random/signtest_secret_abcdefghijklmnopqrstuvwxyz0123456789/" config.example.php > config.php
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
SMTP_HOST=127.0.0.1 SMTP_PORT=1 php -d display_errors=0 -S 127.0.0.1:$PORT index.php >/dev/null 2>&1 & PID=$!
sleep 1

check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected $2, got $3"; fail=1; fi; }
q() { mysql -uroot -N "$DB" -e "$1"; }
T=$(curl -s -X POST -H 'Content-Type: application/json' -d '{"email":"o@t.local","password":"pw12345678"}' $B/api/auth/login | php -r 'echo json_decode(stream_get_contents(STDIN),true)["token"];')
A=(-H "Authorization: Bearer $T" -H 'Content-Type: application/json')
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
q() { mysql -uroot -N --default-character-set=utf8mb4 "$DB" -e "$1"; }
j() { php -r '$d=json_decode(stream_get_contents(STDIN),true); echo '"$1"';'; }
# A 2-page PDF to sign, and a drawn signature (transparent PNG, like the canvas makes).
php -r 'require "vendor/autoload.php"; $p = new FPDF(); foreach ([1, 2] as $n) { $p->AddPage(); $p->SetFont("Helvetica", "", 14); $p->Cell(0, 10, "Vertrag Seite $n"); } $p->Output("F", $argv[1]);' -- "$TMP/vertrag.pdf"
SIG=$(php -r '$im = imagecreatetruecolor(300, 100); imagesavealpha($im, true); imagefill($im, 0, 0, imagecolorallocatealpha($im, 0, 0, 0, 127)); imagesetthickness($im, 4); imageline($im, 10, 80, 290, 20, imagecolorallocate($im, 20, 20, 120)); ob_start(); imagepng($im); echo "data:image/png;base64," . base64_encode(ob_get_clean());')
FOLDER=$(curl -s "${A[@]}" -X POST -d '{"name":"Verträge","kind":"normal","tone":"blue"}' $B/api/folders | j '$d["folder"]["id"]')
FID=$(curl -s -H "Authorization: Bearer $T" -F "folder_id=$FOLDER" -F "file=@$TMP/vertrag.pdf;type=application/pdf" $B/api/files | j '$d["file"]["id"]')
R=$(curl -s "${A[@]}" -X POST -d '{"file_id":'$FID',"title":"Model-Release","signer_name":"Max","signer_email":"max@example.test","send_mail":1,"box":{"page":2,"x":0.55,"y":0.8,"w":0.35,"h":0.1}}' $B/api/signatures)
check "the box is stored with the request" 1 "$(echo "$R" | j '(int)$d["request"]["in_place"]')"
check "a mail problem is reported, not swallowed" 1 "$(echo "$R" | j '(int)!empty($d["mail_error"])')"
TOKEN=$(echo "$R" | j '$d["request"]["token"]'); ID=$(echo "$R" | j '$d["request"]["id"]')
check "signing works" 200 "$(code -X POST -H 'Content-Type: application/json' -d '{"name":"Max Muster","signature":"'$SIG'"}' $B/api/sign/$TOKEN)"
SF=$(q "SELECT signed_file_id FROM signature_requests WHERE id=$ID")
check "the signed PDF sits next to the original" "Verträge|vertrag – unterschrieben.pdf" "$(q "SELECT CONCAT((SELECT name FROM folders WHERE id=f.folder_id), '|', f.name) FROM files f WHERE f.id=$SF")"
P="storage/files/$(q "SELECT storage_path FROM files WHERE id=$SF")"
check "original pages + audit page" 3 "$(pdfinfo "$P" | awk '/^Pages:/{print $2}')"
check "name and date under the signature on page 2" 1 "$(pdftotext -f 2 -l 2 "$P" - | grep -c 'Max Muster')"
check "page 1 is untouched" 0 "$(pdftotext -f 1 -l 1 "$P" - | grep -c 'Max Muster')"
check "the audit page names the signer" 1 "$(pdftotext -f 3 -l 3 "$P" - | grep -q 'Max Muster' && echo 1)"
check "an image was placed on page 2" 1 "$(pdfimages -list -f 2 -l 2 "$P" 2>/dev/null | tail -n +3 | wc -l | tr -d ' ')"
check "a signed request can't be reminded" 409 "$(code "${A[@]}" -X POST -d '{}' $B/api/signatures/$ID/remind)"
check "and can't be signed twice" 409 "$(code -X POST -H 'Content-Type: application/json' -d '{"name":"X","signature":"'$SIG'"}' $B/api/sign/$TOKEN)"
exit $fail
