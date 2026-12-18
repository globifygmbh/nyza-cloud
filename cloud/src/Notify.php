<?php
declare(strict_types=1);

namespace Nyza;

/**
 * Bundled owner mails, sent from the cron. Each kind waits for a quiet period
 * (nothing new for N minutes) and then sends ONE mail with everything since the
 * last one, so 200 hearts or a big upload never become 200 mails.
 */
final class Notify
{
    private const QUIET_ACTIVITY = 10; // minutes: share opens/downloads, upload-link uploads
    private const QUIET_CLIENT = 30;   // minutes: picks and comments (clients click around for a while)

    public static function run(): array
    {
        $out = [];
        foreach (['shareActivity', 'uploads', 'picks', 'comments', 'expiring'] as $fn) {
            try { $out[$fn] = self::$fn(); } catch (\Throwable $e) { $out[$fn] = 'error'; }
        }
        return $out;
    }

    private static function owner(int $uid): ?array
    {
        $s = Database::pdo()->prepare('SELECT id, email, name FROM users WHERE id = ? AND active = 1');
        $s->execute([$uid]);
        return $s->fetch() ?: null;
    }

    private static function shareTitle(array $sh): string
    {
        $pdo = Database::pdo();
        if ($sh['folder_id']) { $q = $pdo->prepare('SELECT name FROM folders WHERE id = ?'); $q->execute([(int)$sh['folder_id']]); }
        else { $q = $pdo->prepare('SELECT name FROM files WHERE id = ?'); $q->execute([(int)$sh['file_id']]); }
        $name = (string)($q->fetchColumn() ?: 'Freigabe');
        return !empty($sh['label']) ? $name . ' · ' . $sh['label'] : $name; // which of several links to it
    }

    /** Right away (not bundled): a client asks to extend an expired link. */
    public static function extendRequest(array $share, string $name, string $msg): bool
    {
        $o = self::owner((int)$share['user_id']);
        if (!$o) return false;
        $title = self::shareTitle($share);
        $subject = $name . ' möchte „' . $title . '“ wieder öffnen';
        $intro = 'Der Link ist abgelaufen. ' . $name . ' bittet um eine Verlängerung.';
        $html = Mailer::html(['brand' => Brand::mailBrand((int)$o['id']), 'title' => $subject, 'intro' => $intro,
            'message' => $msg !== '' ? ['from' => $name, 'text' => $msg] : null, 'cta_label' => 'In der Cloud verlängern', 'cta_url' => self::appLink('/')]);
        return Mailer::send($o['email'], $subject, $intro . ($msg !== '' ? "\n\n„" . $msg . '“' : ''), null, null, $html);
    }

    private static function appLink(string $path): ?string
    {
        $base = Mailer::kv('app_url');
        return $base ? rtrim($base, '/') . $path : null;
    }

