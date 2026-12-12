<?php
declare(strict_types=1);

namespace Nyza\Routes;

use Nyza\Database;
use Nyza\WorkspaceContext;
use Nyza\Json;
use Nyza\Middleware\AuthMiddleware;
use Psr\Http\Message\ResponseInterface as Response;
use Psr\Http\Message\ServerRequestInterface as Request;
use Slim\App;
use Slim\Routing\RouteCollectorProxy;

final class TaskRoutes
{
    public static function mount(App $app): void
    {
        $app->group('/api/tasks', function (RouteCollectorProxy $g) {
            $g->get('',              [self::class, 'list']);
            $g->get('/archived',     [self::class, 'archived']);
            $g->post('',             [self::class, 'create']);
            $g->patch('/{id}',       [self::class, 'update']);
            $g->post('/{id}/done',   [self::class, 'done']);
            $g->post('/{id}/restore',[self::class, 'restore']);
            $g->patch('/{id}/items/{itemId}', [self::class, 'tickItem']);
            $g->delete('/{id}',      [self::class, 'delete']);
        })->add(new AuthMiddleware());
    }

    public static function list(Request $req, Response $res): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $qp = $req->getQueryParams();
        $pdo = Database::pdo();

        $wid = WorkspaceContext::of($uid);

        // Purge archived tasks older than a week (this group only) before listing.
        $pdo->prepare('DELETE FROM tasks WHERE workspace_id = ? AND archived_at IS NOT NULL AND archived_at < (NOW() - INTERVAL 7 DAY)')
            ->execute([$wid]);

