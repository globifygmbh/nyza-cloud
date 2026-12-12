<?php
declare(strict_types=1);

namespace Nyza\Routes;

use Nyza\Brand;
use Nyza\Database;
use Nyza\Json;
use Nyza\Middleware\AuthMiddleware;
use Nyza\Storage;
use Nyza\WorkspaceContext;
use Psr\Http\Message\ResponseInterface as Response;
use Psr\Http\Message\ServerRequestInterface as Request;
use Slim\App;
use Slim\Psr7\Stream;

/**
 * Own name + logo per Kontogruppe (light and dark version) for what clients see:
 * share mails, the share page, and the app header of that group.
 * The Hauptadmin can edit every group, a group's admin only their own.
 */
final class BrandRoutes
{
    private const TYPES = ['image/png' => 'png', 'image/jpeg' => 'jpg', 'image/webp' => 'webp'];

    public static function mount(App $app): void
    {
        $app->get('/api/branding/ws/{id:[0-9]+}/logo', [self::class, 'logo']); // public: mails + share page
        $app->get('/api/branding/company/{id:[0-9]+}/logo', [self::class, 'companyLogo']); // public: invoice mails
        $app->get('/api/branding/mine', [self::class, 'mine'])->add(new AuthMiddleware());
        $app->get('/api/branding/workspaces', [self::class, 'list'])->add(new AuthMiddleware());
        $app->patch('/api/branding/ws/{id:[0-9]+}', [self::class, 'rename'])->add(new AuthMiddleware());
        $app->post('/api/branding/ws/{id:[0-9]+}/logo', [self::class, 'upload'])->add(new AuthMiddleware());
        $app->delete('/api/branding/ws/{id:[0-9]+}/logo', [self::class, 'remove'])->add(new AuthMiddleware());
    }

    private static function canEdit(int $uid, int $wsId): bool
    {
        if (WorkspaceContext::isPrimary($uid)) return true;
        $s = Database::pdo()->prepare('SELECT role FROM users WHERE id = ? AND active = 1');
        $s->execute([$uid]);
        return $s->fetchColumn() === 'admin' && WorkspaceContext::of($uid) === $wsId;
    }

    private static function variant(Request $req): string
    {
        $v = (string)($req->getQueryParams()['variant'] ?? '');
        return in_array($v, ['dark', 'icon'], true) ? $v : 'light';
    }

    private static function out(int $wsId): array
    {
        $b = Brand::forWorkspace($wsId);
        $s = Database::pdo()->prepare('SELECT name, brand_name FROM workspaces WHERE id = ?');
        $s->execute([$wsId]);
        $r = $s->fetch() ?: ['name' => '', 'brand_name' => null];
        return ['id' => $wsId, 'group' => (string)$r['name'], 'brand_name' => (string)($r['brand_name'] ?? ''), 'name' => $b['name'], 'logo' => $b['logo'], 'logo_dark' => $b['logo_dark'], 'icon' => $b['icon']];
    }

    public static function logo(Request $req, Response $res, array $args): Response
    {
        $wsId = (int)$args['id'];
        $v = self::variant($req);
        $rel = Brand::workspaceLogoPath($wsId, $v) ?? ($v === 'icon' ? null : Brand::workspaceLogoPath($wsId, $v === 'dark' ? 'light' : 'dark'));
        if ($rel === null) return Json::err($res, 'Kein Logo', 404);
        $abs = Storage::abs($rel);
        $mime = array_search(strtolower(pathinfo($abs, PATHINFO_EXTENSION)), self::TYPES, true) ?: 'image/png';
        return $res->withHeader('Content-Type', $mime)
            ->withHeader('Cache-Control', 'public, max-age=86400')
            ->withHeader('X-Content-Type-Options', 'nosniff')
            ->withBody(new Stream(fopen($abs, 'rb')));
    }

    /** A company's invoice logo (Rechnungs-Logo), public so invoice mails can show it. */
    public static function companyLogo(Request $req, Response $res, array $args): Response
    {
        $abs = CompanyRoutes::logoFile((int)$args['id']);
        if ($abs === null) return Json::err($res, 'Kein Logo', 404);
        $mime = array_search(strtolower(pathinfo($abs, PATHINFO_EXTENSION)), self::TYPES, true) ?: 'image/png';
        return $res->withHeader('Content-Type', $mime)->withHeader('Cache-Control', 'public, max-age=86400')
            ->withHeader('X-Content-Type-Options', 'nosniff')->withBody(new Stream(fopen($abs, 'rb')));
    }

