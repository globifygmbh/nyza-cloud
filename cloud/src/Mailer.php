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
     * Branded, mail-client-safe HTML (tables + inline styles).
     * $o: title, intro (plain text, newlines kept), cta_label, cta_url,
     *     rows ([[label, value], …]), images ([url, …]), note, footer
     */
    public static function html(array $o): string
    {
        $e = static fn($s) => htmlspecialchars((string)$s, ENT_QUOTES, 'UTF-8');
        $brand = $e(Brand::name());
        $accent = '#6d5efc';
        $rows = '';
        foreach ($o['rows'] ?? [] as [$k, $v]) {
            $rows .= '<tr><td style="padding:6px 0;color:#7a7a86;font-size:13px;width:38%">' . $e($k) . '</td>'
                   . '<td style="padding:6px 0;color:#16161d;font-size:13px;font-weight:600">' . $e($v) . '</td></tr>';
        }
        $imgs = '';
        foreach (array_slice($o['images'] ?? [], 0, 4) as $src) {
            $imgs .= '<td style="padding:3px" width="25%"><img src="' . $e($src) . '" width="128" style="display:block;width:100%;height:96px;object-fit:cover;border-radius:8px;background:#eee" alt=""></td>';
        }
        return '<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>'
            . '<body style="margin:0;background:#f3f3f6;font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',Roboto,Helvetica,Arial,sans-serif">'
            . '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f3f6;padding:32px 12px"><tr><td align="center">'
            . '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:18px;overflow:hidden;box-shadow:0 8px 30px rgba(20,20,40,.08)">'
            . '<tr><td style="height:6px;background:linear-gradient(90deg,#7c6cff,#4aa3ff)"></td></tr>'
            . '<tr><td style="padding:28px 32px 8px;font-size:13px;font-weight:700;color:' . $accent . ';letter-spacing:.2px">' . $brand . '</td></tr>'
            . '<tr><td style="padding:0 32px;font-size:24px;line-height:1.25;font-weight:700;color:#16161d">' . $e($o['title'] ?? '') . '</td></tr>'
            . (!empty($o['intro']) ? '<tr><td style="padding:14px 32px 0;font-size:15px;line-height:1.6;color:#3b3b47">' . nl2br($e($o['intro'])) . '</td></tr>' : '')
            . ($imgs !== '' ? '<tr><td style="padding:20px 29px 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>' . $imgs . '</tr></table></td></tr>' : '')
            . ($rows !== '' ? '<tr><td style="padding:20px 32px 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #ececf1;border-bottom:1px solid #ececf1;padding:6px 0">' . $rows . '</table></td></tr>' : '')
            . (!empty($o['cta_url']) ? '<tr><td style="padding:26px 32px 4px"><a href="' . $e($o['cta_url']) . '" style="display:inline-block;background:' . $accent . ';color:#ffffff;text-decoration:none;font-weight:700;font-size:15px;padding:14px 26px;border-radius:12px">' . $e($o['cta_label'] ?? 'Öffnen') . '</a></td></tr>'
                . '<tr><td style="padding:10px 32px 0;font-size:12px;color:#9a9aa5;word-break:break-all">' . $e($o['cta_url']) . '</td></tr>' : '')
            . (!empty($o['note']) ? '<tr><td style="padding:18px 32px 0;font-size:13px;line-height:1.55;color:#5b5b66">' . nl2br($e($o['note'])) . '</td></tr>' : '')
            . '<tr><td style="padding:28px 32px 28px;font-size:12px;color:#a0a0aa">' . $e($o['footer'] ?? ('Gesendet über ' . Brand::name())) . '</td></tr>'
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
