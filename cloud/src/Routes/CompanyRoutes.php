<?php
declare(strict_types=1);

namespace Nyza\Routes;

use Nyza\CompanyContext;
use Nyza\WorkspaceContext;
use Nyza\Database;
use Nyza\Json;
use Nyza\Middleware\AuthMiddleware;
use Nyza\Storage;
use Psr\Http\Message\ResponseInterface as Response;
use Psr\Http\Message\ServerRequestInterface as Request;
use Slim\App;
use Slim\Psr7\Stream;
use Slim\Routing\RouteCollectorProxy;

/**
 * Companies (Mandanten) — the tenants that own all accounting data. Each user is
 * a member of one or more companies; admins implicitly see all. The active
 * company is chosen by the client and sent per request (X-Company-Id header or
 * ?company_id). The per-company profile (legal name, bank, payment term, …)
 * lives in companies.profile and is edited here, replacing the old per-user
 * app_settings ns='company'.
 *
 * Read endpoints (list / profile) are open to members + admins. Mutating the
 * company set (create/rename/delete) and membership management are admin-only.
 */
final class CompanyRoutes
{
    private const MAX_PROFILE_BYTES = 256 * 1024;

    public static function mount(App $app): void
    {
        $app->group('/api/companies', function (RouteCollectorProxy $g) {
            $g->get('',                         [self::class, 'list']);
            $g->post('',                        [self::class, 'create']);
            $g->get('/{id}/profile',            [self::class, 'getProfile']);
            $g->put('/{id}/profile',            [self::class, 'putProfile']);
            $g->get('/{id}/logo',               [self::class, 'serveLogo']);
            $g->post('/{id}/logo',              [self::class, 'uploadLogo']);
            $g->delete('/{id}/logo',            [self::class, 'deleteLogo']);
            $g->patch('/{id}',                  [self::class, 'rename']);
            $g->delete('/{id}',                 [self::class, 'delete']);
            $g->get('/{id}/members',            [self::class, 'members']);
            $g->post('/{id}/members',           [self::class, 'addMember']);
            $g->delete('/{id}/members/{userId}',[self::class, 'removeMember']);
        })->add(new AuthMiddleware());

        // People the current user can @-mention in comments.
        $app->get('/api/mentionable', [self::class, 'mentionable'])->add(new AuthMiddleware());
    }

    public static function mentionable(Request $req, Response $res): Response
    {
        $uid = (int)$req->getAttribute('uid');
        return Json::ok($res, ['users' => \Nyza\Mentions::mentionable($uid)]);
    }

    // ───── List (member view) ──────────────────────────────────────────────────
    public static function list(Request $req, Response $res): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $pdo = Database::pdo();

        // Resolve the active company FIRST. It may bootstrap the group's very
        // first company, and listing before that would return an empty set while
        // handing back an `active` id that isn't in it — which looked to the user
        // like a stray company appearing out of nowhere.
        $active = CompanyContext::active($req, $uid);

        // Own Kontogruppe only — for every role, the Hauptadmin included. Their
        // cross-group powers are administrative (managing groups and assigning
        // users); mixing another team's companies into the accounting switcher
        // would just invite booking into the wrong one.
        $s = $pdo->prepare('SELECT id, name FROM companies WHERE workspace_id = ? ORDER BY name ASC, id ASC');
        $s->execute([WorkspaceContext::of($uid)]);
        $rows = $s->fetchAll();

