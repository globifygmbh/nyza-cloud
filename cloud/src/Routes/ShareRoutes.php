<?php
declare(strict_types=1);

namespace Nyza\Routes;

use Nyza\Auth;
use Nyza\Database;
use Nyza\Json;
use Nyza\Middleware\AuthMiddleware;
use Nyza\Storage;
use Psr\Http\Message\ResponseInterface as Response;
use Psr\Http\Message\ServerRequestInterface as Request;
use Slim\App;
use Slim\Psr7\Stream;
use Slim\Routing\RouteCollectorProxy;

final class ShareRoutes
{
    public static function mount(App $app): void
    {
        // Owner endpoints
        $app->group('/api/shares', function (RouteCollectorProxy $g) {
            $g->get('',         [self::class, 'list']);
            $g->post('',        [self::class, 'create']);
            $g->patch('/{id}',  [self::class, 'update']);
            $g->delete('/{id}', [self::class, 'delete']);
            $g->get('/{id}/events', [self::class, 'events']);
            $g->get('/{id}/selections', [self::class, 'selections']);
            $g->delete('/{id}/selections/{sid}', [self::class, 'deleteSelection']);
            $g->patch('/{id}/selections/{sid}', [self::class, 'patchSelection']);
            $g->post('/{id}/notify', [self::class, 'notify']);
        })->add(new AuthMiddleware());

        // Public (no auth) endpoints
        $app->post('/api/s/{token}/unlock',  [self::class, 'unlock']);
        $app->get('/api/s/{token}',          [self::class, 'show']);
        $app->get('/api/s/{token}/folder/{fid}', [self::class, 'browseFolder']);
        $app->get('/api/s/{token}/zip',      [self::class, 'downloadZip']);
        $app->get('/api/s/{token}/file/{id}',[self::class, 'downloadFile']);
        $app->get('/api/s/{token}/file/{id}/thumb', [self::class, 'fileThumb']);
        $app->get('/api/og/{kind:s|u|f|sign|portal}/{token:[A-Za-z0-9_-]+}.jpg', [\Nyza\OgImage::class, 'serve']); // link preview banner
        $app->get('/api/s/{token}/file/{id}/comments',  [self::class, 'fileComments']);
        $app->post('/api/s/{token}/file/{id}/comments', [self::class, 'addFileComment']);
        $app->post('/api/s/{token}/extend-request', [self::class, 'extendRequest']);
        $app->post('/api/s/{token}/file/{id}/label', [self::class, 'setFileLabel']);
        $app->get('/api/s/{token}/selection', [self::class, 'getSelection']);
        $app->put('/api/s/{token}/selection', [self::class, 'putSelection']);
    }

    /** Verify a file is reachable through this share; returns the share or null. */
    private static function shareForFile(string $token, int $fileId, Request $req): ?array
    {
        $share = self::loadByToken($token);
        if (!$share) return null;
        if (self::gate($share, $req)) return null;
        if ($share['file_id'] && (int)$share['file_id'] === $fileId) return $share;
        if ($share['folder_id']) {
            $ids = self::folderTreeIds((int)$share['folder_id']);
            $place = implode(',', array_fill(0, count($ids), '?'));
            $chk = Database::pdo()->prepare("SELECT 1 FROM files WHERE id = ? AND folder_id IN ($place) AND deleted_at IS NULL");
            $chk->execute(array_merge([$fileId], $ids));
            if ($chk->fetch()) return $share;
        }
        return null;
    }

    /** All live folder ids in $rootId's subtree, including itself. A share
     *  only ever points at one folder, but that folder's own subfolders
     *  should still count — otherwise sharing a folder that's just an index
     *  of subfolders (no files directly inside it) looks completely empty. */
    public static function folderTreeIds(int $rootId): array
    {
        $pdo = Database::pdo();
        // Everything under the shared folder, whoever made it: the page lists those subfolders, so they must open too.
        $stmt = $pdo->prepare('SELECT id FROM folders WHERE parent_id = ? AND deleted_at IS NULL');
        $ids = [$rootId];
        $frontier = [$rootId];
        $guard = 0;
        while ($frontier && $guard++ < 10000) {
            $next = [];
            foreach ($frontier as $fid) {
                $stmt->execute([$fid]);
                foreach ($stmt->fetchAll() as $r) { $ids[] = (int)$r['id']; $next[] = (int)$r['id']; }
            }
            $frontier = $next;
        }
        return $ids;
    }

    /** File count and size of a folder plus everything below it, whoever uploaded it. */
    public static function treeTotals(int $folderId): array
    {
        $ids = self::folderTreeIds($folderId);
        $stmt = Database::pdo()->prepare('SELECT COUNT(*) AS c, COALESCE(SUM(size),0) AS s FROM files WHERE folder_id IN (' . implode(',', array_fill(0, count($ids), '?')) . ') AND deleted_at IS NULL');
        $stmt->execute($ids);
        $t = $stmt->fetch();
        return ['item_count' => (int)($t['c'] ?? 0), 'total_size' => (int)($t['s'] ?? 0)];
    }

    /** Direct subfolders of a shared folder; their counts include files in deeper subfolders, so a folder of folders isn't "0 Dateien". */
    public static function subfolders(int $parentId): array
    {
        $stmt = Database::pdo()->prepare('SELECT id, name, tone FROM folders WHERE parent_id = ? AND deleted_at IS NULL ORDER BY name');
        $stmt->execute([$parentId]);
        return array_map(static fn($r) => ['id' => (int)$r['id'], 'name' => $r['name'], 'tone' => $r['tone']] + self::treeTotals((int)$r['id']), $stmt->fetchAll());
    }

    public static function fileThumb(Request $req, Response $res, array $args): Response
    {
        $share = self::shareForFile($args['token'], (int)$args['id'], $req);
        if (!$share) return Json::err($res, 'Not found', 404);
        $stmt = Database::pdo()->prepare('SELECT * FROM files WHERE id = ? AND deleted_at IS NULL');
        $stmt->execute([(int)$args['id']]);
        $f = $stmt->fetch();
        if (!$f) return Json::err($res, 'Not found', 404);
        return FileRoutes::serveThumb($res, $f);
    }

    public static function fileComments(Request $req, Response $res, array $args): Response
    {
        $share = self::shareForFile($args['token'], (int)$args['id'], $req);
        if (!$share) return Json::err($res, 'Not found', 404);
        return Json::ok($res, ['comments' => FileRoutes::listComments((int)$args['id'])]);
    }

