#!/usr/bin/env bash
# Content plan approval: a month link with a deadline and the customer's e-mail is mailed, the customer
# can approve everything still open at once, a new upload after "please change" is version 2 and waits
# for approval again, and the cron reminds before the deadline (once a day, twice at most).
# Throwaway copy of cloud/ with its own DB on 127.0.0.1:8788 (SMTP sink on 8789). Run: bash tests/cp_approval.sh
set -euo pipefail
SRC="$(cd "$(dirname "$0")/../cloud" && pwd)"
TMP="$(mktemp -d)"
DB=nyza_cpapproval
PORT=8788
SMTP=8789
B="http://127.0.0.1:$PORT"
fail=0
cleanup() { [ -n "${PID:-}" ] && kill "$PID" 2>/dev/null || true; [ -n "${SINK:-}" ] && kill "$SINK" 2>/dev/null || true; mysql -uroot -e "DROP DATABASE IF EXISTS $DB" || true; rm -rf "$TMP"; }
trap cleanup EXIT

cp -R "$SRC" "$TMP/cloud"; cd "$TMP/cloud"; rm -rf storage
sed -i.bak 's/WHERE id = (SELECT MAX(id) FROM companies);/WHERE id = (SELECT m FROM (SELECT MAX(id) m FROM companies) t);/' migrations/mysql/034_companies.sql
sed -e "s/'name'    => 'nyza'/'name'    => '$DB'/" -e "s/'user'    => 'nyza'/'user'    => 'root'/" \
    -e "s/'pass'    => 'CHANGE_ME'/'pass'    => ''/" -e "s/CHANGE_ME_use_a_random/cpapproval_secret_abcdefghijklmnopqrstuvwxyz0123456789/" \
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
jr() { php -r '$d=json_decode(stream_get_contents(STDIN),true); '"$1"; }
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
T=$(curl -s -X POST -H 'Content-Type: application/json' -d '{"email":"o@t.local","password":"pw12345678"}' $B/api/auth/login | j '$d["token"]')
A=(-H "Authorization: Bearer $T" -H 'Content-Type: application/json')
q "INSERT INTO app_kv (k, v) VALUES ('app_url', 'https://cloud.example.test') ON DUPLICATE KEY UPDATE v = VALUES(v)"
M=$(date +%m | sed 's/^0//'); Y=$(date +%Y); D1=$(date +%Y-%m-01)

C=$(curl -s "${A[@]}" -X POST -d '{"name":"Peak"}' $B/api/content-plan/clients | j '$d["client"]["id"]')
mk() { curl -s "${A[@]}" -X POST -d '{"client_id":'$C',"plan_date":"'$D1'","title":"'$1'","status":"draft"}' $B/api/content-plan/items | j '$d["item"]["id"]'; }
I1=$(mk Reel); I2=$(mk Story); I3=$(mk Post)
S=$(curl -s "${A[@]}" -X POST -d '{"client_id":'$C',"year":'$Y',"month":'$M'}' $B/api/content-plan/shares)
SID=$(echo "$S" | j '$d["share"]["id"]'); TOK=$(echo "$S" | j '$d["share"]["token"]')
check "a bad e-mail is refused" 422 "$(code "${A[@]}" -X PATCH -d '{"notify_email":"nope"}' $B/api/content-plan/shares/$SID)"
DUE=$(date -v+1d +%F)
R=$(curl -s "${A[@]}" -X PATCH -d '{"due_date":"'$DUE'","notify_email":"kunde@peak.test","send":true}' $B/api/content-plan/shares/$SID)
check "deadline and e-mail are stored, the link is mailed" "$DUE kunde@peak.test 1" "$(echo "$R" | j '$d["share"]["due_date"] . " " . $d["share"]["notify_email"] . " " . (int)$d["sent"]')"
check "the mail carries the link and the deadline" "1 1" "$(grep -q "cloud.example.test/cp/$TOK" "$TMP/mails.txt" && echo 1) $(grep -q "$(date -v+1d +%d.%m.%Y)" "$TMP/mails.txt" && echo 1)"
check "the customer page shows the deadline" "$DUE" "$(curl -s $B/api/cp/$TOK | j '$d["due_date"]')"

# The customer asks to change the story, then approves everything else at once.
curl -s -X POST -H 'Content-Type: application/json' -d '{"decision":"revision","comment":"Anderes Bild bitte","name":"Eva"}' $B/api/cp/$TOK/items/$I2/review >/dev/null
check "approve all takes only what's still open" 2 "$(curl -s -X POST -H 'Content-Type: application/json' -d '{"name":"Eva"}' $B/api/cp/$TOK/approve-all | j '$d["approved"]')"
check "the story keeps its change request" "approved revision approved" "$(q "SELECT GROUP_CONCAT(review_status ORDER BY id SEPARATOR ' ') FROM cp_items WHERE client_id=$C")"

