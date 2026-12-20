#!/usr/bin/env bash
# Link previews in chats: every public link page names a 1200×630 banner (og:image) instead of falling back to the
# big home-screen icon. The banner shows previews only for open links (no password), is cached, and works for
# upload links too. OUT=<dir> keeps the drawn banners to look at.
# Throwaway copy of cloud/ with its own DB on 127.0.0.1:8803. Run: MYSQL_HOST=127.0.0.1 bash tests/og_image.sh
set -euo pipefail
SRC="$(cd "$(dirname "$0")/../cloud" && pwd)"
TMP="$(mktemp -d)"
DB=nyza_ogimage
PORT=8803
B="http://127.0.0.1:$PORT"
fail=0
cleanup() { [ -n "${PID:-}" ] && kill "$PID" 2>/dev/null || true; mysql -uroot -e "DROP DATABASE IF EXISTS $DB" || true; rm -rf "$TMP"; }
trap cleanup EXIT

cp -R "$SRC" "$TMP/cloud"; cd "$TMP/cloud"; rm -rf storage
sed -i.bak 's/WHERE id = (SELECT MAX(id) FROM companies);/WHERE id = (SELECT m FROM (SELECT MAX(id) m FROM companies) t);/' migrations/mysql/034_companies.sql
sed -e "s/'name'    => 'nyza'/'name'    => '$DB'/" -e "s/'user'    => 'nyza'/'user'    => 'root'/" \
    -e "s/'pass'    => 'CHANGE_ME'/'pass'    => ''/" -e "s/CHANGE_ME_use_a_random/ogimage_secret_abcdefghijklmnopqrstuvwxyz0123456789ab/" config.example.php > config.php
mkdir -p storage/files storage/temp
mysql -uroot -e "DROP DATABASE IF EXISTS $DB; CREATE DATABASE $DB CHARACTER SET utf8 COLLATE utf8_unicode_ci;"
cat > seed.php <<EOF
<?php
require __DIR__.'/vendor/autoload.php';
putenv('DB_NAME=$DB');
\$pdo = Nyza\Database::pdo();
\$pdo->exec("INSERT IGNORE INTO workspaces (id, name) VALUES (1, 'T')");
\$pdo->prepare("INSERT INTO users (email,name,password_hash,role,active,is_primary,workspace_id,accent) VALUES ('o@t.local','O',?,'admin',1,1,1,'violet')")->execute([password_hash('pw12345678', PASSWORD_DEFAULT)]);
// Three photos to preview, and a logo with dark letters on a clear background (needs a white plate on the dark banner).
foreach ([[230, 120, 60], [60, 140, 220], [40, 180, 120]] as \$i => [\$r, \$g, \$b]) {
  \$im = imagecreatetruecolor(1200, 800);
  for (\$y = 0; \$y < 800; \$y++) imageline(\$im, 0, \$y, 1199, \$y, imagecolorallocate(\$im, \$r, (int)(\$g * \$y / 800), \$b));
  imagefilledellipse(\$im, 600, 400, 420, 420, imagecolorallocate(\$im, 250, 240, 220));
  imagejpeg(\$im, '$TMP/photo' . (\$i + 1) . '.jpg', 85);
}
\$l = imagecreatetruecolor(600, 160); imagealphablending(\$l, false); imagesavealpha(\$l, true);
imagefilledrectangle(\$l, 0, 0, 600, 160, imagecolorallocatealpha(\$l, 0, 0, 0, 127));
imagefilledrectangle(\$l, 10, 30, 580, 130, imagecolorallocate(\$l, 20, 20, 30));
imagepng(\$l, 'storage/files/logo-dark.png');
EOF
php -d display_errors=0 seed.php
php -d display_errors=0 -S 127.0.0.1:$PORT index.php >/dev/null 2>&1 & PID=$!
sleep 1