    public static function setFileLabel(Request $req, Response $res, array $args): Response
    {
        if (!\Nyza\RateLimiter::allowReq($req, 'share_label', 60, 300, $args['token'])) {
            return Json::err($res, 'Zu viele Anfragen', 429, 'rate_limited');
        }
        $share = self::shareForFile($args['token'], (int)$args['id'], $req);
        if (!$share) return Json::err($res, 'Not found', 404);
        $b = (array) $req->getParsedBody();
        $allowed = [null, 'red', 'yellow', 'green'];
        $label = array_key_exists('label', $b) ? ($b['label'] === '' || $b['label'] === null ? null : (string)$b['label']) : null;
        if (!in_array($label, $allowed, true)) return Json::err($res, 'Invalid label', 422);
        Database::pdo()->prepare('UPDATE files SET label = ? WHERE id = ?')
            ->execute([$label, (int)$args['id']]);
        return Json::ok($res, ['ok' => true, 'label' => $label]);
    }

    /** The page of an expired link: the client asks the owner for more time. */
    public static function extendRequest(Request $req, Response $res, array $args): Response
    {
        if (!\Nyza\RateLimiter::allowReq($req, 'extend_req', 3, 3600, $args['token'])) {
            return Json::err($res, 'Anfrage schon geschickt — bitte etwas warten', 429, 'rate_limited');
        }
        $share = self::loadByToken($args['token']);
        if (!$share) return Json::err($res, 'Not found', 404);
        if (!$share['expires_at'] || strtotime($share['expires_at']) >= time()) return Json::err($res, 'Der Link ist noch gültig', 409, 'not_expired');
        $b = (array)$req->getParsedBody();
        $name = mb_substr(trim((string)($b['name'] ?? '')), 0, 120);
        $msg = mb_substr(trim((string)($b['message'] ?? '')), 0, 500);
        if ($name === '') return Json::err($res, 'Bitte deinen Namen angeben', 422);
        Database::pdo()->prepare("INSERT INTO share_events (share_id, type, file_name, ip, user_agent) VALUES (?, 'extend_req', ?, ?, ?)")
            ->execute([(int)$share['id'], $name, mb_substr((string)($req->getServerParams()['REMOTE_ADDR'] ?? ''), 0, 64), mb_substr($req->getHeaderLine('User-Agent'), 0, 255)]);
        try { \Nyza\Notify::extendRequest($share, $name, $msg); } catch (\Throwable $e) {}
        return Json::ok($res, ['ok' => true]);
    }

    public static function addFileComment(Request $req, Response $res, array $args): Response
    {
        if (!\Nyza\RateLimiter::allowReq($req, 'comment', 20, 600, $args['token'])) {
            return Json::err($res, 'Zu viele Kommentare — bitte später', 429, 'rate_limited');
        }
        $share = self::shareForFile($args['token'], (int)$args['id'], $req);
        if (!$share) return Json::err($res, 'Not found', 404);
        $b = (array) $req->getParsedBody();
        $name = trim((string)($b['author_name'] ?? '')) ?: 'Gast';
        $body = trim((string)($b['body'] ?? ''));
        if ($body === '') return Json::err($res, 'Kommentar leer', 422);
        $name = mb_substr($name, 0, 120);
        $body = mb_substr($body, 0, 5000);
        Database::pdo()->prepare("INSERT INTO comments (file_id, user_id, author_name, body, source) VALUES (?, NULL, ?, ?, 'guest')")
            ->execute([(int)$args['id'], $name, $body]);
        // Owner mail: bundled by the cron after 30 quiet minutes (Notify::comments).
        return Json::ok($res, ['comments' => FileRoutes::listComments((int)$args['id'])], 201);
    }

    // ───── Client picks ("Bildauswahl") ─────────────────────────────────────

    private static function selMax($v): ?int
    {
        $n = (int)$v;
        return $n > 0 ? min($n, 100000) : null;
    }

    /** A link's own name (who got it), only for the owner; empty = none. */
    private static function label($v): ?string
    {
        $v = trim((string)$v);
        return $v === '' ? null : mb_substr($v, 0, 120);
    }

    /** Share + visitor key for the public selection endpoints, or an error response. */
    private static function selectionContext(Request $req, Response $res, string $token, array $b): array
    {
        $share = self::loadByToken($token);
        if (!$share || empty($share['selection']) || !$share['folder_id']) return [null, null, Json::err($res, 'Not found', 404)];
        $err = self::gate($share, $req);
        if ($err) return [null, null, Json::err($res, $err['error'], $err['status'])];
        $key = (string)($b['key'] ?? $req->getQueryParams()['key'] ?? '');
        if (!preg_match('/^[A-Za-z0-9_-]{16,64}$/', $key)) return [null, null, Json::err($res, 'Invalid key', 422)];
        return [$share, $key, null];
    }

    private static function selectionRow(int $shareId, string $key): ?array
    {
        $st = Database::pdo()->prepare('SELECT * FROM share_selections WHERE share_id = ? AND visitor_key = ?');
        $st->execute([$shareId, $key]);
        return $st->fetch() ?: null;
    }

    private static function selectionOut(?array $row): array
    {
        return [
            'file_ids' => $row ? array_values(array_map('intval', json_decode($row['file_ids'], true) ?: [])) : [],
            'name' => $row['name'] ?? null, 'email' => $row['email'] ?? null, 'note' => $row['note'] ?? null,
            'submitted_at' => $row['submitted_at'] ?? null,
        ];
    }

    public static function getSelection(Request $req, Response $res, array $args): Response
    {
        [$share, $key, $err] = self::selectionContext($req, $res, $args['token'], []);
        if ($err) return $err;
        return Json::ok($res, self::selectionOut(self::selectionRow((int)$share['id'], $key)));
    }

