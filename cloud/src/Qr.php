<?php
declare(strict_types=1);

namespace Nyza;

/**
 * Small QR code encoder (ISO/IEC 18004) for the payment code on invoices, no library needed:
 * byte mode, error correction level M, versions 1–13 (up to 331 bytes = the EPC limit).
 * tests/qr_code.sh checks it module for module against the qrcode npm package.
 */
final class Qr
{
    // ECC level M per version: [EC codewords per block, [[blocks, data codewords per block], ...]]
    private const BLOCKS = [
        1 => [10, [[1, 16]]], 2 => [16, [[1, 28]]], 3 => [26, [[1, 44]]], 4 => [18, [[2, 32]]],
        5 => [24, [[2, 43]]], 6 => [16, [[4, 27]]], 7 => [18, [[4, 31]]], 8 => [22, [[2, 38], [2, 39]]],
        9 => [22, [[3, 36], [2, 37]]], 10 => [26, [[4, 43], [1, 44]]], 11 => [30, [[1, 50], [4, 51]]],
        12 => [22, [[6, 36], [2, 37]]], 13 => [22, [[8, 37], [1, 38]]],
    ];
    private const ALIGN = [
        2 => [6, 18], 3 => [6, 22], 4 => [6, 26], 5 => [6, 30], 6 => [6, 34], 7 => [6, 22, 38], 8 => [6, 24, 42],
        9 => [6, 26, 46], 10 => [6, 28, 50], 11 => [6, 30, 54], 12 => [6, 32, 58], 13 => [6, 34, 62],
    ];

    /** EPC069-12 credit transfer payload ("GiroCode" / "Zahlen mit Code"), or null if it can't be one. */
    public static function epcPayload(string $name, string $iban, string $bic, float $amount, string $text): ?string
    {
        $one = fn(string $s, int $max) => mb_substr(trim((string)preg_replace('/\s+/u', ' ', $s)), 0, $max);
        // Only letters and digits: copied IBANs often carry non-breaking spaces, dashes or dots.
        $iban = (string)preg_replace('/[^A-Z0-9]/', '', strtoupper($iban));
        $bic = (string)preg_replace('/[^A-Z0-9]/', '', strtoupper($bic));
        $name = $one($name, 70);
        if ($name === '' || !preg_match('/^[A-Z]{2}[0-9]{2}[A-Z0-9]{11,30}$/', $iban) || $amount < 0.01 || $amount > 999999999.99) return null;
        if (!preg_match('/^[A-Z0-9]{8}([A-Z0-9]{3})?$/', $bic)) $bic = ''; // optional since version 002
        $p = implode("\n", ['BCD', '002', '1', 'SCT', $bic, $name, $iban, 'EUR' . number_format($amount, 2, '.', ''), '', '', $one($text, 140)]);
        return strlen($p) <= 331 ? $p : null;
    }

    /** PNG data: URI with a 4-module quiet zone, or null (too long, or no GD). */
    public static function pngDataUri(string $data, int $scale = 8): ?string
    {
        $m = self::matrix($data);
        if ($m === null || !function_exists('imagepng')) return null;
        $q = 4;
        $px = (count($m) + 2 * $q) * $scale;
        $im = imagecreate($px, $px);
        imagecolorallocate($im, 255, 255, 255); // first colour = background
        $black = imagecolorallocate($im, 0, 0, 0);
        foreach ($m as $r => $row) foreach ($row as $c => $dark) {
            if ($dark) imagefilledrectangle($im, ($c + $q) * $scale, ($r + $q) * $scale, ($c + $q + 1) * $scale - 1, ($r + $q + 1) * $scale - 1, $black);
        }
        ob_start();
        imagepng($im);
        imagedestroy($im);
        return 'data:image/png;base64,' . base64_encode((string)ob_get_clean());
    }