    /** Share links: "geöffnet 3× · heruntergeladen: …" since the last mail. */
    private static function shareActivity(): int
    {
        $pdo = Database::pdo();
        $rows = $pdo->query(
            "SELECT s.*, MAX(e.id) AS last_id, MAX(e.created_at) AS last_at FROM share_links s "
            . "JOIN share_events e ON e.share_id = s.id AND e.id > s.events_mailed_id AND e.type IN ('view','download','zip') "
            . "WHERE s.notify_owner = 1 GROUP BY s.id "
            . "HAVING MAX(e.created_at) < NOW() - INTERVAL " . self::QUIET_ACTIVITY . " MINUTE LIMIT 50"
        )->fetchAll();
        $sent = 0;
        foreach ($rows as $sh) {
            $ev = $pdo->prepare("SELECT type, file_name FROM share_events WHERE share_id = ? AND id > ? AND id <= ? ORDER BY id");
            $ev->execute([(int)$sh['id'], (int)$sh['events_mailed_id'], (int)$sh['last_id']]);
            $views = 0; $zips = 0; $files = [];
            foreach ($ev->fetchAll() as $e) {
                if ($e['type'] === 'view') $views++;
                elseif ($e['type'] === 'zip') $zips++;
                elseif ($e['file_name']) $files[$e['file_name']] = true;
            }
            $pdo->prepare('UPDATE share_links SET events_mailed_id = ? WHERE id = ?')->execute([(int)$sh['last_id'], (int)$sh['id']]);
            $o = self::owner((int)$sh['user_id']);
            if (!$o) continue;
            $title = self::shareTitle($sh);
            $rows2 = [];
            if ($views) $rows2[] = ['Geöffnet', $views === 1 ? '1×' : $views . '×'];
            if ($zips) $rows2[] = ['Alles als ZIP', $zips === 1 ? '1×' : $zips . '×'];
            if ($files) $rows2[] = ['Einzeln geladen', count($files) . ' Datei' . (count($files) === 1 ? '' : 'en')];
            $what = $zips || $files ? 'heruntergeladen' : 'geöffnet';
            $list = array_slice(array_keys($files), 0, 15);
            $intro = "Dein Link zu „{$title}“ wurde {$what}."
                . ($list ? "\n\n" . implode("\n", array_map(fn($n) => '• ' . $n, $list)) . (count($files) > 15 ? "\n… und " . (count($files) - 15) . ' weitere' : '') : '');
            $html = Mailer::html(['brand' => Brand::mailBrand((int)$o['id']), 'title' => "„{$title}“ wurde {$what}", 'intro' => $intro, 'rows' => $rows2,
                'cta_label' => 'Verlauf ansehen', 'cta_url' => self::appLink('/'), 'footer' => 'Diese Mitteilung kannst du pro Link im Teilen-Dialog abschalten.']);
            if (Mailer::send($o['email'], "„{$title}“ wurde {$what}", $intro, null, null, $html)) $sent++;
        }
        return $sent;
    }

    /** Upload links: one mail per link and burst instead of one per file. */
    private static function uploads(): int
    {
        $pdo = Database::pdo();
        $rows = $pdo->query(
            "SELECT l.*, MAX(f.created_at) AS last_at FROM upload_links l "
            . "JOIN files f ON f.upload_link_id = l.id AND f.created_at > COALESCE(l.uploads_mailed_until, '1970-01-01') "
            . "WHERE l.notify_email = 1 GROUP BY l.id HAVING MAX(f.created_at) < NOW() - INTERVAL " . self::QUIET_ACTIVITY . " MINUTE LIMIT 50"
        )->fetchAll();
        $sent = 0;
        foreach ($rows as $l) {
            $f = $pdo->prepare("SELECT name, size, uploader_name FROM files WHERE upload_link_id = ? AND created_at > COALESCE(?, '1970-01-01') AND created_at <= ? ORDER BY created_at");
            $f->execute([(int)$l['id'], $l['uploads_mailed_until'], $l['last_at']]);
            $files = $f->fetchAll();
            $pdo->prepare('UPDATE upload_links SET uploads_mailed_until = ? WHERE id = ?')->execute([$l['last_at'], (int)$l['id']]);
            $o = self::owner((int)$l['user_id']);
            if (!$o || !$files) continue;
            $who = array_values(array_unique(array_filter(array_column($files, 'uploader_name'))));
            $size = array_sum(array_map('intval', array_column($files, 'size')));
            $n = count($files);
            $subject = "{$n} " . ($n === 1 ? 'neue Datei' : 'neue Dateien') . " in „{$l['title']}“";
            $intro = implode("\n", array_map(fn($x) => '• ' . $x['name'], array_slice($files, 0, 20))) . ($n > 20 ? "\n… und " . ($n - 20) . ' weitere' : '');
            $html = Mailer::html(['brand' => Brand::mailBrand((int)$o['id']), 'title' => $subject, 'intro' => $intro,
                'rows' => array_values(array_filter([['Dateien', (string)$n], ['Größe', Storage::humanSize($size)], $who ? ['Von', implode(', ', $who)] : null])),
                'cta_label' => 'In der Cloud ansehen', 'cta_url' => self::appLink('/')]);
            if (Mailer::send($o['email'], $subject, $intro, null, null, $html)) $sent++;
        }
        return $sent;
    }

