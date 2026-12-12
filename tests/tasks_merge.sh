#!/usr/bin/env bash
# Tasks, Roadmap and Listen as one app: roadmap steps and lists become tasks with sub-items (migration 086,
# run here on top of real old rows), sub-items can be ticked one by one, and repeating tasks come back.
# Throwaway copy of cloud/ with its own DB on 127.0.0.1:8787. Run: bash tests/tasks_merge.sh
set -euo pipefail
SRC="$(cd "$(dirname "$0")/../cloud" && pwd)"
TMP="$(mktemp -d)"
DB=nyza_taskmerge
PORT=8787
B="http://127.0.0.1:$PORT"
fail=0
cleanup() { [ -n "${PID:-}" ] && kill "$PID" 2>/dev/null || true; mysql -uroot -e "DROP DATABASE IF EXISTS $DB" || true; rm -rf "$TMP"; }
trap cleanup EXIT

cp -R "$SRC" "$TMP/cloud"; cd "$TMP/cloud"; rm -rf storage
sed -i.bak 's/WHERE id = (SELECT MAX(id) FROM companies);/WHERE id = (SELECT m FROM (SELECT MAX(id) m FROM companies) t);/' migrations/mysql/034_companies.sql
sed -e "s/'name'    => 'nyza'/'name'    => '$DB'/" -e "s/'user'    => 'nyza'/'user'    => 'root'/" \
    -e "s/'pass'    => 'CHANGE_ME'/'pass'    => ''/" -e "s/CHANGE_ME_use_a_random/taskmerge_secret_abcdefghijklmnopqrstuvwxyz0123456789/" config.example.php > config.php
mkdir -p storage/files storage/temp
mysql -uroot -e "DROP DATABASE IF EXISTS $DB; CREATE DATABASE $DB CHARACTER SET utf8 COLLATE utf8_unicode_ci;"
# Build the schema without 086 first, so it runs over existing roadmap and list rows.
mv migrations/mysql/086_task_items.sql "$TMP/086.sql"
cat > seed.php <<EOF
<?php
require __DIR__.'/vendor/autoload.php';
putenv('DB_NAME=$DB');
\$pdo = Nyza\Database::pdo();
\$pdo->exec("INSERT IGNORE INTO workspaces (id, name) VALUES (1, 'T'), (2, 'Other')");
\$h = password_hash('pw12345678', PASSWORD_DEFAULT);
\$pdo->prepare("INSERT INTO users (email,name,password_hash,role,active,is_primary,workspace_id) VALUES ('o@t.local','O',?,'admin',1,1,1), ('x@t.local','X',?,'admin',1,0,2)")->execute([\$h, \$h]);
EOF
php -d display_errors=0 seed.php
q() { mysql -uroot -N --default-character-set=utf8mb4 "$DB" -e "$1"; }
q "INSERT INTO roadmap_steps (id, user_id, title, description, date, labels, completed, sort_order) VALUES (7, 1, 'Website live', 'Alles fertig', '2027-01-15', 'web,launch', 0, 1), (8, 1, 'Konzept', NULL, '2026-11-01', NULL, 1, 0)"
q "INSERT INTO roadmap_tasks (step_id, user_id, title, completed, sort_order) VALUES (7, 1, 'Texte', 1, 0), (7, 1, 'Bilder', 0, 1)"
q "INSERT INTO checklists (id, workspace_id, name, note, created_by) VALUES (3, 1, 'Packliste Dreh 🎬', 'für Freitag', 1), (4, 2, 'Fremde Liste', NULL, 2)"
q "INSERT INTO checklist_items (list_id, text, done, sort_order) VALUES (3, 'Akkus 🔋', 1, 0), (3, 'Drohne', 0, 1), (4, 'Geheim', 0, 0)"
mv "$TMP/086.sql" migrations/mysql/086_task_items.sql

php -d display_errors=0 -S 127.0.0.1:$PORT index.php >/dev/null 2>&1 & PID=$!
sleep 1
check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected $2, got $3"; fail=1; fi; }
j() { php -r '$d=json_decode(stream_get_contents(STDIN),true); echo '"$1"';'; }
jr() { php -r '$d=json_decode(stream_get_contents(STDIN),true); '"$1"; } # several statements, echoes itself
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
T=$(curl -s -X POST -H 'Content-Type: application/json' -d '{"email":"o@t.local","password":"pw12345678"}' $B/api/auth/login | j '$d["token"]')
A=(-H "Authorization: Bearer $T" -H 'Content-Type: application/json')