        $companies = array_map(static fn($r) => ['id' => (int)$r['id'], 'name' => $r['name']], $rows);
        return Json::ok($res, ['companies' => $companies, 'active' => $active]);
    }

    // ───── Profile ─────────────────────────────────────────────────────────────
    public static function getProfile(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $id = (int)$args['id'];
        if (!self::visible($uid, $id)) return Json::err($res, 'Not found', 404);
        if (!CompanyContext::isMember($uid, $id)) return Json::err($res, 'Kein Zugriff', 403, 'forbidden');
        $logo = self::logoFile($id);
        return Json::ok($res, [
            'profile' => CompanyContext::profile($id),
            'logo_v' => $logo ? (string)@filemtime($logo) : null,
            'agb_slug' => AgbRoutes::slugOf($id),
        ]);
    }

    public static function putProfile(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $id = (int)$args['id'];
        if (!self::visible($uid, $id)) return Json::err($res, 'Not found', 404);
        if (!CompanyContext::isMember($uid, $id)) return Json::err($res, 'Kein Zugriff', 403, 'forbidden');

        $body = (array) $req->getParsedBody();
        $merged = array_merge(CompanyContext::profile($id), $body);
        $json = json_encode($merged, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
        if ($json === false || strlen($json) > self::MAX_PROFILE_BYTES) {
            return Json::err($res, 'Profil zu groß', 413);
        }
        Database::pdo()->prepare('UPDATE companies SET profile = ? WHERE id = ?')->execute([$json, $id]);
        // First AGB text → give the company its public /agbs/{slug} link.
        $slug = trim((string)($merged['agb_text'] ?? '')) !== '' ? AgbRoutes::ensureSlug($id) : AgbRoutes::slugOf($id);
        return Json::ok($res, ['profile' => $merged, 'agb_slug' => $slug]);
    }

    // ───── Invoice logo ────────────────────────────────────────────────────────
    // Optional per-company logo for offers/invoices. The user's branding logo is
    // often white (for the dark app UI) and vanishes on the white PDF page, so
    // documents prefer this one. Stored at branding/company-{id}.{ext}; found
    // by glob, never by a path in the (client-writable) profile JSON.
    private const LOGO_TYPES = ['image/png' => 'png', 'image/jpeg' => 'jpg', 'image/webp' => 'webp', 'image/gif' => 'gif'];

    /** Absolute path of the company's invoice logo, or null. */
    public static function logoFile(int $id): ?string
    {
        foreach (glob(Storage::root() . '/branding/company-' . $id . '.*') ?: [] as $f) {
            if (is_file($f)) return $f;
        }
        return null;
    }

    public static function uploadLogo(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $id = (int)$args['id'];
        if (!self::visible($uid, $id)) return Json::err($res, 'Not found', 404);
        if (!CompanyContext::isMember($uid, $id)) return Json::err($res, 'Kein Zugriff', 403, 'forbidden');
        $file = $req->getUploadedFiles()['file'] ?? null;
        if (is_array($file)) $file = $file[0];
        if (!$file || $file->getError() !== UPLOAD_ERR_OK) return Json::err($res, 'Kein Bild hochgeladen', 422);
        $ext = self::LOGO_TYPES[$file->getClientMediaType() ?: ''] ?? null;
        // No SVG: Dompdf can't rasterise it reliably.
        if ($ext === null) return Json::err($res, 'Nur PNG, JPG, WebP oder GIF', 415);
        if ((int)$file->getSize() > 2 * 1024 * 1024) return Json::err($res, 'Logo zu groß (max 2 MB)', 413);

        $dir = Storage::root() . '/branding';
        if (!is_dir($dir)) @mkdir($dir, 0775, true);
        $abs = $dir . '/company-' . $id . '.' . $ext;
        $file->moveTo($abs); // first: if this fails, the old logo is still there
        foreach (glob($dir . '/company-' . $id . '.*') ?: [] as $old) { if ($old !== $abs) @unlink($old); }
        return Json::ok($res, ['ok' => true, 'logo_v' => (string)@filemtime($abs)]);
    }

    public static function deleteLogo(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $id = (int)$args['id'];
        if (!self::visible($uid, $id)) return Json::err($res, 'Not found', 404);
        if (!CompanyContext::isMember($uid, $id)) return Json::err($res, 'Kein Zugriff', 403, 'forbidden');
        foreach (glob(Storage::root() . '/branding/company-' . $id . '.*') ?: [] as $old) @unlink($old);
        return Json::ok($res, ['ok' => true]);
    }

    public static function serveLogo(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $id = (int)$args['id'];
        if (!self::visible($uid, $id) || !CompanyContext::isMember($uid, $id)) return Json::err($res, 'Not found', 404);
        $abs = self::logoFile($id);
        if ($abs === null) return Json::err($res, 'No logo', 404);
        $ext = strtolower(pathinfo($abs, PATHINFO_EXTENSION));
        $mime = array_flip(self::LOGO_TYPES)[$ext] ?? 'application/octet-stream';
        return $res
            ->withHeader('Content-Type', $mime)
            ->withHeader('Cache-Control', 'private, no-cache')
            ->withHeader('X-Content-Type-Options', 'nosniff')
            ->withBody(new Stream(fopen($abs, 'rb')));
    }

    // ───── Create / rename / delete (admin) ────────────────────────────────────
    public static function create(Request $req, Response $res): Response
    {
        $uid = (int)$req->getAttribute('uid');
        if (!CompanyContext::isAdmin($uid)) return Json::err($res, 'Nur Admin', 403, 'forbidden');
        $b = (array) $req->getParsedBody();
        $name = trim((string)($b['name'] ?? ''));
        if ($name === '') return Json::err($res, 'Name erforderlich', 422);

        $pdo = Database::pdo();
        $pdo->prepare('INSERT INTO companies (name, profile, workspace_id) VALUES (?, NULL, ?)')
            ->execute([mb_substr($name, 0, 255), WorkspaceContext::of($uid)]);
        $id = (int)$pdo->lastInsertId();
        // Creator becomes a member so it shows up in their list immediately.
        $pdo->prepare('INSERT INTO company_members (company_id, user_id) VALUES (?, ?)')->execute([$id, $uid]);

        return Json::ok($res, ['company' => ['id' => $id, 'name' => mb_substr($name, 0, 255)]], 201);
    }

    public static function rename(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        if (!CompanyContext::isAdmin($uid)) return Json::err($res, 'Nur Admin', 403, 'forbidden');
        $id = (int)$args['id'];
        if (!self::visible($uid, $id)) return Json::err($res, 'Not found', 404);
        $b = (array) $req->getParsedBody();
        $name = trim((string)($b['name'] ?? ''));
        if ($name === '') return Json::err($res, 'Name erforderlich', 422);
        Database::pdo()->prepare('UPDATE companies SET name = ? WHERE id = ?')->execute([mb_substr($name, 0, 255), $id]);
        return Json::ok($res, ['company' => ['id' => $id, 'name' => mb_substr($name, 0, 255)]]);
    }

    public static function delete(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        if (!CompanyContext::isAdmin($uid)) return Json::err($res, 'Nur Admin', 403, 'forbidden');
        $id = (int)$args['id'];
        if (!self::visible($uid, $id)) return Json::err($res, 'Not found', 404);

        // Safer: refuse to delete a company that still has accounting records.
        $pdo = Database::pdo();
        foreach (['documents', 'expenses'] as $table) {
            $s = $pdo->prepare("SELECT 1 FROM $table WHERE company_id = ? LIMIT 1");
            $s->execute([$id]);
            if ($s->fetch()) {
                return Json::err($res, 'Mandant enthält noch Buchhaltungsdaten', 422, 'company_not_empty');
            }
        }
        $pdo->prepare('DELETE FROM companies WHERE id = ?')->execute([$id]);
        foreach (glob(Storage::root() . '/branding/company-' . $id . '.*') ?: [] as $f) @unlink($f);
        return Json::ok($res, ['ok' => true]);
    }

    // ───── Members (admin) ─────────────────────────────────────────────────────
    public static function members(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        if (!CompanyContext::isAdmin($uid)) return Json::err($res, 'Nur Admin', 403, 'forbidden');
        $id = (int)$args['id'];
        if (!self::visible($uid, $id)) return Json::err($res, 'Not found', 404);
        $s = Database::pdo()->prepare(
            'SELECT u.id, u.name, u.email FROM company_members cm '
            . 'JOIN users u ON u.id = cm.user_id WHERE cm.company_id = ? ORDER BY u.name ASC, u.id ASC'
        );
        $s->execute([$id]);
        $members = array_map(static fn($r) => [
            'user_id' => (int)$r['id'], 'name' => $r['name'], 'email' => $r['email'],
        ], $s->fetchAll());
        return Json::ok($res, ['members' => $members]);
    }

    public static function addMember(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        if (!CompanyContext::isAdmin($uid)) return Json::err($res, 'Nur Admin', 403, 'forbidden');
        $id = (int)$args['id'];
        if (!self::visible($uid, $id)) return Json::err($res, 'Not found', 404);
        $b = (array) $req->getParsedBody();
        $userId = (int)($b['user_id'] ?? 0);
        if ($userId <= 0) return Json::err($res, 'user_id erforderlich', 422);

        $pdo = Database::pdo();
        $chk = $pdo->prepare('SELECT 1 FROM users WHERE id = ? AND workspace_id = ?');
        $chk->execute([$userId, WorkspaceContext::of($uid)]);
        if (!$chk->fetch()) return Json::err($res, 'Benutzer nicht gefunden', 404);

        $pdo->prepare(
            'INSERT INTO company_members (company_id, user_id) VALUES (?, ?) '
            . 'ON DUPLICATE KEY UPDATE company_id = company_id'
        )->execute([$id, $userId]);
        return Json::ok($res, ['ok' => true], 201);
    }

    public static function removeMember(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        if (!CompanyContext::isAdmin($uid)) return Json::err($res, 'Nur Admin', 403, 'forbidden');
        $id = (int)$args['id'];
        if (!self::visible($uid, $id)) return Json::err($res, 'Not found', 404);
        $userId = (int)$args['userId'];
        Database::pdo()->prepare('DELETE FROM company_members WHERE company_id = ? AND user_id = ?')
            ->execute([$id, $userId]);
        return Json::ok($res, ['ok' => true]);
    }

    // ───── helpers ─────────────────────────────────────────────────────────────
    private static function exists(int $id): bool
    {
        if ($id <= 0) return false;
        $s = Database::pdo()->prepare('SELECT 1 FROM companies WHERE id = ?');
        $s->execute([$id]);
        return (bool)$s->fetch();
    }

    /**
     * A company the caller is allowed to administer: it must exist AND belong to
     * their Kontogruppe. Reported as 404 rather than 403 so a foreign company id
     * is indistinguishable from a non-existent one. The Hauptadmin sees all.
     */
    private static function visible(int $uid, int $id): bool
    {
        if (!self::exists($id)) return false;
        if (WorkspaceContext::isPrimary($uid)) return true;
        return WorkspaceContext::ownsCompany(WorkspaceContext::of($uid), $id);
    }
}
