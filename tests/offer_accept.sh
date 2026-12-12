#!/usr/bin/env bash
# Accepting an offer online: optional items don't count until the customer ticks them on the signing
# page; signing accepts the offer and, per its payment terms, the deposit/prepayment invoice is created
# and mailed (to the contact, else to the signer). Mails go to a tiny SMTP sink.
# Throwaway copy of cloud/ with its own DB on 127.0.0.1:8785. Run: bash tests/offer_accept.sh
set -euo pipefail
SRC="$(cd "$(dirname "$0")/../cloud" && pwd)"
TMP="$(mktemp -d)"
DB=nyza_offertest
PORT=8785
SMTP=8786
B="http://127.0.0.1:$PORT"
fail=0
cleanup() { [ -n "${PID:-}" ] && kill "$PID" 2>/dev/null || true; [ -n "${SINK:-}" ] && kill "$SINK" 2>/dev/null || true; mysql -uroot -e "DROP DATABASE IF EXISTS $DB" || true; rm -rf "$TMP"; }
trap cleanup EXIT

cp -R "$SRC" "$TMP/cloud"; cd "$TMP/cloud"; rm -rf storage
sed -i.bak 's/WHERE id = (SELECT MAX(id) FROM companies);/WHERE id = (SELECT m FROM (SELECT MAX(id) m FROM companies) t);/' migrations/mysql/034_companies.sql
sed -e "s/'name'    => 'nyza'/'name'    => '$DB'/" -e "s/'user'    => 'nyza'/'user'    => 'root'/" \
    -e "s/'pass'    => 'CHANGE_ME'/'pass'    => ''/" -e "s/CHANGE_ME_use_a_random/offertest_secret_abcdefghijklmnopqrstuvwxyz0123456789/" \
    -e "s/'host'   => '',/'host'   => '127.0.0.1',/" -e "s/'port'   => 587,/'port'   => $SMTP,/" -e "s/'secure' => 'tls',/'secure' => 'none',/" config.example.php > config.php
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
# SMTP sink: answers every command with 250 and appends each message to mails.txt.
cat > "$TMP/sink.py" <<'EOF'
import socket, sys
s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); s.bind(('127.0.0.1', int(sys.argv[1]))); s.listen(5)
out = open(sys.argv[2], 'ab', buffering=0)
while True:
    c, _ = s.accept(); f = c.makefile('rb'); c.sendall(b'220 sink\r\n'); data = False
    for line in f:
        if data:
            if line.rstrip(b'\r\n') == b'.': data = False; c.sendall(b'250 ok\r\n')
            else: out.write(line)
        elif line[:4].upper() == b'DATA': data = True; c.sendall(b'354 go\r\n')
        elif line[:4].upper() == b'QUIT': c.sendall(b'221 bye\r\n'); break
        else: c.sendall(b'250 ok\r\n')
    c.close()
EOF
: > "$TMP/mails.txt"
python3 -I "$TMP/sink.py" $SMTP "$TMP/mails.txt" & SINK=$!
php -d display_errors=0 -S 127.0.0.1:$PORT index.php >/dev/null 2>&1 & PID=$!
sleep 1

check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected $2, got $3"; fail=1; fi; }
q() { mysql -uroot -N --default-character-set=utf8mb4 "$DB" -e "$1"; }
j() { php -r '$d=json_decode(stream_get_contents(STDIN),true); echo '"$1"';'; }
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
T=$(curl -s -X POST -H 'Content-Type: application/json' -d '{"email":"o@t.local","password":"pw12345678"}' $B/api/auth/login | j '$d["token"]')
A=(-H "Authorization: Bearer $T" -H 'Content-Type: application/json')
SIG=$(php -r '$im = imagecreatetruecolor(300, 100); imagefill($im, 0, 0, imagecolorallocate($im, 255, 255, 255)); imageline($im, 10, 80, 290, 20, 0); ob_start(); imagepng($im); echo "data:image/png;base64," . base64_encode(ob_get_clean());')
sign() { curl -s -X POST -H 'Content-Type: application/json' -d '{"name":"Max Muster","signature":"'$SIG'","options":'"$2"'}' $B/api/sign/$1; }

# 1) Deposit 30 %, two optional items; the contact has no e-mail, so the invoice goes to the signer.
C1=$(curl -s "${A[@]}" -X POST -d '{"kind":"company","name":"Peak GmbH","is_customer":1}' $B/api/contacts | j '$d["contact"]["id"]')
D=$(curl -s "${A[@]}" -X POST -d '{"type":"offer","contact_id":'$C1',"pay_mode":"deposit","deposit_pct":30,"intro_text":"Gerne bieten wir an:","items":[
  {"description":"Eventvideo","quantity":1,"unit_price_net":1000,"tax_rate":20},
  {"description":"Drohnenflug","quantity":1,"unit_price_net":300,"tax_rate":20,"optional":1},
  {"description":"Fotos","quantity":1,"unit_price_net":200,"tax_rate":20,"optional":1}]}' $B/api/documents)
OID=$(echo "$D" | j '$d["document"]["id"]')
check "optional items don't count in the offer sum" 1200 "$(echo "$D" | j '$d["document"]["gross"]')"
check "the items say which ones are optional" "0,1,1" "$(echo "$D" | j 'implode(",", array_map(fn($i) => (int)$i["optional"], $d["document"]["items"]))')"
check "payment terms are stored" "deposit 30" "$(echo "$D" | j '$d["document"]["pay_mode"] . " " . $d["document"]["deposit_pct"]')"
curl -s "${A[@]}" $B/api/documents/$OID/pdf > "$TMP/offer.pdf"
TXT=$(pdftotext "$TMP/offer.pdf" - | tr '\n' ' ')
check "the offer PDF marks optional items and states the deposit" "1 1 1" "$(echo "$TXT" | grep -c 'OPTIONAL\|Optional') $(echo "$TXT" | grep -c '30 % Anzahlung') $(echo "$TXT" | grep -c 'nicht in der Summe')"

