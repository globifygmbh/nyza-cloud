<?php
declare(strict_types=1);

namespace Nyza;

use Nyza\Routes\FileRoutes;
use Nyza\Routes\FolderRoutes;
use Psr\Http\Message\ResponseInterface as Response;
use Psr\Http\Message\ServerRequestInterface as Request;
use Slim\Psr7\Stream;

/**
 * The picture chat apps (WhatsApp, iMessage, Slack …) show for a public link: a 1200×630 banner with the
 * sharer's logo small in the corner, what was shared, and a few previews for open folders. Without it chats
 * fell back to the home-screen icon and showed one huge logo. Same look on every installation, with its
 * own logo and accent colour.
 */
final class OgImage
{
    public const W = 1200, H = 630;
    private const S = 2; // drawn at twice the size and scaled down: GD has no anti-aliasing for shapes
    private const DESIGN = 1; // bump to redraw every cached banner after a layout change
    private const THUMBABLE = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
    // The web's accent presets (system.jsx ACCENTS) in sRGB.
    private const ACCENTS = [
        'violet' => ['#837bff', '#5b8cff'], 'blue' => ['#02a9f7', '#00a6d5'], 'aurora' => ['#00daa1', '#00bbf1'],
        'sunset' => ['#ff6e59', '#f4428d'], 'rose' => ['#fc65b6', '#c661dc'], 'emerald' => ['#2ec97a', '#00bc99'],
        'amber' => ['#f9ad26', '#fd7933'],
    ];

    public static function available(): bool
    {
        return extension_loaded('gd') && function_exists('imagettftext');
    }

