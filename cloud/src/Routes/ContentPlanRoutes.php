<?php
declare(strict_types=1);

namespace Nyza\Routes;

use Nyza\Database;
use Nyza\Json;
use Nyza\Middleware\AuthMiddleware;
use Nyza\Storage;
use Nyza\WorkspaceContext;
use Psr\Http\Message\ResponseInterface as Response;
use Psr\Http\Message\ServerRequestInterface as Request;
use Slim\App;
use Slim\Routing\RouteCollectorProxy;

/**
 * Content Plan — editorial calendar per client, with a per-month approval link.
 *
 * The team plans content on a month calendar (several items per day are normal:
 * a post plus the story pointing at it), attaches the idea and the finished
 * asset, and shares one month at a time with the customer. The customer opens a
 * token link and approves / rejects / requests changes per item; those verdicts
 * flow straight back into the team's calendar.
 *
 * Everything is scoped by Kontogruppe (workspace), like tasks and calendar.
 * Deliberately independent of the older content_* idea library.
 */
final class ContentPlanRoutes
{
    private const MEDIA_MAX = 200 * 1024 * 1024;
    private const FORMATS   = ['post', 'story', 'reel'];
    private const PLATFORMS = ['instagram', 'facebook', 'tiktok', 'linkedin', 'youtube', 'pinterest'];
    private const STATUSES  = ['idea', 'draft', 'ready', 'scheduled', 'posted'];
    private const REVIEWS   = ['pending', 'approved', 'rejected', 'revision'];

    public static function mount(App $app): void
    {
        $app->group('/api/content-plan', function (RouteCollectorProxy $g) {
            $g->get('/clients',         [self::class, 'listClients']);
            $g->post('/clients',        [self::class, 'createClient']);
            $g->patch('/clients/{id}',  [self::class, 'updateClient']);
            $g->delete('/clients/{id}', [self::class, 'deleteClient']);

            $g->get('/items',           [self::class, 'listItems']);
            $g->post('/items',          [self::class, 'createItem']);
            $g->get('/items/{id}',      [self::class, 'showItem']);
            $g->patch('/items/{id}',    [self::class, 'updateItem']);
            $g->delete('/items/{id}',   [self::class, 'deleteItem']);
            $g->post('/items/{id}/media',    [self::class, 'uploadMedia']);
            $g->post('/items/{id}/duplicate',[self::class, 'duplicateItem']);
            $g->post('/items/{id}/comments', [self::class, 'addComment']);
            $g->delete('/media/{mid}',  [self::class, 'deleteMedia']);
            $g->get('/media/{mid}/raw', [self::class, 'serveMedia']);

            $g->get('/export/pdf',      [self::class, 'exportPdf']);
            $g->get('/export/zip',      [self::class, 'exportZip']);
            $g->get('/shares',          [self::class, 'listShares']);
            $g->post('/shares',         [self::class, 'createShare']);
            $g->patch('/shares/{id}',   [self::class, 'updateShare']);
            $g->delete('/shares/{id}',  [self::class, 'deleteShare']);
        })->add(new AuthMiddleware());

        // Public (customer side) — one month of one client, by token.
        $app->post('/api/cp/{token}/unlock',            [self::class, 'publicUnlock']);
        $app->get('/api/cp/{token}',                    [self::class, 'publicShow']);
        $app->get('/api/cp/{token}/media/{mid}',        [self::class, 'publicMedia']);
        $app->post('/api/cp/{token}/items/{id}/review', [self::class, 'publicReview']);
        $app->post('/api/cp/{token}/approve-all',       [self::class, 'publicApproveAll']);
    }

    // ───────────────────────── Clients ──────────────────────────────────────

    public static function listClients(Request $req, Response $res): Response
    {
        $wid = WorkspaceContext::of((int)$req->getAttribute('uid'));
        $s = Database::pdo()->prepare(
            'SELECT c.*, '
            . '(SELECT COUNT(*) FROM cp_items i WHERE i.client_id = c.id) AS item_count '
            . 'FROM cp_clients c WHERE c.workspace_id = ? AND c.archived_at IS NULL '
            . 'ORDER BY c.name ASC'
        );
        $s->execute([$wid]);
        return Json::ok($res, ['clients' => array_map([self::class, 'shapeClient'], $s->fetchAll())]);
    }