    /** Save the visitor's hearts (sent on every change); `submit` also needs a
     *  name, stamps submitted_at and tells the owner. Re-submitting is fine. */
    public static function putSelection(Request $req, Response $res, array $args): Response
    {
        if (!\Nyza\RateLimiter::allowReq($req, 'share_selection', 240, 300, $args['token'])) {
            return Json::err($res, 'Zu viele Anfragen', 429, 'rate_limited');
        }
        $b = (array)$req->getParsedBody();
        [$share, $key, $err] = self::selectionContext($req, $res, $args['token'], $b);
        if ($err) return $err;
        $pdo = Database::pdo();

        // Only files inside the shared tree count.
        $ids = array_slice(array_values(array_unique(array_filter(array_map('intval', (array)($b['file_ids'] ?? []))))), 0, 5000);
        if ($ids) {
            $tree = self::folderTreeIds((int)$share['folder_id']);
            $ph = implode(',', array_fill(0, count($ids), '?'));
            $tp = implode(',', array_fill(0, count($tree), '?'));
            $chk = $pdo->prepare("SELECT id FROM files WHERE id IN ($ph) AND folder_id IN ($tp) AND deleted_at IS NULL");
            $chk->execute(array_merge($ids, $tree));
            $ok = array_map('intval', array_column($chk->fetchAll(), 'id'));
            $ids = array_values(array_filter($ids, fn($i) => in_array($i, $ok, true)));
        }
        $row = self::selectionRow((int)$share['id'], $key);
        $submit = !empty($b['submit']);
        $max = !empty($share['selection_max']) ? (int)$share['selection_max'] : 0;
        $before = $row ? count(json_decode($row['file_ids'], true) ?: []) : 0;
        // Only block growing past the max — after the owner lowers it, removing must still work.
        if ($max && count($ids) > $max && count($ids) > $before) return Json::err($res, "Maximal $max Bilder auswählbar", 422, 'selection_max');
        if (!$row && !$ids && !$submit) return Json::ok($res, self::selectionOut(null)); // no empty rows per random key
        if ($submit && !\Nyza\RateLimiter::allow('share_submit:' . $args['token'] . ':' . $key, 10, 3600)) {
            return Json::err($res, 'Zu oft abgeschickt — bitte später erneut', 429, 'rate_limited');
        }
        $name = array_key_exists('name', $b) ? (mb_substr(trim((string)$b['name']), 0, 120) ?: null) : ($row['name'] ?? null);
        $email = array_key_exists('email', $b) ? (filter_var(trim((string)$b['email']), FILTER_VALIDATE_EMAIL) ?: null) : ($row['email'] ?? null);
        $note = array_key_exists('note', $b) ? (mb_substr(trim((string)$b['note']), 0, 5000) ?: null) : ($row['note'] ?? null);
        // The table is 3-byte utf8 whatever the connection charset, so emoji would be rejected.
        $strip = fn($v) => $v === null ? null : (trim(preg_replace('/[\x{10000}-\x{10FFFF}]/u', '', $v)) ?: null);
        $name = $strip($name); $note = $strip($note);
        if ($submit && !$name) return Json::err($res, 'Bitte gib deinen Namen an', 422);
        if ($submit && !$ids) return Json::err($res, 'Noch nichts ausgewählt', 422);

        // Upsert (two quick saves can race to the first INSERT). Any change after
        // submitting reopens it, so the owner never works from a list that moved.
        $json = json_encode($ids);
        $changed = !$row || $row['file_ids'] !== $json;
        $sub = $submit ? 'NOW()' : ($changed ? 'NULL' : 'submitted_at');
        $pdo->prepare('INSERT INTO share_selections (share_id, visitor_key, name, email, note, file_ids, submitted_at) VALUES (?, ?, ?, ?, ?, ?, ' . ($submit ? 'NOW()' : 'NULL') . ') '
            . 'ON DUPLICATE KEY UPDATE file_ids = VALUES(file_ids), name = VALUES(name), email = VALUES(email), note = VALUES(note), submitted_at = ' . $sub)
            ->execute([(int)$share['id'], $key, $name, $email, $note, $json]);

        // Per-visitor limit above; the owner's mail is also capped per link, since visitor keys are free to make up.
        if ($submit) {
            self::logEvent((int)$share['id'], 'selection', null, $name . ' · ' . count($ids) . ' Dateien', $req);
            if (\Nyza\RateLimiter::allow('share_mail:' . $args['token'], 20, 3600)) try {
                $o = $pdo->prepare('SELECT u.email, fo.name AS folder FROM users u JOIN folders fo ON fo.id = ? WHERE u.id = ?');
                $o->execute([(int)$share['folder_id'], (int)$share['user_id']]);
                if ($r = $o->fetch()) {
                    \Nyza\Mailer::send($r['email'], 'Bildauswahl: ' . $r['folder'] . ' (' . count($ids) . ')',
                        "$name hat in \"{$r['folder']}\" " . count($ids) . " Dateien ausgewählt und abgeschickt."
                        . ($note ? "\n\nNotiz:\n$note" : '') . ($email ? "\n\nE-Mail: $email" : '')
                        . "\n\nDie Auswahl findest du unter Links → Auswahlen.\n\n— Nyza Cloud");
                }
            } catch (\Throwable $e) {}
        }
        return Json::ok($res, self::selectionOut(self::selectionRow((int)$share['id'], $key)));
    }

    /** Owner: every visitor's picks on one link, newest first, with file names. */
    public static function selections(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $pdo = Database::pdo();
        if (!self::managed($uid, (int)$args['id'])) return Json::err($res, 'Not found', 404);
        $st = $pdo->prepare('SELECT * FROM share_selections WHERE share_id = ? ORDER BY submitted_at IS NULL, COALESCE(submitted_at, updated_at) DESC');
        $st->execute([(int)$args['id']]);
        $out = [];
        foreach ($st->fetchAll() as $row) {
            $ids = array_map('intval', json_decode($row['file_ids'], true) ?: []);
            $files = [];
            if ($ids) {
                $ph = implode(',', array_fill(0, count($ids), '?'));
                $f = $pdo->prepare("SELECT id, name, kind FROM files WHERE id IN ($ph) AND deleted_at IS NULL ORDER BY name");
                $f->execute($ids);
                $files = array_map(fn($r) => ['id' => (int)$r['id'], 'name' => $r['name'], 'kind' => $r['kind']], $f->fetchAll());
            }
            if (!$files && !$row['submitted_at']) continue; // empty drafts aren't worth showing
            $comments = [];
            if ($files) { // the client's comments on the picked images, for the checklist
                $fids = array_column($files, 'id');
                $cq = $pdo->prepare("SELECT file_id, author_name, body, created_at FROM comments WHERE source = 'guest' AND file_id IN (" . implode(',', array_fill(0, count($fids), '?')) . ") ORDER BY created_at");
                $cq->execute($fids);
                foreach ($cq->fetchAll() as $c) $comments[(int)$c['file_id']][] = ['author' => $c['author_name'], 'body' => $c['body'], 'at' => $c['created_at']];
            }
            $out[] = [
                'id' => (int)$row['id'], 'name' => $row['name'], 'email' => $row['email'], 'note' => $row['note'],
                'submitted_at' => $row['submitted_at'], 'updated_at' => $row['updated_at'], 'files' => $files,
                'done_ids' => array_values(array_map('intval', json_decode((string)($row['done_ids'] ?? ''), true) ?: [])),
                'comments' => (object)$comments,
            ];
        }
        return Json::ok($res, ['selections' => $out]);
    }

    /** Owner's checklist: which picked files are already edited. */
    public static function patchSelection(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $ids = array_values(array_unique(array_map('intval', (array)(((array)$req->getParsedBody())['done_ids'] ?? []))));
        if (!self::managed($uid, (int)$args['id'])) return Json::err($res, 'Not found', 404);
        Database::pdo()->prepare('UPDATE share_selections SET done_ids = ? WHERE id = ? AND share_id = ?')
            ->execute([json_encode(array_slice($ids, 0, 5000)), (int)$args['sid'], (int)$args['id']]);
        return Json::ok($res, ['ok' => true, 'done_ids' => $ids]);
    }

