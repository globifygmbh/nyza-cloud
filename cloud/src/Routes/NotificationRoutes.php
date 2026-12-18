<?php
declare(strict_types=1);

namespace Nyza\Routes;

use Nyza\CompanyContext;
use Nyza\Database;
use Nyza\Json;
use Nyza\Mailer;
use Nyza\Middleware\AuthMiddleware;
use Psr\Http\Message\ResponseInterface as Response;
use Psr\Http\Message\ServerRequestInterface as Request;
use Slim\App;

/**
 * The bell in the top bar. Built from data that exists anyway, no own event log: the FIRST open
 * and the FIRST download of each share link (later ones are noise), invoices due within 2 days
 * and overdue invoices. Unread = newer than the last time the bell was opened.
 */
final class NotificationRoutes
{
    public static function mount(App $app): void
    {
        $app->get('/api/notifications', [self::class, 'list'])->add(new AuthMiddleware());
        $app->post('/api/notifications/seen', [self::class, 'seen'])->add(new AuthMiddleware());
        $app->get('/api/watched-folders', [self::class, 'watched'])->add(new AuthMiddleware());
        $app->post('/api/folders/{id:[0-9]+}/watch', [self::class, 'watch'])->add(new AuthMiddleware());
    }

    public static function list(Request $req, Response $res): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $seen = Mailer::kv('notif_seen:' . $uid) ?? '1970-01-01 00:00:00';
        $items = array_map(static fn($i) => $i + ['unread' => $i['at'] > $seen], self::items($uid, date('Y-m-d')));
        return Json::ok($res, ['items' => $items, 'unread' => count(array_filter($items, static fn($i) => $i['unread']))]);
    }

    public static function seen(Request $req, Response $res): Response
    {
        Mailer::kvSet('notif_seen:' . (int)$req->getAttribute('uid'), gmdate('Y-m-d H:i:s'));
        return Json::ok($res, ['ok' => true]);
    }

    public static function watched(Request $req, Response $res): Response
    {
        $s = Database::pdo()->prepare('SELECT folder_id FROM folder_watches WHERE user_id = ?');
        $s->execute([(int)$req->getAttribute('uid')]);
        return Json::ok($res, ['ids' => array_map('intval', $s->fetchAll(\PDO::FETCH_COLUMN))]);
    }

    /** {"on": true|false}: start or stop watching a folder the user can read. */
    public static function watch(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $fid = (int)$args['id'];
        if (!InternalShareRoutes::accessibleFolder($uid, $fid)) return Json::err($res, 'Not found', 404);
        $on = !empty(((array)$req->getParsedBody())['on']);
        $pdo = Database::pdo();
        if ($on) $pdo->prepare('INSERT IGNORE INTO folder_watches (user_id, folder_id, pushed_until) VALUES (?, ?, NOW())')->execute([$uid, $fid]);
        else $pdo->prepare('DELETE FROM folder_watches WHERE user_id = ? AND folder_id = ?')->execute([$uid, $fid]);
        return Json::ok($res, ['watching' => $on]);
    }

    /**
     * New files in watched folders (and their subfolders) since the watch started, newer than $from (UTC),
     * grouped per folder and day: [['folder_id', 'name', 'count', 'at'], …]. Your own uploads in the app don't count.
     */
    public static function watchedNew(int $uid, string $from, array $fromByFolder = []): array
    {
        $pdo = Database::pdo();
        $w = $pdo->prepare('SELECT w.folder_id, w.since, f.name, f.user_id AS owner FROM folder_watches w JOIN folders f ON f.id = w.folder_id AND f.deleted_at IS NULL WHERE w.user_id = ?');
        $w->execute([$uid]);
        $out = [];
        foreach ($w->fetchAll() as $row) {
            // The watched folder plus everything below it (one query for the owner's tree).
            $all = $pdo->prepare('SELECT id, parent_id FROM folders WHERE user_id = ? AND deleted_at IS NULL');
            $all->execute([(int)$row['owner']]);
            $kids = [];
            foreach ($all->fetchAll() as $f) $kids[(int)($f['parent_id'] ?? 0)][] = (int)$f['id'];
            $ids = [(int)$row['folder_id']];
            for ($i = 0; $i < count($ids) && $i < 5000; $i++) foreach ($kids[$ids[$i]] ?? [] as $k) $ids[] = $k;
            $q = $pdo->prepare('SELECT DATE(created_at) AS d, COUNT(*) AS n, MAX(created_at) AS at FROM files WHERE folder_id IN (' . implode(',', $ids) . ') '
                . 'AND deleted_at IS NULL AND created_at > ? AND created_at > ? AND NOT (user_id = ? AND upload_link_id IS NULL AND uploader_name IS NULL) GROUP BY DATE(created_at)');
            $q->execute([$row['since'], max($from, $fromByFolder[(int)$row['folder_id']] ?? $from), $uid]);
            foreach ($q->fetchAll() as $g) $out[] = ['folder_id' => (int)$row['folder_id'], 'name' => (string)$row['name'], 'count' => (int)$g['n'], 'at' => (string)$g['at']];
        }
        return $out;
    }

    /** Newest first, at most 60. 'at' is when the item became relevant, in UTC like the DB timestamps ('Y-m-d H:i:s'). */
    public static function items(int $uid, string $today): array
    {
        $pdo = Database::pdo();
        $items = [];

        $s = $pdo->prepare(
            "SELECT x.share_id, x.kind, x.at, COALESCE(fo.name, fi.name) AS name, s.label FROM ("
            . " SELECT e.share_id, IF(e.type = 'view', 'open', 'download') AS kind, MIN(e.created_at) AS at FROM share_events e"
            . " JOIN share_links l ON l.id = e.share_id AND l.user_id = ?"
            . " WHERE e.type IN ('view', 'download', 'zip') GROUP BY e.share_id, kind"
            . ") x JOIN share_links s ON s.id = x.share_id LEFT JOIN folders fo ON fo.id = s.folder_id LEFT JOIN files fi ON fi.id = s.file_id"
            . " WHERE x.at >= ?"
        );
        $s->execute([$uid, date('Y-m-d', strtotime($today . ' -30 days'))]);
        foreach ($s->fetchAll() as $r) {
            $name = '„' . ($r['name'] ?? 'Link') . ($r['label'] ? ' · ' . $r['label'] : '') . '“';
            $items[] = [
                'kind' => $r['kind'], 'at' => (string)$r['at'], 'link' => ['type' => 'share', 'id' => (int)$r['share_id']],
                'title' => $r['kind'] === 'open' ? $name . ' wurde zum ersten Mal geöffnet' : 'Erster Download aus ' . $name,
            ];
        }

        foreach (self::watchedNew($uid, gmdate('Y-m-d H:i:s', strtotime($today . ' -30 days'))) as $g) {
            $items[] = [
                'kind' => 'watch', 'at' => $g['at'], 'link' => ['type' => 'folder', 'id' => $g['folder_id']],
                'title' => $g['count'] . ($g['count'] === 1 ? ' neue Datei' : ' neue Dateien') . ' in „' . $g['name'] . '“',
            ];
        }

        $s = $pdo->prepare("SELECT e.share_id, e.file_name, e.created_at, COALESCE(fo.name, fi.name) AS name, l.label FROM share_events e JOIN share_links l ON l.id = e.share_id AND l.user_id = ? "
            . "LEFT JOIN folders fo ON fo.id = l.folder_id LEFT JOIN files fi ON fi.id = l.file_id WHERE e.type = 'extend_req' AND e.created_at >= ? AND (l.expires_at IS NOT NULL AND l.expires_at < NOW())");
        $s->execute([$uid, date('Y-m-d', strtotime($today . ' -30 days'))]);
        foreach ($s->fetchAll() as $r) { // only while the link is still expired: once extended, the request is done
            $items[] = [
                'kind' => 'extend', 'at' => (string)$r['created_at'], 'link' => ['type' => 'share', 'id' => (int)$r['share_id']],
                'title' => ($r['file_name'] ?: 'Jemand') . ' bittet, „' . ($r['name'] ?? 'Link') . ($r['label'] ? ' · ' . $r['label'] : '') . '“ zu verlängern',
            ];
        }

        $s = $pdo->prepare(
            "SELECT d.id, d.number, d.doc_date, d.company_id, d.gross, c.name AS client FROM documents d LEFT JOIN contacts c ON c.id = d.contact_id "
            . "WHERE d.user_id = ? AND d.type = 'invoice' AND d.status <> 'draft' AND d.paid_at IS NULL AND d.doc_date IS NOT NULL"
        );
        $s->execute([$uid]);
        $terms = []; // company_id → payment term, one lookup per company
        foreach ($s->fetchAll() as $d) {
            $cid = (int)($d['company_id'] ?? 0);
            $terms[$cid] ??= $cid > 0 ? CompanyContext::paymentTermDays($cid) : 14;
            $due = date('Y-m-d', strtotime(substr((string)$d['doc_date'], 0, 10) . ' +' . $terms[$cid] . ' days'));
            $soon = date('Y-m-d', strtotime($due . ' -2 days'));
            if ($today < $soon) continue;
            $overdue = $due < $today;
            $who = $d['client'] ? ' · ' . $d['client'] : '';
            $amount = number_format((float)$d['gross'], 2, ',', '.') . ' €';
            $items[] = [
                'kind' => $overdue ? 'overdue' : 'due',
                'at' => gmdate('Y-m-d H:i:s', strtotime(($overdue ? date('Y-m-d', strtotime($due . ' +1 day')) : $soon) . ' 00:00:00')), // local midnight → UTC
                'link' => ['type' => 'invoice', 'id' => (int)$d['id']],
                'title' => 'Rechnung ' . $d['number'] . ($overdue ? ' ist überfällig' : ($due === $today ? ' ist heute fällig' : ' ist am ' . date('d.m.', strtotime($due)) . ' fällig')),
                'detail' => $amount . $who,
            ];
        }

        usort($items, static fn($a, $b) => strcmp($b['at'], $a['at']));
        return array_slice($items, 0, 60);
    }
}