    /** What a link's preview says, without decoding any image (runs on every page view of the link). Null = unknown link. */
    public static function spec(string $kind, string $token): ?array
    {
        $pdo = Database::pdo();
        $s = ['kind' => $kind, 'token' => $token, 'locked' => false, 'glyph' => 'folder', 'ext' => null,
              'previews' => [], 'folder' => null, 'file' => null, 'en' => false];
        if ($kind === 's') {
            $q = $pdo->prepare('SELECT * FROM share_links WHERE token = ? LIMIT 1');
            $q->execute([$token]);
            $sh = $q->fetch();
            if (!$sh) return null;
            $en = $s['en'] = ($sh['lang'] ?? null) === 'en';
            $s['uid'] = (int)$sh['user_id'];
            $s['locked'] = !empty($sh['password_hash']);
            // Previews only where the link itself would show them to anyone: no password, not expired.
            $open = !$s['locked'] && !($sh['expires_at'] && strtotime((string)$sh['expires_at']) < time());
            if ($sh['folder_id']) {
                $q = $pdo->prepare('SELECT id, name, lock_hash, encrypted FROM folders WHERE id = ?');
                $q->execute([(int)$sh['folder_id']]);
                $fo = $q->fetch();
                if (!$fo) return null;
                $s['title'] = (string)$fo['name'];
                $s['folder'] = (int)$fo['id'];
                $s['label'] = $en ? 'Shared folder' : 'Geteilter Ordner';
                if ($open && empty($fo['lock_hash']) && empty($fo['encrypted'])) {
                    $q = $pdo->prepare("SELECT id FROM files WHERE folder_id = ? AND deleted_at IS NULL AND (enc_meta IS NULL OR enc_meta = '') "
                        . "AND (mime_type IN ('image/jpeg','image/png','image/gif','image/webp') OR has_poster = 1) "
                        . 'ORDER BY id = ? DESC, created_at, id LIMIT 3');
                    $q->execute([(int)$fo['id'], (int)($sh['cover_file_id'] ?? 0)]);
                    $s['previews'] = array_map('intval', $q->fetchAll(\PDO::FETCH_COLUMN));
                }
            } elseif ($sh['file_id']) {
                $q = $pdo->prepare('SELECT id, name, mime_type, has_poster, enc_meta FROM files WHERE id = ?');
                $q->execute([(int)$sh['file_id']]);
                $fi = $q->fetch();
                if (!$fi) return null;
                $s['title'] = (string)$fi['name'];
                $s['file'] = (int)$fi['id'];
                $s['glyph'] = 'file';
                $s['label'] = $en ? 'Shared file' : 'Geteilte Datei';
                $ext = strtoupper((string)pathinfo((string)$fi['name'], PATHINFO_EXTENSION));
                $s['ext'] = $ext !== '' && strlen($ext) <= 5 ? $ext : null;
                if ($open && empty($fi['enc_meta']) && (in_array(strtolower((string)$fi['mime_type']), self::THUMBABLE, true) || !empty($fi['has_poster']))) {
                    $s['previews'] = [(int)$fi['id']];
                }
            } else {
                return null;
            }
            $s['desc'] = ($en ? 'Shared via ' : 'Geteilt über ') . Brand::name();
        } else {
            $map = [
                'u' => ['upload_links', 'title', 'Dateien hochladen', 'upload'],
                'f' => ['forms', 'title', 'Formular', 'file'],
                'sign' => ['signature_requests', 'title', 'Zur Unterschrift', 'file'],
                'portal' => ['portals', 'name', 'Kundenportal', 'folder'],
            ];
            if (!isset($map[$kind])) return null;
            [$table, $col, $label, $glyph] = $map[$kind];
            $q = $pdo->prepare("SELECT user_id, $col AS t FROM $table WHERE token = ?" . ($kind === 'f' ? ' AND active = 1' : '') . ' LIMIT 1');
            $q->execute([$token]);
            $r = $q->fetch();
            if (!$r) return null;
            $s['title'] = (string)$r['t'];
            $s['uid'] = (int)$r['user_id'];
            $s['label'] = $label;
            $s['glyph'] = $glyph;
            $s['desc'] = $label . ' · ' . Brand::name();
        }
        if (trim($s['title']) === '') return null;

        $q = $pdo->prepare('SELECT accent, logo_path FROM users WHERE id = ?');
        $q->execute([$s['uid']]);
        $u = $q->fetch() ?: [];
        $s['accent'] = isset(self::ACCENTS[$u['accent'] ?? '']) ? $u['accent'] : 'violet';
        $s['brand'] = Brand::forUser($s['uid'])['name'];
        $s['logo'] = self::logo($s['uid'], trim((string)($u['logo_path'] ?? '')));
        $s['v'] = substr(sha1(json_encode([self::DESIGN, $s['title'], $s['label'], $s['locked'], $s['previews'], $s['glyph'],
            $s['ext'], $s['brand'], $s['accent'], $s['logo']])), 0, 12);
        return $s;
    }

    /** The logo the link page shows, first one that GD can read: Kontogruppe logo, personal logo, then the icons. */
    private static function logo(int $uid, string $userLogo): ?array
    {
        $ws = WorkspaceContext::of($uid);
        foreach ([
            [Brand::workspaceLogoPath($ws, 'dark'), 'wide'],   // made for dark backgrounds, like this banner
            [Brand::workspaceLogoPath($ws, 'light'), 'light'], // made for light ones: gets a white plate
            [$userLogo !== '' && is_file(Storage::abs($userLogo)) ? $userLogo : null, 'auto'],
            [Brand::workspaceLogoPath($ws, 'icon'), 'icon'],
            [Brand::iconPath(), 'icon'],
        ] as [$rel, $type]) {
            if ($rel && @getimagesize(Storage::abs($rel))) return ['rel' => $rel, 'type' => $type, 'v' => (int)@filemtime(Storage::abs($rel))];
        }
        return null;
    }