    public static function deleteSelection(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        if (!self::managed($uid, (int)$args['id'])) return Json::err($res, 'Not found', 404);
        Database::pdo()->prepare('DELETE FROM share_selections WHERE id = ? AND share_id = ?')->execute([(int)$args['sid'], (int)$args['id']]);
        return Json::ok($res, ['ok' => true]);
    }

    /** A link may be managed by its creator, or by an admin of the same team who can open the shared folder/file. */
    private static function canManage(int $uid, array $s): bool
    {
        if ((int)$s['user_id'] === $uid) return true;
        if (!\Nyza\CompanyContext::isAdmin($uid) || !\Nyza\WorkspaceContext::sameGroup($uid, (int)$s['user_id'])) return false;
        return $s['folder_id'] ? InternalShareRoutes::accessibleFolder($uid, (int)$s['folder_id']) : InternalShareRoutes::accessibleFile($uid, (int)$s['file_id']);
    }

    /** The link row if $uid may manage it (see canManage), else null. */
    private static function managed(int $uid, int $id): ?array
    {
        $st = Database::pdo()->prepare('SELECT * FROM share_links WHERE id = ?');
        $st->execute([$id]);
        $s = $st->fetch();
        return $s && self::canManage($uid, $s) ? $s : null;
    }

    public static function list(Request $req, Response $res): Response
    {
        $uid = (int)$req->getAttribute('uid');
        // ?folder_id= / ?file_id= (the share dialog): every link to that item this user may manage, the team's too.
        $q = $req->getQueryParams();
        [$where, $arg] = !empty($q['folder_id']) ? ['s.folder_id = ?', (int)$q['folder_id']] : (!empty($q['file_id']) ? ['s.file_id = ?', (int)$q['file_id']] : ['s.user_id = ?', $uid]);
        // Include the shared item's NAME so the list shows what's shared, not just
        // the opaque token.
        $stmt = Database::pdo()->prepare(
            'SELECT s.*, '
            . '  (SELECT name FROM users WHERE id = s.user_id) AS creator_name, '
            . '  (SELECT name FROM folders WHERE id = s.folder_id) AS folder_name, '
            . '  (SELECT name FROM files   WHERE id = s.file_id)   AS file_name, '
            . '  (SELECT COUNT(*) FROM share_selections WHERE share_id = s.id AND submitted_at IS NOT NULL) AS selection_count, '
            . "  (SELECT COUNT(*) FROM share_events WHERE share_id = s.id AND type IN ('download', 'zip')) AS download_count, "
            . "  (SELECT MAX(created_at) FROM share_events WHERE share_id = s.id AND type = 'view') AS last_view_at, "
            . '  (SELECT COUNT(*) FROM files fx WHERE s.notified_at IS NOT NULL AND fx.folder_id = s.folder_id AND fx.deleted_at IS NULL AND fx.created_at > s.notified_at) AS new_since_mail '
            . "FROM share_links s WHERE $where ORDER BY s.created_at DESC"
        );
        $stmt->execute([$arg]);
        $rows = array_values(array_filter($stmt->fetchAll(), fn($r) => self::canManage($uid, $r)));
        return Json::ok($res, ['shares' => array_map(fn($r) => $r + ['mine' => (int)$r['user_id'] === $uid], $rows)]);
    }

    public static function create(Request $req, Response $res): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $b = (array) $req->getParsedBody();
        $folder = isset($b['folder_id']) ? (int)$b['folder_id'] : null;
        $file = isset($b['file_id']) ? (int)$b['file_id'] : null;
        if (!$folder && !$file) return Json::err($res, 'folder_id or file_id required', 422);
        if (($folder && !InternalShareRoutes::accessibleFolder($uid, $folder)) || ($file && !InternalShareRoutes::accessibleFile($uid, $file))) return Json::err($res, 'Not found', 404); // only what you can open
        if (FolderRoutes::encGuard($folder, $file)) return Json::err($res, 'Verschlüsselte Ordner können nicht geteilt werden', 422, 'encrypted');

        $token = Auth::randomToken(24);
        $passwordHash = !empty($b['password']) ? password_hash((string)$b['password'], PASSWORD_BCRYPT) : null;
        $expires = !empty($b['expires_at']) ? (string)$b['expires_at'] : null;
        $allowDownload = isset($b['allow_download']) ? (int)(bool)$b['allow_download'] : 1;
        // Gallery view only makes sense for a shared folder.
        $gallery = ($folder && !empty($b['gallery'])) ? 1 : 0;
        $showInfo = isset($b['show_info']) ? (int)(bool)$b['show_info'] : 0;
        $showLabels = isset($b['show_labels']) ? (int)(bool)$b['show_labels'] : 1;
        $showNames = ($folder && !empty($b['show_names'])) ? 1 : 0;
        $cover = ($folder && !empty($b['cover_file_id'])) ? (int)$b['cover_file_id'] : null;
        $selection = ($folder && !empty($b['selection'])) ? 1 : 0;
        $selMax = self::selMax($b['selection_max'] ?? null);
        $label = self::label($b['label'] ?? null);
        if ($passwordHash === null && !empty($b['password_from'])) { // another link to the same thing keeps that link's password
            $passwordHash = self::managed($uid, (int)$b['password_from'])['password_hash'] ?? null;
        }

        $ins = Database::pdo()->prepare(
            'INSERT INTO share_links (user_id, folder_id, file_id, token, password_hash, expires_at, allow_download, gallery, show_info, show_labels, show_names, cover_file_id, selection, selection_max, lang, label) '
            . 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        $ins->execute([$uid, $folder, $file, $token, $passwordHash, $expires, $allowDownload, $gallery, $showInfo, $showLabels, $showNames, $cover, $selection, $selMax, ($b['lang'] ?? '') === 'en' ? 'en' : null, $label]);
        $id = (int)Database::pdo()->lastInsertId();

        // Optional: invite people by email. The frontend passes the fully-built
        // share URL (it knows origin + base path) plus a recipient list.
        $emails = array_values(array_filter(array_map(
            fn($e) => filter_var(trim((string)$e), FILTER_VALIDATE_EMAIL) ?: null,
            (array)($b['emails'] ?? [])
        )));
        // Frontend passes its origin+base (it can't know the token); we append.
        $base = rtrim((string)($b['share_base'] ?? ''), '/');
        $shareUrl = $base !== '' ? $base . '/s/' . $token : '';
        $sent = 0;
        if ($emails && $shareUrl) {
            $row = Database::pdo()->prepare('SELECT * FROM share_links WHERE id = ?'); $row->execute([$id]);
            $sent = self::sendInvites($uid, $emails, $shareUrl, (string)($b['message'] ?? ''), $passwordHash !== null ? (string)($b['password'] ?? '') : null, $row->fetch() ?: null);
            if ($sent) Database::pdo()->prepare('UPDATE share_links SET notified_at = NOW(), notify_emails = ? WHERE id = ?')->execute([mb_substr(implode(', ', $emails), 0, 1000), $id]);
        }

        Database::pdo()->prepare("INSERT INTO activity (user_id, kind, payload) VALUES (?, 'share_created', ?)")
            ->execute([$uid, json_encode(['share_id' => $id, 'token' => $token, 'invited' => $sent])]);

        return Json::ok($res, [
            'share' => [
                'id' => $id, 'token' => $token, 'label' => $label,
                'folder_id' => $folder, 'file_id' => $file,
                'expires_at' => $expires, 'allow_download' => (bool)$allowDownload,
                'has_password' => $passwordHash !== null, 'gallery' => (bool)$gallery,
                'show_info' => (bool)$showInfo, 'show_labels' => (bool)$showLabels, 'show_names' => (bool)$showNames,
                'selection' => (bool)$selection, 'selection_max' => $selMax,
                'invited' => $sent,
            ],
        ], 201);
    }

