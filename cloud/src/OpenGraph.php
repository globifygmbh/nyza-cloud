<?php
declare(strict_types=1);

namespace Nyza;

/**
 * Server-rendered Open Graph tags for public link pages so chat apps
 * (WhatsApp, Signal, …) show a meaningful preview — the shared item's name
 * instead of a generic title, plus a banner image (OgImage). The site name
 * shown alongside it comes from Brand (configurable in Einstellungen).
 */
final class OpenGraph
{
    public static function tags(string $path, string $basePath): string
    {
        try {
            return self::build($path, $basePath);
        } catch (\Throwable $e) {
            return '';
        }
    }

    private static function build(string $path, string $basePath): string
    {
        $path = trim($path, '/');
        if (!preg_match('#^(s|u|f|sign|portal)/([A-Za-z0-9_-]+)#', $path, $m)) return '';
        $kind = $m[1]; $token = $m[2];

        $brand = Brand::name();
        $spec = OgImage::spec($kind, $token); // also what the preview banner shows
        if ($spec === null) return '';
        $title = $spec['title']; $desc = $spec['desc'];
        $image = OgImage::available() ? self::base($basePath) . '/api/og/' . $kind . '/' . $token . '.jpg?v=' . $spec['v'] : null;

        if ($title === null || $title === '') return '';
        $e = static fn($s) => htmlspecialchars((string)$s, ENT_QUOTES);
        $out = '<title>' . $e($title) . ' · ' . $e($brand) . '</title>'
             . '<meta name="description" content="' . $e($desc) . '">'
             . '<meta property="og:site_name" content="' . $e($brand) . '">'
             . '<meta property="og:type" content="website">'
             . '<meta property="og:title" content="' . $e($title) . '">'
             . '<meta property="og:description" content="' . $e($desc) . '">'
             . '<meta name="twitter:title" content="' . $e($title) . '">'
             . '<meta name="twitter:description" content="' . $e($desc) . '">';
        if ($image) {
            $out .= '<meta property="og:image" content="' . $e($image) . '">'
                  . '<meta property="og:image:type" content="image/jpeg">'
                  . '<meta property="og:image:width" content="' . OgImage::W . '">'
                  . '<meta property="og:image:height" content="' . OgImage::H . '">'
                  . '<meta name="twitter:card" content="summary_large_image">'
                  . '<meta name="twitter:image" content="' . $e($image) . '">';
        } else {
            $out .= '<meta name="twitter:card" content="summary">';
        }
        return $out;
    }

    private static function base(string $basePath): string
    {
        $https = (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off') || (($_SERVER['SERVER_PORT'] ?? '') == 443)
            || (($_SERVER['HTTP_X_FORWARDED_PROTO'] ?? '') === 'https');
        $host = $_SERVER['HTTP_HOST'] ?? ($_SERVER['SERVER_NAME'] ?? 'localhost');
        return ($https ? 'https' : 'http') . '://' . $host . ($basePath && $basePath !== '/' ? $basePath : '');
    }
}