R=$(curl -s "${A[@]}" -X POST -d '{"document_id":'$OID',"signer_name":"Max Muster","signer_email":"max@example.test"}' $B/api/signatures)
TOK=$(echo "$R" | j '$d["request"]["token"]')
I=$(curl -s $B/api/sign/$TOK)
check "the signing page gets the items and terms" "3 deposit" "$(echo "$I" | j 'count($d["request"]["offer"]["items"]) . " " . $d["request"]["offer"]["pay_mode"]')"
DRONE=$(q "SELECT id FROM document_items WHERE document_id=$OID AND description='Drohnenflug'")
S=$(sign $TOK "[$DRONE]")
check "signing reports the invoice mail" 1 "$(echo "$S" | j '(int)$d["invoice_mailed"]')"
check "the ticked option now counts, the other doesn't" "1560.00 0 1" "$(q "SELECT CONCAT(gross, ' ', (SELECT optional FROM document_items WHERE id=$DRONE), ' ', (SELECT optional FROM document_items WHERE document_id=$OID AND description='Fotos')) FROM documents WHERE id=$OID")"
check "the offer is accepted, signed and has a number" "1 1 AN-" "$(q "SELECT CONCAT(accepted_at IS NOT NULL, ' ', signed_at IS NOT NULL, ' ', LEFT(number, 3)) FROM documents WHERE id=$OID")"
check "a 30 % deposit invoice over the taken items" "390.00 468.00" "$(q "SELECT CONCAT(net, ' ', gross) FROM documents WHERE type='invoice' AND converted_from_offer_id=$OID")"
INV=$(q "SELECT number FROM documents WHERE type='invoice' AND converted_from_offer_id=$OID")
check "the invoice was mailed to the signer with its PDF" "1 1 1" "$(grep -c '^To: max@example.test' "$TMP/mails.txt") $(grep -c "^Subject: Rechnung $INV" "$TMP/mails.txt") $(grep -c "filename=$INV.pdf" "$TMP/mails.txt")"
check "signing again neither works nor bills twice" "409 1" "$(code -X POST -H 'Content-Type: application/json' -d '{"name":"X","signature":"'$SIG'"}' $B/api/sign/$TOK) $(q "SELECT COUNT(*) FROM documents WHERE converted_from_offer_id=$OID")"

# 2) Prepayment: the full invoice goes to the contact's own address, with an invoice intro (not the offer's).
C2=$(curl -s "${A[@]}" -X POST -d '{"kind":"company","name":"Nord AG","email":"buchhaltung@nord.test","is_customer":1}' $B/api/contacts | j '$d["contact"]["id"]')
O2=$(curl -s "${A[@]}" -X POST -d '{"type":"offer","contact_id":'$C2',"pay_mode":"prepay","intro_text":"Gerne bieten wir an:","items":[{"description":"Logo","quantity":1,"unit_price_net":500,"tax_rate":20},{"description":"Extra","quantity":1,"unit_price_net":99,"tax_rate":20,"optional":1}]}' $B/api/documents | j '$d["document"]["id"]')
TOK2=$(curl -s "${A[@]}" -X POST -d '{"document_id":'$O2',"signer_name":"Eva","signer_email":"eva@example.test"}' $B/api/signatures | j '$d["request"]["token"]')
sign $TOK2 '[]' >/dev/null
check "prepayment: the whole offer without the untaken option" "600.00 1" "$(q "SELECT CONCAT(gross, ' ', intro_text LIKE '%Vorauszahlung%') FROM documents WHERE type='invoice' AND converted_from_offer_id=$O2")"
check "the untaken option is not on the invoice" 0 "$(q "SELECT COUNT(*) FROM document_items i JOIN documents d ON d.id=i.document_id WHERE d.converted_from_offer_id=$O2 AND i.description='Extra'")"
check "mailed to the contact, not the signer" "1 0" "$(grep -c '^To: buchhaltung@nord.test' "$TMP/mails.txt") $(grep -c '^To: eva@example.test' "$TMP/mails.txt")"

# 3) Pay after the work: accepted, no invoice. And invoices never carry optional items.
O3=$(curl -s "${A[@]}" -X POST -d '{"type":"offer","pay_mode":"after","items":[{"description":"Schnitt","quantity":2,"unit_price_net":80,"tax_rate":20}]}' $B/api/documents | j '$d["document"]["id"]')
TOK3=$(curl -s "${A[@]}" -X POST -d '{"document_id":'$O3',"signer_name":"Max"}' $B/api/signatures | j '$d["request"]["token"]')
sign $TOK3 '[]' >/dev/null
check "pay after: accepted, no invoice yet" "1 0" "$(q "SELECT CONCAT(accepted_at IS NOT NULL, ' ', (SELECT COUNT(*) FROM documents WHERE converted_from_offer_id=$O3)) FROM documents WHERE id=$O3")"
INVD=$(curl -s "${A[@]}" -X POST -d '{"type":"invoice","pay_mode":"prepay","items":[{"description":"A","quantity":1,"unit_price_net":100,"tax_rate":20,"optional":1}]}' $B/api/documents)
check "an invoice has no optional items and no payment terms" "120 0 -" "$(echo "$INVD" | j '$d["document"]["gross"] . " " . (int)$d["document"]["items"][0]["optional"] . " " . ($d["document"]["pay_mode"] ?? "-")')"
check "the manual deposit invoice still works" 201 "$(code "${A[@]}" -X POST -d '{"percent":50}' $B/api/documents/$O3/partial-invoice)"
exit $fail