    /** GET /api/og/{kind}/{token}.jpg — public, cached on disk per version for a day (the file count can change). */
    public static function serve(Request $req, Response $res, array $args): Response
    {
        try {
            $s = self::available() ? self::spec((string)$args['kind'], (string)$args['token']) : null;
            if (!$s) return Json::err($res, 'Not found', 404);
            $dir = Storage::root() . '/og';
            if (!is_dir($dir)) @mkdir($dir, 0775, true);
            $stem = $dir . '/' . $s['kind'] . '-' . $s['token'] . '-';
            $path = $stem . $s['v'] . '.jpg';
            if (!is_file($path) || filemtime($path) < time() - 86400) {
                foreach (glob($stem . '*.jpg') ?: [] as $old) @unlink($old);
                $tmp = $path . '.' . bin2hex(random_bytes(4));
                file_put_contents($tmp, self::render($s, $req->getUri()->getHost()));
                rename($tmp, $path);
            }
        } catch (\Throwable $e) {
            return Json::err($res, 'Not found', 404);
        }
        return $res->withHeader('Content-Type', 'image/jpeg')
            ->withHeader('Content-Length', (string)filesize($path))
            ->withHeader('Cache-Control', 'public, max-age=86400')
            ->withBody(new Stream(fopen($path, 'rb')));
    }

    /** The banner as JPEG bytes. */
    public static function render(array $s, string $host): string
    {
        $Z = self::S;
        $im = imagecreatetruecolor(self::W * $Z, self::H * $Z);
        imagealphablending($im, true);
        [$a1, $a2] = self::ACCENTS[$s['accent']] ?? self::ACCENTS['violet'];
        self::background($im, [[1150, -40, 900, $a1, 0.42], [-120, 720, 700, $a2, 0.26]]);

        $bold = dirname(__DIR__) . '/resources/fonts/Inter-Bold.ttf';
        $medium = dirname(__DIR__) . '/resources/fonts/Inter-Medium.ttf';
        $en = !empty($s['en']);

        // Top left: the logo, small.
        self::drawLogo($im, $s, $bold);

        // Right: previews, or a folder / document in the accent colours.
        $box = [700, 72, 428, 486];
        $thumbs = array_values(array_filter(array_map(fn($id) => self::thumb($id), $s['previews'])));
        if ($thumbs) self::previews($im, $thumbs, $box);
        else self::glyph($im, $s, $box, $a1, $a2, $bold);

        // Left: label, name, facts, vertically centred between the logo and the address.
        $tw = 568;
        $lines = self::wrap($s['title'], 64, $bold, $tw, 2, false);
        $size = 64;
        if ($lines === null) { $size = 52; $lines = self::wrap($s['title'], 52, $bold, $tw, 3, true); }
        $lh = (int)round($size * 1.12);
        $meta = self::meta($s, $en);
        $h = 30 + 18 + count($lines) * $lh + ($meta !== null ? 22 + 30 : 0);
        $y = (int)round(170 + (380 - $h) / 2);
        self::text($im, 24, $medium, $a1, 72, $y + 24, $s['label']);
        $y += 30 + 18;
        foreach ($lines as $i => $line) self::text($im, $size, $bold, '#ffffff', 70, $y + (int)round($size * 0.9) + $i * $lh, $line);
        $y += count($lines) * $lh;
        if ($meta !== null) self::text($im, 24, $medium, '#9a9aae', 72, $y + 22 + 24, $meta);

        // Bottom left: where the link leads.
        if ($host !== '') self::text($im, 20, $medium, '#5d5d70', 72, 558, $host);

        $out = imagecreatetruecolor(self::W, self::H);
        imagecopyresampled($out, $im, 0, 0, 0, 0, self::W, self::H, self::W * $Z, self::H * $Z);
        ob_start();
        imagejpeg($out, null, 86);
        return (string)ob_get_clean();
    }

    /** "24 Dateien · 1,2 GB", "PDF · 2,4 MB", "Mit Passwort geschützt" — or null. */
    private static function meta(array $s, bool $en): ?string
    {
        $lock = $en ? 'Password protected' : 'Mit Passwort geschützt';
        if ($s['folder']) {
            if ($s['locked']) return $lock;
            $st = FolderRoutes::decorateWithStats([['id' => $s['folder']]], $s['uid'])[0];
            $n = (int)$st['item_count'];
            if ($n === 0) return null;
            return $n . ' ' . ($en ? ($n === 1 ? 'file' : 'files') : ($n === 1 ? 'Datei' : 'Dateien')) . ' · ' . self::bytes((int)$st['total_size'], $en);
        }
        if ($s['file']) {
            $q = Database::pdo()->prepare('SELECT size FROM files WHERE id = ?');
            $q->execute([$s['file']]);
            $parts = array_filter([$s['ext'], $s['locked'] ? $lock : self::bytes((int)$q->fetchColumn(), $en)]);
            return implode(' · ', $parts);
        }
        return null;
    }

