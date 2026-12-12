<?php
declare(strict_types=1);

namespace Nyza;

use PHPMailer\PHPMailer\PHPMailer;

/**
 * Outgoing system mail. Order: Resend (API key set in Einstellungen → Mail, one
 * sender for the whole installation) → SMTP from config.php → PHP mail().
 * Failures are swallowed → false; callers treat mail as best-effort.
 */
final class Mailer
{
    /**
     * @param string|null $html        optional HTML body (plain $body stays as text part)
     * @param array       $attachments [['name'=>, 'mime'=>, 'data'=>raw bytes], …]
     */
    public static function send(string $to, string $subject, string $body, ?string $replyTo = null, ?string $replyName = null, ?string $html = null, array $attachments = []): bool
    {
        $rs = self::resend();
        if ($rs) return self::viaResend($rs, $to, $subject, $body, $html, $replyTo, $attachments);

        $from     = getenv('MAIL_FROM') ?: 'no-reply@nyza.cloud';
        $fromName = getenv('MAIL_FROM_NAME') ?: Brand::name();
        $host     = getenv('SMTP_HOST') ?: '';

        if ($host !== '') {
            try {
                $m = new PHPMailer(true);
                $m->isSMTP();
                $m->Host = $host;
                $m->Port = (int)(getenv('SMTP_PORT') ?: 587);
                $user = getenv('SMTP_USER') ?: '';
                if ($user !== '') {
                    $m->SMTPAuth = true;
                    $m->Username = $user;
                    $m->Password = getenv('SMTP_PASS') ?: '';
                }
                $sec = strtolower((string)(getenv('SMTP_SECURE') ?: 'tls'));
                if ($sec === 'ssl') {
                    $m->SMTPSecure = PHPMailer::ENCRYPTION_SMTPS;
                } elseif ($sec === 'tls') {
                    $m->SMTPSecure = PHPMailer::ENCRYPTION_STARTTLS;
                } // 'none' → no encryption
                $m->CharSet = 'UTF-8';
                $m->setFrom($from, $fromName);
                $m->addAddress($to);
                if ($replyTo) $m->addReplyTo($replyTo, $replyName ?: '');
                $m->Subject = $subject;
                if ($html !== null) { $m->isHTML(true); $m->Body = $html; $m->AltBody = $body; }
                else $m->Body = $body;
                foreach ($attachments as $a) $m->addStringAttachment($a['data'], $a['name'], PHPMailer::ENCODING_BASE64, $a['mime'] ?? 'application/octet-stream');
                $m->send();
                return true;
            } catch (\Throwable $e) {
                return false;
            }
        }

        $headers = "From: $fromName <$from>\r\n"
                 . ($replyTo ? "Reply-To: $replyTo\r\n" : '')
                 . "Content-Type: text/plain; charset=utf-8\r\n";
        return @mail($to, $subject, $body, $headers);
    }

    // ───── Resend ───────────────────────────────────────────────────────────

    /** ['key','from','from_name'] when Resend is set up, else null. */
    public static function resend(): ?array
    {
        $key = self::kv('mail_resend_key');
        $from = self::kv('mail_from');
        if (!$key || !$from) return null;
        return ['key' => $key, 'from' => $from, 'from_name' => self::kv('mail_from_name') ?: Brand::name()];
    }

