<?php
declare(strict_types=1);

/**
 * Nyza Cloud — Entry Point
 *
 * Apache/.htaccess routed alle Requests hierher. Dieser File:
 *  - lädt config.php
 *  - mountet die Slim-API unter /api/...
 *  - serviert die gebaute Frontend-SPA (assets/index.html) für alles andere
 */

require __DIR__ . '/vendor/autoload.php';

// Nothing here belongs in a search engine: share links, portals and their files stay private even when a link leaks.
// A plain header() so it also reaches the downloads and ZIPs that stream past the Slim response.
header('X-Robots-Tag: noindex, nofollow');

use Nyza\Config;
use Nyza\Json;
use Nyza\Middleware\CorsMiddleware;
use Nyza\Routes\ActivityRoutes;
use Nyza\Routes\AdminRoutes;
use Nyza\Routes\AgbRoutes;
use Nyza\Routes\MigrateRoutes;
use Nyza\Routes\BrandRoutes;
use Nyza\Routes\NotificationRoutes;
use Nyza\Routes\PasskeyRoutes;
use Nyza\Routes\AuthRoutes;
use Nyza\Routes\CalendarRoutes;
use Nyza\Routes\CompanyRoutes;
use Nyza\Routes\WorkspaceRoutes;
use Nyza\Routes\ContactImportRoutes;
use Nyza\Routes\ContactRoutes;
use Nyza\Routes\ContentRoutes;
use Nyza\Routes\ContentPlanRoutes;
use Nyza\Routes\ListRoutes;
use Nyza\Routes\DocumentRoutes;
use Nyza\Routes\ExpenseRoutes;
use Nyza\Routes\FileRoutes;
use Nyza\Routes\FolderRoutes;
use Nyza\Routes\FormRoutes;
use Nyza\Routes\ImportRoutes;
use Nyza\Routes\InternalShareRoutes;
use Nyza\Routes\LedgerRoutes;
use Nyza\Routes\LegacyImportRoutes;
use Nyza\Routes\MailRoutes;
use Nyza\Routes\OcrRoutes;
use Nyza\Routes\ProductRoutes;
use Nyza\Routes\PdfRoutes;
use Nyza\Routes\PortalRoutes;
use Nyza\Routes\PushRoutes;
use Nyza\Routes\ReminderRoutes;
use Nyza\Routes\ReportRoutes;
use Nyza\Routes\RoadmapRoutes;
use Nyza\Routes\SearchRoutes;
use Nyza\Routes\SettingsRoutes;
use Nyza\Routes\SignatureRoutes;
use Nyza\Routes\ShareRoutes;
use Nyza\Routes\SnippetRoutes;
use Nyza\Routes\SubscriptionRoutes;
use Nyza\Routes\TagRoutes;
use Nyza\Routes\TaskRoutes;
use Nyza\Routes\TimeRoutes;
use Nyza\Routes\UploadLinkRoutes;
use Nyza\Routes\VaultRoutes;
use Nyza\Routes\WebDavRoutes;
use Nyza\SetupWizard;
use Slim\Factory\AppFactory;

// `?setup=1` lets you re-run the wizard for diagnostics even after config.php
// exists. The wizard handles its own routing (?step=...) and exits when done.
if (isset($_GET['setup'])) {
    (new SetupWizard(__DIR__))->handle();
    exit;
}

Config::load(__DIR__ . '/config.php');

// `?update=1` → in-app updater (pulls latest from GitHub). Hauptadmin-only,
// gated inside Updater. Runs after Config::load so the DB is available.
if (isset($_GET['update'])) {
    (new \Nyza\Updater(__DIR__))->handle();
    exit;
}

// Ist dieser Subfolder unter /www/nyza/ deployed? Slim braucht den base path.
// Wir leiten ihn aus SCRIPT_NAME ab — das ist '/nyza/index.php' wenn der
// Ordner 'nyza' heißt, oder '/index.php' wenn direkt im Webroot.
$scriptName = $_SERVER['SCRIPT_NAME'] ?? '/index.php';
$basePath   = rtrim(str_replace('\\', '/', dirname($scriptName)), '/');

$app = AppFactory::create();
if ($basePath !== '' && $basePath !== '/') {
    $app->setBasePath($basePath);
}
$app->addBodyParsingMiddleware();

$assetsRoot = realpath(__DIR__ . '/assets');