    /** Module matrix [row][col] (true = dark), or null when the data doesn't fit. $mask -1 picks the best mask. */
    public static function matrix(string $data, int $mask = -1): ?array
    {
        $len = strlen($data);
        $ver = $cap = 0;
        foreach (self::BLOCKS as $v => [, $groups]) {
            $cap = array_sum(array_map(fn($g) => $g[0] * $g[1], $groups));
            if (4 + ($v < 10 ? 8 : 16) + 8 * $len <= 8 * $cap) { $ver = $v; break; }
        }
        if ($ver === 0 || $len === 0) return null;
        [$ecLen, $groups] = self::BLOCKS[$ver];

        // Bit stream: byte mode, length, data, terminator, then pad bytes up to the capacity.
        $bits = '0100' . str_pad(decbin($len), $ver < 10 ? 8 : 16, '0', STR_PAD_LEFT);
        for ($i = 0; $i < $len; $i++) $bits .= str_pad(decbin(ord($data[$i])), 8, '0', STR_PAD_LEFT);
        $bits .= str_repeat('0', min(4, 8 * $cap - strlen($bits)));
        $bits .= str_repeat('0', (8 - strlen($bits) % 8) % 8);
        $bytes = array_map('bindec', str_split($bits, 8));
        for ($p = 0; count($bytes) < $cap; $p ^= 1) $bytes[] = $p ? 0x11 : 0xEC;

        // Split into blocks, add Reed-Solomon codewords, interleave.
        $blocks = $ecs = [];
        $off = 0;
        foreach ($groups as [$n, $k]) for ($b = 0; $b < $n; $b++) {
            $blocks[] = $blk = array_slice($bytes, $off, $k);
            $ecs[] = self::reedSolomon($blk, $ecLen);
            $off += $k;
        }
        $code = [];
        for ($i = 0, $max = max(array_map('count', $blocks)); $i < $max; $i++) foreach ($blocks as $blk) if (isset($blk[$i])) $code[] = $blk[$i];
        for ($i = 0; $i < $ecLen; $i++) foreach ($ecs as $ec) $code[] = $ec[$i];

        // Function patterns.
        $size = 17 + 4 * $ver;
        $m = $fn = array_fill(0, $size, array_fill(0, $size, false));
        $set = function (int $r, int $c, bool $dark) use (&$m, &$fn) { $m[$r][$c] = $dark; $fn[$r][$c] = true; };
        foreach ([[0, 0], [0, $size - 7], [$size - 7, 0]] as [$r0, $c0]) {
            for ($r = -1; $r <= 7; $r++) for ($c = -1; $c <= 7; $c++) {
                if ($r0 + $r < 0 || $c0 + $c < 0 || $r0 + $r >= $size || $c0 + $c >= $size) continue;
                $d = max(abs($r - 3), abs($c - 3)); // rings around the finder centre
                $set($r0 + $r, $c0 + $c, $d !== 2 && $d !== 4);
            }
        }
        $al = self::ALIGN[$ver] ?? [];
        $last = count($al) - 1;
        foreach ($al as $i => $r) foreach ($al as $j => $c) {
            if (($i === 0 && ($j === 0 || $j === $last)) || ($i === $last && $j === 0)) continue; // under a finder
            for ($dr = -2; $dr <= 2; $dr++) for ($dc = -2; $dc <= 2; $dc++) $set($r + $dr, $c + $dc, max(abs($dr), abs($dc)) !== 1);
        }
        for ($i = 8; $i < $size - 8; $i++) { $set(6, $i, $i % 2 === 0); $set($i, 6, $i % 2 === 0); }
        self::drawFormat($set, $size, 0); // reserve the format areas
        if ($ver >= 7) {
            $rem = $ver;
            for ($i = 0; $i < 12; $i++) $rem = ($rem << 1) ^ (($rem >> 11) * 0x1F25);
            $vb = $ver << 12 | $rem;
            for ($i = 0; $i < 18; $i++) {
                $bit = (bool)(($vb >> $i) & 1);
                $set(intdiv($i, 3), $size - 11 + $i % 3, $bit);
                $set($size - 11 + $i % 3, intdiv($i, 3), $bit);
            }
        }

        // Data in the zigzag order, two columns at a time from the bottom right.
        $bit = 0;
        $total = count($code) * 8;
        for ($right = $size - 1; $right >= 1; $right -= 2) {
            if ($right === 6) $right = 5;
            $up = (($right + 1) & 2) === 0;
            for ($v = 0; $v < $size; $v++) for ($j = 0; $j < 2; $j++) {
                $c = $right - $j;
                $r = $up ? $size - 1 - $v : $v;
                if ($fn[$r][$c] || $bit >= $total) continue;
                $m[$r][$c] = (bool)(($code[$bit >> 3] >> (7 - ($bit & 7))) & 1);
                $bit++;
            }
        }

        if ($mask < 0) {
            $best = PHP_INT_MAX;
            for ($k = 0; $k < 8; $k++) {
                $t = self::masked($m, $fn, $k);
                self::drawFormat(function (int $r, int $c, bool $d) use (&$t) { $t[$r][$c] = $d; }, $size, $k);
                if (($p = self::penalty($t)) < $best) { $best = $p; $mask = $k; }
            }
        }
        $m = self::masked($m, $fn, $mask);
        self::drawFormat(function (int $r, int $c, bool $d) use (&$m) { $m[$r][$c] = $d; }, $size, $mask);
        return $m;
    }