    /** Sends and returns true, or throws with Resend's error message when $throw (used by the test button). */
    public static function viaResend(array $rs, string $to, string $subject, string $text, ?string $html, ?string $replyTo, array $attachments = [], bool $throw = false): bool
    {
        $payload = [
            'from' => $rs['from_name'] !== '' ? $rs['from_name'] . ' <' . $rs['from'] . '>' : $rs['from'],
            'to' => [$to],
            'subject' => $subject,
            'text' => $text,
        ];
        if ($html !== null) $payload['html'] = $html;
        if ($replyTo) $payload['reply_to'] = $replyTo;
        foreach ($attachments as $a) $payload['attachments'][] = ['filename' => $a['name'], 'content' => base64_encode($a['data'])];

        $ch = curl_init('https://api.resend.com/emails');
        curl_setopt_array($ch, [
            CURLOPT_POST => true,
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_TIMEOUT => 20,
            CURLOPT_HTTPHEADER => ['Authorization: Bearer ' . $rs['key'], 'Content-Type: application/json'],
            CURLOPT_POSTFIELDS => json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES),
        ]);
        $resp = curl_exec($ch);
        $code = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
        $err = curl_error($ch);
        curl_close($ch);
        if ($code >= 200 && $code < 300) return true;
        if ($throw) {
            $msg = $err ?: ((json_decode((string)$resp, true)['message'] ?? null) ?: ('HTTP ' . $code));
            throw new \RuntimeException($msg);
        }
        return false;
    }

    // ───── HTML template ────────────────────────────────────────────────────

    /**
     * Branded, mail-client-safe HTML (tables + inline styles, light by default,
     * a real dark version for Apple Mail/iOS via prefers-color-scheme).
     * $o: title (the headline, said plainly: "Nic hat einen Ordner mit dir geteilt"),
     *     intro (plain text, newlines kept), message ['from' => name, 'text' => …] (personal note),
     *     images ([url, …]), cta_label, cta_url, rows ([[label, value], …], shown after the button),
     *     note, footer, preheader (inbox preview text),
     *     brand ['name' => …, 'logo' => public url|null] (a Kontogruppe's or company's own brand)
     */
    public static function html(array $o): string
    {
        $e = static fn($s) => htmlspecialchars((string)$s, ENT_QUOTES, 'UTF-8');
        $brandName = trim((string)($o['brand']['name'] ?? '')) ?: Brand::name();
        $brand = $e($brandName);
        $accent = '#6a5cff';
        $base = rtrim((string)(self::kv('app_url') ?? ''), '/');
        $icon = Brand::icon();
        // Own logo (Kontogruppe) first, else the uploaded app icon when there is a public address for it,
        // else a lettered mark (SVG is unreliable in mail).
        $abs = static fn($u) => is_string($u) && preg_match('~^https?://~', $u) ? $u : '';
        $bl = $abs($o['brand']['logo'] ?? null);      // own logo for light backgrounds
        $bd = $abs($o['brand']['logo_dark'] ?? null); // own logo for dark backgrounds
        $own = $bl !== '' || $bd !== '';
        $img = static fn($u, $cls = '', $extra = '') => '<img src="' . $e($u) . '" height="34" alt="' . $brand . '" class="' . $cls . '" style="display:block;height:34px;width:auto;max-width:200px;border:0' . $extra . '">';
        $logoUrl = '';
        if ($own && $bl !== '' && $bd !== '') {
            // both versions: the mail app's light/dark mode picks one (Gmail always shows the light one)
            $logo = $img($bl, 'nz-logo-l') . '<div class="nz-logo-d" style="display:none;max-height:0;overflow:hidden;mso-hide:all">' . $img($bd) . '</div>';
        } elseif ($own) {
            // one version only: give it a backing so it stays readable on the other background
            $logo = '<table role="presentation" cellpadding="0" cellspacing="0"><tr><td class="' . ($bl !== '' ? 'nz-chip-l' : 'nz-chip-d') . '" style="border-radius:10px;' . ($bd !== '' ? 'background:#15161d;padding:6px 10px' : '') . '">' . $img($bl ?: $bd) . '</td></tr></table>';
        } else {
            $logoUrl = empty($o['brand']['name']) && $icon && $base !== '' && $icon['mime'] !== 'image/svg+xml' ? $base . '/api/branding/icon?v=' . rawurlencode($icon['v']) : '';
            $logo = '';
        }
        $logo = $logo !== '' ? $logo : (!empty($logoUrl)
            ? '<img src="' . $e($logoUrl) . '" width="32" height="32" alt="" style="display:block;width:32px;height:32px;border-radius:9px">'
            : '<table role="presentation" cellpadding="0" cellspacing="0"><tr><td width="32" height="32" align="center" bgcolor="' . $accent . '" style="width:32px;height:32px;border-radius:9px;background:' . $accent . ';background-image:linear-gradient(135deg,#7c6cff,#4f7dff);color:#ffffff;font-size:16px;font-weight:800;line-height:32px;text-align:center">' . $e(mb_strtoupper(mb_substr($brandName, 0, 1))) . '</td></tr></table>');

        $initials = static function (string $n) { $p = preg_split('/\s+/', trim($n)) ?: []; return mb_strtoupper(mb_substr($p[0] ?? '?', 0, 1) . (isset($p[1]) ? mb_substr($p[1], 0, 1) : '')); };
        $msg = '';
        if (!empty($o['message']['text'])) {
            $from = (string)($o['message']['from'] ?? '');
            $msg = '<tr><td style="padding:24px 0 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>'
                 . '<td width="40" valign="top" style="padding-top:2px"><table role="presentation" cellpadding="0" cellspacing="0"><tr><td width="36" height="36" align="center" bgcolor="#ece9ff" class="nz-avatar" style="width:36px;height:36px;border-radius:18px;background:#ece9ff;color:' . $accent . ';font-size:13px;font-weight:800;line-height:36px;text-align:center">' . $e($initials($from)) . '</td></tr></table></td>'
                 . '<td style="padding-left:12px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td class="nz-bubble" style="background:#f4f5f9;border-radius:4px 18px 18px 18px;padding:14px 18px">'
                 . ($from !== '' ? '<div class="nz-strong" style="font-size:13px;font-weight:700;color:#11121a;padding-bottom:4px">' . $e($from) . '</div>' : '')
                 . '<div class="nz-text" style="font-size:15px;line-height:1.55;color:#2b2d38">' . nl2br($e(trim((string)$o['message']['text']))) . '</div>'
                 . '</td></tr></table></td></tr></table></td></tr>';
        }
        $imgs = '';
        foreach (array_slice($o['images'] ?? [], 0, 4) as $src) {
            $imgs .= '<td style="padding:0 3px" width="25%"><img src="' . $e($src) . '" alt="" style="display:block;width:100%;max-width:100%;height:92px;object-fit:cover;border-radius:12px;background:#eceef3"></td>';
        }
        $rows = '';
        $rowList = $o['rows'] ?? [];
        foreach ($rowList as $i => [$k, $v]) {
            $line = $i > 0 ? 'border-top:1px solid #eceef3;' : '';
            $rows .= '<tr><td class="nz-muted nz-line" style="' . $line . 'padding:11px 0;font-size:13.5px;color:#7a7e8c;white-space:nowrap;vertical-align:top">' . $e($k) . '</td>'
                   . '<td align="right" class="nz-strong nz-line" style="' . $line . 'padding:11px 0 11px 16px;font-size:13.5px;font-weight:650;color:#11121a;text-align:right;word-break:break-word">' . $e($v) . '</td></tr>';
        }
        $pre = trim((string)($o['preheader'] ?? (!empty($o['message']['text']) ? $o['message']['text'] : ($o['intro'] ?? ''))));

        return '<!doctype html><html lang="' . (($o['lang'] ?? 'de') === 'en' ? 'en' : 'de') . '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
            . '<meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark">'
            . '<style>'
            . ':root{color-scheme:light dark;supported-color-schemes:light dark}'
            . '@media (max-width:520px){.nz-card{padding:28px 22px 26px !important;border-radius:20px !important}.nz-h1{font-size:23px !important}.nz-btn,.nz-btn a{display:block !important;width:100% !important;text-align:center !important;box-sizing:border-box}}'
            . '@media (prefers-color-scheme:dark){'
            . '.nz-bg{background:#0b0b10 !important}.nz-card{background:#15161d !important;border-color:#262833 !important}'
            . '.nz-h1,.nz-strong{color:#f2f3f7 !important}.nz-text{color:#d7d9e2 !important}.nz-intro{color:#a8acba !important}.nz-muted{color:#8a8fa0 !important}'
            . '.nz-bubble{background:#1e2029 !important}.nz-avatar{background:#2a2550 !important;color:#b3aaff !important}.nz-line{border-color:#262833 !important}'
            . '.nz-link{color:#a79dff !important}.nz-foot{color:#6f7384 !important}.nz-brand{color:#f2f3f7 !important}'
            . '.nz-logo-l{display:none !important}.nz-logo-d{display:block !important;max-height:none !important;overflow:visible !important}'
            . '.nz-chip-l{background:#ffffff !important;padding:6px 10px !important}.nz-chip-d{background:transparent !important;padding:0 !important}}'
            . '</style></head>'
            . '<body class="nz-bg" style="margin:0;padding:0;background:#eef0f5;-webkit-font-smoothing:antialiased;font-family:-apple-system,BlinkMacSystemFont,\'SF Pro Text\',\'Segoe UI\',Roboto,Helvetica,Arial,sans-serif">'
            . ($pre !== '' ? '<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">' . $e(mb_substr($pre, 0, 140)) . '</div>' : '')
            . '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" class="nz-bg" style="background:#eef0f5"><tr><td align="center" style="padding:36px 14px 40px">'
            . '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px">'
            // brand
            . '<tr><td style="padding:0 6px 18px"><table role="presentation" cellpadding="0" cellspacing="0"><tr><td>' . $logo . '</td>'
            // an own logo usually carries the name already, so it stands alone
            . (!$own ? '<td class="nz-brand" style="padding-left:10px;font-size:15px;font-weight:700;color:#11121a;letter-spacing:-.2px">' . $brand . '</td>' : '')
            . '</tr></table></td></tr>'
            // card
            . '<tr><td class="nz-card" style="background:#ffffff;border:1px solid #e3e6ee;border-radius:24px;padding:36px 36px 32px">'
            . '<table role="presentation" width="100%" cellpadding="0" cellspacing="0">'
            . '<tr><td class="nz-h1" style="font-size:26px;line-height:1.25;font-weight:750;letter-spacing:-.5px;color:#0e0f15">' . $e($o['title'] ?? '') . '</td></tr>'
            . (!empty($o['intro']) ? '<tr><td class="nz-intro" style="padding-top:10px;font-size:15.5px;line-height:1.6;color:#4a4e5c">' . nl2br($e($o['intro'])) . '</td></tr>' : '')
            . $msg
            . ($imgs !== '' ? '<tr><td style="padding:22px 0 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="table-layout:fixed"><tr>' . $imgs . '</tr></table></td></tr>' : '')
            . (!empty($o['cta_url'])
                ? '<tr><td style="padding:28px 0 0"><table role="presentation" cellpadding="0" cellspacing="0" class="nz-btn"><tr><td align="center" bgcolor="' . $accent . '" style="border-radius:14px;background:' . $accent . ';background-image:linear-gradient(135deg,#7c6cff,#4f7dff)">'
                  . '<a href="' . $e($o['cta_url']) . '" style="display:inline-block;padding:15px 30px;font-size:15.5px;font-weight:700;color:#ffffff;text-decoration:none;border-radius:14px;letter-spacing:-.1px">' . $e($o['cta_label'] ?? 'Öffnen') . '&nbsp;&rarr;</a>'
                  . '</td></tr></table></td></tr>'
                  . '<tr><td class="nz-muted" style="padding-top:12px;font-size:12.5px;line-height:1.5;color:#8b8f9c">' . (($o['lang'] ?? 'de') === 'en' ? 'Or open this link:' : 'Oder diesen Link öffnen:') . '<br><a href="' . $e($o['cta_url']) . '" class="nz-link" style="color:' . $accent . ';text-decoration:none;word-break:break-all">' . $e($o['cta_url']) . '</a></td></tr>'
                : '')
            . ($rows !== '' ? '<tr><td style="padding-top:26px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" class="nz-line" style="border-top:1px solid #eceef3">' . $rows . '</table></td></tr>' : '')
            . (!empty($o['note']) ? '<tr><td class="nz-muted" style="padding-top:20px;font-size:13px;line-height:1.55;color:#7a7e8c">' . nl2br($e($o['note'])) . '</td></tr>' : '')
            . '</table></td></tr>'
            // footer
            . '<tr><td align="center" class="nz-foot" style="padding:22px 12px 0;font-size:12.5px;line-height:1.5;color:#8b8f9c">' . $e($o['footer'] ?? ('Gesendet über ' . $brandName)) . '</td></tr>'
            . '</table></td></tr></table></body></html>';
    }

    // ───── settings storage (one sender for the whole installation) ─────────

    public static function kv(string $k): ?string
    {
        try {
            $s = Database::pdo()->prepare('SELECT v FROM app_kv WHERE k = ?');
            $s->execute([$k]);
            $v = $s->fetchColumn();
            return $v === false || $v === null || $v === '' ? null : (string)$v;
        } catch (\Throwable $e) { return null; }
    }

    public static function kvSet(string $k, ?string $v): void
    {
        $pdo = Database::pdo();
        if ($v === null || $v === '') { $pdo->prepare('DELETE FROM app_kv WHERE k = ?')->execute([$k]); return; }
        $pdo->prepare('INSERT INTO app_kv (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)')->execute([$k, $v]);
    }
}