    /**
     * Branded share mail (Resend when set up). $newFiles = list of file names for an
     * "update" mail; null = first invite. Thumbnails only for links without a password
     * (a protected link's images can't be shown in a mail without leaking the password).
     */
    private static function sendInvites(int $uid, array $emails, string $url, string $message, ?string $password, ?array $share = null, ?array $newFiles = null): int
    {
        $pdo = Database::pdo();
        $owner = $pdo->prepare('SELECT name, email FROM users WHERE id = ?');
        $owner->execute([$uid]);
        $o = $owner->fetch() ?: ['name' => 'Jemand', 'email' => null];
        $brand = \Nyza\Brand::forUser($uid); // the sharer's Kontogruppe: own name/logo when set

        $title = 'Dateien'; $count = null; $images = []; $kind = 'files';
        if ($share) {
            if ($share['folder_id']) {
                $kind = 'folder';
                $f = $pdo->prepare('SELECT name FROM folders WHERE id = ?'); $f->execute([(int)$share['folder_id']]);
                $title = (string)($f->fetchColumn() ?: 'Ordner');
                $ids = self::folderTreeIds((int)$share['folder_id']);
                $ph = implode(',', array_fill(0, count($ids), '?'));
                $c = $pdo->prepare("SELECT COUNT(*) FROM files WHERE folder_id IN ($ph) AND deleted_at IS NULL"); $c->execute($ids);
                $count = (int)$c->fetchColumn();
                if (empty($share['password_hash'])) {
                    $im = $pdo->prepare("SELECT id FROM files WHERE folder_id IN ($ph) AND deleted_at IS NULL AND kind = 'image' ORDER BY created_at DESC LIMIT 4");
                    $im->execute($ids);
                    $apiBase = preg_replace('~/s/[^/]+$~', '', $url);
                    foreach ($im->fetchAll() as $r) $images[] = $apiBase . '/api/s/' . $share['token'] . '/file/' . (int)$r['id'] . '/thumb';
                }
            } elseif ($share['file_id']) {
                $f = $pdo->prepare('SELECT name FROM files WHERE id = ?'); $f->execute([(int)$share['file_id']]);
                $title = (string)($f->fetchColumn() ?: 'Datei'); $count = 1; $kind = 'file';
            }
        }
        // English when the link is set to English ("Seite & Mails auf Englisch"); German is the default.
        $en = ($share['lang'] ?? null) === 'en';
        $L = static fn(string $de, string $enText): string => $en ? $enText : $de;
        $expires = !empty($share['expires_at']) ? date($en ? 'j M Y' : 'd.m.Y', strtotime((string)$share['expires_at'])) : null;
        $rows = [];
        if ($kind !== 'files') $rows[] = [$kind === 'folder' ? $L('Ordner', 'Folder') : $L('Datei', 'File'), $title];
        if ($count !== null && $kind === 'folder') $rows[] = [$L('Inhalt', 'Contents'), $count === 1 ? $L('1 Datei', '1 file') : $count . $L(' Dateien', ' files')];
        $rows[] = [$L('Gültig bis', 'Available until'), $expires ?: $L('unbegrenzt', 'no end date')];
        if ($share && empty($share['allow_download'])) $rows[] = ['Download', $L('nur ansehen', 'view only')];
        if ($password) $rows[] = [$L('Passwort', 'Password'), $password];

        $isUpdate = $newFiles !== null;
        $what = $kind === 'folder' ? $L('einen Ordner', 'a folder') : ($kind === 'file' ? $L('eine Datei', 'a file') : $L('Dateien', 'files'));
        $subject = $isUpdate ? $L("Neu in „{$title}“", "New in “{$title}”") : $L("{$o['name']} hat „{$title}“ mit dir geteilt", "{$o['name']} shared “{$title}” with you");
        $headline = $isUpdate
            ? (count($newFiles) ? ($en ? "{$o['name']} uploaded " . (count($newFiles) === 1 ? 'a new file' : count($newFiles) . ' new files') : "{$o['name']} hat " . (count($newFiles) === 1 ? 'eine neue Datei' : count($newFiles) . ' neue Dateien') . " hochgeladen") : $L("Neue Versionen in „{$title}“", "New versions in “{$title}”"))
            : $L("{$o['name']} hat {$what} mit dir geteilt", "{$o['name']} shared {$what} with you");
        $intro = $isUpdate && count($newFiles)
            ? implode("\n", array_map(fn($n) => '• ' . $n, array_slice($newFiles, 0, 12))) . (count($newFiles) > 12 ? "\n… " . $L('und ', 'and ') . (count($newFiles) - 12) . $L(' weitere', ' more') : '')
            : '';
        $text = $headline . "\n\n" . ($intro !== '' ? $intro . "\n\n" : '') . (trim($message) !== '' ? $o['name'] . ': ' . trim($message) . "\n\n" : '')
              . $L('Öffnen', 'Open') . ": $url\n" . ($expires ? $L('Gültig bis', 'Available until') . " $expires\n" : '') . ($password ? $L('Passwort', 'Password') . ": $password\n" : '') . "\n— " . $brand['name'];
        $html = \Nyza\Mailer::html([
            'title' => $headline,
            'intro' => $intro,
            'message' => trim($message) !== '' ? ['from' => $o['name'], 'text' => trim($message)] : null,
            'images' => $images,
            'rows' => $rows,
            'cta_label' => $isUpdate ? $L('Neue Dateien ansehen', 'See the new files') : ($kind === 'folder' ? $L('Ordner öffnen', 'Open folder') : ($kind === 'file' ? $L('Datei öffnen', 'Open file') : $L('Dateien öffnen', 'Open files'))),
            'cta_url' => $url,
            'lang' => $en ? 'en' : 'de',
            'footer' => $L('Geteilt von ', 'Shared by ') . $o['name'] . $L(' über ', ' via ') . $brand['name'],
            'brand' => $brand['custom'] ? $brand : null,
        ]);
        $sent = 0;
        foreach ($emails as $to) {
            if (\Nyza\Mailer::send($to, $subject, $text, $o['email'] ?: null, $o['name'], $html)) $sent++;
        }
        return $sent;
    }