    private static function masked(array $m, array $fn, int $k): array
    {
        foreach ($m as $r => $row) foreach ($row as $c => $dark) {
            if ($fn[$r][$c]) continue;
            $flip = match ($k) {
                0 => ($r + $c) % 2 === 0,
                1 => $r % 2 === 0,
                2 => $c % 3 === 0,
                3 => ($r + $c) % 3 === 0,
                4 => (intdiv($r, 2) + intdiv($c, 3)) % 2 === 0,
                5 => ($r * $c) % 2 + ($r * $c) % 3 === 0,
                6 => (($r * $c) % 2 + ($r * $c) % 3) % 2 === 0,
                default => ((($r + $c) % 2) + ($r * $c) % 3) % 2 === 0,
            };
            if ($flip) $m[$r][$c] = !$dark;
        }
        return $m;
    }

    /** Both copies of the 15 format bits (level M = 00 + mask) and the always-dark module. */
    private static function drawFormat(callable $set, int $size, int $mask): void
    {
        $rem = $mask;
        for ($i = 0; $i < 10; $i++) $rem = ($rem << 1) ^ (($rem >> 9) * 0x537);
        $f = ($mask << 10 | $rem) ^ 0x5412;
        $b = fn(int $i) => (bool)(($f >> $i) & 1);
        for ($i = 0; $i <= 5; $i++) $set($i, 8, $b($i));
        $set(7, 8, $b(6));
        $set(8, 8, $b(7));
        $set(8, 7, $b(8));
        for ($i = 9; $i < 15; $i++) $set(8, 14 - $i, $b($i));
        for ($i = 0; $i < 8; $i++) $set(8, $size - 1 - $i, $b($i));
        for ($i = 8; $i < 15; $i++) $set($size - 15 + $i, 8, $b($i));
        $set($size - 8, 8, true);
    }

    /** Mask penalty (rules N1–N4, scored like the qrcode npm package). */
    private static function penalty(array $m): int
    {
        $n = count($m);
        $p = 0;
        $dark = 0;
        for ($a = 0; $a < $n; $a++) {
            foreach ([fn($i) => $m[$a][$i], fn($i) => $m[$i][$a]] as $at) {
                $run = 0; $prev = null; $win = 0;
                for ($i = 0; $i < $n; $i++) {
                    $x = $at($i);
                    if ($x === $prev) $run++;
                    else { if ($run >= 5) $p += $run - 2; $prev = $x; $run = 1; }
                    $win = (($win << 1) & 0x7FF) | (int)$x;
                    if ($i >= 10 && ($win === 0x5D0 || $win === 0x05D)) $p += 40; // finder-like 1:1:3:1:1
                }
                if ($run >= 5) $p += $run - 2;
            }
            for ($i = 0; $i < $n; $i++) {
                $dark += (int)$m[$a][$i];
                if ($a < $n - 1 && $i < $n - 1 && $m[$a][$i] === $m[$a][$i + 1] && $m[$a][$i] === $m[$a + 1][$i] && $m[$a][$i] === $m[$a + 1][$i + 1]) $p += 3;
            }
        }
        return $p + 10 * abs((int)ceil($dark * 100 / ($n * $n) / 5) - 10);
    }

    private static function reedSolomon(array $data, int $n): array
    {
        static $exp = [], $log = [];
        if (!$exp) {
            for ($i = 0, $x = 1; $i < 255; $i++) { $exp[$i] = $x; $log[$x] = $i; $x <<= 1; if ($x & 0x100) $x ^= 0x11D; }
            for ($i = 255; $i < 512; $i++) $exp[$i] = $exp[$i - 255];
        }
        $mul = fn(int $a, int $b) => $a && $b ? $exp[$log[$a] + $log[$b]] : 0;
        $g = [1]; // generator (x - α^0)…(x - α^(n-1)), highest power first
        for ($i = 0; $i < $n; $i++) {
            $ng = array_fill(0, count($g) + 1, 0);
            foreach ($g as $j => $c) { $ng[$j] ^= $c; $ng[$j + 1] ^= $mul($c, $exp[$i]); }
            $g = $ng;
        }
        $rem = array_fill(0, $n, 0);
        foreach ($data as $byte) {
            $f = $byte ^ array_shift($rem);
            $rem[] = 0;
            for ($j = 0; $j < $n; $j++) $rem[$j] ^= $mul($g[$j + 1], $f);
        }
        return $rem;
    }
}