    private static function bytes(int $b, bool $en): string
    {
        $u = ['B', 'KB', 'MB', 'GB', 'TB'];
        $i = 0;
        $v = (float)$b;
        while ($v >= 1024 && $i < 4) { $v /= 1024; $i++; }
        $n = $i > 0 && $v < 10 ? number_format($v, 1, $en ? '.' : ',', '') : (string)round($v);
        return $n . ' ' . $u[$i];
    }

    /** The stored 400 px thumbnail (made now if missing), or null. */
    private static function thumb(int $id): ?\GdImage
    {
        $q = Database::pdo()->prepare('SELECT id, storage_path, mime_type FROM files WHERE id = ?');
        $q->execute([$id]);
        $f = $q->fetch();
        if (!$f) return null;
        $path = Storage::root() . '/thumbs/' . $id . '.jpg';
        $mime = strtolower((string)$f['mime_type']);
        if (!is_file($path) && in_array($mime, self::THUMBABLE, true)) {
            if (!is_dir(dirname($path))) @mkdir(dirname($path), 0775, true);
            FileRoutes::makeThumb(Storage::abs((string)$f['storage_path']), $path, $mime, 400);
        }
        return is_file($path) ? (@imagecreatefromjpeg($path) ?: null) : null;
    }

    private static function previews(\GdImage $im, array $thumbs, array $box): void
    {
        [$x, $y, $w, $h] = $box;
        $g = 12;
        $top = (int)round(($h - $g) * 0.6);
        $tiles = match (count($thumbs)) {
            1 => [[0, 0, $w, $h]],
            2 => [[0, 0, $w, ($h - $g) >> 1], [0, ($h + $g) >> 1, $w, ($h - $g) >> 1]],
            default => [[0, 0, $w, $top], [0, $top + $g, ($w - $g) >> 1, $h - $top - $g], [($w + $g) >> 1, $top + $g, ($w - $g) >> 1, $h - $top - $g]],
        };
        foreach ($tiles as $i => [$tx, $ty, $tw, $th]) {
            $t = self::cover($thumbs[$i], $tw * self::S, $th * self::S, 22 * self::S);
            imagecopy($im, $t, ($x + $tx) * self::S, ($y + $ty) * self::S, 0, 0, imagesx($t), imagesy($t));
        }
    }