    /** Owner: mail the link (again) — with the list of files added since the last mail. */
    public static function notify(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $pdo = Database::pdo();
        $share = self::managed($uid, (int)$args['id']);
        if (!$share) return Json::err($res, 'Not found', 404);
        if (!\Nyza\RateLimiter::allow('share_notify:' . $uid, 30, 3600)) return Json::err($res, 'Zu viele Mails — bitte später', 429, 'rate_limited');
        $b = (array)$req->getParsedBody();
        $emails = array_values(array_unique(array_filter(array_map(
            fn($e) => filter_var(trim((string)$e), FILTER_VALIDATE_EMAIL) ?: null, (array)($b['emails'] ?? [])
        ))));
        if (!$emails) return Json::err($res, 'Bitte mindestens eine E-Mail-Adresse angeben', 422);
        $emails = array_slice($emails, 0, 20);
        $base = rtrim((string)($b['share_base'] ?? ''), '/');
        if ($base === '') return Json::err($res, 'share_base fehlt', 422);
        $url = $base . '/s/' . $share['token'];
        $newFiles = null;
        if (!empty($b['update']) && $share['folder_id'] && $share['notified_at']) {
            $newFiles = array_column(self::filesSince($share, (string)$share['notified_at']), 'name');
        } elseif (!empty($b['update'])) {
            $newFiles = [];
        }
        $sent = self::sendInvites($uid, $emails, $url, (string)($b['message'] ?? ''), null, $share, $newFiles);
        if ($sent) {
            $pdo->prepare('UPDATE share_links SET notified_at = NOW(), notify_emails = ? WHERE id = ?')
                ->execute([mb_substr(implode(', ', $emails), 0, 1000), (int)$share['id']]);
            self::logEvent((int)$share['id'], 'mailed', null, implode(', ', $emails));
        }
        return Json::ok($res, ['sent' => $sent, 'mail_configured' => \Nyza\Mailer::resend() !== null || (getenv('SMTP_HOST') ?: '') !== '']);
    }

    /** Files added to a folder share (whole tree) after $since. */
    private static function filesSince(array $share, string $since): array
    {
        $ids = self::folderTreeIds((int)$share['folder_id']);
        $ph = implode(',', array_fill(0, count($ids), '?'));
        $q = Database::pdo()->prepare("SELECT id, name FROM files WHERE folder_id IN ($ph) AND deleted_at IS NULL AND created_at > ? ORDER BY created_at DESC LIMIT 200");
        $q->execute(array_merge($ids, [$since]));
        return $q->fetchAll();
    }

    /** Edit an existing link's settings (download, gallery, password, expiry). */
    public static function update(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $id = (int)$args['id'];
        $pdo = Database::pdo();
        $share = self::managed($uid, $id);
        if (!$share) return Json::err($res, 'Not found', 404);

        $b = (array) $req->getParsedBody();
        $sets = []; $params = [];
        if (array_key_exists('allow_download', $b)) { $sets[] = 'allow_download = ?'; $params[] = (int)(bool)$b['allow_download']; }
        if (array_key_exists('gallery', $b)) { $sets[] = 'gallery = ?'; $params[] = ($share['folder_id'] && !empty($b['gallery'])) ? 1 : 0; }
        if (array_key_exists('show_info', $b)) { $sets[] = 'show_info = ?'; $params[] = (int)(bool)$b['show_info']; }
        if (array_key_exists('label', $b)) { $sets[] = 'label = ?'; $params[] = self::label($b['label']); }
        if (array_key_exists('lang', $b)) { $sets[] = 'lang = ?'; $params[] = ($b['lang'] ?? '') === 'en' ? 'en' : null; }
        if (array_key_exists('show_labels', $b)) { $sets[] = 'show_labels = ?'; $params[] = (int)(bool)$b['show_labels']; }
        if (array_key_exists('show_names', $b)) { $sets[] = 'show_names = ?'; $params[] = ($share['folder_id'] && !empty($b['show_names'])) ? 1 : 0; }
        if (array_key_exists('notify_owner', $b)) { $sets[] = 'notify_owner = ?'; $params[] = !empty($b['notify_owner']) ? 1 : 0; }
        if (array_key_exists('selection', $b)) { $sets[] = 'selection = ?'; $params[] = ($share['folder_id'] && !empty($b['selection'])) ? 1 : 0; }
        if (array_key_exists('selection_max', $b)) { $sets[] = 'selection_max = ?'; $params[] = self::selMax($b['selection_max']); }
        if (array_key_exists('cover_file_id', $b)) { $sets[] = 'cover_file_id = ?'; $params[] = !empty($b['cover_file_id']) ? (int)$b['cover_file_id'] : null; }
        if (array_key_exists('expires_at', $b)) { $sets[] = 'expires_at = ?'; $params[] = !empty($b['expires_at']) ? (string)$b['expires_at'] : null; }
        if (!empty($b['clear_password'])) { $sets[] = 'password_hash = ?'; $params[] = null; }
        elseif (array_key_exists('password', $b) && (string)$b['password'] !== '') { $sets[] = 'password_hash = ?'; $params[] = password_hash((string)$b['password'], PASSWORD_BCRYPT); }

        if ($sets) {
            $params[] = $id;
            $pdo->prepare('UPDATE share_links SET ' . implode(', ', $sets) . ' WHERE id = ?')->execute($params);
        }
        $row = self::managed($uid, $id);
        $row['has_password'] = !empty($row['password_hash']);
        return Json::ok($res, ['share' => $row]);
    }

    public static function delete(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $id = (int)$args['id'];
        if (self::managed($uid, $id)) Database::pdo()->prepare('DELETE FROM share_links WHERE id = ?')->execute([$id]);
        return Json::ok($res, ['ok' => true]);
    }

    /** Record a per-share activity event (link opened, file/zip downloaded). */
    private static function logEvent(int $shareId, string $type, ?int $fileId = null, ?string $fileName = null, ?Request $req = null): void
    {
        $ip = null; $ua = null;
        if ($req) {
            $ip = mb_substr(\Nyza\RateLimiter::clientIp($req), 0, 64);
            $line = $req->getHeaderLine('User-Agent');
            $ua = $line !== '' ? mb_substr($line, 0, 255) : null;
        }
        if ($fileName !== null) $fileName = mb_substr($fileName, 0, 255);
        try {
            Database::pdo()->prepare(
                'INSERT INTO share_events (share_id, type, file_id, file_name, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?)'
            )->execute([$shareId, mb_substr($type, 0, 16), $fileId, $fileName, $ip, $ua]);
        } catch (\Throwable $e) {}
    }