# A new upload for the story is version 2 and goes back to the customer.
printf 'v1' > "$TMP/a.jpg"
curl -s -H "Authorization: Bearer $T" -F "file=@$TMP/a.jpg;type=image/jpeg" -F kind=result $B/api/content-plan/items/$I1/media >/dev/null
curl -s -H "Authorization: Bearer $T" -F "file=@$TMP/a.jpg;type=image/jpeg" -F kind=result $B/api/content-plan/items/$I2/media >/dev/null
check "an upload to an approved item stays version 1" "1 approved" "$(q "SELECT CONCAT(MAX(m.version), ' ', i.review_status) FROM cp_media m JOIN cp_items i ON i.id=m.item_id WHERE i.id=$I1")"
check "after a change request it's version 2 and open again" "2 pending" "$(q "SELECT CONCAT(MAX(m.version), ' ', i.review_status) FROM cp_media m JOIN cp_items i ON i.id=m.item_id WHERE i.id=$I2")"
check "the customer sees the version" 2 "$(curl -s $B/api/cp/$TOK | j 'array_values(array_filter($d["items"], fn($i) => $i["id"] == '$I2'))[0]["media"][0]["version"]')"

# Reminder: due tomorrow with something open → one mail today, not a second one the same day.
: > "$TMP/mails.txt"
cron() { php -d display_errors=0 -r 'require "vendor/autoload.php"; Nyza\Config::load("config.php"); echo Nyza\Routes\ContentPlanRoutes::cronRemind();' 2>/dev/null; }
check "the cron reminds once" "1 0" "$(cron) $(cron)"
check "the reminder mail says so" 1 "$(grep -c '^Subject: Erinnerung: Content-Plan' "$TMP/mails.txt" | tr -d ' ')"
q "UPDATE cp_items SET review_status='approved' WHERE client_id=$C"; q "UPDATE cp_shares SET reminded_at = NULL WHERE id=$SID"
check "nothing open, no reminder" 0 "$(cron)"

# Linked to a contact, the shared months show up in that contact's customer portal with what's open.
CT=$(curl -s "${A[@]}" -X POST -d '{"kind":"company","name":"Peak GmbH","is_customer":1}' $B/api/contacts | j '$d["contact"]["id"]')
check "the plan client takes the contact" "$CT" "$(curl -s "${A[@]}" -X PATCH -d '{"contact_id":'$CT'}' $B/api/content-plan/clients/$C | j '$d["client"]["contact_id"]')"
q "UPDATE cp_items SET review_status='pending' WHERE id=$I3"
PT=$(curl -s "${A[@]}" -X POST -d '{"name":"Peak Portal","contact_id":'$CT'}' $B/api/portals | j '$d["portal"]["token"]')
check "the portal lists the month with what's open" "$M/$Y 1 of 3 $TOK" "$(curl -s $B/api/portal/$PT | jr '$m = $d["content_plans"][0]; echo $m["month"] . "/" . $m["year"] . " " . $m["pending"] . " of " . $m["total"] . " " . $m["token"];')"
check "a portal of another contact shows none" 0 "$(curl -s $B/api/portal/$(curl -s "${A[@]}" -X POST -d '{"name":"Leer"}' $B/api/portals | j '$d["portal"]["token"]') | j 'count($d["content_plans"] ?? [])')"

# Monthly export: the PDF lists every entry, the ZIP has a folder per entry with caption.txt and the newest media.
curl -s "$B/api/content-plan/export/pdf?client_id=$C&year=$Y&month=$M&token=$T" -o "$TMP/plan.pdf"
check "the month PDF lists the entries" "1 1 1" "$(pdftotext "$TMP/plan.pdf" - | grep -c 'Contentplan') $(pdftotext "$TMP/plan.pdf" - | grep -c '^Story$') $(pdftotext "$TMP/plan.pdf" - | grep -c '^Reel$')"
curl -s "$B/api/content-plan/export/zip?client_id=$C&year=$Y&month=$M&token=$T" -o "$TMP/plan.zip"
check "the ZIP: a caption.txt per entry and the media" "3 2" "$(unzip -l "$TMP/plan.zip" | grep -c 'caption.txt') $(unzip -l "$TMP/plan.zip" | grep -c 'a.jpg')"
check "caption.txt says title, platforms and approval" "1" "$(unzip -p "$TMP/plan.zip" "$D1 Story ($I2)/caption.txt" | grep -c 'freigegeben')"
check "another client id isn't exported" 404 "$(code "$B/api/content-plan/export/pdf?client_id=999&year=$Y&month=$M&token=$T")"
exit $fail