check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected $2, got $3"; fail=1; fi; }
q() { mysql -uroot -N "$DB" -e "$1"; }
j() { php -r '$d=json_decode(stream_get_contents(STDIN),true); echo '"$1"';'; }
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
og() { curl -s "$B/$1" | php -r 'preg_match("#og:image\" content=\"([^\"]+)#", stream_get_contents(STDIN), $m); echo html_entity_decode($m[1] ?? "");'; }
size() { curl -s "$1" | php -r '$i = @getimagesizefromstring(stream_get_contents(STDIN)); echo $i ? $i[0]."x".$i[1]." ".$i["mime"] : "none";'; }
spec() { php -d display_errors=0 -r 'require "vendor/autoload.php"; putenv("DB_NAME='$DB'"); $s = Nyza\OgImage::spec("'$1'", "'$2'"); echo '"$3"';'; }
T=$(curl -s -X POST -H 'Content-Type: application/json' -d '{"email":"o@t.local","password":"pw12345678"}' $B/api/auth/login | j '$d["token"]')
A=(-H "Authorization: Bearer $T" -H 'Content-Type: application/json')
F=$(curl -s "${A[@]}" -X POST -d '{"name":"Hochzeit Huber & Partner 2026 – Auswahl für die Familie","kind":"normal","tone":"violet"}' $B/api/folders | j '$d["folder"]["id"]')
for i in 1 2 3; do curl -s -o /dev/null -H "Authorization: Bearer $T" -F "folder_id=$F" -F "file=@$TMP/photo$i.jpg;type=image/jpeg" $B/api/files; done
LONG=$(curl -s -H "Authorization: Bearer $T" -F "folder_id=$F" -F "file=@$TMP/photo1.jpg;type=image/jpeg;filename=Angebot_Hochzeitsfotografie_Huber_Partner_final_v3_freigegeben.pdf" $B/api/files | j '$d["file"]["id"]')
OPEN=$(curl -s "${A[@]}" -X POST -d '{"folder_id":'$F'}' $B/api/shares | j '$d["share"]["token"]')
LOCK=$(curl -s "${A[@]}" -X POST -d '{"folder_id":'$F',"password":"geheim123"}' $B/api/shares | j '$d["share"]["token"]')
FILE=$(curl -s "${A[@]}" -X POST -d '{"file_id":'$LONG'}' $B/api/shares | j '$d["share"]["token"]')
UP=$(curl -s "${A[@]}" -X POST -d '{"folder_id":'$F',"title":"Rohdaten fürs Shooting"}' $B/api/upload-links | j '$d["link"]["token"] ?? $d["upload_link"]["token"] ?? ""')

URL=$(og "s/$OPEN")
check "the share page names the banner" 1 "$(echo "$URL" | grep -c "/api/og/s/$OPEN.jpg?v=")"
check "with its size and the large card" 2 "$(curl -s "$B/s/$OPEN" | grep -o 'og:image:width" content="1200"\|twitter:card" content="summary_large_image"' | wc -l | tr -d ' ')"
check "the banner is a 1200×630 JPEG" "1200x630 image/jpeg" "$(size "$URL")"
check "an open folder previews its photos" 3 "$(spec s "$OPEN" 'count($s["previews"])')"
check "a password link shows no photos" "0 1" "$(spec s "$LOCK" 'count($s["previews"])." ".(int)$s["locked"]')"
check "the password banner draws too" "1200x630 image/jpeg" "$(size "$(og "s/$LOCK")")"
check "a file link with a long name draws" "1200x630 image/jpeg" "$(size "$(og "s/$FILE")")"
check "an upload link gets a banner" "1200x630 image/jpeg" "$(size "$(og "u/$UP")")"
check "unknown links: no banner" 404 "$(code "$B/api/og/s/nope123.jpg")"

# Cached: the same file answers again; a new photo changes the version (and the address chats load).
before=$(ls storage/files/og | grep -c "^s-$OPEN-")
curl -s -o /dev/null "$URL"
check "drawn once, kept on disk" "1 1" "$before $(ls storage/files/og | grep -c "^s-$OPEN-")"
q "UPDATE files SET deleted_at = NOW() WHERE folder_id = $F ORDER BY id LIMIT 1"
check "fewer photos, new version" 1 "$([ "$(og "s/$OPEN")" != "$URL" ] && echo 1 || echo 0)"

# A logo with dark letters on a clear background is picked up (and gets a plate when drawn).
q "UPDATE users SET logo_path = 'logo-dark.png' WHERE email = 'o@t.local'"
check "the personal logo is used" "logo-dark.png auto" "$(spec s "$OPEN" '$s["logo"]["rel"]." ".$s["logo"]["type"]')"
check "the banner with the logo draws" "1200x630 image/jpeg" "$(size "$(og "s/$OPEN")")"

if [ -n "${OUT:-}" ]; then mkdir -p "$OUT"; cp storage/files/og/*.jpg "$OUT"/; echo "banners in $OUT"; fi
exit $fail