    /** Owner: per-share activity history + summary counts. */
    public static function events(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $id = (int)$args['id'];
        $pdo = Database::pdo();
        if (!self::managed($uid, $id)) return Json::err($res, 'Not found', 404);

        $stmt = $pdo->prepare(
            'SELECT id, type, file_name, ip, user_agent, created_at FROM share_events '
            . 'WHERE share_id = ? ORDER BY created_at DESC LIMIT 200'
        );
        $stmt->execute([$id]);
        $events = $stmt->fetchAll();

        $sum = $pdo->prepare(
            "SELECT "
            . "SUM(type = 'view') AS views, "
            . "SUM(type IN ('download', 'zip')) AS downloads, "
            . "COUNT(DISTINCT IF(type = 'view', ip, NULL)) AS visitors, " // one IP = one visitor, like mail tracking
            . "MIN(IF(type = 'view', created_at, NULL)) AS first_view, MAX(IF(type = 'view', created_at, NULL)) AS last_view "
            . 'FROM share_events WHERE share_id = ?'
        );
        $sum->execute([$id]);
        $s = $sum->fetch() ?: [];

        return Json::ok($res, [
            'events' => $events,
            'summary' => [
                'views' => (int)($s['views'] ?? 0),
                'downloads' => (int)($s['downloads'] ?? 0),
                'visitors' => (int)($s['visitors'] ?? 0),
                'first_view' => $s['first_view'] ?? null,
                'last_view' => $s['last_view'] ?? null,
            ],
        ]);
    }

    private static function loadByToken(string $token): ?array
    {
        $stmt = Database::pdo()->prepare('SELECT * FROM share_links WHERE token = ?');
        $stmt->execute([$token]);
        $s = $stmt->fetch();
        return $s ?: null;
    }

    private static function gate(array $share, Request $req): ?array
    {
        if ($share['expires_at'] && strtotime($share['expires_at']) < time()) {
            return ['error' => 'expired', 'status' => 410];
        }
        if ($share['password_hash']) {
            $pw = $req->getQueryParams()['p'] ?? null;
            if (!$pw) {
                $body = (array) $req->getParsedBody();
                $pw = $body['password'] ?? null;
            }
            // Every public endpoint goes through here, so cap wrong guesses per link
            // (not per IP: proxy headers can be spoofed). Checked before verifying,
            // otherwise a right guess would still get through while "blocked".
            $rl = 'share_pw:' . $share['token'];
            if ($pw && \Nyza\RateLimiter::exceeded($rl, 30, 300)) {
                return ['error' => 'rate_limited', 'status' => 429];
            }
            if (!$pw || !password_verify((string)$pw, $share['password_hash'])) {
                if ($pw) \Nyza\RateLimiter::allow($rl, 30, 300);
                return ['error' => 'password_required', 'status' => 401];
            }
        }
        return null;
    }

    public static function unlock(Request $req, Response $res, array $args): Response
    {
        // Brute-force guard: 10 password attempts / 5 min per token+IP.
        if (!\Nyza\RateLimiter::allowReq($req, 'share_unlock', 10, 300, $args['token'])) {
            return Json::err($res, 'Zu viele Versuche — bitte später erneut', 429, 'rate_limited');
        }
        $share = self::loadByToken($args['token']);
        if (!$share) return Json::err($res, 'Not found', 404);
        $err = self::gate($share, $req);
        if ($err) return Json::err($res, $err['error'], $err['status']);
        return Json::ok($res, ['ok' => true]);
    }

    public static function show(Request $req, Response $res, array $args): Response
    {
        $share = self::loadByToken($args['token']);
        if (!$share) return Json::err($res, 'Not found', 404);

        if ($share['password_hash']) {
            $err = self::gate($share, $req);
            if ($err) {
                // surface only the public meta fields
                return Json::ok($res, [
                    'requires_password' => true,
                    'expires_at' => $share['expires_at'],
                ], 401);
            }
        } else {
            if ($share['expires_at'] && strtotime($share['expires_at']) < time()) {
                return Json::ok($res, ['error' => 'expired', 'code' => 'expired', 'lang' => ($share['lang'] ?? null) === 'en' ? 'en' : 'de'], 410); // the expired page speaks the link's language
            }
        }

        $pdo = Database::pdo();
        $owner = $pdo->prepare('SELECT id, name, email, accent, logo_path FROM users WHERE id = ?');
        $owner->execute([(int)$share['user_id']]);
        $ownerRow = $owner->fetch();

        $payload = [
            'token' => $share['token'],
            'allow_download' => (bool)$share['allow_download'],
            'gallery' => !empty($share['gallery']),
            'show_info' => !empty($share['show_info']),
            'show_labels' => !isset($share['show_labels']) || !empty($share['show_labels']),
            'show_names' => !empty($share['show_names']),
            'lang' => ($share['lang'] ?? null) === 'en' ? 'en' : 'de',
            'cover_file_id' => !empty($share['cover_file_id']) ? (int)$share['cover_file_id'] : null,
            'selection' => !empty($share['selection']) && !empty($share['folder_id']),
            'selection_max' => !empty($share['selection_max']) ? (int)$share['selection_max'] : null,
            'expires_at' => $share['expires_at'],
            'owner' => $ownerRow ? [
                'id' => (int)$ownerRow['id'], 'name' => $ownerRow['name'], 'email' => $ownerRow['email'],
                'accent' => $ownerRow['accent'] ?? null, 'has_logo' => !empty($ownerRow['logo_path']),
            ] : null,
            'brand' => $ownerRow ? (function ($b) { return $b['custom'] ? ['name' => $b['name'], 'logo' => $b['logo'], 'logo_dark' => $b['logo_dark']] : null; })(\Nyza\Brand::forUser((int)$ownerRow['id'])) : null,
        ];

        if ($share['folder_id']) {
            $f = $pdo->prepare('SELECT id, name, kind FROM folders WHERE id = ?');
            $f->execute([(int)$share['folder_id']]);
            $folder = $f->fetch();

            // Direct children only for the top level — subfolders are
            // browsed separately (GET .../folder/{fid}) instead of every
            // nested file being dumped into one flat list with no structure.
            $files = $pdo->prepare('SELECT id, name, kind, size, mime_type, hue, label, taken_at, created_at, has_poster FROM files WHERE folder_id = ? AND deleted_at IS NULL ORDER BY created_at DESC');
            $files->execute([(int)$share['folder_id']]);
            $totals = self::treeTotals((int)$share['folder_id']); // whole tree, for the header summary

            $payload['folder'] = $folder ?: null;
            $payload['files'] = $files->fetchAll();
            $payload['subfolders'] = self::subfolders((int)$share['folder_id']);
            $payload['total_files'] = $totals['item_count'];
            $payload['total_size'] = $totals['total_size'];
        } elseif ($share['file_id']) {
            $f = $pdo->prepare('SELECT id, name, kind, size, mime_type, hue, label, taken_at, created_at, has_poster FROM files WHERE id = ?');
            $f->execute([(int)$share['file_id']]);
            $payload['file'] = $f->fetch() ?: null;
        }

        $pdo->prepare('UPDATE share_links SET view_count = view_count + 1 WHERE id = ?')->execute([(int)$share['id']]);
        self::logEvent((int)$share['id'], 'view', null, null, $req);
        return Json::ok($res, $payload);
    }