    /** Client picks that changed and then sat still for 30 min (submitted ones already mailed on submit). */
    private static function picks(): int
    {
        $pdo = Database::pdo();
        $rows = $pdo->query(
            "SELECT sel.*, s.user_id, s.folder_id, s.file_id, s.token FROM share_selections sel JOIN share_links s ON s.id = sel.share_id "
            . "WHERE sel.submitted_at IS NULL AND sel.file_ids <> '[]' AND (sel.mailed_at IS NULL OR sel.mailed_at < sel.updated_at) "
            . "AND sel.updated_at < NOW() - INTERVAL " . self::QUIET_CLIENT . " MINUTE LIMIT 50"
        )->fetchAll();
        $sent = 0;
        foreach ($rows as $r) {
            $pdo->prepare('UPDATE share_selections SET mailed_at = NOW() WHERE id = ?')->execute([(int)$r['id']]);
            $o = self::owner((int)$r['user_id']);
            if (!$o) continue;
            $n = count(json_decode($r['file_ids'], true) ?: []);
            $title = self::shareTitle($r);
            $who = $r['name'] ?: 'Ein Kunde';
            $subject = "{$who} hat {$n} " . ($n === 1 ? 'Bild' : 'Bilder') . " in „{$title}“ ausgewählt";
            $intro = "{$who} hat in „{$title}“ {$n} " . ($n === 1 ? 'Bild' : 'Bilder') . " mit Herz markiert (noch nicht abgeschickt). Die Liste findest du unter Links → Auswahlen.";
            $html = Mailer::html(['brand' => Brand::mailBrand((int)$o['id']), 'title' => $subject, 'intro' => $intro, 'cta_label' => 'Auswahl ansehen', 'cta_url' => self::appLink('/')]);
            if (Mailer::send($o['email'], $subject, $intro, null, null, $html)) $sent++;
        }
        return $sent;
    }

    /** Guest comments, bundled per owner once nobody has commented for 30 min. */
    private static function comments(): int
    {
        $pdo = Database::pdo();
        $owners = $pdo->query(
            "SELECT f.user_id, MAX(c.created_at) AS last_at FROM comments c JOIN files f ON f.id = c.file_id "
            . "WHERE c.source = 'guest' AND c.notified_at IS NULL GROUP BY f.user_id "
            . "HAVING MAX(c.created_at) < NOW() - INTERVAL " . self::QUIET_CLIENT . " MINUTE LIMIT 50"
        )->fetchAll();
        $sent = 0;
        foreach ($owners as $ow) {
            $q = $pdo->prepare("SELECT c.id, c.author_name, c.body, f.name AS fname FROM comments c JOIN files f ON f.id = c.file_id "
                . "WHERE f.user_id = ? AND c.source = 'guest' AND c.notified_at IS NULL ORDER BY f.name, c.created_at LIMIT 200");
            $q->execute([(int)$ow['user_id']]);
            $list = $q->fetchAll();
            if (!$list) continue;
            $ids = array_map('intval', array_column($list, 'id'));
            $pdo->prepare('UPDATE comments SET notified_at = NOW() WHERE id IN (' . implode(',', $ids) . ')')->execute();
            $o = self::owner((int)$ow['user_id']);
            if (!$o) continue;
            $n = count($list);
            $lines = []; $cur = null;
            foreach ($list as $c) {
                if ($c['fname'] !== $cur) { $cur = $c['fname']; $lines[] = ($lines ? "\n" : '') . $cur . ':'; }
                $lines[] = '  „' . mb_substr(trim($c['body']), 0, 300) . '“ — ' . $c['author_name'];
            }
            $subject = $n === 1 ? 'Neues Feedback zu ' . $list[0]['fname'] : "{$n} neue Kommentare";
            $intro = implode("\n", $lines);
            $html = Mailer::html(['brand' => Brand::mailBrand((int)$o['id']), 'title' => $subject, 'intro' => $intro, 'cta_label' => 'In der Cloud ansehen', 'cta_url' => self::appLink('/')]);
            if (Mailer::send($o['email'], $subject, $intro, null, null, $html)) $sent++;
        }
        return $sent;
    }