    /** No previews: a folder (or document) like the app's folder cards, with a lock or an upload arrow on it. */
    private static function glyph(\GdImage $im, array $s, array $box, string $a1, string $a2, string $bold): void
    {
        $Z = self::S;
        [$bx, $by, $bw, $bh] = $box;
        $cx = $bx + $bw / 2;
        $cy = $by + $bh / 2;
        if ($s['glyph'] === 'file') {
            [$w, $h] = [250, 312];
            $x = (int)($cx - $w / 2); $y = (int)($cy - $h / 2);
            self::paste($im, self::gradient($w * $Z, $h * $Z, $a1, $a2, 28 * $Z), $x, $y);
            foreach ([[44, 54, 150], [44, 84, 120], [44, 114, 136]] as [$lx, $ly, $lw]) {
                self::paste($im, self::gradient($lw * $Z, 12 * $Z, '#ffffff', '#ffffff', 6 * $Z, 90), $x + $lx, $y + $ly);
            }
            if ($s['ext']) {
                $tw = self::measure($s['ext'], 44, $bold);
                self::text($im, 44, $bold, '#ffffff', (int)($x + ($w - $tw) / 2), $y + $h - 52, $s['ext']);
            }
            $badgeY = $y + $h - 6;
        } else {
            [$w, $h] = [340, 262];
            $x = (int)($cx - $w / 2); $y = (int)($cy - $h / 2);
            $back = self::mix($a2, '#000000', 0.45);
            self::paste($im, self::gradient(150 * $Z, 70 * $Z, $back, $back, 22 * $Z), $x, $y);
            self::paste($im, self::gradient($w * $Z, ($h - 34) * $Z, $back, $back, 26 * $Z), $x, $y + 34);
            self::paste($im, self::gradient($w * $Z, ($h - 70) * $Z, $a1, $a2, 26 * $Z), $x, $y + 70);
            if ($s['glyph'] === 'upload') { // arrow up on the front
                $ax = $cx; $ay = $y + 70 + ($h - 70) / 2;
                $white = self::col($im, '#ffffff', 10);
                imagefilledpolygon($im, array_map(fn($v) => (int)round($v * $Z), [$ax, $ay - 56, $ax + 46, $ay - 8, $ax - 46, $ay - 8]), $white);
                imagefilledrectangle($im, (int)(($ax - 14) * $Z), (int)(($ay - 12) * $Z), (int)(($ax + 14) * $Z), (int)(($ay + 52) * $Z), $white);
            }
            $badgeY = $y + $h - 6;
        }
        if ($s['locked']) { // round badge with a padlock, bottom right of the shape
            $r = 46;
            $ox = (int)($x + $w - 18); $oy = (int)$badgeY;
            imagefilledellipse($im, $ox * $Z, $oy * $Z, 2 * ($r + 8) * $Z, 2 * ($r + 8) * $Z, self::col($im, '#0b0b10'));
            imagefilledellipse($im, $ox * $Z, $oy * $Z, 2 * $r * $Z, 2 * $r * $Z, self::col($im, '#ffffff'));
            $dark = self::col($im, '#14141c');
            imagefilledellipse($im, $ox * $Z, ($oy - 8) * $Z, 36 * $Z, 40 * $Z, $dark);
            imagefilledellipse($im, $ox * $Z, ($oy - 8) * $Z, 20 * $Z, 24 * $Z, self::col($im, '#ffffff'));
            self::paste($im, self::gradient(44 * $Z, 34 * $Z, '#14141c', '#14141c', 7 * $Z), $ox - 22, $oy - 6);
        }
    }

    private static function drawLogo(\GdImage $im, array $s, string $bold): void
    {
        $Z = self::S;
        [$x, $y] = [72, 72];
        $l = $s['logo'];
        $src = $l ? @imagecreatefromstring((string)@file_get_contents(Storage::abs($l['rel']))) : false;
        if ($src && $l['type'] !== 'icon') {
            $sw = imagesx($src); $sh = imagesy($src);
            $scale = min(52 / $sh, 280 / $sw);
            $w = (int)round($sw * $scale); $h = (int)round($sh * $scale);
            if ($l['type'] === 'light' || ($l['type'] === 'auto' && self::darkOnClear($src))) { // dark logo: on a white plate
                self::paste($im, self::gradient(($w + 32) * $Z, ($h + 24) * $Z, '#ffffff', '#ffffff', 14 * $Z), $x - 2, $y - 6);
                $x += 14; $y += 6;
            }
            imagealphablending($src, true);
            imagecopyresampled($im, $src, $x * $Z, $y * $Z, 0, 0, $w * $Z, $h * $Z, $sw, $sh);
            return;
        }
        $tx = $x;
        if ($src) { // square icon, rounded like on the home screen, then the name
            self::paste($im, self::cover($src, 60 * $Z, 60 * $Z, 16 * $Z), $x, $y - 2);
            $tx = $x + 60 + 18;
        }
        self::text($im, 26, $bold, '#ffffff', $tx, $y + 38, $s['brand']);
    }