/**
 * Serve the SPA shell. Two transformations:
 *  1. Asset URL rewrite: Vite emits relative URLs like `./app-X.js` because
 *     it doesn't know the deploy path at build time. We rewrite them to
 *     `<basePath>/assets/app-X.js` so they resolve correctly from any
 *     client-side route (e.g. /cloud/s/<token> would otherwise turn
 *     `./app.js` into `/cloud/s/app.js` → 404). Apache then serves the
 *     hashed files directly without going through PHP.
 *  2. window.NYZA_BASE — exposed to JS so the API client and router can
 *     prepend the deploy prefix to fetch paths and route matchers.
 */
$serveSpa = function ($res, $extraHead = '') use ($assetsRoot, $basePath) {
    $html = (string) file_get_contents($assetsRoot . '/index.html');
    $assetPrefix = ($basePath === '' || $basePath === '/') ? '/assets/' : $basePath . '/assets/';
    $html = preg_replace(
        '#(["\'])\./(app-|style-|chunk-|[\w-]+-[0-9a-f]{8})#',
        '$1' . $assetPrefix . '$2',
        $html
    );
    // PWA links are relative in the template; anchor them to the deploy root so
    // they resolve on deep client-side routes too (/cloud/s/<token> etc.).
    $root = ($basePath === '' || $basePath === '/') ? '/' : $basePath . '/';
    $html = str_replace('href="manifest.webmanifest"', 'href="' . $root . 'manifest.webmanifest"', $html);
    // iOS reads <link rel="apple-touch-icon"> for the home-screen icon and does
    // NOT support SVG there — the built-in mark therefore never showed on an
    // iPhone. Point it at the uploaded icon when there is one.
    $customIcon = \Nyza\Brand::icon();
    $iconHref = $customIcon !== null
        ? $root . 'api/branding/icon?v=' . rawurlencode($customIcon['v'])
        : $root . 'icon.svg';
    $html = str_replace('href="icon.svg"', 'href="' . htmlspecialchars($iconHref, ENT_QUOTES) . '"', $html);
    $html = preg_replace(
        '#<meta\s+name=["\']apple-mobile-web-app-title["\'][^>]*>#i',
        '<meta name="apple-mobile-web-app-title" content="' . htmlspecialchars(\Nyza\Brand::shortName(), ENT_QUOTES) . '">',
        $html,
        1
    );

    // When per-link preview tags are supplied, drop the static <title> and
    // description so the dynamic ones (in $extraHead) are authoritative.
    if ($extraHead !== '') {
        $html = preg_replace('#<title>.*?</title>#is', '', $html, 1);
        $html = preg_replace('#<meta\s+name=["\']description["\'][^>]*>#i', '', $html, 1);
    } else {
        // No per-link preview: still swap the build-time "Nyza Cloud" for the
        // configured brand, so the tab title and any generic link preview match
        // what the owner set in Einstellungen.
        $brand = \Nyza\Brand::name();
        $desc = \Nyza\Brand::description();
        $enc = static fn($v) => htmlspecialchars((string)$v, ENT_QUOTES);
        $html = preg_replace('#<title>.*?</title>#is', '<title>' . $enc($brand) . '</title>', $html, 1);
        $html = preg_replace(
            '#<meta\s+name=["\']description["\'][^>]*>#i',
            '<meta name="description" content="' . $enc($brand . ' — ' . $desc) . '">',
            $html,
            1
        );
    }
    $hint = '<script>window.NYZA_BASE=' . json_encode($basePath ?: '') . ';</script>' . $extraHead;
    $html = preg_replace('/<head([^>]*)>/i', '<head$1>' . $hint, $html, 1);
    $res->getBody()->write($html);
    // The shell references hashed asset filenames (app-<hash>.js etc.) that
    // change on every build, so it must NEVER be cached — otherwise a phone
    // keeps loading an old JS bundle forever no matter how often the server
    // is redeployed (iOS Safari in particular caches HTML surprisingly
    // aggressively with no explicit header at all).
    return $res
        ->withHeader('Content-Type', 'text/html; charset=utf-8')
        ->withHeader('Cache-Control', 'no-cache, no-store, must-revalidate')
        ->withHeader('Pragma', 'no-cache');
};

$app->get('/', function ($req, $res) use ($assetsRoot, $serveSpa) {
    if ($assetsRoot && file_exists($assetsRoot . '/index.html')) {
        return $serveSpa($res);
    }
    return Json::ok($res, ['name' => 'Nyza Cloud API', 'version' => '1.0', 'note' => 'Frontend assets/ noch nicht gebaut.']);
});

