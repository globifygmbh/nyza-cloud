#!/usr/bin/env bash
# A folder shared with the team stays its owner's: what a team member creates inside it belongs to the owner
# (migration 089 moves older such items, here run over real old rows), the owner can open and rename it, a share
# link of the folder opens every subfolder, and nobody the folder isn't shared with can read or add anything.
# Throwaway copy of cloud/ with its own DB on 127.0.0.1:8799. Run: bash tests/internal_share.sh
set -euo pipefail
SRC="$(cd "$(dirname "$0")/../cloud" && pwd)"
TMP="$(mktemp -d)"
DB=nyza_intshare
PORT=8799
B="http://127.0.0.1:$PORT"
fail=0
cleanup() { [ -n "${PID:-}" ] && kill "$PID" 2>/dev/null || true; mysql -uroot -e "DROP DATABASE IF EXISTS $DB" || true; rm -rf "$TMP"; }
trap cleanup EXIT

cp -R "$SRC" "$TMP/cloud"; cd "$TMP/cloud"; rm -rf storage
sed -i.bak 's/WHERE id = (SELECT MAX(id) FROM companies);/WHERE id = (SELECT m FROM (SELECT MAX(id) m FROM companies) t);/' migrations/mysql/034_companies.sql
sed -e "s/'name'    => 'nyza'/'name'    => '$DB'/" -e "s/'user'    => 'nyza'/'user'    => 'root'/" \
    -e "s/'pass'    => 'CHANGE_ME'/'pass'    => ''/" -e "s/CHANGE_ME_use_a_random/intshare_secret_abcdefghijklmnopqrstuvwxyz0123456789/" config.example.php > config.php
mkdir -p storage/files storage/temp
mysql -uroot -e "DROP DATABASE IF EXISTS $DB; CREATE DATABASE $DB CHARACTER SET utf8 COLLATE utf8_unicode_ci;"
# Schema without 089 first, so it runs over items a team member made in the owner's folder before.
mv migrations/mysql/089_tree_owner.sql "$TMP/089.sql"
cat > seed.php <<EOF
<?php
require __DIR__.'/vendor/autoload.php';
putenv('DB_NAME=$DB');
\$pdo = Nyza\Database::pdo();
\$pdo->exec("INSERT IGNORE INTO workspaces (id, name) VALUES (1, 'T')");
\$h = password_hash('pw12345678', PASSWORD_DEFAULT);
\$pdo->prepare("INSERT INTO users (id,email,name,password_hash,role,active,is_primary,workspace_id) VALUES (1,'o@t.local','O',?,'admin',1,1,1), (2,'m@t.local','M',?,'member',1,0,1), (3,'x@t.local','X',?,'member',1,0,1), (4,'t@t.local','T',?,'member',1,0,1)")->execute([\$h, \$h, \$h, \$h]);
EOF
php -d display_errors=0 seed.php
q() { mysql -uroot -N "$DB" -e "$1"; }
q "INSERT INTO folders (id, user_id, parent_id, name) VALUES (10, 1, NULL, 'Alt Kunden'), (11, 2, 10, 'Alt Unter'), (12, 2, 11, 'Alt Tief')"
q "INSERT INTO files (id, user_id, folder_id, name, size, mime_type, storage_path, kind) VALUES (20, 2, 12, 'alt.jpg', 100, 'image/jpeg', 'x', 'image')"
q "UPDATE users SET storage_used = IF(id = 2, 100, 0)"
mv "$TMP/089.sql" migrations/mysql/089_tree_owner.sql

php -d display_errors=0 -S 127.0.0.1:$PORT index.php >/dev/null 2>&1 & PID=$!
sleep 1
check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected $2, got $3"; fail=1; fi; }
j() { php -r '$d=json_decode(stream_get_contents(STDIN),true); echo '"$1"';'; }
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
login() { curl -s -X POST -H 'Content-Type: application/json' -d '{"email":"'$1'","password":"pw12345678"}' $B/api/auth/login | j '$d["token"]'; }
O=(-H "Authorization: Bearer $(login o@t.local)")
M=(-H "Authorization: Bearer $(login m@t.local)")
X=(-H "Authorization: Bearer $(login x@t.local)")
T=(-H "Authorization: Bearer $(login t@t.local)")
J=(-H 'Content-Type: application/json')

check "older items of the team member now belong to the folder's owner, two levels down" "1,1,1" "$(q "SELECT GROUP_CONCAT(user_id ORDER BY id) FROM (SELECT id, user_id FROM folders WHERE id IN (11,12) UNION ALL SELECT id, user_id FROM files WHERE id = 20) t")"
check "who uploaded them is remembered" 2 "$(q "SELECT created_by FROM files WHERE id = 20")"
check "their storage moved along" "100,0" "$(q "SELECT GROUP_CONCAT(storage_used ORDER BY id) FROM users WHERE id IN (1,2)")"