    public static function createClient(Request $req, Response $res): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $b = (array)$req->getParsedBody();
        $name = trim((string)($b['name'] ?? ''));
        if ($name === '') return Json::err($res, 'Name erforderlich', 422);
        $pdo = Database::pdo();
        $pdo->prepare('INSERT INTO cp_clients (workspace_id, name, tone, note, contact_id) VALUES (?, ?, ?, ?, ?)')
            ->execute([
                WorkspaceContext::of($uid), mb_substr($name, 0, 190),
                self::str($b['tone'] ?? null, 20), self::str($b['note'] ?? null, 2000), ContactRoutes::accessibleId($uid, $b['contact_id'] ?? null),
            ]);
        return Json::ok($res, ['client' => self::shapeClient(self::fetchClient($uid, (int)$pdo->lastInsertId()) ?? [])], 201);
    }

    public static function updateClient(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $id = (int)$args['id'];
        if (!self::fetchClient($uid, $id)) return Json::err($res, 'Not found', 404);
        $b = (array)$req->getParsedBody();
        $sets = []; $params = [];
        foreach (['name' => 190, 'tone' => 20, 'note' => 2000] as $k => $max) {
            if (array_key_exists($k, $b)) { $sets[] = "$k = ?"; $params[] = self::str($b[$k], $max); }
        }
        if (array_key_exists('contact_id', $b)) { $sets[] = 'contact_id = ?'; $params[] = ContactRoutes::accessibleId($uid, $b['contact_id']); }
        if ($sets) {
            $params[] = $id;
            Database::pdo()->prepare('UPDATE cp_clients SET ' . implode(', ', $sets) . ' WHERE id = ?')->execute($params);
        }
        return Json::ok($res, ['client' => self::shapeClient(self::fetchClient($uid, $id) ?? [])]);
    }

    public static function deleteClient(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $id = (int)$args['id'];
        if (!self::fetchClient($uid, $id)) return Json::err($res, 'Not found', 404);
        // Items, media rows, shares and comments cascade; drop the files too.
        $m = Database::pdo()->prepare('SELECT m.path FROM cp_media m JOIN cp_items i ON i.id = m.item_id WHERE i.client_id = ?');
        $m->execute([$id]);
        foreach ($m->fetchAll() as $row) Storage::deleteRel((string)$row['path']);
        Database::pdo()->prepare('DELETE FROM cp_clients WHERE id = ?')->execute([$id]);
        return Json::ok($res, ['ok' => true]);
    }

    // ───────────────────────── Items ────────────────────────────────────────

    /** ?client_id= &year= &month=  (or &from=&to= for an arbitrary range). */
    public static function listItems(Request $req, Response $res): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $qp = $req->getQueryParams();
        $clientId = (int)($qp['client_id'] ?? 0);
        if (!$clientId || !self::fetchClient($uid, $clientId)) return Json::err($res, 'Kunde nicht gefunden', 404);

        [$from, $to] = self::range($qp);
        $s = Database::pdo()->prepare(
            'SELECT * FROM cp_items WHERE client_id = ? AND plan_date BETWEEN ? AND ? '
            . 'ORDER BY plan_date ASC, sort_order ASC, plan_time IS NULL, plan_time ASC, id ASC'
        );
        $s->execute([$clientId, $from, $to]);
        $items = $s->fetchAll();
        return Json::ok($res, ['items' => array_map(fn($r) => self::shapeItem($r, true), $items), 'from' => $from, 'to' => $to]);
    }

    public static function showItem(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $it = self::fetchItem($uid, (int)$args['id']);
        if (!$it) return Json::err($res, 'Not found', 404);
        return Json::ok($res, ['item' => self::shapeItem($it, true)]);
    }

    public static function createItem(Request $req, Response $res): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $b = (array)$req->getParsedBody();
        $clientId = (int)($b['client_id'] ?? 0);
        if (!$clientId || !self::fetchClient($uid, $clientId)) return Json::err($res, 'Kunde nicht gefunden', 404);
        $date = self::date($b['plan_date'] ?? null);
        if ($date === null) return Json::err($res, 'Datum erforderlich (JJJJ-MM-TT)', 422);
        $title = trim((string)($b['title'] ?? ''));
        if ($title === '') $title = 'Ohne Titel';

        $pdo = Database::pdo();
        $pdo->prepare(
            'INSERT INTO cp_items (workspace_id, client_id, plan_date, plan_time, title, idea, caption, '
            . 'formats, platforms, status, linked_to_id, sort_order, created_by) '
            . 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        )->execute([
            WorkspaceContext::of($uid), $clientId, $date, self::time($b['plan_time'] ?? null),
            mb_substr($title, 0, 300), self::str($b['idea'] ?? null, 20000), self::str($b['caption'] ?? null, 20000),
            self::csv($b['formats'] ?? null, self::FORMATS), self::csv($b['platforms'] ?? null, self::PLATFORMS),
            self::pick($b['status'] ?? null, self::STATUSES, 'idea'),
            self::linked($uid, $clientId, $b['linked_to_id'] ?? null),
            (int)($b['sort_order'] ?? 0), $uid,
        ]);
        $id = (int)$pdo->lastInsertId();
        return Json::ok($res, ['item' => self::shapeItem(self::fetchItem($uid, $id), true)], 201);
    }

    public static function updateItem(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $id = (int)$args['id'];
        $it = self::fetchItem($uid, $id);
        if (!$it) return Json::err($res, 'Not found', 404);
        $b = (array)$req->getParsedBody();

        $sets = []; $params = [];
        if (array_key_exists('plan_date', $b)) {
            $d = self::date($b['plan_date']);
            if ($d === null) return Json::err($res, 'Ungültiges Datum', 422);
            $sets[] = 'plan_date = ?'; $params[] = $d;
        }
        if (array_key_exists('plan_time', $b))  { $sets[] = 'plan_time = ?';  $params[] = self::time($b['plan_time']); }
        if (array_key_exists('title', $b))      { $sets[] = 'title = ?';      $params[] = mb_substr(trim((string)$b['title']) ?: 'Ohne Titel', 0, 300); }
        if (array_key_exists('idea', $b))       { $sets[] = 'idea = ?';       $params[] = self::str($b['idea'], 20000); }
        if (array_key_exists('caption', $b))    { $sets[] = 'caption = ?';    $params[] = self::str($b['caption'], 20000); }
        if (array_key_exists('formats', $b))    { $sets[] = 'formats = ?';    $params[] = self::csv($b['formats'], self::FORMATS); }
        if (array_key_exists('platforms', $b))  { $sets[] = 'platforms = ?';  $params[] = self::csv($b['platforms'], self::PLATFORMS); }
        if (array_key_exists('status', $b))     { $sets[] = 'status = ?';     $params[] = self::pick($b['status'], self::STATUSES, 'idea'); }
        if (array_key_exists('sort_order', $b)) { $sets[] = 'sort_order = ?'; $params[] = (int)$b['sort_order']; }
        if (array_key_exists('linked_to_id', $b)) {
            $sets[] = 'linked_to_id = ?';
            $params[] = self::linked($uid, (int)$it['client_id'], $b['linked_to_id'], $id);
        }
        // The team may reset a verdict (e.g. after reworking a rejected item)
        // so the customer sees it as open again on their link.
        if (array_key_exists('review_status', $b)) {
            $rs = self::pick($b['review_status'], self::REVIEWS, 'pending');
            $sets[] = 'review_status = ?'; $params[] = $rs;
            if ($rs === 'pending') { $sets[] = 'review_comment = NULL'; $sets[] = 'reviewed_at = NULL'; $sets[] = 'reviewed_by = NULL'; }
        }
        if ($sets) {
            $params[] = $id;
            Database::pdo()->prepare('UPDATE cp_items SET ' . implode(', ', $sets) . ' WHERE id = ?')->execute($params);
        }
        return Json::ok($res, ['item' => self::shapeItem(self::fetchItem($uid, $id), true)]);
    }

    public static function deleteItem(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $id = (int)$args['id'];
        if (!self::fetchItem($uid, $id)) return Json::err($res, 'Not found', 404);
        $m = Database::pdo()->prepare('SELECT path FROM cp_media WHERE item_id = ?');
        $m->execute([$id]);
        foreach ($m->fetchAll() as $row) Storage::deleteRel((string)$row['path']);
        Database::pdo()->prepare('DELETE FROM cp_items WHERE id = ?')->execute([$id]);
        return Json::ok($res, ['ok' => true]);
    }

    /**
     * Copy an item (optionally onto another date) — the "same post again next
     * week" case. Media files are physically copied so the two items never
     * share storage; the customer's verdict and thread start fresh.
     */
    public static function duplicateItem(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $src = self::fetchItem($uid, (int)$args['id']);
        if (!$src) return Json::err($res, 'Not found', 404);
        $b = (array)$req->getParsedBody();
        $date = self::date($b['plan_date'] ?? null) ?? $src['plan_date'];

        $pdo = Database::pdo();
        $pdo->prepare(
            'INSERT INTO cp_items (workspace_id, client_id, plan_date, plan_time, title, idea, caption, '
            . 'formats, platforms, status, linked_to_id, sort_order, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)'
        )->execute([
            $src['workspace_id'], $src['client_id'], $date, $src['plan_time'],
            mb_substr((string)$src['title'], 0, 300), $src['idea'], $src['caption'],
            $src['formats'], $src['platforms'], $src['status'] === 'posted' ? 'draft' : $src['status'],
            (int)$src['sort_order'] + 1, $uid,
        ]);
        $newId = (int)$pdo->lastInsertId();

        $m = $pdo->prepare('SELECT * FROM cp_media WHERE item_id = ? ORDER BY id');
        $m->execute([(int)$src['id']]);
        $ins = $pdo->prepare('INSERT INTO cp_media (item_id, kind, path, name, mime, size) VALUES (?, ?, ?, ?, ?, ?)');
        foreach ($m->fetchAll() as $row) {
            $from = Storage::abs((string)$row['path']);
            if (!is_file($from)) continue;
            $rel = Storage::relPath($uid, (string)$row['name']);
            $to = Storage::abs($rel);
            if (!is_dir(dirname($to))) @mkdir(dirname($to), 0775, true);
            if (!@copy($from, $to)) continue;
            $ins->execute([$newId, $row['kind'], $rel, $row['name'], $row['mime'], (int)$row['size']]);
        }
        return Json::ok($res, ['item' => self::shapeItem(self::fetchItem($uid, $newId), true)], 201);
    }

    // ───────────────────────── Media ────────────────────────────────────────

    public static function uploadMedia(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $id = (int)$args['id'];
        if (!self::fetchItem($uid, $id)) return Json::err($res, 'Not found', 404);
        $file = $req->getUploadedFiles()['file'] ?? null;
        if (!$file || $file->getError() !== UPLOAD_ERR_OK) return Json::err($res, 'Keine Datei', 422);
        if ((int)$file->getSize() > self::MEDIA_MAX) return Json::err($res, 'Datei zu groß (max 200 MB)', 413);

        $kind = ((string)((array)$req->getParsedBody())['kind'] ?? '') === 'idea' ? 'idea' : 'result';
        // A result uploaded after "please change" is the next version and goes back to the customer for approval.
        $item = self::fetchItem($uid, $id);
        $v = Database::pdo()->prepare("SELECT COALESCE(MAX(version), 1) FROM cp_media WHERE item_id = ? AND kind = 'result'");
        $v->execute([$id]);
        $version = (int)$v->fetchColumn();
        if ($kind === 'result' && in_array($item['review_status'], ['revision', 'rejected'], true)) {
            $version++;
            Database::pdo()->prepare("UPDATE cp_items SET review_status = 'pending' WHERE id = ?")->execute([$id]);
        }
        $name = $file->getClientFilename() ?: 'datei.bin';
        $mime = $file->getClientMediaType() ?: 'application/octet-stream';
        $rel = Storage::relPath($uid, $name);
        $file->moveTo(Storage::abs($rel));
        Database::pdo()->prepare('INSERT INTO cp_media (item_id, kind, path, name, mime, size, version) VALUES (?, ?, ?, ?, ?, ?, ?)')
            ->execute([$id, $kind, $rel, mb_substr($name, 0, 255), mb_substr($mime, 0, 100), (int)$file->getSize(), $kind === 'result' ? $version : 1]);
        return Json::ok($res, ['item' => self::shapeItem(self::fetchItem($uid, $id), true)], 201);
    }

    public static function deleteMedia(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $mid = (int)$args['mid'];
        $row = self::fetchMedia($uid, $mid);
        if (!$row) return Json::err($res, 'Not found', 404);
        Storage::deleteRel((string)$row['path']);
        Database::pdo()->prepare('DELETE FROM cp_media WHERE id = ?')->execute([$mid]);
        return Json::ok($res, ['ok' => true]);
    }

    public static function serveMedia(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $row = self::fetchMedia($uid, (int)$args['mid']);
        if (!$row) return Json::err($res, 'Not found', 404);
        return self::stream($row, !empty($req->getQueryParams()['download']));
    }

    // ───────────────────────── Comments ─────────────────────────────────────

    public static function addComment(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $id = (int)$args['id'];
        if (!self::fetchItem($uid, $id)) return Json::err($res, 'Not found', 404);
        $body = trim((string)((array)$req->getParsedBody())['body'] ?? '');
        if ($body === '') return Json::err($res, 'Kommentar leer', 422);
        $n = Database::pdo()->prepare('SELECT name FROM users WHERE id = ?');
        $n->execute([$uid]);
        $author = (string)(($n->fetch()['name'] ?? '') ?: 'Team');
        Database::pdo()->prepare('INSERT INTO cp_comments (item_id, user_id, author, body) VALUES (?, ?, ?, ?)')
            ->execute([$id, $uid, mb_substr($author, 0, 160), mb_substr($body, 0, 5000)]);
        return Json::ok($res, ['comments' => self::comments($id)], 201);
    }

    // ───────────────────────── Shares (per month) ───────────────────────────

    public static function listShares(Request $req, Response $res): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $clientId = (int)($req->getQueryParams()['client_id'] ?? 0);
        if (!$clientId || !self::fetchClient($uid, $clientId)) return Json::err($res, 'Kunde nicht gefunden', 404);
        $s = Database::pdo()->prepare('SELECT * FROM cp_shares WHERE client_id = ? ORDER BY year DESC, month DESC');
        $s->execute([$clientId]);
        return Json::ok($res, ['shares' => array_map([self::class, 'shapeShare'], $s->fetchAll())]);
    }

    /**
     * Create (or return) the link for one client-month. Idempotent on purpose:
     * a month already handed to the customer must keep its URL, and simply show
     * whatever has been added since.
     */
    public static function createShare(Request $req, Response $res): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $b = (array)$req->getParsedBody();
        $clientId = (int)($b['client_id'] ?? 0);
        if (!$clientId || !self::fetchClient($uid, $clientId)) return Json::err($res, 'Kunde nicht gefunden', 404);
        $year = (int)($b['year'] ?? 0);
        $month = (int)($b['month'] ?? 0);
        if ($year < 2000 || $year > 2100 || $month < 1 || $month > 12) return Json::err($res, 'Monat ungültig', 422);

        $pdo = Database::pdo();
        $ex = $pdo->prepare('SELECT * FROM cp_shares WHERE client_id = ? AND year = ? AND month = ?');
        $ex->execute([$clientId, $year, $month]);
        if ($row = $ex->fetch()) return Json::ok($res, ['share' => self::shapeShare($row)]);

        $pdo->prepare('INSERT INTO cp_shares (workspace_id, client_id, year, month, token, intro) VALUES (?, ?, ?, ?, ?, ?)')
            ->execute([
                WorkspaceContext::of($uid), $clientId, $year, $month,
                bin2hex(random_bytes(16)), self::str($b['intro'] ?? null, 2000),
            ]);
        $ex->execute([$clientId, $year, $month]);
        return Json::ok($res, ['share' => self::shapeShare($ex->fetch())], 201);
    }

    public static function updateShare(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $row = self::fetchShare($uid, (int)$args['id']);
        if (!$row) return Json::err($res, 'Not found', 404);
        $b = (array)$req->getParsedBody();
        $sets = []; $params = [];
        if (array_key_exists('intro', $b)) { $sets[] = 'intro = ?'; $params[] = self::str($b['intro'], 2000); }
        if (array_key_exists('due_date', $b)) { $sets[] = 'due_date = ?'; $params[] = self::date($b['due_date']); $sets[] = 'reminded_count = 0'; }
        if (array_key_exists('notify_email', $b)) {
            $em = trim((string)$b['notify_email']);
            if ($em !== '' && !filter_var($em, FILTER_VALIDATE_EMAIL)) return Json::err($res, 'Ungültige E-Mail-Adresse', 422);
            $sets[] = 'notify_email = ?'; $params[] = $em !== '' ? $em : null;
        }
        if (array_key_exists('password', $b)) {
            $pw = (string)$b['password'];
            $sets[] = 'password_hash = ?';
            $params[] = $pw === '' ? null : password_hash($pw, PASSWORD_BCRYPT);
        }
        if ($sets) {
            $params[] = (int)$args['id'];
            Database::pdo()->prepare('UPDATE cp_shares SET ' . implode(', ', $sets) . ' WHERE id = ?')->execute($params);
        }
        $share = self::fetchShare($uid, (int)$args['id']);
        if (!empty($b['send'])) {
            $sent = self::mailShare($share, false);
            if ($sent !== true) return Json::err($res, $sent, 422);
        }
        return Json::ok($res, ['share' => self::shapeShare($share), 'sent' => !empty($b['send'])]);
    }

    /** Mail the month link (or a reminder) to the share's e-mail. True, or why it couldn't be sent. */
    private static function mailShare(array $share, bool $reminder)
    {
        $to = (string)($share['notify_email'] ?? '');
        if (!filter_var($to, FILTER_VALIDATE_EMAIL)) return 'Bitte zuerst die E-Mail des Kunden eintragen';
        $base = \Nyza\Mailer::kv('app_url');
        if (!$base) return 'Die Cloud-Adresse fehlt noch: einmal unter Einstellungen → Mail-Versand speichern';
        $c = Database::pdo()->prepare('SELECT name FROM cp_clients WHERE id = ?');
        $c->execute([(int)$share['client_id']]);
        $months = ['Jänner', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];
        $month = $months[(int)$share['month'] - 1] . ' ' . $share['year'];
        $due = $share['due_date'] ? date('d.m.Y', strtotime((string)$share['due_date'])) : null;
        $owner = Database::pdo()->prepare('SELECT id, name, email FROM users WHERE workspace_id <=> ? ORDER BY is_primary DESC, id LIMIT 1');
        $owner->execute([$share['workspace_id']]);
        $o = $owner->fetch() ?: ['id' => 0, 'name' => 'Nyza', 'email' => null];
        $title = $reminder ? 'Erinnerung: Content-Plan ' . $month . ' wartet auf deine Freigabe' : 'Content-Plan ' . $month . ' zur Freigabe';
        $link = rtrim($base, '/') . '/cp/' . $share['token'];
        $html = \Nyza\Mailer::html(['brand' => \Nyza\Brand::mailBrand((int)$o['id']), 'title' => $title,
            'intro' => 'Du kannst jeden Beitrag ansehen, freigeben oder Änderungen wünschen, oder alles auf einmal freigeben.',
            'rows' => array_values(array_filter([['Kunde', (string)($c->fetchColumn() ?: '')], ['Monat', $month], $due ? ['Bitte freigeben bis', $due] : null])),
            'cta_label' => 'Plan ansehen & freigeben', 'cta_url' => $link]);
        if (!\Nyza\Mailer::send($to, $title, $title . "\n\n" . $link, $o['email'] ?: null, $o['name'], $html)) return 'Mail konnte nicht verschickt werden (Mail-Versand eingerichtet?)';
        return true;
    }

    /** Cron: a month link with a deadline and open items reminds the customer 2 days before and on the day. */
    public static function cronRemind(): int
    {
        try {
            $rows = Database::pdo()->query("SELECT * FROM cp_shares WHERE due_date IS NOT NULL AND notify_email IS NOT NULL AND reminded_count < 2 "
                . "AND (reminded_at IS NULL OR reminded_at < CURDATE()) AND due_date <= CURDATE() + INTERVAL IF(reminded_count = 0, 2, 0) DAY AND due_date >= CURDATE() - INTERVAL 7 DAY LIMIT 50")->fetchAll();
        } catch (\Throwable $e) { return 0; } // columns missing until migration 087 ran
        $n = 0;
        foreach ($rows as $sh) {
            [$from, $to] = self::monthRange((int)$sh['year'], (int)$sh['month']);
            $open = Database::pdo()->prepare("SELECT COUNT(*) FROM cp_items WHERE client_id = ? AND plan_date BETWEEN ? AND ? AND status <> 'idea' AND review_status = 'pending'");
            $open->execute([(int)$sh['client_id'], $from, $to]);
            if ((int)$open->fetchColumn() === 0) continue;
            if (self::mailShare($sh, true) !== true) continue;
            Database::pdo()->prepare('UPDATE cp_shares SET reminded_count = reminded_count + 1, reminded_at = CURDATE() WHERE id = ?')->execute([(int)$sh['id']]);
            $n++;
        }
        return $n;
    }

    public static function deleteShare(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        if (!self::fetchShare($uid, (int)$args['id'])) return Json::err($res, 'Not found', 404);
        Database::pdo()->prepare('DELETE FROM cp_shares WHERE id = ?')->execute([(int)$args['id']]);
        return Json::ok($res, ['ok' => true]);
    }

    // ───────────────────────── Public (customer) ────────────────────────────

    public static function publicUnlock(Request $req, Response $res, array $args): Response
    {
        $share = self::shareByToken((string)$args['token']);
        if (!$share) return Json::err($res, 'Link nicht gefunden', 404, 'notfound');
        $pw = (string)((array)$req->getParsedBody())['password'] ?? '';
        if ($share['password_hash'] && !password_verify($pw, (string)$share['password_hash'])) {
            return Json::err($res, 'Falsches Passwort', 403, 'bad_password');
        }
        return Json::ok($res, ['ok' => true]);
    }

    public static function publicShow(Request $req, Response $res, array $args): Response
    {
        $share = self::shareByToken((string)$args['token']);
        if (!$share) return Json::err($res, 'Link nicht gefunden', 404, 'notfound');
        if (!self::publicAuthed($req, $share)) return Json::err($res, 'Passwort erforderlich', 401, 'password');

        $client = Database::pdo()->prepare('SELECT name FROM cp_clients WHERE id = ?');
        $client->execute([(int)$share['client_id']]);
        [$from, $to] = self::monthRange((int)$share['year'], (int)$share['month']);

        $s = Database::pdo()->prepare(
            'SELECT * FROM cp_items WHERE client_id = ? AND plan_date BETWEEN ? AND ? '
            . "AND status <> 'idea' "     // drafts stay internal until they're worked out
            . 'ORDER BY plan_date ASC, sort_order ASC, plan_time IS NULL, plan_time ASC, id ASC'
        );
        $s->execute([(int)$share['client_id'], $from, $to]);

        return Json::ok($res, [
            'client'  => (string)($client->fetch()['name'] ?? ''),
            'year'    => (int)$share['year'],
            'month'   => (int)$share['month'],
            'intro'   => $share['intro'],
            'due_date'=> $share['due_date'] ?? null,
            'items'   => array_map(fn($r) => self::shapeItem($r, true), $s->fetchAll()),
        ]);
    }

    public static function publicMedia(Request $req, Response $res, array $args): Response
    {
        $share = self::shareByToken((string)$args['token']);
        if (!$share) return Json::err($res, 'Not found', 404);
        if (!self::publicAuthed($req, $share)) return Json::err($res, 'Passwort erforderlich', 401, 'password');
        [$from, $to] = self::monthRange((int)$share['year'], (int)$share['month']);
        // The media must belong to an item of THIS client and THIS month —
        // otherwise a token would expose every asset in the installation.
        $m = Database::pdo()->prepare(
            'SELECT m.* FROM cp_media m JOIN cp_items i ON i.id = m.item_id '
            . 'WHERE m.id = ? AND i.client_id = ? AND i.plan_date BETWEEN ? AND ?'
        );
        $m->execute([(int)$args['mid'], (int)$share['client_id'], $from, $to]);
        $row = $m->fetch();
        if (!$row) return Json::err($res, 'Not found', 404);
        return self::stream($row, !empty($req->getQueryParams()['download']));
    }

    // ───── Monthly export: PDF overview and handover ZIP ─────────────────────
    /** [client row, items of the month (no ideas), "Dezember 2026"] or null when the client isn't the caller's. */
    private static function exportMonth(Request $req): ?array
    {
        $uid = (int)$req->getAttribute('uid');
        $q = $req->getQueryParams();
        $client = self::fetchClient($uid, (int)($q['client_id'] ?? 0));
        $y = (int)($q['year'] ?? 0); $m = (int)($q['month'] ?? 0);
        if (!$client || $y < 2000 || $m < 1 || $m > 12) return null;
        [$from, $to] = self::monthRange($y, $m);
        $s = Database::pdo()->prepare("SELECT * FROM cp_items WHERE client_id = ? AND plan_date BETWEEN ? AND ? AND status <> 'idea' ORDER BY plan_date, sort_order, plan_time IS NULL, plan_time, id");
        $s->execute([(int)$client['id'], $from, $to]);
        $months = ['Jänner', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];
        return [$client, $s->fetchAll(), $months[$m - 1] . ' ' . $y, sprintf('%04d-%02d', $y, $m)];
    }

    /** The newest version of an item's result media (falls back to its idea media). */
    private static function latestMedia(int $itemId): array
    {
        $s = Database::pdo()->prepare('SELECT * FROM cp_media WHERE item_id = ? ORDER BY id');
        $s->execute([$itemId]);
        $all = $s->fetchAll();
        $res = array_values(array_filter($all, static fn($m) => $m['kind'] === 'result'));
        if (!$res) return $all;
        $v = max(array_map(static fn($m) => (int)($m['version'] ?? 1), $res));
        return array_values(array_filter($res, static fn($m) => (int)($m['version'] ?? 1) === $v));
    }

    /** The month as a PDF: date, title, formats/platforms, approval, caption and a thumbnail per entry. */
    public static function exportPdf(Request $req, Response $res): Response
    {
        $mo = self::exportMonth($req);
        if (!$mo) return Json::err($res, 'Not found', 404);
        [$client, $items, $label, $ym] = $mo;
        $e = static fn($v) => htmlspecialchars((string)$v, ENT_QUOTES, 'UTF-8');
        $review = ['pending' => 'Offen', 'approved' => 'Freigegeben', 'revision' => 'Überarbeiten', 'rejected' => 'Abgelehnt'];
        $rows = '';
        foreach ($items as $it) {
            $thumb = '';
            foreach (self::latestMedia((int)$it['id']) as $m) {
                $abs = Storage::abs($m['path']);
                if (!str_starts_with((string)$m['mime'], 'image/') || !is_file($abs) || filesize($abs) > 40 * 1024 * 1024) continue;
                $im = @imagecreatefromstring((string)file_get_contents($abs));
                if (!$im) continue;
                $w = imagesx($im); $h = imagesy($im); $k = min(1, 360 / max($w, $h));
                $t = imagecreatetruecolor(max(1, (int)($w * $k)), max(1, (int)($h * $k)));
                imagecopyresampled($t, $im, 0, 0, 0, 0, imagesx($t), imagesy($t), $w, $h);
                ob_start(); imagejpeg($t, null, 80); $thumb = '<img src="data:image/jpeg;base64,' . base64_encode((string)ob_get_clean()) . '">';
                break;
            }
            $date = date('d.m.', strtotime((string)$it['plan_date'])) . ($it['plan_time'] ? ' ' . substr((string)$it['plan_time'], 0, 5) : '');
            $names = static fn(string $csv, array $l) => implode(', ', array_map(static fn($x) => $l[$x] ?? $x, array_filter(explode(',', $csv))));
            $meta = trim($names((string)$it['formats'], ['post' => 'Beitrag', 'story' => 'Story', 'reel' => 'Reel'])
                . ($it['platforms'] !== '' ? ' — ' . $names((string)$it['platforms'], ['instagram' => 'Instagram', 'facebook' => 'Facebook', 'tiktok' => 'TikTok', 'linkedin' => 'LinkedIn', 'youtube' => 'YouTube', 'pinterest' => 'Pinterest']) : ''));
            $rows .= '<tr><td class="d">' . $e($date) . '</td><td class="t">' . ($thumb ?: '<div class="nt"></div>') . '</td><td><b>' . $e($it['title']) . '</b>'
                . '<div class="m">' . $e($meta) . ' · ' . $e($review[$it['review_status']] ?? $it['review_status']) . '</div>'
                . ($it['caption'] ? '<div class="c">' . nl2br($e($it['caption'])) . '</div>' : '') . '</td></tr>';
        }
        $html = '<html><head><meta charset="utf-8"><style>body{font-family:"DejaVu Sans";font-size:10px;color:#222}h1{font-size:20px;margin:0 0 4px}'
            . '.sub{color:#777;margin-bottom:14px}table{width:100%;border-collapse:collapse}td{vertical-align:top;padding:8px 6px;border-bottom:1px solid #eee}'
            . '.d{width:58px;font-weight:bold;white-space:nowrap}.t{width:92px}.t img{width:84px}.nt{width:84px;height:84px;background:#f2f2f4}.m{color:#888;margin:2px 0 4px}.c{white-space:pre-wrap}</style></head><body>'
            . '<h1>Contentplan ' . $e($label) . '</h1><div class="sub">' . $e($client['name']) . ' · ' . count($items) . ' Einträge</div>'
            . ($rows !== '' ? '<table>' . $rows . '</table>' : '<p>Für diesen Monat ist nichts geplant.</p>') . '</body></html>';
        $pdf = new \Dompdf\Dompdf(['isRemoteEnabled' => false, 'defaultFont' => 'DejaVu Sans']);
        $pdf->loadHtml($html);
        $pdf->setPaper('A4');
        $pdf->render();
        $res->getBody()->write((string)$pdf->output());
        $name = 'Contentplan ' . $client['name'] . ' ' . $ym . '.pdf';
        return $res->withHeader('Content-Type', 'application/pdf')
            ->withHeader('Content-Disposition', "attachment; filename*=UTF-8''" . rawurlencode($name));
    }

    /** Handover ZIP: a folder per entry ("2026-12-12 Titel") with its newest media and caption.txt. */
    public static function exportZip(Request $req, Response $res): Response
    {
        $mo = self::exportMonth($req);
        if (!$mo) return Json::err($res, 'Not found', 404);
        [$client, $items, $label, $ym] = $mo;
        if (!$items) return Json::err($res, 'Für diesen Monat ist nichts geplant', 404);
        $clean = static fn(string $s) => trim(preg_replace('~[\\\\/:*?"<>|\x00-\x1f]+~u', ' ', $s)) ?: 'Eintrag';
        $tmp = [];
        $members = [];
        $review = ['pending' => 'offen', 'approved' => 'freigegeben', 'revision' => 'überarbeiten', 'rejected' => 'abgelehnt'];
        foreach ($items as $it) {
            $dir = $it['plan_date'] . ' ' . mb_substr($clean((string)$it['title']), 0, 60) . ' (' . $it['id'] . ')';
            $txt = tempnam(sys_get_temp_dir(), 'cpcap');
            $tmp[] = $txt;
            file_put_contents($txt, $it['title'] . "\n" . date('d.m.Y', strtotime((string)$it['plan_date'])) . ($it['plan_time'] ? ' ' . substr((string)$it['plan_time'], 0, 5) : '')
                . ' · ' . str_replace(',', ', ', (string)$it['platforms']) . ' · ' . ($review[$it['review_status']] ?? $it['review_status']) . "\n\n" . (string)$it['caption'] . "\n");
            $members[] = ['path' => $txt, 'name' => $dir . '/caption.txt'];
            $seen = [];
            foreach (self::latestMedia((int)$it['id']) as $m) {
                $abs = Storage::abs($m['path']);
                if (!is_file($abs)) continue;
                $n = $clean((string)$m['name']);
                $n = isset($seen[$n]) ? $m['id'] . '-' . $n : $n;
                $seen[$n] = true;
                $members[] = ['path' => $abs, 'name' => $dir . '/' . $n];
            }
        }
        register_shutdown_function(static function () use ($tmp) { foreach ($tmp as $f) @unlink($f); });
        \Nyza\ZipStreamer::emit($members, 'Contentplan ' . $clean((string)$client['name']) . ' ' . $ym . '.zip');
        return $res; // not reached: emit() streams and exits
    }

    /** For a customer portal: the shared months of the plan clients linked to this contact (newest first). */
    public static function monthsForContact(int $workspaceId, int $contactId): array
    {
        $s = Database::pdo()->prepare(
            "SELECT s.year, s.month, s.token, s.due_date, COUNT(i.id) AS total, SUM(i.review_status = 'pending') AS pending "
            . 'FROM cp_shares s JOIN cp_clients c ON c.id = s.client_id '
            . "LEFT JOIN cp_items i ON i.client_id = s.client_id AND i.status <> 'idea' AND i.plan_date BETWEEN CONCAT(s.year, '-', LPAD(s.month, 2, '0'), '-01') AND LAST_DAY(CONCAT(s.year, '-', LPAD(s.month, 2, '0'), '-01')) "
            . 'WHERE c.contact_id = ? AND c.workspace_id <=> ? AND c.archived_at IS NULL GROUP BY s.id ORDER BY s.year DESC, s.month DESC LIMIT 24'
        );
        $s->execute([$contactId, $workspaceId]);
        return array_map(static fn($r) => ['year' => (int)$r['year'], 'month' => (int)$r['month'], 'token' => $r['token'], 'due_date' => $r['due_date'],
            'total' => (int)$r['total'], 'pending' => (int)$r['pending']], $s->fetchAll());
    }

    /** The customer approves every item of the month that still waits for a decision. */
    public static function publicApproveAll(Request $req, Response $res, array $args): Response
    {
        $share = self::shareByToken((string)$args['token']);
        if (!$share) return Json::err($res, 'Not found', 404);
        if (!self::publicAuthed($req, $share)) return Json::err($res, 'Passwort erforderlich', 401, 'password');
        [$from, $to] = self::monthRange((int)$share['year'], (int)$share['month']);
        $b = (array)$req->getParsedBody();
        $who = trim((string)($b['name'] ?? '')) !== '' ? mb_substr(trim((string)$b['name']), 0, 160) : 'Kunde';
        $u = Database::pdo()->prepare("UPDATE cp_items SET review_status = 'approved', review_comment = NULL, reviewed_at = NOW(), reviewed_by = ? "
            . "WHERE client_id = ? AND plan_date BETWEEN ? AND ? AND status <> 'idea' AND review_status = 'pending'");
        $u->execute([$who, (int)$share['client_id'], $from, $to]);
        return Json::ok($res, ['approved' => $u->rowCount()]);
    }

    public static function publicReview(Request $req, Response $res, array $args): Response
    {
        $share = self::shareByToken((string)$args['token']);
        if (!$share) return Json::err($res, 'Not found', 404);
        if (!self::publicAuthed($req, $share)) return Json::err($res, 'Passwort erforderlich', 401, 'password');
        [$from, $to] = self::monthRange((int)$share['year'], (int)$share['month']);

        $pdo = Database::pdo();
        $q = $pdo->prepare('SELECT * FROM cp_items WHERE id = ? AND client_id = ? AND plan_date BETWEEN ? AND ?');
        $q->execute([(int)$args['id'], (int)$share['client_id'], $from, $to]);
        $item = $q->fetch();
        if (!$item) return Json::err($res, 'Not found', 404);

        $b = (array)$req->getParsedBody();
        $decision = self::pick($b['decision'] ?? null, ['approved', 'rejected', 'revision'], '');
        if ($decision === '') return Json::err($res, 'Entscheidung fehlt', 422);
        $comment = self::str($b['comment'] ?? null, 5000);
        if ($decision !== 'approved' && ($comment === null || trim($comment) === '')) {
            return Json::err($res, 'Bitte kurz begründen, was geändert werden soll', 422, 'comment_required');
        }
        $who = trim((string)($b['name'] ?? '')) !== '' ? mb_substr(trim((string)$b['name']), 0, 160) : 'Kunde';

        $pdo->prepare('UPDATE cp_items SET review_status = ?, review_comment = ?, reviewed_at = NOW(), reviewed_by = ? WHERE id = ?')
            ->execute([$decision, $comment, $who, (int)$item['id']]);
        if ($comment !== null && trim($comment) !== '') {
            $pdo->prepare('INSERT INTO cp_comments (item_id, user_id, author, body, decision) VALUES (?, NULL, ?, ?, ?)')
                ->execute([(int)$item['id'], $who, $comment, $decision]);
        }
        $q->execute([(int)$args['id'], (int)$share['client_id'], $from, $to]);
        return Json::ok($res, ['item' => self::shapeItem($q->fetch(), true)]);
    }

    // ───────────────────────── helpers ──────────────────────────────────────

    /** The customer's password travels as ?p= (same pattern as share links). */
    private static function publicAuthed(Request $req, array $share): bool
    {
        if (!$share['password_hash']) return true;
        $qp = $req->getQueryParams();
        $pw = (string)($qp['p'] ?? ((array)$req->getParsedBody())['password'] ?? '');
        return $pw !== '' && password_verify($pw, (string)$share['password_hash']);
    }

    private static function shareByToken(string $token): ?array
    {
        $s = Database::pdo()->prepare('SELECT * FROM cp_shares WHERE token = ?');
        $s->execute([$token]);
        return $s->fetch() ?: null;
    }

    private static function fetchClient(int $uid, int $id): ?array
    {
        if ($id <= 0) return null;
        $s = Database::pdo()->prepare('SELECT * FROM cp_clients WHERE id = ? AND workspace_id = ?');
        $s->execute([$id, WorkspaceContext::of($uid)]);
        return $s->fetch() ?: null;
    }

    /** Every item mutation gates on this, so scoping lives in one place. */
    private static function fetchItem(int $uid, int $id): ?array
    {
        if ($id <= 0) return null;
        $s = Database::pdo()->prepare(
            'SELECT i.* FROM cp_items i JOIN cp_clients c ON c.id = i.client_id '
            . 'WHERE i.id = ? AND c.workspace_id = ?'
        );
        $s->execute([$id, WorkspaceContext::of($uid)]);
        return $s->fetch() ?: null;
    }

    private static function fetchMedia(int $uid, int $mid): ?array
    {
        $s = Database::pdo()->prepare(
            'SELECT m.* FROM cp_media m JOIN cp_items i ON i.id = m.item_id '
            . 'JOIN cp_clients c ON c.id = i.client_id WHERE m.id = ? AND c.workspace_id = ?'
        );
        $s->execute([$mid, WorkspaceContext::of($uid)]);
        return $s->fetch() ?: null;
    }

    private static function fetchShare(int $uid, int $id): ?array
    {
        $s = Database::pdo()->prepare(
            'SELECT s.* FROM cp_shares s JOIN cp_clients c ON c.id = s.client_id '
            . 'WHERE s.id = ? AND c.workspace_id = ?'
        );
        $s->execute([$id, WorkspaceContext::of($uid)]);
        return $s->fetch() ?: null;
    }

    private static function comments(int $itemId): array
    {
        $s = Database::pdo()->prepare('SELECT * FROM cp_comments WHERE item_id = ? ORDER BY id ASC');
        $s->execute([$itemId]);
        return array_map(static fn(array $c) => [
            'id'         => (int)$c['id'],
            'author'     => $c['author'],
            'from_team'  => $c['user_id'] !== null,
            'body'       => $c['body'],
            'decision'   => $c['decision'],
            'created_at' => $c['created_at'],
        ], $s->fetchAll());
    }

    private static function media(int $itemId): array
    {
        $s = Database::pdo()->prepare('SELECT * FROM cp_media WHERE item_id = ? ORDER BY id ASC');
        $s->execute([$itemId]);
        return array_map(static fn(array $m) => [
            'id'    => (int)$m['id'],
            'kind'  => $m['kind'],
            'name'  => $m['name'],
            'mime'  => $m['mime'],
            'size'  => (int)$m['size'],
            'is_image' => str_starts_with((string)$m['mime'], 'image/'),
            'is_video' => str_starts_with((string)$m['mime'], 'video/'),
            'version' => (int)($m['version'] ?? 1),
        ], $s->fetchAll());
    }

    private static function shapeClient(array $c): array
    {
        if (!$c) return [];
        return [
            'id'         => (int)$c['id'],
            'name'       => $c['name'],
            'tone'       => $c['tone'],
            'note'       => $c['note'],
            'contact_id' => isset($c['contact_id']) ? (int)$c['contact_id'] : null,
            'item_count' => isset($c['item_count']) ? (int)$c['item_count'] : 0,
        ];
    }

    private static function shapeItem(?array $r, bool $withDetail = false): array
    {
        if (!$r) return [];
        $out = [
            'id'            => (int)$r['id'],
            'client_id'     => (int)$r['client_id'],
            'plan_date'     => $r['plan_date'],
            'plan_time'     => $r['plan_time'] !== null ? substr((string)$r['plan_time'], 0, 5) : null,
            'title'         => $r['title'],
            'idea'          => $r['idea'],
            'caption'       => $r['caption'],
            'formats'       => $r['formats'] !== '' ? explode(',', (string)$r['formats']) : [],
            'platforms'     => $r['platforms'] !== '' ? explode(',', (string)$r['platforms']) : [],
            'status'        => $r['status'],
            'review_status' => $r['review_status'],
            'review_comment'=> $r['review_comment'],
            'reviewed_at'   => $r['reviewed_at'],
            'reviewed_by'   => $r['reviewed_by'],
            'linked_to_id'  => $r['linked_to_id'] !== null ? (int)$r['linked_to_id'] : null,
            'sort_order'    => (int)$r['sort_order'],
        ];
        if ($withDetail) {
            $out['media'] = self::media((int)$r['id']);
            $out['comments'] = self::comments((int)$r['id']);
        }
        return $out;
    }

    private static function shapeShare(?array $s): array
    {
        if (!$s) return [];
        return [
            'id'          => (int)$s['id'],
            'client_id'   => (int)$s['client_id'],
            'year'        => (int)$s['year'],
            'month'       => (int)$s['month'],
            'token'       => $s['token'],
            'intro'       => $s['intro'],
            'has_password'=> !empty($s['password_hash']),
            'due_date'    => $s['due_date'] ?? null,
            'notify_email'=> $s['notify_email'] ?? null,
            'reminded_count' => (int)($s['reminded_count'] ?? 0),
            'created_at'  => $s['created_at'],
        ];
    }

    private static function stream(array $row, bool $download): Response
    {
        $abs = Storage::abs((string)$row['path']);
        if (!is_file($abs)) {
            http_response_code(404);
            exit;
        }
        while (ob_get_level() > 0) { @ob_end_clean(); }
        header('Content-Type: ' . ((string)($row['mime'] ?: 'application/octet-stream')));
        header('Content-Disposition: ' . ($download ? 'attachment' : 'inline')
            . '; filename="' . addslashes((string)$row['name']) . '"');
        header('Content-Length: ' . (string)filesize($abs));
        header('X-Content-Type-Options: nosniff');
        header('Cache-Control: private, max-age=0, must-revalidate');
        readfile($abs);
        exit;
    }

    /** ?year=&month= wins; otherwise ?from=&to=; otherwise the current month. */
    private static function range(array $qp): array
    {
        $year = (int)($qp['year'] ?? 0);
        $month = (int)($qp['month'] ?? 0);
        if ($year >= 2000 && $month >= 1 && $month <= 12) return self::monthRange($year, $month);
        $from = self::date($qp['from'] ?? null);
        $to = self::date($qp['to'] ?? null);
        if ($from !== null && $to !== null) return [$from, $to];
        return self::monthRange((int)date('Y'), (int)date('n'));
    }

    private static function monthRange(int $year, int $month): array
    {
        $first = sprintf('%04d-%02d-01', $year, $month);
        return [$first, date('Y-m-t', strtotime($first))];
    }

    private static function date($v): ?string
    {
        if ($v === null || $v === '') return null;
        $v = (string)$v;
        return preg_match('/^\d{4}-\d{2}-\d{2}$/', $v) ? $v : null;
    }

    private static function time($v): ?string
    {
        if ($v === null || $v === '') return null;
        $v = (string)$v;
        if (!preg_match('/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/', $v)) return null;
        return strlen($v) === 5 ? $v . ':00' : $v;
    }

    private static function str($v, int $max): ?string
    {
        if ($v === null) return null;
        $v = trim((string)$v);
        return $v === '' ? null : mb_substr($v, 0, $max);
    }

    private static function pick($v, array $allowed, string $default): string
    {
        $v = (string)($v ?? '');
        return in_array($v, $allowed, true) ? $v : $default;
    }

    /** Normalise a list (array or csv) down to the allowed values, as csv. */
    private static function csv($v, array $allowed): string
    {
        if ($v === null) return '';
        $list = is_array($v) ? $v : explode(',', (string)$v);
        $out = [];
        foreach ($list as $x) {
            $x = trim((string)$x);
            if (in_array($x, $allowed, true) && !in_array($x, $out, true)) $out[] = $x;
        }
        return implode(',', $out);
    }

    /** A link target must be another item of the same client (and not itself). */
    private static function linked(int $uid, int $clientId, $v, int $selfId = 0): ?int
    {
        if ($v === null || $v === '' || (int)$v <= 0) return null;
        $target = (int)$v;
        if ($target === $selfId) return null;
        $it = self::fetchItem($uid, $target);
        return ($it && (int)$it['client_id'] === $clientId) ? $target : null;
    }
}