$app->get('/healthz', fn($req, $res) => Json::ok($res, ['ok' => true]));

// ───── PWA: manifest, icon, service worker (base-path aware) ────────────────
$pwaBase = ($basePath === '' || $basePath === '/') ? '' : $basePath;

$app->get('/manifest.webmanifest', function ($req, $res) use ($pwaBase) {
    $manifest = [
        'name' => \Nyza\Brand::name(),
        'short_name' => \Nyza\Brand::shortName(),
        'start_url' => ($pwaBase ?: '') . '/',
        'scope' => ($pwaBase ?: '') . '/',
        'display' => 'standalone',
        'background_color' => '#0B0B0F',
        'theme_color' => '#0B0B0F',
        'description' => \Nyza\Brand::description(),
        'icons' => (function () use ($pwaBase) {
            $custom = \Nyza\Brand::icon();
            if ($custom !== null) {
                return [[
                    'src' => ($pwaBase ?: '') . '/api/branding/icon?v=' . rawurlencode($custom['v']),
                    'sizes' => $custom['sizes'],
                    'type' => $custom['mime'],
                    'purpose' => 'any maskable',
                ]];
            }
            return [['src' => ($pwaBase ?: '') . '/icon.svg', 'sizes' => 'any', 'type' => 'image/svg+xml', 'purpose' => 'any maskable']];
        })(),
    ];
    $res->getBody()->write(json_encode($manifest, JSON_UNESCAPED_SLASHES));
    return $res->withHeader('Content-Type', 'application/manifest+json; charset=utf-8');
});

$app->get('/icon.svg', function ($req, $res) {
    $svg = "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 512 512'>"
         . "<defs><linearGradient id='g' x1='0' x2='1' y1='0' y2='1'>"
         . "<stop offset='0' stop-color='#7C5CFF'/><stop offset='1' stop-color='#3B82F6'/></linearGradient></defs>"
         . "<rect width='512' height='512' rx='112' fill='url(#g)'/>"
         . "<path d='M150 368V144l212 224V144' stroke='white' stroke-width='44' stroke-linecap='round' stroke-linejoin='round' fill='none'/></svg>";
    $res->getBody()->write($svg);
    return $res->withHeader('Content-Type', 'image/svg+xml')->withHeader('Cache-Control', 'public, max-age=86400');
});

$app->get('/sw.js', function ($req, $res) use ($pwaBase) {
    // Network-first service worker. Never serves a stale app shell while online;
    // falls back to cache only when offline. API + media are always network-only.
    $scope = ($pwaBase ?: '') . '/';
    $js = <<<JS
const CACHE = 'nyza-v5';
const SCOPE = '{$scope}';
self.addEventListener('install', (e) => self.skipWaiting());
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.indexOf('/api/') !== -1) return; // never cache API/media
  e.respondWith((async () => {
    try {
      const fresh = await fetch(req);
      if (fresh && fresh.status === 200) {
        const c = await caches.open(CACHE);
        c.put(req, fresh.clone());
      }
      return fresh;
    } catch (err) {
      const cached = await caches.match(req);
      if (cached) return cached;
      // offline navigation → fall back to app shell
      if (req.mode === 'navigate') {
        const shell = await caches.match(SCOPE);
        if (shell) return shell;
      }
      throw err;
    }
  })());
});
self.addEventListener('push', (e) => {
  const d = e.data ? e.data.json() : {};
  e.waitUntil(self.registration.showNotification(d.title || 'Nyza Cloud', {
    body: d.body || '',
    icon: SCOPE+'icon.svg',
    badge: SCOPE+'icon.svg',
    data: { url: d.url || SCOPE }
  }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(clients.matchAll({type:'window'}).then(cs => {
    for (const c of cs) { if ('focus' in c) return c.focus(); }
    return clients.openWindow(e.notification.data?.url || SCOPE);
  }));
});
JS;
    $res->getBody()->write($js);
    return $res
        ->withHeader('Content-Type', 'text/javascript; charset=utf-8')
        ->withHeader('Service-Worker-Allowed', $scope)
        ->withHeader('Cache-Control', 'no-cache');
});