        // Shared board — but only within the caller's Kontogruppe.
        $where = 't.archived_at IS NULL AND t.workspace_id = ?';
        $params = [$wid];
        if (!empty($qp['assignee'])) { $where .= ' AND t.assignee_id = ?'; $params[] = (int)$qp['assignee']; }
        if (!empty($qp['owner']))    { $where .= ' AND t.user_id = ?';     $params[] = (int)$qp['owner']; }
        if (!empty($qp['mine']))     { $where .= ' AND (t.assignee_id = ? OR t.user_id = ?)'; $params[] = $uid; $params[] = $uid; }
        $stmt = $pdo->prepare(
            'SELECT t.*, cu.name AS created_by_name, au.name AS assignee_name, ct.name AS contact_name FROM tasks t '
            . 'LEFT JOIN users cu ON cu.id = t.user_id LEFT JOIN users au ON au.id = t.assignee_id LEFT JOIN contacts ct ON ct.id = t.contact_id '
            . "WHERE $where ORDER BY (t.due_date IS NULL), t.due_date ASC, t.priority DESC, t.id DESC"
        );
        $stmt->execute($params);
        return Json::ok($res, ['tasks' => self::shapeAll($stmt->fetchAll())]);
    }

    public static function archived(Request $req, Response $res): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $stmt = Database::pdo()->prepare(
            'SELECT t.*, cu.name AS created_by_name, au.name AS assignee_name, ct.name AS contact_name FROM tasks t '
            . 'LEFT JOIN users cu ON cu.id = t.user_id LEFT JOIN users au ON au.id = t.assignee_id LEFT JOIN contacts ct ON ct.id = t.contact_id '
            . 'WHERE t.archived_at IS NOT NULL AND t.workspace_id = ? ORDER BY t.archived_at DESC'
        );
        $stmt->execute([WorkspaceContext::of($uid)]);
        return Json::ok($res, ['tasks' => self::shapeAll($stmt->fetchAll())]);
    }

    public static function create(Request $req, Response $res): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $b = (array) $req->getParsedBody();

        $title = trim((string)($b['title'] ?? ''));
        if ($title === '') return Json::err($res, 'Titel erforderlich', 422);
        if (mb_strlen($title) > 500) $title = mb_substr($title, 0, 500);

        $notes = isset($b['notes']) && $b['notes'] !== null ? (string)$b['notes'] : null;

        $due = self::parseDue($b, $hasDueErr);
        if ($hasDueErr) return Json::err($res, 'Ungültiges Datum', 422);

        $dueTime = self::parseTime($b, $hasTimeErr);
        if ($hasTimeErr) return Json::err($res, 'Ungültige Uhrzeit', 422);
        if ($due === null) $dueTime = null; // a time without a date makes no sense

        $priority = self::clampPriority($b['priority'] ?? 1);
        $wid = WorkspaceContext::of($uid);
        $assignee = self::validUser($b['assignee_id'] ?? null, $wid);

        $stmt = Database::pdo()->prepare(
            'INSERT INTO tasks (user_id, workspace_id, title, notes, due_date, due_time, priority, assignee_id, contact_id, repeat_rule) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        $stmt->execute([$uid, $wid, $title, $notes, $due, $dueTime, $priority, $assignee, ContactRoutes::accessibleId($uid, $b['contact_id'] ?? null), self::repeatRule($b['repeat_rule'] ?? null)]);
        $id = (int)Database::pdo()->lastInsertId();
        if (isset($b['items'])) self::saveItems($id, $b['items']);
        return Json::ok($res, ['task' => self::shapeAll([self::fetchOne($uid, $id)])[0]], 201);
    }

    public static function update(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $id = (int)$args['id'];
        $row = self::fetchOne($uid, $id);
        if (!$row) return Json::err($res, 'Not found', 404);

        $b = (array) $req->getParsedBody();
        $sets = [];
        $params = [];

        if (array_key_exists('title', $b)) {
            $title = trim((string)$b['title']);
            if ($title === '') return Json::err($res, 'Titel erforderlich', 422);
            if (mb_strlen($title) > 500) $title = mb_substr($title, 0, 500);
            $sets[] = 'title = ?';
            $params[] = $title;
        }
        if (array_key_exists('notes', $b)) {
            $sets[] = 'notes = ?';
            $params[] = ($b['notes'] !== null && $b['notes'] !== '') ? (string)$b['notes'] : null;
        }
        if (array_key_exists('due_date', $b)) {
            $due = self::parseDue($b, $hasDueErr);
            if ($hasDueErr) return Json::err($res, 'Ungültiges Datum', 422);
            $sets[] = 'due_date = ?';
            $params[] = $due;
            // Dropping the date clears any time too.
            if ($due === null) { $sets[] = 'due_time = ?'; $params[] = null; }
        }
        if (array_key_exists('due_time', $b)) {
            $dueTime = self::parseTime($b, $hasTimeErr);
            if ($hasTimeErr) return Json::err($res, 'Ungültige Uhrzeit', 422);
            $sets[] = 'due_time = ?';
            $params[] = $dueTime;
        }
        if (array_key_exists('priority', $b)) {
            $sets[] = 'priority = ?';
            $params[] = self::clampPriority($b['priority']);
        }
        if (array_key_exists('assignee_id', $b)) {
            $sets[] = 'assignee_id = ?';
            $params[] = self::validUser($b['assignee_id'], WorkspaceContext::of($uid));
        }
        if (array_key_exists('contact_id', $b)) {
            $sets[] = 'contact_id = ?';
            $params[] = ContactRoutes::accessibleId($uid, $b['contact_id']);
        }
        if (array_key_exists('repeat_rule', $b)) {
            $sets[] = 'repeat_rule = ?';
            $params[] = self::repeatRule($b['repeat_rule']);
        }
        if (array_key_exists('items', $b)) self::saveItems($id, $b['items']);

        if ($sets) {
            $sets[] = 'updated_at = CURRENT_TIMESTAMP';
            $sql = 'UPDATE tasks SET ' . implode(', ', $sets) . ' WHERE id = ?';
            $params[] = $id;
            Database::pdo()->prepare($sql)->execute($params);
        }
        return Json::ok($res, ['task' => self::shapeAll([self::fetchOne($uid, $id)])[0]]);
    }

    /** Tick (or untick) one sub-item: sets it explicitly, so two people ticking the same list don't undo each other. */
    public static function tickItem(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $id = (int)$args['id'];
        if (!self::fetchOne($uid, $id)) return Json::err($res, 'Not found', 404);
        $done = !empty(((array)$req->getParsedBody())['done']) ? 1 : 0;
        Database::pdo()->prepare('UPDATE task_items SET done = ? WHERE id = ? AND task_id = ?')->execute([$done, (int)$args['itemId'], $id]);
        return Json::ok($res, ['task' => self::shapeAll([self::fetchOne($uid, $id)])[0]]);
    }

    public static function done(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $id = (int)$args['id'];
        $row = self::fetchOne($uid, $id);
        if (!$row) return Json::err($res, 'Not found', 404);

        Database::pdo()->prepare(
            'UPDATE tasks SET done_at = CURRENT_TIMESTAMP, archived_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?'
        )->execute([$id]);
        $next = $row['done_at'] === null && !empty($row['repeat_rule']) ? self::repeatNext($row) : null;
        return Json::ok($res, ['task' => self::shapeAll([self::fetchOne($uid, $id)])[0], 'next_id' => $next]);
    }

    public static function restore(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $id = (int)$args['id'];
        if (!self::fetchOne($uid, $id)) return Json::err($res, 'Not found', 404);

        Database::pdo()->prepare(
            'UPDATE tasks SET done_at = NULL, archived_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?'
        )->execute([$id]);
        return Json::ok($res, ['task' => self::shapeAll([self::fetchOne($uid, $id)])[0]]);
    }

    public static function delete(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $id = (int)$args['id'];
        if (!self::fetchOne($uid, $id)) return Json::err($res, 'Not found', 404);

        Database::pdo()->prepare('DELETE FROM tasks WHERE id = ?')->execute([$id]);
        return Json::ok($res, ['ok' => true]);
    }

    /** 'daily' | 'weekly' | 'monthly' | 'yearly', else null. */
    private static function repeatRule($v): ?string
    {
        return in_array($v, ['daily', 'weekly', 'monthly', 'yearly'], true) ? $v : null;
    }

    /** First due date after $from by $rule that isn't in the past (a late tick doesn't create an overdue copy). */
    public static function nextDue(string $from, string $rule, string $today): string
    {
        $step = ['daily' => '+1 day', 'weekly' => '+1 week', 'monthly' => '+1 month', 'yearly' => '+1 year'][$rule];
        $d = new \DateTimeImmutable($from);
        do { $d = $d->modify($step); } while ($d->format('Y-m-d') < $today);
        return $d->format('Y-m-d');
    }

    /** A repeating task was ticked: the next one, same details, sub-items unticked. Returns its id. */
    private static function repeatNext(array $t): int
    {
        $pdo = Database::pdo();
        $today = date('Y-m-d');
        $pdo->prepare('INSERT INTO tasks (user_id, workspace_id, title, notes, due_date, due_time, priority, assignee_id, contact_id, repeat_rule) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
            ->execute([(int)$t['user_id'], $t['workspace_id'], $t['title'], $t['notes'], self::nextDue($t['due_date'] ?: $today, $t['repeat_rule'], $today),
                $t['due_time'], (int)$t['priority'], $t['assignee_id'], $t['contact_id'], $t['repeat_rule']]);
        $newId = (int)$pdo->lastInsertId();
        $pdo->prepare('INSERT INTO task_items (task_id, text, done, sort_order) SELECT ?, text, 0, sort_order FROM task_items WHERE task_id = ?')->execute([$newId, (int)$t['id']]);
        return $newId;
    }

    /** Replace a task's sub-items with [{text, done}] (empty texts dropped), keeping the given order. */
    private static function saveItems(int $taskId, $items): void
    {
        $pdo = Database::pdo();
        $pdo->prepare('DELETE FROM task_items WHERE task_id = ?')->execute([$taskId]);
        $ins = $pdo->prepare('INSERT INTO task_items (task_id, text, done, sort_order) VALUES (?, ?, ?, ?)');
        $n = 0;
        foreach (is_array($items) ? $items : [] as $it) {
            $text = trim((string)(is_array($it) ? ($it['text'] ?? '') : $it));
            if ($text === '' || $n >= 500) continue;
            $ins->execute([$taskId, mb_substr($text, 0, 5000), !empty($it['done']) ? 1 : 0, $n++]);
        }
    }

    /** Shape rows with their sub-items (one query for all). */
    private static function shapeAll(array $rows): array
    {
        $items = [];
        if ($rows) {
            $ids = array_map(static fn($r) => (int)$r['id'], $rows);
            $s = Database::pdo()->prepare('SELECT id, task_id, text, done FROM task_items WHERE task_id IN (' . implode(',', array_fill(0, count($ids), '?')) . ') ORDER BY sort_order, id');
            $s->execute($ids);
            foreach ($s->fetchAll() as $it) $items[(int)$it['task_id']][] = ['id' => (int)$it['id'], 'text' => $it['text'], 'done' => (bool)$it['done']];
        }
        return array_map(static fn($r) => self::shape($r) + ['items' => $items[(int)$r['id']] ?? []], $rows);
    }

    /**
     * Read the body's `due_date`: '' or null → NULL, a YYYY-MM-DD string → as-is.
     * Sets $err to true on a malformed (non-empty, non-matching) value.
     */
    private static function parseDue(array $b, ?bool &$err): ?string
    {
        $err = false;
        $v = $b['due_date'] ?? null;
        if ($v === null || $v === '') return null;
        $v = (string)$v;
        if (!preg_match('/^\d{4}-\d{2}-\d{2}$/', $v)) {
            $err = true;
            return null;
        }
        return $v;
    }

    /**
     * Read the body's `due_time`: '' or null → NULL, an HH:MM(:SS) string →
     * normalised to HH:MM:SS. Sets $err on a malformed non-empty value.
     */
    private static function parseTime(array $b, ?bool &$err): ?string
    {
        $err = false;
        $v = $b['due_time'] ?? null;
        if ($v === null || $v === '') return null;
        $v = (string)$v;
        if (!preg_match('/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/', $v)) {
            $err = true;
            return null;
        }
        return strlen($v) === 5 ? $v . ':00' : $v;
    }

    /** Cast to int and clamp into the 0..2 priority range. */
    private static function clampPriority($v): int
    {
        $p = (int)$v;
        if ($p < 0) return 0;
        if ($p > 2) return 2;
        return $p;
    }

    /** Validate an assignee is an existing user in the same Kontogruppe, else null. */
    private static function validUser($v, int $workspaceId): ?int
    {
        if ($v === null || $v === '' || (int)$v <= 0) return null;
        return WorkspaceContext::userIn((int)$v, $workspaceId) ? (int)$v : null;
    }

    /**
     * Fetch a task the caller is allowed to touch. update/done/restore/delete all
     * gate on this, so confining it to the caller's Kontogruppe secures them all.
     */
    private static function fetchOne(int $uid, int $id): ?array
    {
        $stmt = Database::pdo()->prepare(
            'SELECT t.*, cu.name AS created_by_name, au.name AS assignee_name, ct.name AS contact_name FROM tasks t '
            . 'LEFT JOIN users cu ON cu.id = t.user_id LEFT JOIN users au ON au.id = t.assignee_id LEFT JOIN contacts ct ON ct.id = t.contact_id '
            . 'WHERE t.id = ? AND t.workspace_id = ?'
        );
        $stmt->execute([$id, WorkspaceContext::of($uid)]);
        $t = $stmt->fetch();
        return $t ?: null;
    }

    private static function shape(array $row): array
    {
        return [
            'id'          => (int)$row['id'],
            'title'       => $row['title'],
            'notes'       => $row['notes'],
            'due_date'    => $row['due_date'],
            'due_time'    => $row['due_time'] ?? null,
            'priority'    => (int)$row['priority'],
            'done_at'     => $row['done_at'],
            'archived_at' => $row['archived_at'],
            'created_at'  => $row['created_at'],
            'assignee_id' => isset($row['assignee_id']) && $row['assignee_id'] !== null ? (int)$row['assignee_id'] : null,
            'assignee_name' => $row['assignee_name'] ?? null,
            'contact_id' => isset($row['contact_id']) && $row['contact_id'] !== null ? (int)$row['contact_id'] : null,
            'contact_name' => $row['contact_name'] ?? null,
            'created_by'  => isset($row['user_id']) ? (int)$row['user_id'] : null,
            'created_by_name' => $row['created_by_name'] ?? null,
            'repeat_rule' => $row['repeat_rule'] ?? null,
        ];
    }
}
