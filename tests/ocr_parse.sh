#!/usr/bin/env bash
# Receipt text → expense fields (no AI): gross, VAT rate, date and the vendor name, also when the
# sender line carries the address ("Firma · Straße · Ort"). Run: bash tests/ocr_parse.sh
set -euo pipefail
cd "$(dirname "$0")/../cloud"
fail=0
check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected $2, got $3"; fail=1; fi; }
p() { php -r 'require "vendor/autoload.php"; $r = Nyza\Ocr::parse($argv[1]); echo $r[$argv[2]] ?? "null";' -- "$1" "$2"; }
BON=$'FOTO HAAS GmbH\nMariahilfer Str. 10, 1060 Wien\nRechnung Nr. 4711\nDatum: 05.12.2026\nSD-Karte 128 GB 49,90\nSumme brutto 128,90 EUR\nenth. 20% USt 21,48'
check "vendor from a till receipt" "FOTO HAAS GmbH" "$(p "$BON" vendor)"
check "gross" "128.9" "$(p "$BON" gross)"
check "date" "2026-12-05" "$(p "$BON" date)"
check "VAT rate" "20" "$(p "$BON" tax_rate)"
check "net worked out" "107.42" "$(p "$BON" net)"
INV=$'Nyza Studio GmbH · Mariahilfer Straße 1 · 1060 Wien\nRECHNUNG RE-1000\nGesamt brutto 2.808,00 €\n12.12.2026'
check "sender line keeps only the company name" "Nyza Studio GmbH" "$(p "$INV" vendor)"
check "thousands separator" "2808" "$(p "$INV" gross)"
exit $fail