AuthRoutes::mount($app);
AdminRoutes::mount($app);
FolderRoutes::mount($app);
FileRoutes::mount($app);
InternalShareRoutes::mount($app);
ShareRoutes::mount($app);
UploadLinkRoutes::mount($app);
ActivityRoutes::mount($app);
TaskRoutes::mount($app);
ContactRoutes::mount($app);
ContentRoutes::mount($app);
ContentPlanRoutes::mount($app);
ListRoutes::mount($app);
ContactImportRoutes::mount($app);
CalendarRoutes::mount($app);
CompanyRoutes::mount($app);
WorkspaceRoutes::mount($app);
ProductRoutes::mount($app);
DocumentRoutes::mount($app);
ExpenseRoutes::mount($app);
SubscriptionRoutes::mount($app);
TimeRoutes::mount($app);
RoadmapRoutes::mount($app);
ReportRoutes::mount($app);
ReminderRoutes::mount($app);
ImportRoutes::mount($app);
LegacyImportRoutes::mount($app);
LedgerRoutes::mount($app);
SettingsRoutes::mount($app);
SearchRoutes::mount($app);
TagRoutes::mount($app);
OcrRoutes::mount($app);
SignatureRoutes::mount($app);
MailRoutes::mount($app);
FormRoutes::mount($app);
VaultRoutes::mount($app);
PortalRoutes::mount($app);
PdfRoutes::mount($app);
SnippetRoutes::mount($app);
PushRoutes::mount($app);
WebDavRoutes::mount($app);
AgbRoutes::mount($app);
MigrateRoutes::mount($app);
BrandRoutes::mount($app);
NotificationRoutes::mount($app);
PasskeyRoutes::mount($app);

/** Asset / SPA fallback for all non-API GETs. */
$app->get('/{path:.+}', function ($req, $res, $args) use ($assetsRoot, $serveSpa, $basePath) {
    $path = $args['path'];
    if (str_starts_with($path, 'api/')) {
        return Json::err($res, 'Not found', 404);
    }
    if ($assetsRoot) {
        $candidate = realpath($assetsRoot . '/' . $path);
        if ($candidate && str_starts_with($candidate, $assetsRoot) && is_file($candidate)) {
            $mime = match (strtolower(pathinfo($candidate, PATHINFO_EXTENSION))) {
                'html'        => 'text/html; charset=utf-8',
                'css'         => 'text/css; charset=utf-8',
                'js', 'mjs'   => 'text/javascript; charset=utf-8',
                'json'        => 'application/json; charset=utf-8',
                'svg'         => 'image/svg+xml',
                'png'         => 'image/png',
                'jpg', 'jpeg' => 'image/jpeg',
                'webp'        => 'image/webp',
                'avif'        => 'image/avif',
                'ico'         => 'image/x-icon',
                'woff'        => 'font/woff',
                'woff2'       => 'font/woff2',
                'map'         => 'application/json',
                default       => 'application/octet-stream',
            };
            $res->getBody()->write((string) file_get_contents($candidate));
            // Long-cache hashed assets — Vite emits content-hashed filenames in /assets/
            if (preg_match('/[.-][0-9a-f]{8,}\.[a-z0-9]+$/i', $path)) {
                $res = $res->withHeader('Cache-Control', 'public, max-age=31536000, immutable');
            }
            return $res->withHeader('Content-Type', $mime);
        }
        // SPA fallback for client-side routes (/s/<token>, /u/<token>, etc).
        if (file_exists($assetsRoot . '/index.html')) {
            $og = '';
            try { $og = \Nyza\OpenGraph::tags($path, $basePath); } catch (\Throwable $e) { $og = ''; }
            return $serveSpa($res, $og);
        }
    }
    return Json::err($res, 'Not found', 404);
});

$app->add(new CorsMiddleware());

$debug = (bool) getenv('APP_DEBUG');
$err = $app->addErrorMiddleware($debug, true, true);
$err->setDefaultErrorHandler(function ($req, $exception, $displayDetails) {
    $res = new \Slim\Psr7\Response();
    $status = method_exists($exception, 'getCode') && $exception->getCode() >= 400 && $exception->getCode() < 600
        ? $exception->getCode() : 500;
    if ($exception instanceof \Slim\Exception\HttpNotFoundException) $status = 404;
    if ($exception instanceof \Slim\Exception\HttpMethodNotAllowedException) $status = 405;
    // DomainException = a message meant for the user (e.g. "Ordner ist gesperrt"), safe to show.
    if ($exception instanceof \DomainException) return Json::err($res, $exception->getMessage(), $status, $status === 423 ? 'encrypted' : 'error');
    return Json::err($res, $displayDetails ? $exception->getMessage() : 'Server error', $status);
});

$app->run();