    /** Remind the mailed recipients 3 days before a link expires (once). */
    private static function expiring(): int
    {
        $pdo = Database::pdo();
        $rows = $pdo->query(
            "SELECT * FROM share_links WHERE expires_at IS NOT NULL AND expires_at > NOW() AND expires_at < NOW() + INTERVAL 3 DAY "
            . "AND expiry_reminded_at IS NULL AND notify_emails IS NOT NULL AND notify_emails <> '' LIMIT 50"
        )->fetchAll();
        $sent = 0;
        foreach ($rows as $sh) {
            $o = self::owner((int)$sh['user_id']);
            $url = self::appLink('/s/' . $sh['token']);
            if (!$url) break; // app address not saved yet (Mail-Versand): try again on a later run
            $pdo->prepare('UPDATE share_links SET expiry_reminded_at = NOW() WHERE id = ?')->execute([(int)$sh['id']]);
            if (!$o) continue;
            $title = self::shareTitle($sh);
            $en = ($sh['lang'] ?? null) === 'en'; // link set to English
            $until = date($en ? 'j M Y' : 'd.m.Y', strtotime((string)$sh['expires_at']));
            $subject = $en ? "Reminder: “{$title}” is only available until {$until}" : "Erinnerung: „{$title}“ ist nur noch bis {$until} verfügbar";
            $intro = $en ? "The link to “{$title}” expires on {$until}. Best download the files now." : "Der Link zu „{$title}“ läuft am {$until} ab. Lade dir die Dateien am besten jetzt herunter.";
            $html = Mailer::html(['lang' => $en ? 'en' : 'de', 'title' => $en ? "“{$title}” is only available until {$until}" : "„{$title}“ ist nur noch bis {$until} verfügbar",
                'intro' => $en ? 'Best download the files now, the link stops working after that.' : 'Lade dir die Dateien am besten jetzt herunter, danach ist der Link nicht mehr erreichbar.',
                'rows' => [[$en ? 'Share' : 'Freigabe', $title], [$en ? 'Available until' : 'Gültig bis', $until]],
                'cta_label' => $en ? 'Open now' : 'Jetzt öffnen', 'cta_url' => $url, 'footer' => ($en ? 'Shared by ' : 'Geteilt von ') . $o['name'] . ($en ? ' via ' : ' über ') . Brand::forUser((int)$sh['user_id'])['name'],
                'brand' => Brand::forUser((int)$sh['user_id'])['custom'] ? Brand::forUser((int)$sh['user_id']) : null]);
            foreach (array_slice(array_filter(array_map('trim', explode(',', (string)$sh['notify_emails']))), 0, 20) as $to) {
                if (filter_var($to, FILTER_VALIDATE_EMAIL) && Mailer::send($to, $subject, $intro . "\n\n" . $url, $o['email'], $o['name'], $html)) $sent++;
            }
        }
        return $sent;
    }

    // ───── logins ─────────────────────────────────────────────────────────────