    /** True when the logo is see-through and its visible pixels are mostly dark (would vanish on black). */
    private static function darkOnClear(\GdImage $src): bool
    {
        $n = 24;
        $t = imagecreatetruecolor($n, $n);
        imagealphablending($t, false);
        imagesavealpha($t, true);
        imagefilledrectangle($t, 0, 0, $n, $n, imagecolorallocatealpha($t, 0, 0, 0, 127));
        imagecopyresampled($t, $src, 0, 0, 0, 0, $n, $n, imagesx($src), imagesy($src));
        $clear = 0; $sum = 0.0; $cnt = 0;
        for ($y = 0; $y < $n; $y++) for ($x = 0; $x < $n; $x++) {
            $c = imagecolorat($t, $x, $y);
            if ((($c >> 24) & 127) > 96) { $clear++; continue; }
            $sum += 0.2126 * (($c >> 16) & 255) + 0.7152 * (($c >> 8) & 255) + 0.0722 * ($c & 255);
            $cnt++;
        }
        return $clear > $n * $n / 10 && $cnt > 0 && $sum / $cnt < 80;
    }

    /** Near-black with soft light in the accent colours: [x, y, radius, colour, strength] per light. */
    private static function background(\GdImage $im, array $lights): void
    {
        $k = 8; // computed per pixel at 1/8 size, then scaled up smoothly (no rings)
        $w = intdiv(self::W, $k) + 1; $h = intdiv(self::H, $k) + 1;
        $t = imagecreatetruecolor($w, $h);
        $base = self::rgb('#0b0b10');
        $ls = array_map(fn($l) => [$l[0], $l[1], $l[2], self::rgb($l[3]), $l[4]], $lights);
        for ($y = 0; $y < $h; $y++) for ($x = 0; $x < $w; $x++) {
            $c = $base;
            foreach ($ls as [$lx, $ly, $r, $rgb, $str]) {
                $d = hypot($x * $k - $lx, $y * $k - $ly) / $r;
                if ($d >= 1) continue;
                $a = $str * (1 - $d) * (1 - $d);
                for ($i = 0; $i < 3; $i++) $c[$i] += ($rgb[$i] - $c[$i]) * $a;
            }
            imagesetpixel($t, $x, $y, imagecolorallocate($t, (int)$c[0], (int)$c[1], (int)$c[2]));
        }
        imagecopyresampled($im, $t, 0, 0, 0, 0, $w * $k * self::S, $h * $k * self::S, $w, $h);
    }

    /** $src scaled to fill $w×$h (cropped to the middle), with rounded corners. */
    private static function cover(\GdImage $src, int $w, int $h, int $r): \GdImage
    {
        $t = imagecreatetruecolor($w, $h);
        $sw = imagesx($src); $sh = imagesy($src);
        $scale = max($w / $sw, $h / $sh);
        $cw = (int)round($w / $scale); $ch = (int)round($h / $scale);
        imagecopyresampled($t, $src, 0, 0, (int)(($sw - $cw) / 2), (int)(($sh - $ch) / 2), $w, $h, $cw, $ch);
        self::roundCorners($t, $r);
        return $t;
    }

    /** A rounded rectangle filled top to bottom from $c1 to $c2 ($alpha: 0 opaque … 127 clear). */
    private static function gradient(int $w, int $h, string $c1, string $c2, int $r, int $alpha = 0): \GdImage
    {
        $t = imagecreatetruecolor($w, $h);
        imagealphablending($t, false);
        [$r1, $g1, $b1] = self::rgb($c1);
        [$r2, $g2, $b2] = self::rgb($c2);
        for ($y = 0; $y < $h; $y++) {
            $k = $y / max(1, $h - 1);
            imageline($t, 0, $y, $w - 1, $y, imagecolorallocatealpha($t, (int)($r1 + ($r2 - $r1) * $k), (int)($g1 + ($g2 - $g1) * $k), (int)($b1 + ($b2 - $b1) * $k), $alpha));
        }
        self::roundCorners($t, $r);
        return $t;
    }