KUNDEN=$(curl -s "${O[@]}" "${J[@]}" -X POST -d '{"name":"Kunden","kind":"normal","tone":"violet"}' $B/api/folders | j '$d["folder"]["id"]')
for u in 2 4; do curl -s "${O[@]}" "${J[@]}" -X POST -d '{"folder_id":'$KUNDEN',"target_user_id":'$u',"can_edit":true}' $B/api/internal-shares >/dev/null; done
# The team member makes a folder for a new client inside the shared one and puts a photo in it.
NEU=$(curl -s "${M[@]}" "${J[@]}" -X POST -d '{"name":"Neuer Kunde","kind":"normal","tone":"violet","parent_id":'$KUNDEN'}' $B/api/folders | j '$d["folder"]["id"]')
echo hallo > "$TMP/foto.jpg"
FOTO=$(curl -s "${M[@]}" -F "folder_id=$NEU" -F "file=@$TMP/foto.jpg;type=image/jpeg" $B/api/files | j '$d["file"]["id"]')

check "the team member's folder and photo belong to the owner" "1 1" "$(q "SELECT user_id FROM folders WHERE id = $NEU") $(q "SELECT user_id FROM files WHERE id = $FOTO")"
check "the owner opens the folder and the photo" "200 200" "$(code "${O[@]}" $B/api/folders/$NEU) $(code "${O[@]}" $B/api/files/$FOTO/raw)"
check "and can rename the folder" "Neuer Kunde GmbH" "$(curl -s "${O[@]}" "${J[@]}" -X PATCH -d '{"name":"Neuer Kunde GmbH"}' $B/api/folders/$NEU >/dev/null; q "SELECT name FROM folders WHERE id = $NEU")"
check "the team member still opens both" "200 200" "$(code "${M[@]}" $B/api/folders/$KUNDEN) $(code "${M[@]}" $B/api/folders/$NEU)"
check "the rest of the team sees the new folder right away and opens it" "Neuer Kunde GmbH 200" "$(curl -s "${T[@]}" $B/api/folders/$KUNDEN | j 'implode(",", array_column($d["subfolders"], "name"))') $(code "${T[@]}" $B/api/folders/$NEU)"
# A ZIP in the shared folder can be unpacked by the team too; what comes out is the owner's, next to the ZIP.
php -r '$z = new ZipArchive; $z->open($argv[1], ZipArchive::CREATE); $z->addFromString("Bilder/a.txt", "hallo"); $z->close();' "$TMP/pack.zip"
ZIP=$(curl -s "${M[@]}" -F "folder_id=$NEU" -F "file=@$TMP/pack.zip;type=application/zip" $B/api/files | j '$d["file"]["id"]')
check "someone it isn't shared with can't unpack it" 404 "$(code "${X[@]}" "${J[@]}" -X POST -d '{}' $B/api/files/$ZIP/unzip)"
check "the team member unpacks it in the shared folder" 1 "$(curl -s "${M[@]}" "${J[@]}" -X POST -d '{}' $B/api/files/$ZIP/unzip | j '$d["extracted"] ?? "x"')"
check "into a folder next to the ZIP, owned by the folder's owner" "pack:1 Bilder:1 a.txt:1" "$(q "SELECT CONCAT(f.name, ':', f.user_id) FROM folders f WHERE f.parent_id = $NEU") $(q "SELECT CONCAT(name, ':', user_id) FROM folders WHERE parent_id = (SELECT id FROM folders WHERE parent_id = $NEU)") $(q "SELECT CONCAT(name, ':', user_id) FROM files WHERE name = 'a.txt'")"
check "someone it isn't shared with can't open the folder or the photo" "404 404" "$(code "${X[@]}" $B/api/folders/$NEU) $(code "${X[@]}" $B/api/files/$FOTO/raw)"
check "nor make a folder in it" 404 "$(code "${X[@]}" "${J[@]}" -X POST -d '{"name":"Fremd","kind":"normal","tone":"violet","parent_id":'$KUNDEN'}' $B/api/folders)"
check "nor upload into it, in one go or in pieces" "404 404" "$(code "${X[@]}" -F "folder_id=$KUNDEN" -F "file=@$TMP/foto.jpg;type=image/jpeg" $B/api/files) $(code "${X[@]}" "${J[@]}" -X POST -d '{"file_name":"a.jpg","total_size":6,"folder_id":'$KUNDEN'}' $B/api/files/chunk/init)"
check "nothing of theirs landed there" 0 "$(q "SELECT COUNT(*) FROM folders WHERE name = 'Fremd'")"
# Team members handle their own uploads: replace them with a new version, delete them; not other people's files.
mkdir -p "$TMP/v2"; echo neu > "$TMP/v2/foto.jpg"
check "uploading the same name again replaces the photo (same file, new content)" "$FOTO neu" "$(curl -s "${M[@]}" -F "folder_id=$NEU" -F "file=@$TMP/v2/foto.jpg;type=image/jpeg" $B/api/files | j '$d["file"]["id"]') $(curl -s "${M[@]}" $B/api/files/$FOTO/raw)"
OWN=$(curl -s "${O[@]}" -F "folder_id=$NEU" -F "file=@$TMP/pack.zip;type=application/zip;filename=vom-chef.zip" $B/api/files | j '$d["file"]["id"]')
check "a team member can't delete the owner's file" 404 "$(code "${M[@]}" -X DELETE $B/api/files/$OWN)"
check "nor another team member's upload" 404 "$(code "${T[@]}" -X DELETE $B/api/files/$FOTO)"
check "but their own upload, into the owner's trash" "200 1 1" "$(code "${M[@]}" -X DELETE $B/api/files/$FOTO) $(q "SELECT deleted_at IS NOT NULL FROM files WHERE id = $FOTO") $(q "SELECT user_id FROM files WHERE id = $FOTO")"
# Dragging photos into a new subfolder of the shared folder: the team can reorder there, nobody else can.
SUB=$(curl -s "${M[@]}" "${J[@]}" -X POST -d '{"name":"Auswahl","kind":"normal","tone":"violet","parent_id":'$NEU'}' $B/api/folders | j '$d["folder"]["id"]')
echo b > "$TMP/b.jpg"
PIC=$(curl -s "${M[@]}" -F "folder_id=$NEU" -F "file=@$TMP/b.jpg;type=image/jpeg" $B/api/files | j '$d["file"]["id"]')
mv_() { curl -s -o /dev/null -w '%{http_code}' "${@:1:2}" "${J[@]}" -X POST -d '{"file_ids":['$3'],"folder_id":'$4'}' $B/api/files/move; }
check "someone it isn't shared with can't move into it" 404 "$(mv_ "${X[@]}" $PIC $SUB)"
check "the team member drags their photo and the owner's file into the subfolder" "200 $SUB $SUB" "$(mv_ "${M[@]}" "$PIC,$OWN" $SUB) $(q "SELECT folder_id FROM files WHERE id = $PIC") $(q "SELECT folder_id FROM files WHERE id = $OWN")"
check "but can't pull the owner's file out into their own files" 422 "$(mv_ "${M[@]}" $OWN null)"
check "the owner still moves their files around" "200 $NEU" "$(mv_ "${O[@]}" $OWN $NEU) $(q "SELECT folder_id FROM files WHERE id = $OWN")"
# Folders in the shared folder: the team moves them around in there and deletes the ones they made, as long as
# no one else's files are in them; they don't rename or delete the owner's.
FOTOS=$(curl -s "${M[@]}" "${J[@]}" -X POST -d '{"name":"Fotos","kind":"normal","tone":"violet","parent_id":'$NEU'}' $B/api/folders | j '$d["folder"]["id"]')
mvf() { curl -s -o /dev/null -w '%{http_code}' "${@:1:2}" "${J[@]}" -X PATCH -d '{"parent_id":'$4'}' $B/api/folders/$3; }
check "the team member moves a folder into another one in the shared folder" "200 $FOTOS" "$(mvf "${M[@]}" $SUB $FOTOS) $(q "SELECT parent_id FROM folders WHERE id = $SUB")"
check "but not out into their own files, and not the shared folder itself" "404 404" "$(mvf "${M[@]}" $SUB null) $(mvf "${M[@]}" $KUNDEN $NEU)"
check "someone it isn't shared with can't move it" 404 "$(mvf "${X[@]}" $SUB $NEU)"
CHEF=$(curl -s "${O[@]}" "${J[@]}" -X POST -d '{"name":"Vom Chef","kind":"normal","tone":"violet","parent_id":'$KUNDEN'}' $B/api/folders | j '$d["folder"]["id"]')
check "they rename the owner's folder in there too, with what the rename window sends (only the name changes)" "200 Weg normal violet" "$(code "${M[@]}" "${J[@]}" -X PATCH -d '{"name":"Weg","kind":"gallery","tone":"red","auto_rename":1}' $B/api/folders/$CHEF) $(q "SELECT name, kind, tone FROM folders WHERE id = $CHEF" | tr '\t' ' ')"
check "not the shared folder itself, and not someone it isn't shared with" "404 404" "$(code "${M[@]}" "${J[@]}" -X PATCH -d '{"name":"X"}' $B/api/folders/$KUNDEN) $(code "${X[@]}" "${J[@]}" -X PATCH -d '{"name":"X"}' $B/api/folders/$CHEF)"
check "but the folder they made" "200 Neuer Kunde AG" "$(code "${M[@]}" "${J[@]}" -X PATCH -d '{"name":"Neuer Kunde AG"}' $B/api/folders/$NEU) $(q "SELECT name FROM folders WHERE id = $NEU")"
check "and another team member too" "200 Neuer Kunde KG" "$(code "${T[@]}" "${J[@]}" -X PATCH -d '{"name":"Neuer Kunde KG"}' $B/api/folders/$NEU) $(q "SELECT name FROM folders WHERE id = $NEU")"
echo c > "$TMP/c.jpg"
RN=$(curl -s "${M[@]}" -F "folder_id=$NEU" -F "file=@$TMP/c.jpg;type=image/jpeg" $B/api/files | j '$d["file"]["id"]')
check "they rename any file in there (theirs, the owner's, another member's), an outsider doesn't" "200 200 200 404 c2.jpg x.zip" "$(code "${M[@]}" "${J[@]}" -X PATCH -d '{"name":"neu.jpg"}' $B/api/files/$RN) $(code "${M[@]}" "${J[@]}" -X PATCH -d '{"name":"x.zip"}' $B/api/files/$OWN) $(code "${T[@]}" "${J[@]}" -X PATCH -d '{"name":"c2.jpg"}' $B/api/files/$RN) $(code "${X[@]}" "${J[@]}" -X PATCH -d '{"name":"z.jpg"}' $B/api/files/$RN) $(q "SELECT name FROM files WHERE id = $RN") $(q "SELECT name FROM files WHERE id = $OWN")"
# Right-click "Herunterladen" on a folder: one ZIP with its subfolders, for the team too; locked folders stay out.
q "UPDATE folders SET lock_hash = 'x' WHERE name = 'Bilder'"
curl -s "${M[@]}" -D "$TMP/zh" -o "$TMP/k.zip" "$B/api/zip/files?folder=$KUNDEN"
check "the team member downloads the shared folder as a ZIP, subfolders kept, the locked one left out" "Kunden.zip|Neuer Kunde KG/Fotos/Auswahl/b.jpg,Neuer Kunde KG/c2.jpg,Neuer Kunde KG/pack.zip,Neuer Kunde KG/x.zip" "$(grep -o 'filename="[^"]*' "$TMP/zh" | cut -d'"' -f2)|$(php -r '$z = new ZipArchive; $z->open($argv[1]); $n = []; for ($i = 0; $i < $z->numFiles; $i++) $n[] = $z->getNameIndex($i); sort($n); echo implode(",", $n);' "$TMP/k.zip")"
check "someone it isn't shared with gets nothing, a locked folder itself neither" "404 423" "$(code "${X[@]}" "$B/api/zip/files?folder=$KUNDEN") $(code "${O[@]}" "$B/api/zip/files?folder=$(q "SELECT id FROM folders WHERE name = 'Bilder'")")"
check "a folder they made with the owner's file in it stays" 403 "$(code "${M[@]}" -X DELETE $B/api/folders/$NEU)"
check "another team member can't delete their folder" 404 "$(code "${T[@]}" -X DELETE $B/api/folders/$FOTOS)"
check "they delete their own folder (with its subfolder and their photo) into the owner's trash" "200 2 1" "$(code "${M[@]}" -X DELETE $B/api/folders/$FOTOS) $(q "SELECT COUNT(*) FROM folders WHERE id IN ($FOTOS, $SUB) AND deleted_at IS NOT NULL AND user_id = 1") $(q "SELECT deleted_at IS NOT NULL FROM files WHERE id = $PIC")"
check "the owner's file stays where it was" "$NEU 0" "$(q "SELECT folder_id, deleted_at IS NOT NULL FROM files WHERE id = $OWN" | tr '\t' ' ')"
# A share link of the folder opens a subfolder someone else made in it.
q "INSERT INTO folders (id, user_id, parent_id, name) VALUES (30, 2, $KUNDEN, 'Von wem auch immer')"
TOK=$(curl -s "${O[@]}" "${J[@]}" -X POST -d '{"folder_id":'$KUNDEN',"allow_download":true}' $B/api/shares | j '($d["share"] ?? $d)["token"]')
check "a share link opens every subfolder of the shared folder" 200 "$(code $B/api/s/$TOK/folder/30)"
exit $fail
