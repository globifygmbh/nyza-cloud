<?php
declare(strict_types=1);

namespace Nyza;

/**
 * One-time password links: "Passwort vergessen" (1 h) and invitations (7 days).
 * Links always point at the stored app address (app_kv 'app_url', saved by the
 * Hauptadmin's browser), never at a host taken from the request — otherwise a
 * forged Host header could turn the reset mail into a phishing link.
 */
final class PasswordLinks
{
    public static function appUrl(): ?string
    {
        return Mailer::kv('app_url');
    }

    /** Creates a token and mails the link. False when mail or the app address isn't set up. */
    public static function send(int $userId, string $purpose, ?string $inviterName = null): bool
    {
        $base = self::appUrl();
        if (!$base) return false;
        $pdo = Database::pdo();
        $u = $pdo->prepare('SELECT id, email, name FROM users WHERE id = ? AND active = 1');
        $u->execute([$userId]);
        $user = $u->fetch();
        if (!$user) return false;

        $token = bin2hex(random_bytes(32));
        $hours = $purpose === 'invite' ? 24 * 7 : 1;
        // Only the newest link of a kind works.
        $pdo->prepare('UPDATE password_tokens SET used_at = NOW() WHERE user_id = ? AND purpose = ? AND used_at IS NULL')->execute([$userId, $purpose]);
        $pdo->prepare('INSERT INTO password_tokens (user_id, token_hash, purpose, expires_at) VALUES (?, ?, ?, DATE_ADD(NOW(), INTERVAL ? HOUR))')
            ->execute([$userId, hash('sha256', $token), $purpose, $hours]);

        $link = rtrim($base, '/') . '/reset/' . $token;
        $brand = Brand::name();
        if ($purpose === 'invite') {
            $subject = ($inviterName ? $inviterName . ' lädt dich' : 'Du wurdest') . " zu {$brand} ein";
            $html = Mailer::html([
                'brand' => Brand::mailBrand($userId),
                'title' => $inviterName ? $inviterName . ' hat dich zu ' . $brand . ' eingeladen' : 'Willkommen bei ' . $brand,
                'intro' => 'Dein Konto ist angelegt. Leg jetzt ein Passwort fest, dann kannst du direkt loslegen.',
                'footer' => $brand . ' · Einladung für ' . $user['email'],
                'rows' => [['Login', $user['email']], ['Link gültig', '7 Tage']],
                'cta_label' => 'Passwort festlegen', 'cta_url' => $link,
            ]);
            $text = "$subject\n\nPasswort festlegen: $link\n(Login: {$user['email']}, Link 7 Tage gültig)";
        } else {
            $subject = "Passwort zurücksetzen – {$brand}";
            $html = Mailer::html([
                'brand' => Brand::mailBrand($userId),
                'title' => 'Neues Passwort festlegen',
                'intro' => "Jemand (hoffentlich du) möchte das Passwort für {$user['email']} zurücksetzen. Der Link gilt 1 Stunde und nur einmal.",
                'cta_label' => 'Neues Passwort festlegen', 'cta_url' => $link,
                'note' => 'Warst du das nicht? Dann ignorier diese Mail einfach, dein Passwort bleibt, wie es ist.',
                'footer' => $brand . ' · Sicherheit',
            ]);
            $text = "Neues Passwort festlegen (1 Stunde gültig): $link\n\nWarst du das nicht? Dann ignorier diese Mail.";
        }
        return Mailer::send((string)$user['email'], $subject, $text, null, null, $html);
    }

    /** The open token row for a plaintext token, or null if unknown/used/expired. */
    public static function find(string $token): ?array
    {
        if (!preg_match('/^[a-f0-9]{64}$/', $token)) return null;
        $s = Database::pdo()->prepare('SELECT t.*, u.email, u.name FROM password_tokens t JOIN users u ON u.id = t.user_id '
            . 'WHERE t.token_hash = ? AND t.used_at IS NULL AND t.expires_at > NOW() AND u.active = 1');
        $s->execute([hash('sha256', $token)]);
        return $s->fetch() ?: null;
    }
}