    /** Makes the pixels outside the rounded corners see-through. */
    private static function roundCorners(\GdImage $t, int $r): void
    {
        $w = imagesx($t); $h = imagesy($t);
        $r = min($r, intdiv($w, 2), intdiv($h, 2));
        imagealphablending($t, false);
        imagesavealpha($t, true);
        $clear = imagecolorallocatealpha($t, 0, 0, 0, 127);
        for ($y = 0; $y < $r; $y++) for ($x = 0; $x < $r; $x++) {
            $dx = $r - $x - 0.5; $dy = $r - $y - 0.5;
            if ($dx * $dx + $dy * $dy <= $r * $r) continue;
            imagesetpixel($t, $x, $y, $clear);
            imagesetpixel($t, $w - 1 - $x, $y, $clear);
            imagesetpixel($t, $x, $h - 1 - $y, $clear);
            imagesetpixel($t, $w - 1 - $x, $h - 1 - $y, $clear);
        }
    }

    /** Draws $t (already at the drawing scale) with its top left at ($x, $y) in banner units. */
    private static function paste(\GdImage $im, \GdImage $t, int|float $x, int|float $y): void
    {
        imagecopy($im, $t, (int)round($x * self::S), (int)round($y * self::S), 0, 0, imagesx($t), imagesy($t));
    }

    /** $px is the text height in banner pixels, ($x, $y) the start of the baseline. */
    private static function text(\GdImage $im, float $px, string $font, string $hex, int $x, int $y, string $t): void
    {
        imagettftext($im, $px * self::S * 0.75, 0, $x * self::S, $y * self::S, self::col($im, $hex), $font, $t);
    }

    private static function measure(string $t, float $px, string $font): float
    {
        $b = imagettfbbox($px * self::S * 0.75, 0, $font, $t);
        return ($b[2] - $b[0]) / self::S;
    }

    /**
     * $t in at most $max lines of $width. Over that: null, or with $cut the last line ends in "…".
     * Words longer than a line are split between letters (file names without spaces).
     */
    private static function wrap(string $t, float $px, string $font, int $width, int $max, bool $cut): ?array
    {
        $fits = fn(string $s) => self::measure($s, $px, $font) <= $width;
        $words = [];
        foreach (preg_split('/\s+/u', trim($t)) ?: [] as $w) {
            if ($fits($w)) { $words[] = $w; continue; }
            $part = '';
            foreach (mb_str_split($w) as $ch) {
                if ($part !== '' && !$fits($part . $ch)) { $words[] = $part; $part = ''; }
                $part .= $ch;
            }
            if ($part !== '') $words[] = $part;
        }
        $lines = [];
        foreach ($words as $w) {
            $last = count($lines) - 1;
            if ($last >= 0 && $fits($lines[$last] . ' ' . $w)) $lines[$last] .= ' ' . $w;
            else $lines[] = $w;
        }
        if (count($lines) <= $max) return $lines;
        if (!$cut) return null;
        $keep = array_slice($lines, 0, $max);
        $end = $keep[$max - 1] . ' ' . implode(' ', array_slice($lines, $max));
        while ($end !== '' && !$fits($end . '…')) $end = mb_substr($end, 0, -1);
        $keep[$max - 1] = rtrim($end) . '…';
        return $keep;
    }

    private static function rgb(string $hex): array
    {
        $h = ltrim($hex, '#');
        return [hexdec(substr($h, 0, 2)), hexdec(substr($h, 2, 2)), hexdec(substr($h, 4, 2))];
    }

    private static function col(\GdImage $im, string $hex, int $alpha = 0): int
    {
        [$r, $g, $b] = self::rgb($hex);
        return imagecolorallocatealpha($im, $r, $g, $b, $alpha);
    }

    private static function mix(string $a, string $b, float $k): string
    {
        $x = self::rgb($a); $y = self::rgb($b);
        return sprintf('#%02x%02x%02x', ...array_map(fn($i) => (int)round($x[$i] + ($y[$i] - $x[$i]) * $k), [0, 1, 2]));
    }
}
