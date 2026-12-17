#!/usr/bin/env bash
# Payment QR code on invoices: the PHP encoder (cloud/src/Qr.php) must draw exactly the same
# modules as the qrcode npm package, for every QR size up to the EPC limit and for every mask,
# and the EPC payload must follow the "Zahlen mit Code" / GiroCode rules.
# Needs: php, node, frontend/node_modules installed. Run: bash tests/qr_code.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
fail=0
check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected $2, got $3"; fail=1; fi; }
php_qr() { php -r 'require $argv[1] . "/cloud/vendor/autoload.php"; $m = Nyza\Qr::matrix($argv[2], (int)$argv[3]); echo $m === null ? "null" : implode("", array_map(fn($r) => implode("", array_map("intval", $r)), $m));' -- "$ROOT" "$1" "$2"; }
js_qr() { node -e 'const Q = require(process.argv[1] + "/frontend/node_modules/qrcode"); const o = { errorCorrectionLevel: "M" }; if (+process.argv[3] >= 0) o.maskPattern = +process.argv[3]; process.stdout.write(Array.from(Q.create([{ data: process.argv[2], mode: "byte" }], o).modules.data).join(""));' "$ROOT" "$1" "$2"; }
epc() { php -r 'require $argv[1] . "/cloud/vendor/autoload.php"; echo Nyza\Qr::epcPayload($argv[2], $argv[3], $argv[4], (float)$argv[5], $argv[6]) ?? "null";' -- "$ROOT" "$@"; }

BASE="Rechnung RE-2026-0042, zahlbar bis 31.12.2026 an Nyza Studio GmbH; IBAN AT61 1904 3002 3457 3201. "
LONG="$BASE$BASE$BASE$BASE$BASE"
# Sizes 1–13: the largest payload per size where it matters (14 = size 1 full, 180/181 = 8- vs 16-bit length).
for n in 1 14 15 26 42 62 84 106 122 152 180 181 213 251 287 331; do
  s="${LONG:0:$n}"
  check "same modules as the npm encoder for $n bytes" "$(js_qr "$s" -1)" "$(php_qr "$s" -1)"
done
for k in 0 1 2 3 4 5 6 7; do
  check "mask $k matches" "$(js_qr "${LONG:0:120}" $k)" "$(php_qr "${LONG:0:120}" $k)"
done
check "more than 331 bytes is refused" null "$(php_qr "${LONG:0:332}" -1)"

P=$(epc "Nyza Studio GmbH" "at61 1904 3002 3457 3201" "GIBAATWWXXX" 1234.5 "RE-2026-0042")
check "EPC payload" "$(printf 'BCD\n002\n1\nSCT\nGIBAATWWXXX\nNyza Studio GmbH\nAT611904300234573201\nEUR1234.50\n\n\nRE-2026-0042')" "$P"
U=$(epc "Müller & Söhne KG" "DE89 3704 0044 0532 0130 00" "" 99.9 "RE 7")
check "umlauts (UTF-8) give the same modules as the npm encoder" "$(js_qr "$U" -1)" "$(php_qr "$U" -1)"
check "an IBAN copied with non-breaking spaces, dashes or dots still gives the code" "BKAUATWW AT611904300234573201" "$(epc "Nyza" "$(printf 'AT61\xc2\xa01904-3002.3457 3201')" "bkau atww" 10 "RE-1" | sed -n '5p;7p' | paste -sd' ' -)"
check "a wrong IBAN gives no code" null "$(epc "Nyza" "AT61 19" "" 10 "RE-1")"
check "nothing to pay gives no code" null "$(epc "Nyza" "AT611904300234573201" "" 0 "RE-1")"
check "an invalid BIC is left out, the code still works" "" "$(epc "Nyza" "AT611904300234573201" "GIBA" 10 "RE-1" | sed -n 5p)"
check "line breaks in the name can't break the format" "Nyza Studio" "$(epc "$(printf 'Nyza\nStudio')" "AT611904300234573201" "" 10 "RE-1" | sed -n 6p)"
exit $fail