    /** The current user's group brand (app header). */
    public static function mine(Request $req, Response $res): Response
    {
        $b = Brand::forUser((int)$req->getAttribute('uid'));
        return Json::ok($res, ['brand' => $b['custom'] ? ['name' => $b['name'], 'logo' => $b['logo'], 'logo_dark' => $b['logo_dark'], 'icon' => $b['icon']] : null]);
    }

    /** Groups this user may brand: all for the Hauptadmin, otherwise their own (admins only). */
    public static function list(Request $req, Response $res): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $ids = WorkspaceContext::isPrimary($uid)
            ? array_map('intval', Database::pdo()->query('SELECT id FROM workspaces ORDER BY id')->fetchAll(\PDO::FETCH_COLUMN))
            : (self::canEdit($uid, WorkspaceContext::of($uid)) ? [WorkspaceContext::of($uid)] : []);
        return Json::ok($res, ['workspaces' => array_map([self::class, 'out'], $ids), 'mine' => WorkspaceContext::of($uid)]);
    }

    public static function rename(Request $req, Response $res, array $args): Response
    {
        $wsId = (int)$args['id'];
        if (!self::canEdit((int)$req->getAttribute('uid'), $wsId)) return Json::err($res, 'Keine Berechtigung', 403, 'forbidden');
        $name = mb_substr(trim((string)(((array)$req->getParsedBody())['brand_name'] ?? '')), 0, 120);
        Database::pdo()->prepare('UPDATE workspaces SET brand_name = ? WHERE id = ?')->execute([$name !== '' ? $name : null, $wsId]);
        return Json::ok($res, ['workspace' => self::out($wsId)]);
    }

    public static function upload(Request $req, Response $res, array $args): Response
    {
        $wsId = (int)$args['id'];
        if (!self::canEdit((int)$req->getAttribute('uid'), $wsId)) return Json::err($res, 'Keine Berechtigung', 403, 'forbidden');
        $file = $req->getUploadedFiles()['file'] ?? null;
        if (!$file || $file->getError() !== UPLOAD_ERR_OK) return Json::err($res, 'Kein Bild hochgeladen', 422);
        $ext = self::TYPES[strtolower((string)$file->getClientMediaType())] ?? null;
        // No SVG: most mail apps don't show it, and it could carry scripts on the share page.
        if ($ext === null) return Json::err($res, 'Nur PNG, JPG oder WebP', 415);
        if ((int)$file->getSize() > 2 * 1024 * 1024) return Json::err($res, 'Logo zu groß (max 2 MB)', 413);
        $v = self::variant($req);
        $dir = Storage::root() . '/branding';
        if (!is_dir($dir)) @mkdir($dir, 0775, true);
        foreach (glob($dir . '/ws-' . $wsId . '-' . $v . '.*') ?: [] as $old) @unlink($old);
        $rel = 'branding/ws-' . $wsId . '-' . $v . '.' . $ext;
        $file->moveTo(Storage::abs($rel));
        if (!@getimagesize(Storage::abs($rel))) { Storage::deleteRel($rel); return Json::err($res, 'Kein gültiges Bild', 422); }
        Database::pdo()->prepare('UPDATE workspaces SET ' . Brand::brandColumn($v) . ' = ? WHERE id = ?')->execute([$rel, $wsId]);
        return Json::ok($res, ['workspace' => self::out($wsId)], 201);
    }

    public static function remove(Request $req, Response $res, array $args): Response
    {
        $wsId = (int)$args['id'];
        if (!self::canEdit((int)$req->getAttribute('uid'), $wsId)) return Json::err($res, 'Keine Berechtigung', 403, 'forbidden');
        $v = self::variant($req);
        $rel = Brand::workspaceLogoPath($wsId, $v);
        if ($rel !== null) Storage::deleteRel($rel);
        Database::pdo()->prepare('UPDATE workspaces SET ' . Brand::brandColumn($v) . ' = NULL WHERE id = ?')->execute([$wsId]);
        return Json::ok($res, ['workspace' => self::out($wsId)]);
    }
}
