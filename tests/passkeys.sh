#!/usr/bin/env bash
# Passkeys with a simulated authenticator (EC P-256): register, sign in, and the attacks that must
# fail (replayed challenge, wrong origin, foreign key, counter not moving).
# Throwaway copy of cloud/ with its own DB on 127.0.0.1:8788. Run: bash tests/passkeys.sh
set -euo pipefail
SRC="$(cd "$(dirname "$0")/../cloud" && pwd)"
TMP="$(mktemp -d)"
DB=nyza_passkeytest
PORT=8788
B="http://127.0.0.1:$PORT"
fail=0
cleanup() { [ -n "${PID:-}" ] && kill "$PID" 2>/dev/null || true; mysql -uroot -e "DROP DATABASE IF EXISTS $DB" || true; rm -rf "$TMP"; }
trap cleanup EXIT

cp -R "$SRC" "$TMP/cloud"; cd "$TMP/cloud"; rm -rf storage
sed -i.bak 's/WHERE id = (SELECT MAX(id) FROM companies);/WHERE id = (SELECT m FROM (SELECT MAX(id) m FROM companies) t);/' migrations/mysql/034_companies.sql
sed -e "s/'name'    => 'nyza'/'name'    => '$DB'/" -e "s/'user'    => 'nyza'/'user'    => 'root'/" \
    -e "s/'pass'    => 'CHANGE_ME'/'pass'    => ''/" -e "s/CHANGE_ME_use_a_random/passkeytest_secret_abcdefghijklmnopqrstuvwxyz0123456789/" config.example.php > config.php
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
php -d display_errors=0 -S 127.0.0.1:$PORT index.php >/dev/null 2>&1 & PID=$!
sleep 1

check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected $2, got $3"; fail=1; fi; }
q() { mysql -uroot -N "$DB" -e "$1"; }
T=$(curl -s -X POST -H 'Content-Type: application/json' -d '{"email":"o@t.local","password":"pw12345678"}' $B/api/auth/login | php -r 'echo json_decode(stream_get_contents(STDIN),true)["token"];')
A=(-H "Authorization: Bearer $T" -H 'Content-Type: application/json')
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
ORIGIN="http://localhost:$PORT"
H=(-H "Host: localhost:$PORT" -H "Origin: $ORIGIN")
J=(-H 'Content-Type: application/json')
cat > "$TMP/authn.php" <<'PHPEOF'
<?php
// Tiny authenticator: php authn.php <keyfile> create|get <challenge> <origin> <counter> [badkey]
[, $keyFile, $mode, $chal, $origin, $counter] = $argv;
$b64u = fn($b) => rtrim(strtr(base64_encode($b), '+/', '-_'), '=');
if (!is_file($keyFile)) { $k = openssl_pkey_new(['private_key_type' => OPENSSL_KEYTYPE_EC, 'curve_name' => 'prime256v1']); openssl_pkey_export($k, $pem); file_put_contents($keyFile, $pem); }
$key = openssl_pkey_get_private(file_get_contents($keyFile));
$spki = base64_decode(preg_replace('/-----[^-]+-----|\s/', '', openssl_pkey_get_details($key)['key']));
$cd = json_encode(['type' => 'webauthn.' . $mode, 'challenge' => $chal, 'origin' => $origin]);
$ad = hash('sha256', parse_url($origin, PHP_URL_HOST), true) . chr(0x05) . pack('N', (int)$counter);
$cred = ['id' => $b64u(hash('sha256', $keyFile, true)), 'clientDataJSON' => $b64u($cd), 'authenticatorData' => $b64u($ad)];
if ($mode === 'create') { $cred += ['publicKey' => $b64u($spki), 'publicKeyAlgorithm' => -7]; }
else {
  $signer = isset($argv[6]) ? openssl_pkey_new(['private_key_type' => OPENSSL_KEYTYPE_EC, 'curve_name' => 'prime256v1']) : $key;
  openssl_sign($ad . hash('sha256', $cd, true), $sig, $signer, OPENSSL_ALGO_SHA256); $cred['signature'] = $b64u($sig);
}
echo json_encode($cred);
PHPEOF
K="$TMP/key.pem"
j() { php -r '$d=json_decode(stream_get_contents(STDIN),true); echo '"$1"';'; }
O=$(curl -s "${A[@]}" "${H[@]}" -X POST -d '{}' $B/api/passkeys/register/options)
check "rpId is the host" localhost "$(echo "$O" | j '$d["rp"]["id"]')"
CRED=$(php "$TMP/authn.php" "$K" create "$(echo "$O" | j '$d["challenge"]')" "$ORIGIN" 0)
check "a passkey is registered" "MacBook" "$(curl -s "${A[@]}" "${H[@]}" -X POST -d '{"name":"MacBook","challenge_id":"'$(echo "$O" | j '$d["challenge_id"]')'","credential":'"$CRED"'}' $B/api/passkeys/register | j '$d["passkeys"][0]["name"] ?? ($d["error"] ?? "")')"
login() { # $1 counter, $2 origin for the device, $3 "bad" = foreign key; prints token or error
  local L; L=$(curl -s "${H[@]}" "${J[@]}" -X POST -d '{}' $B/api/passkeys/login/options)
  local C; C=$(php "$TMP/authn.php" "$K" get "$(echo "$L" | j '$d["challenge"]')" "$2" "$1" ${3:-})
  echo "$L" > "$TMP/last_opts"; echo "$C" > "$TMP/last_cred"
  curl -s "${H[@]}" "${J[@]}" -X POST -d '{"challenge_id":"'$(echo "$L" | j '$d["challenge_id"]')'","credential":'"$C"'}' $B/api/passkeys/login | j 'isset($d["token"]) ? "token" : ($d["error"] ?? "?")'
}
check "sign in with the passkey" token "$(login 1 "$ORIGIN")"
check "the same challenge can't be used twice" "Anfrage abgelaufen, bitte nochmal" "$(curl -s "${H[@]}" "${J[@]}" -X POST -d '{"challenge_id":"'$(j '$d["challenge_id"]' < "$TMP/last_opts")'","credential":'"$(cat "$TMP/last_cred")"'}' $B/api/passkeys/login | j '$d["error"] ?? "token"')"
check "a page on another address can't use it" "Falsche Adresse" "$(login 2 "http://evil.test")"
check "a signature from another key is refused" "Passkey ungültig" "$(login 3 "$ORIGIN" bad)"
check "a counter that doesn't move (cloned key) is refused" "Passkey ungültig (Zähler)" "$(login 1 "$ORIGIN")"
check "the counter moving on works" token "$(login 5 "$ORIGIN")"
check "the sign-ins are in the login history" 2 "$(mysql -uroot -N "$DB" -e "SELECT COUNT(*) FROM login_events WHERE reason='passkey' AND ok=1")"
exit $fail
