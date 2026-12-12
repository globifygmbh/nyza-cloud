<?php
declare(strict_types=1);

namespace Nyza;

/**
 * Installation-wide brand name and description — what a link preview in
 * WhatsApp/Signal shows, the browser tab title, and the PWA manifest.
 *
 * Stored once per installation in app_settings under ns 'branding', owned by
 * the install owner (Hauptadmin, falling back to the oldest account). It has to
 * be readable with no session at all, because OpenGraph renders for anonymous
 * visitors following a share link.
 */
final class Brand
{
    public const DEFAULT_NAME = 'Nyza Cloud';
    public const DEFAULT_DESC = 'Premium Cloud-Storage mit Upload-Links.';

    /** The owner whose app_settings row holds the installation's branding. */
    public static function ownerId(): ?int
    {
        try {
            $row = Database::pdo()->query(
                'SELECT id FROM users WHERE active = 1 ORDER BY is_primary DESC, id ASC LIMIT 1'
            )->fetch();
            return $row ? (int)$row['id'] : null;
        } catch (\Throwable $e) {
            return null;
        }
    }

    /** Raw stored values (may be empty) — cached per request. */
    public static function data(): array
    {
        static $cache = null;
        if ($cache !== null) return $cache;
        $cache = [];
        try {
            $uid = self::ownerId();
            if ($uid !== null) {
                $s = Database::pdo()->prepare('SELECT data FROM app_settings WHERE user_id = ? AND ns = ?');
                $s->execute([$uid, 'branding']);
                $row = $s->fetch();
                if ($row && $row['data'] !== null) {
                    $d = json_decode((string)$row['data'], true);
                    if (is_array($d)) $cache = $d;
                }
            }
        } catch (\Throwable $e) {
            // Table missing / DB down during setup — fall back to the defaults.
            $cache = [];
        }
        return $cache;
    }

    public static function name(): string
    {
        $v = trim((string)(self::data()['site_name'] ?? ''));
        return $v !== '' ? $v : self::DEFAULT_NAME;
    }

    public static function description(): string
    {
        $v = trim((string)(self::data()['description'] ?? ''));
        return $v !== '' ? $v : self::DEFAULT_DESC;
    }

    /** Relative storage path of the uploaded home-screen icon, if any. */
    public static function iconPath(): ?string
    {
        $v = trim((string)(self::data()['icon_path'] ?? ''));
        if ($v === '') return null;
        return is_file(Storage::abs($v)) ? $v : null;
    }

    /** Absolute-ish icon info for the manifest / <link> tags, or null. */
    public static function icon(): ?array
    {
        $rel = self::iconPath();
        if ($rel === null) return null;
        $abs = Storage::abs($rel);
        $ext = strtolower(pathinfo($abs, PATHINFO_EXTENSION));
        $mime = ['png' => 'image/png', 'jpg' => 'image/jpeg', 'jpeg' => 'image/jpeg',
                 'webp' => 'image/webp', 'svg' => 'image/svg+xml'][$ext] ?? 'image/png';
        // Declare the real pixel size: Android ignores an icon whose declared
        // sizes don't match, which would silently fall back to the built-in one.
        $sizes = 'any';
        if ($mime !== 'image/svg+xml') {
            $info = @getimagesize($abs);
            if ($info && $info[0] > 0) $sizes = $info[0] . 'x' . $info[1];
        }
        return ['rel' => $rel, 'mime' => $mime, 'sizes' => $sizes, 'v' => (string)@filemtime($abs)];
    }

    /**
     * What clients see for shares from this Kontogruppe: its own name/logo when set,
     * else the installation's. logo = public URL (needs the saved app address), or null.
     * custom = true only when the group set something itself.
     */
    public static function forWorkspace(int $wsId): array
    {
        static $cache = [];
        if (isset($cache[$wsId])) return $cache[$wsId];
        $row = null;
        try { $s = Database::pdo()->prepare('SELECT brand_name, brand_logo, brand_logo_dark, brand_icon FROM workspaces WHERE id = ?'); $s->execute([$wsId]); $row = $s->fetch() ?: null; }
        catch (\Throwable $e) {} // columns missing until migration 074 ran
        $name = trim((string)($row['brand_name'] ?? ''));
        $base = rtrim((string)(Mailer::kv('app_url') ?? ''), '/');
        $url = function (?string $rel, string $variant) use ($wsId, $base): ?string {
            $rel = trim((string)$rel);
            if ($rel === '' || !is_file(Storage::abs($rel))) return null;
            return ($base !== '' ? $base : '') . '/api/branding/ws/' . $wsId . '/logo?variant=' . $variant . '&v=' . (string)@filemtime(Storage::abs($rel));
        };
        $light = $url($row['brand_logo'] ?? null, 'light');
        $dark = $url($row['brand_logo_dark'] ?? null, 'dark');
        $icon = $url($row['brand_icon'] ?? null, 'icon');
        return $cache[$wsId] = [
            'name' => $name !== '' ? $name : self::name(),
            'logo' => $light, 'logo_dark' => $dark,       // relative when no app address is saved (fine in the app, not in mails)
            'icon' => $icon,
            'custom' => $name !== '' || $light || $dark || $icon,
        ];
    }

    /** Column of a brand image variant: 'light' (logo for light backgrounds), 'dark', 'icon'. */
    public static function brandColumn(string $variant): string
    {
        return ['dark' => 'brand_logo_dark', 'icon' => 'brand_icon'][$variant] ?? 'brand_logo';
    }

    /** Stored path of a Kontogruppe image variant ('light'|'dark'|'icon'), or null. */
    public static function workspaceLogoPath(int $wsId, string $variant): ?string
    {
        try {
            $s = Database::pdo()->prepare('SELECT ' . self::brandColumn($variant) . ' FROM workspaces WHERE id = ?');
            $s->execute([$wsId]);
            $rel = trim((string)$s->fetchColumn());
            return $rel !== '' && is_file(Storage::abs($rel)) ? $rel : null;
        } catch (\Throwable $e) { return null; }
    }

    public static function forUser(int $uid): array
    {
        return self::forWorkspace(WorkspaceContext::of($uid));
    }

    /** For Mailer::html(['brand' => …]): the group's own brand, or null to keep the installation's. */
    public static function mailBrand(int $uid): ?array
    {
        $b = self::forUser($uid);
        return $b['custom'] ? $b : null;
    }

    /** Short name for the PWA/home-screen icon; falls back to the first word. */
    public static function shortName(): string
    {
        $v = trim((string)(self::data()['short_name'] ?? ''));
        if ($v !== '') return $v;
        $parts = preg_split('/\s+/', self::name()) ?: [];
        return $parts[0] ?? self::name();
    }
}