L=$(curl -s "${A[@]}" $B/api/tasks)
check "the open roadmap step and the list are tasks now (not the other group's list)" "2" "$(echo "$L" | j 'count($d["tasks"])')"
check "emoji survive the move (tasks are utf8mb4 now)" "Packliste Dreh 🎬|Akkus 🔋" "$(q "SELECT CONCAT(t.title, '|', i.text) FROM tasks t JOIN task_items i ON i.task_id=t.id WHERE t.legacy_ref='list:3' AND i.sort_order=0")"
check "roadmap step: date, note with labels, sub-tasks with their ticks" "2027-01-15|Alles fertig  Labels: web,launch|Texte:1,Bilder:0" "$(echo "$L" | jr '$t = array_values(array_filter($d["tasks"], fn($t) => $t["title"] === "Website live"))[0]; echo $t["due_date"] . "|" . str_replace("\n", " ", $t["notes"]) . "|" . implode(",", array_map(fn($i) => $i["text"] . ":" . (int)$i["done"], $t["items"]));')"
check "list: note and items" "für Freitag|1,0" "$(echo "$L" | jr '$t = array_values(array_filter($d["tasks"], fn($t) => str_starts_with($t["title"], "Packliste")))[0]; echo $t["notes"] . "|" . implode(",", array_map(fn($i) => (int)$i["done"], $t["items"]));')"
check "the finished roadmap step sits in the archive" "Konzept" "$(curl -s "${A[@]}" $B/api/tasks/archived | jr 'echo implode(",", array_map(fn($t) => $t["title"], $d["tasks"]));')"

# Sub-items: saved with the task, ticked one by one.
NEW=$(curl -s "${A[@]}" -X POST -d '{"title":"Social Posts","items":[{"text":"Reel"},{"text":" "},{"text":"Story","done":true}]}' $B/api/tasks)
ID=$(echo "$NEW" | j '$d["task"]["id"]')
check "items are saved in order, empty ones dropped" "Reel:0,Story:1" "$(echo "$NEW" | jr 'echo implode(",", array_map(fn($i) => $i["text"] . ":" . (int)$i["done"], $d["task"]["items"]));')"
REEL=$(echo "$NEW" | j '$d["task"]["items"][0]["id"]')
check "ticking one item sets it (twice stays ticked)" "1" "$(curl -s "${A[@]}" -X PATCH -d '{"done":true}' $B/api/tasks/$ID/items/$REEL >/dev/null; curl -s "${A[@]}" -X PATCH -d '{"done":true}' $B/api/tasks/$ID/items/$REEL | j '(int)$d["task"]["items"][0]["done"]')"
T2=$(curl -s -X POST -H 'Content-Type: application/json' -d '{"email":"x@t.local","password":"pw12345678"}' $B/api/auth/login | j '$d["token"]')
check "another group can't tick it" 404 "$(code -H "Authorization: Bearer $T2" -H 'Content-Type: application/json' -X PATCH -d '{"done":false}' $B/api/tasks/$ID/items/$REEL)"

# Repeating: ticking a weekly task brings the next one, a week on, items unticked; a late tick skips to the future.
R=$(curl -s "${A[@]}" -X POST -d '{"title":"Backup prüfen","due_date":"'$(date +%F)'","repeat_rule":"weekly","items":[{"text":"NAS","done":true}]}' $B/api/tasks | j '$d["task"]["id"]')
NEXT=$(curl -s "${A[@]}" -X POST $B/api/tasks/$R/done | j '$d["next_id"]')
check "the next one is due a week later, item unticked" "$(date -v+7d +%F) weekly NAS:0" "$(curl -s "${A[@]}" $B/api/tasks | jr '$t = array_values(array_filter($d["tasks"], fn($t) => $t["id"] == '$NEXT'))[0]; echo $t["due_date"] . " " . $t["repeat_rule"] . " " . $t["items"][0]["text"] . ":" . (int)$t["items"][0]["done"];')"
check "ticking it again (archived) doesn't make another" "" "$(curl -s "${A[@]}" -X POST $B/api/tasks/$R/done | jr 'echo $d["next_id"] ?? "";')"
check "a late tick lands on the next date that isn't past" "1" "$(php -r 'require "vendor/autoload.php"; echo (int)(Nyza\Routes\TaskRoutes::nextDue("2026-01-05", "monthly", "2026-03-20") === "2026-04-05");')"
exit $fail