    /** "Ort, Land" for an IP via ipwho.is (cached; private/local IPs are not looked up). */
    public static function place(?string $ip): ?string
    {
        if (!$ip || !filter_var($ip, FILTER_VALIDATE_IP, FILTER_FLAG_NO_PRIV_RANGE | FILTER_FLAG_NO_RES_RANGE)) return null;
        $pdo = Database::pdo();
        try {
            $s = $pdo->prepare('SELECT place FROM ip_geo WHERE ip = ?');
            $s->execute([$ip]);
            $row = $s->fetch();
            if ($row) return $row['place'];
        } catch (\Throwable $e) { return null; }
        $place = null;
        $ch = curl_init('https://ipwho.is/' . rawurlencode($ip) . '?fields=success,city,country');
        curl_setopt_array($ch, [CURLOPT_RETURNTRANSFER => true, CURLOPT_TIMEOUT => 3]);
        $d = json_decode((string)curl_exec($ch), true);
        curl_close($ch);
        if (!empty($d['success'])) $place = trim(($d['city'] ?? '') . ', ' . ($d['country'] ?? ''), ', ') ?: null;
        try { $pdo->prepare('INSERT IGNORE INTO ip_geo (ip, place) VALUES (?, ?)')->execute([$ip, $place]); } catch (\Throwable $e) {}
        return $place;
    }

    /** "Chrome auf macOS" from a user agent (good enough to recognise a device). */
    public static function device(?string $ua): string
    {
        $ua = (string)$ua;
        $b = preg_match('/Edg\//', $ua) ? 'Edge' : (preg_match('/Firefox\//', $ua) ? 'Firefox' : (preg_match('/Chrome\//', $ua) ? 'Chrome' : (preg_match('/Safari\//', $ua) ? 'Safari' : 'Browser')));
        $os = preg_match('/iPhone/', $ua) ? 'iPhone' : (preg_match('/iPad/', $ua) ? 'iPad' : (preg_match('/Android/', $ua) ? 'Android' : (preg_match('/Mac OS X|Macintosh/', $ua) ? 'macOS' : (preg_match('/Windows/', $ua) ? 'Windows' : (preg_match('/Linux/', $ua) ? 'Linux' : 'unbekannt')))));
        return "$b auf $os";
    }

    /** Called after a successful login: mail when this browser/device was never used before. */
    public static function newLogin(int $uid, string $ip, string $ua): void
    {
        $pdo = Database::pdo();
        $s = $pdo->prepare("SELECT COUNT(*) FROM login_events WHERE user_id = ? AND ok = 1 AND reason IN ('password','2fa','2fa_recovery')");
        $s->execute([$uid]);
        if ((int)$s->fetchColumn() === 0) return; // very first login: nothing to compare against
        $same = $pdo->prepare("SELECT 1 FROM login_events WHERE user_id = ? AND ok = 1 AND user_agent = ? AND reason IN ('password','2fa','2fa_recovery') LIMIT 1");
        $same->execute([$uid, $ua]);
        if ($same->fetch()) return;
        $o = self::owner($uid);
        if (!$o) return;
        $place = self::place($ip);
        $dev = self::device($ua);
        $when = date('d.m.Y, H:i');
        $html = Mailer::html(['brand' => Brand::mailBrand((int)$o['id']), 
            'title' => 'Neue Anmeldung bei deinem Konto',
            'intro' => "Gerade hat sich jemand mit einem neuen Gerät bei {$o['email']} angemeldet.",
            'rows' => array_values(array_filter([['Gerät', $dev], ['Zeit', $when], ['IP', $ip], $place ? ['Ort (ungefähr)', $place] : null])),
            'note' => "Warst du das? Dann ist alles gut.\nWenn nicht: Passwort ändern und unter Einstellungen → Sicherheit „Alle anderen Geräte abmelden“.",
            'cta_label' => 'Geräte ansehen', 'cta_url' => self::appLink('/'),
        ]);
        Mailer::send($o['email'], 'Neue Anmeldung: ' . $dev, "Neue Anmeldung: $dev, $when, IP $ip" . ($place ? " ($place)" : ''), null, null, $html);
    }
}
