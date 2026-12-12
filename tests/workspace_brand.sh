#!/usr/bin/env bash
# Own logo per Kontogruppe: who may change it, the public logo URL, and that a share
# carries the group's brand. Throwaway copy of cloud/ with its own DB on 127.0.0.1:8797.
# Needs: php (gd), mysql CLI with passwordless local root. Run: bash tests/workspace_brand.sh
set -euo pipefail
SRC="$(cd "$(dirname "$0")/../cloud" && pwd)"
TMP="$(mktemp -d)"
DB=nyza_brandtest
PORT=8797
B="http://127.0.0.1:$PORT"
fail=0
cleanup() { [ -n "${PID:-}" ] && kill "$PID" 2>/dev/null || true; mysql -uroot -e "DROP DATABASE IF EXISTS $DB" || true; rm -rf "$TMP"; }
trap cleanup EXIT

cp -R "$SRC" "$TMP/cloud"; cd "$TMP/cloud"; rm -rf storage
sed -i.bak 's/WHERE id = (SELECT MAX(id) FROM companies);/WHERE id = (SELECT m FROM (SELECT MAX(id) m FROM companies) t);/' migrations/mysql/034_companies.sql
sed -e "s/'name'    => 'nyza'/'name'    => '$DB'/" -e "s/'user'    => 'nyza'/'user'    => 'root'/" \
    -e "s/'pass'    => 'CHANGE_ME'/'pass'    => ''/" -e "s/CHANGE_ME_use_a_random/brandtest_secret_abcdefghijklmnopqrstuvwxyz0123456789/" config.example.php > config.php
mkdir -p storage/files storage/temp
mysql -uroot -e "DROP DATABASE IF EXISTS $DB; CREATE DATABASE $DB CHARACTER SET utf8 COLLATE utf8_unicode_ci;"
cat > seed.php <<EOF
<?php
require __DIR__.'/vendor/autoload.php';
putenv('DB_NAME=$DB');
\$pdo = Nyza\Database::pdo();
\$pdo->exec("INSERT INTO workspaces (id, name) VALUES (1, 'Nyza'), (2, 'Andere Firma') ON DUPLICATE KEY UPDATE name = VALUES(name)");
\$h = password_hash('pw12345678', PASSWORD_DEFAULT);
\$ins = \$pdo->prepare("INSERT INTO users (email,name,password_hash,role,active,is_primary,workspace_id) VALUES (?,?,?,?,1,?,?)");
\$ins->execute(['owner@t.local', 'Nic', \$h, 'admin', 1, 1]);
\$ins->execute(['boss@t.local', 'Boss', \$h, 'admin', 0, 2]);
\$ins->execute(['staff@t.local', 'Staff', \$h, 'user', 0, 2]);
\$im = imagecreatetruecolor(120, 40); imagefill(\$im, 0, 0, imagecolorallocate(\$im, 20, 20, 30)); imagepng(\$im, __DIR__ . '/logo.png');
file_put_contents(__DIR__ . '/logo.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>');
EOF
php -d display_errors=0 seed.php
php -d display_errors=0 -S 127.0.0.1:$PORT index.php >/dev/null 2>&1 & PID=$!
sleep 1

check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected $2, got $3"; fail=1; fi; }
tok() { curl -s -X POST -H 'Content-Type: application/json' -d '{"email":"'$1'","password":"pw12345678"}' $B/api/auth/login | php -r 'echo json_decode(stream_get_contents(STDIN),true)["token"] ?? "";'; }
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
O=$(tok owner@t.local); BOSS=$(tok boss@t.local); STAFF=$(tok staff@t.local)

check "Hauptadmin uploads a logo for group 1" 201 "$(code -H "Authorization: Bearer $O" -F "file=@logo.png;type=image/png" "$B/api/branding/ws/1/logo?variant=light")"
check "Hauptadmin may brand the other group too" 201 "$(code -H "Authorization: Bearer $O" -F "file=@logo.png;type=image/png" "$B/api/branding/ws/2/logo?variant=dark")"
check "group admin may not brand another group" 403 "$(code -H "Authorization: Bearer $BOSS" -F "file=@logo.png;type=image/png" "$B/api/branding/ws/1/logo?variant=light")"
check "group admin brands their own group" 201 "$(code -H "Authorization: Bearer $BOSS" -F "file=@logo.png;type=image/png" "$B/api/branding/ws/2/logo?variant=light")"
check "plain member may not change the logo" 403 "$(code -H "Authorization: Bearer $STAFF" -F "file=@logo.png;type=image/png" "$B/api/branding/ws/2/logo?variant=light")"
check "SVG refused" 415 "$(code -H "Authorization: Bearer $O" -F "file=@logo.svg;type=image/svg+xml" "$B/api/branding/ws/1/logo?variant=light")"
check "logo is public (mails, share page)" "200 image/png" "$(curl -s -o /dev/null -w '%{http_code} %{content_type}' "$B/api/branding/ws/1/logo?variant=light")"
check "dark request falls back to the light logo" 200 "$(code "$B/api/branding/ws/1/logo?variant=dark")"
check "no icon yet: the icon URL is not answered by a logo" 404 "$(code "$B/api/branding/ws/1/logo?variant=icon")"
check "Hauptadmin uploads a square icon" 201 "$(code -H "Authorization: Bearer $O" -F "file=@logo.png;type=image/png" "$B/api/branding/ws/1/logo?variant=icon")"
check "the app gets the icon" yes "$(curl -s -H "Authorization: Bearer $O" $B/api/branding/mine | php -r '$d=json_decode(stream_get_contents(STDIN),true); echo !empty($d["brand"]["icon"]) ? "yes" : "no";')"
check "member sees their group's logo in the app" yes "$(curl -s -H "Authorization: Bearer $STAFF" $B/api/branding/mine | php -r '$d=json_decode(stream_get_contents(STDIN),true); echo !empty($d["brand"]["logo"]) && !empty($d["brand"]["logo_dark"]) ? "yes" : "no";')"
curl -s -H "Authorization: Bearer $O" -H 'Content-Type: application/json' -X PATCH -d '{"brand_name":"Nyza Studio"}' $B/api/branding/ws/1 >/dev/null
FID=$(curl -s -H "Authorization: Bearer $O" -H 'Content-Type: application/json' -X POST -d '{"name":"Kunde","kind":"normal","tone":"blue"}' $B/api/folders | php -r 'echo json_decode(stream_get_contents(STDIN),true)["folder"]["id"];')
TOKEN=$(curl -s -H "Authorization: Bearer $O" -H 'Content-Type: application/json' -X POST -d '{"folder_id":'$FID'}' $B/api/shares | php -r '$d=json_decode(stream_get_contents(STDIN),true); echo $d["share"]["token"] ?? $d["token"] ?? "";')
check "mails for a group member carry the group's logo (light + dark)" "2" "$(php -d display_errors=0 -r 'require "vendor/autoload.php"; putenv("DB_NAME='$DB'"); Nyza\Config::load("config.php"); Nyza\Mailer::kvSet("app_url", "https://cloud.example.at"); $h = Nyza\Mailer::html(["brand" => Nyza\Brand::mailBrand(3), "title" => "Test"]); echo substr_count($h, "https://cloud.example.at/api/branding/ws/2/logo");' 2>/dev/null)"
check "share page carries the group's name" "Nyza Studio" "$(curl -s $B/api/s/$TOKEN | php -r '$d=json_decode(stream_get_contents(STDIN),true); echo $d["brand"]["name"] ?? "";')"
exit $fail