    /** Browse one level into a subfolder of a folder share (Drive-style
     *  navigation instead of dumping the whole subtree into one flat list). */
    public static function browseFolder(Request $req, Response $res, array $args): Response
    {
        $share = self::loadByToken($args['token']);
        if (!$share) return Json::err($res, 'Not found', 404);
        if (!$share['folder_id']) return Json::err($res, 'Not a folder share', 400);
        $err = self::gate($share, $req);
        if ($err) return Json::err($res, $err['error'], $err['status']);

        $fid = (int)$args['fid'];
        $ids = self::folderTreeIds((int)$share['folder_id']);
        if (!in_array($fid, $ids, true)) return Json::err($res, 'Forbidden', 403);

        $pdo = Database::pdo();
        $f = $pdo->prepare('SELECT id, name, kind FROM folders WHERE id = ?');
        $f->execute([$fid]);
        $folder = $f->fetch();

        $files = $pdo->prepare('SELECT id, name, kind, size, mime_type, hue, label, taken_at, created_at, has_poster FROM files WHERE folder_id = ? AND deleted_at IS NULL ORDER BY created_at DESC');
        $files->execute([$fid]);

        return Json::ok($res, [
            'folder' => $folder ?: null,
            'subfolders' => self::subfolders($fid),
            'files' => $files->fetchAll(),
        ]);
    }

    public static function downloadZip(Request $req, Response $res, array $args): Response
    {
        $share = self::loadByToken($args['token']);
        if (!$share) return Json::err($res, 'Not found', 404);
        if (!$share['allow_download']) return Json::err($res, 'Download disabled', 403);
        $err = self::gate($share, $req);
        if ($err) return Json::err($res, $err['error'], $err['status']);
        if (!$share['folder_id']) return Json::err($res, 'Single file — use file endpoint', 400);

        // Optional ?folder=<id> → only that subfolder (where the visitor is),
        // which must lie inside the shared tree.
        $root = (int)$share['folder_id'];
        $sub = (int)($req->getQueryParams()['folder'] ?? 0);
        if ($sub > 0 && $sub !== $root) {
            if (!in_array($sub, self::folderTreeIds($root), true)) return Json::err($res, 'Not found', 404);
            $root = $sub;
        }
        $ids = self::folderTreeIds($root);
        $place = implode(',', array_fill(0, count($ids), '?'));
        $pdo = Database::pdo();
        $files = $pdo->prepare("SELECT * FROM files WHERE folder_id IN ($place) AND deleted_at IS NULL");
        $files->execute($ids);
        $rows = $files->fetchAll();
        if (!$rows) return Json::err($res, 'No files', 404);

        // Keep the subfolder structure inside the ZIP (path relative to $root).
        $fs = $pdo->prepare("SELECT id, parent_id, name FROM folders WHERE id IN ($place)");
        $fs->execute($ids);
        $byId = [];
        foreach ($fs->fetchAll() as $f) $byId[(int)$f['id']] = $f;
        $pathOf = static function (int $id) use ($byId, $root): string {
            $parts = [];
            for ($i = 0; $id !== $root && isset($byId[$id]) && $i < 100; $i++) {
                array_unshift($parts, str_replace(['/', '\\'], '-', (string)$byId[$id]['name']));
                $id = (int)$byId[$id]['parent_id'];
            }
            return $parts ? implode('/', $parts) . '/' : '';
        };
        $zipName = isset($byId[$root]) ? (string)$byId[$root]['name'] : 'share-' . substr($share['token'], 0, 8);

        // Optional ?ids=1,2,3 → only zip the selected files (customer selection).
        $idsParam = (string)($req->getQueryParams()['ids'] ?? '');
        if ($idsParam !== '') {
            $want = array_flip(array_filter(array_map('intval', explode(',', $idsParam))));
            $rows = array_values(array_filter($rows, static fn($r) => isset($want[(int)$r['id']])));
            if (!$rows) return Json::err($res, 'No files', 404);
        }

        $members = [];
        foreach ($rows as $r) {
            $members[] = ['path' => Storage::abs($r['storage_path']), 'name' => $pathOf((int)$r['folder_id']) . $r['name']];
        }
        self::logEvent((int)$share['id'], 'zip', null, null, $req);
        \Nyza\ZipStreamer::emit($members, $zipName . '.zip');
        return $res; // unreachable — emit() exits after streaming
    }

    public static function downloadFile(Request $req, Response $res, array $args): Response
    {
        $share = self::loadByToken($args['token']);
        if (!$share) return Json::err($res, 'Not found', 404);
        if (!$share['allow_download']) return Json::err($res, 'Download disabled', 403);
        $err = self::gate($share, $req);
        if ($err) return Json::err($res, $err['error'], $err['status']);

        $fileId = (int)$args['id'];
        $pdo = Database::pdo();

        if ($share['file_id'] && (int)$share['file_id'] !== $fileId) {
            return Json::err($res, 'Forbidden', 403);
        }
        if ($share['folder_id']) {
            $ids = self::folderTreeIds((int)$share['folder_id']);
            $place = implode(',', array_fill(0, count($ids), '?'));
            $check = $pdo->prepare("SELECT 1 FROM files WHERE id = ? AND folder_id IN ($place)");
            $check->execute(array_merge([$fileId], $ids));
            if (!$check->fetch()) return Json::err($res, 'Forbidden', 403);
        }

        $stmt = $pdo->prepare('SELECT * FROM files WHERE id = ? AND deleted_at IS NULL');
        $stmt->execute([$fileId]);
        $file = $stmt->fetch();
        if (!$file) return Json::err($res, 'Not found', 404);

        // A player fetches a video in pieces; only the first piece counts as one download.
        if (!preg_match('/bytes=0*[1-9]/', $req->getHeaderLine('Range'))) {
            self::logEvent((int)$share['id'], 'download', $fileId, (string)$file['name'], $req);
        }

        // Inline by default so the MediaViewer can preview images/video/PDF in
        // place; force a download only when ?dl=1 is present (the explicit
        // "Download" buttons append it).
        $download = isset($req->getQueryParams()['dl']);
        return FileRoutes::stream($res, $file, $download);
    }
}
