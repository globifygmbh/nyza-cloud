<?php
declare(strict_types=1);

namespace Nyza\Routes;

use Nyza\CompanyContext;
use Nyza\WorkspaceContext;
use Nyza\Database;
use Nyza\Json;
use Nyza\Middleware\AuthMiddleware;
use Psr\Http\Message\ResponseInterface as Response;
use Psr\Http\Message\ServerRequestInterface as Request;
use Slim\App;
use Slim\Routing\RouteCollectorProxy;

/**
 * Contacts / CRM. A single contact entity that can be flagged as a customer
 * (is_customer) — no separate customer record. Time tracking and accounting
 * reference these rows as their "Kunde".
 *
 * Scoped by company (same company_members model as the rest of Buchhaltung —
 * see CompanyContext) so a team member only sees contacts for a company
 * they've actually been granted access to. Legacy rows with no company_id
 * (from before this scoping existed) stay visible to everyone as a safety
 * net rather than silently disappearing.
 */
final class ContactRoutes
{
    private const KINDS = ['person', 'company'];

    public static function mount(App $app): void
    {
        $app->group('/api/contacts', function (RouteCollectorProxy $g) {
            $g->get('',        [self::class, 'list']);
            $g->post('',       [self::class, 'create']);
            $g->get('/{id}',   [self::class, 'show']);
            $g->get('/{id}/overview', [self::class, 'overview']);
            $g->patch('/{id}', [self::class, 'update']);
            $g->delete('/{id}',[self::class, 'delete']);
        })->add(new AuthMiddleware());
    }

    public static function list(Request $req, Response $res): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $cid = CompanyContext::active($req, $uid);
        $qp = $req->getQueryParams();
        $pdo = Database::pdo();

        $where = 'c.company_id = ?';
        $params = [$cid];
        if (isset($qp['customers'])) { $where .= ' AND c.is_customer = 1'; }
        if (!empty($qp['q'])) {
            $like = '%' . str_replace(['%', '_'], ['\%', '\_'], (string)$qp['q']) . '%';
            $where .= " AND (c.name LIKE ? ESCAPE '\\\\' OR c.email LIKE ? ESCAPE '\\\\' OR c.contact_person LIKE ? ESCAPE '\\\\')";
            $params[] = $like; $params[] = $like; $params[] = $like;
        }
        $stmt = $pdo->prepare("SELECT c.*, u.name AS created_by_name FROM contacts c LEFT JOIN users u ON u.id = c.user_id WHERE $where ORDER BY c.is_customer DESC, c.name ASC");
        $stmt->execute($params);
        return Json::ok($res, ['contacts' => array_map([self::class, 'shape'], $stmt->fetchAll())]);
    }

    public static function show(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $cid = CompanyContext::active($req, $uid);
        $c = self::fetchOne($cid, (int)$args['id']);
        if (!$c) return Json::err($res, 'Not found', 404);
        return Json::ok($res, ['contact' => self::shape($c)]);
    }

    public static function create(Request $req, Response $res): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $cid = CompanyContext::active($req, $uid);
        $b = (array) $req->getParsedBody();
        $name = trim((string)($b['name'] ?? ''));
        if ($name === '') return Json::err($res, 'Name erforderlich', 422);

        $f = self::fields($b, true);
        $cols = array_keys($f);
        $place = implode(', ', array_fill(0, count($cols), '?'));
        $stmt = Database::pdo()->prepare(
            'INSERT INTO contacts (user_id, company_id, ' . implode(', ', $cols) . ') VALUES (?, ?, ' . $place . ')'
        );
        $stmt->execute(array_merge([$uid, $cid], array_values($f)));
        $id = (int)Database::pdo()->lastInsertId();
        return Json::ok($res, ['contact' => self::shape(self::fetchOne($cid, $id))], 201);
    }

    public static function update(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $cid = CompanyContext::active($req, $uid);
        $id = (int)$args['id'];
        if (!self::fetchOne($cid, $id)) return Json::err($res, 'Not found', 404);

        $b = (array) $req->getParsedBody();
        if (array_key_exists('name', $b) && trim((string)$b['name']) === '') {
            return Json::err($res, 'Name erforderlich', 422);
        }
        $f = self::fields($b, false);
        if (!$f) return Json::ok($res, ['contact' => self::shape(self::fetchOne($cid, $id))]);

        $sets = implode(', ', array_map(static fn($c) => "$c = ?", array_keys($f)));
        $params = array_merge(array_values($f), [$id]);
        Database::pdo()->prepare("UPDATE contacts SET $sets WHERE id = ?")->execute($params);
        return Json::ok($res, ['contact' => self::shape(self::fetchOne($cid, $id))]);
    }

    public static function delete(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $cid = CompanyContext::active($req, $uid);
        $id = (int)$args['id'];
        if (!self::fetchOne($cid, $id)) return Json::err($res, 'Not found', 404);
        Database::pdo()->prepare('DELETE FROM contacts WHERE id = ?')->execute([$id]);
        return Json::ok($res, ['ok' => true]);
    }

    /**
     * Build the column→value map from the request body. On create ($withDefaults)
     * every column is set (missing → sensible default); on update only the keys
     * actually present in the body are included so PATCH stays partial.
     */
    private static function fields(array $b, bool $withDefaults): array
    {
        $text = ['name', 'contact_person', 'email', 'phone', 'street', 'zip', 'city', 'country', 'vat_id', 'notes'];
        $out = [];
        foreach ($text as $k) {
            if (array_key_exists($k, $b)) {
                $v = $b[$k] === null ? null : trim((string)$b[$k]);
                $out[$k] = ($v === '' ? null : $v);
            } elseif ($withDefaults) {
                $out[$k] = null;
            }
        }
        if (array_key_exists('kind', $b)) {
            $out['kind'] = in_array($b['kind'], self::KINDS, true) ? $b['kind'] : 'person';
        } elseif ($withDefaults) {
            $out['kind'] = 'person';
        }
        if (array_key_exists('is_customer', $b)) {
            $out['is_customer'] = !empty($b['is_customer']) ? 1 : 0;
        } elseif ($withDefaults) {
            $out['is_customer'] = 0;
        }
        // name is required on create; guarantee it's present
        if ($withDefaults && !isset($out['name'])) $out['name'] = trim((string)($b['name'] ?? ''));
        return $out;
    }

    /** Everything about one customer in one call: invoices and offers, times, tasks, portals, totals. */
    public static function overview(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $cid = CompanyContext::active($req, $uid);
        $id = (int)$args['id'];
        if (!self::fetchOne($cid, $id)) return Json::err($res, 'Not found', 404);
        $pdo = Database::pdo();
        $wid = WorkspaceContext::of($uid);
        $today = date('Y-m-d');
        $term = CompanyContext::paymentTermDays($cid);

        $s = $pdo->prepare("SELECT id, type, number, status, doc_date, gross, paid_at FROM documents WHERE contact_id = ? AND company_id = ? AND type IN ('invoice', 'offer') ORDER BY doc_date DESC, id DESC");
        $s->execute([$id, $cid]);
        $sum = ['paid' => 0.0, 'open' => 0.0, 'overdue' => 0.0];
        $docs = [];
        foreach ($s->fetchAll() as $d) {
            $state = (string)$d['status'];
            if ($d['type'] === 'invoice' && $state !== 'draft') {
                $due = date('Y-m-d', strtotime(substr((string)$d['doc_date'], 0, 10) . ' +' . $term . ' days'));
                $state = $d['paid_at'] ? 'paid' : ($due < $today ? 'overdue' : 'open');
                $sum[$state === 'paid' ? 'paid' : 'open'] += (float)$d['gross'];
                if ($state === 'overdue') $sum['overdue'] += (float)$d['gross'];
            }
            $docs[] = ['id' => (int)$d['id'], 'type' => $d['type'], 'number' => $d['number'], 'doc_date' => $d['doc_date'], 'gross' => (float)$d['gross'], 'state' => $state];
        }

        $s = $pdo->prepare('SELECT t.id, t.task, t.started_at, t.ended_at, t.invoice_id, TIMESTAMPDIFF(MINUTE, t.started_at, t.ended_at) AS minutes, u.name AS user_name '
            . 'FROM time_entries t LEFT JOIN users u ON u.id = t.user_id WHERE t.contact_id = ? AND t.workspace_id = ? ORDER BY t.started_at DESC');
        $s->execute([$id, $wid]);
        $times = $s->fetchAll();
        $minutes = array_sum(array_map(static fn($t) => (int)$t['minutes'], $times));
        $unbilled = array_sum(array_map(static fn($t) => $t['invoice_id'] ? 0 : (int)$t['minutes'], $times));

        $s = $pdo->prepare('SELECT id, title, due_date, done_at FROM tasks WHERE contact_id = ? AND workspace_id = ? ORDER BY (done_at IS NOT NULL), (due_date IS NULL), due_date, id DESC LIMIT 60');
        $s->execute([$id, $wid]);
        $tasks = array_map(static fn($t) => ['id' => (int)$t['id'], 'title' => $t['title'], 'due_date' => $t['due_date'], 'done' => $t['done_at'] !== null], $s->fetchAll());

        $s = $pdo->prepare('SELECT id, name, token, created_at FROM portals WHERE contact_id = ? AND user_id = ? ORDER BY created_at DESC');
        $s->execute([$id, $uid]);

        return Json::ok($res, [
            'documents' => $docs,
            'totals' => $sum + ['minutes' => $minutes, 'minutes_unbilled' => $unbilled],
            'times' => array_map(static fn($t) => ['id' => (int)$t['id'], 'task' => $t['task'], 'started_at' => $t['started_at'], 'minutes' => $t['minutes'] !== null ? (int)$t['minutes'] : null, 'billed' => $t['invoice_id'] !== null, 'user_name' => $t['user_name']], array_slice($times, 0, 50)),
            'tasks' => $tasks,
            'portals' => array_map(static fn($p) => ['id' => (int)$p['id'], 'name' => $p['name'], 'token' => $p['token']], $s->fetchAll()),
        ]);
    }

    /** A contact id the user may link (times, tasks): one of their Kontogruppe's companies, or their own legacy row. */
    public static function accessibleId(int $uid, $v): ?int
    {
        if ($v === null || $v === '' || (int)$v <= 0) return null;
        $s = Database::pdo()->prepare('SELECT company_id, user_id FROM contacts WHERE id = ?');
        $s->execute([(int)$v]);
        $c = $s->fetch();
        if (!$c) return null;
        return CompanyContext::isMember($uid, (int)$c['company_id']) || (int)$c['user_id'] === $uid ? (int)$v : null;
    }

    private static function fetchOne(int $cid, int $id): ?array
    {
        $stmt = Database::pdo()->prepare(
            'SELECT c.*, u.name AS created_by_name FROM contacts c LEFT JOIN users u ON u.id = c.user_id '
            . 'WHERE c.id = ? AND c.company_id = ?'
        );
        $stmt->execute([$id, $cid]);
        $c = $stmt->fetch();
        return $c ?: null;
    }

    private static function shape(array $r): array
    {
        return [
            'id'             => (int)$r['id'],
            'kind'           => $r['kind'],
            'name'           => $r['name'],
            'contact_person' => $r['contact_person'],
            'email'          => $r['email'],
            'phone'          => $r['phone'],
            'street'         => $r['street'],
            'zip'            => $r['zip'],
            'city'           => $r['city'],
            'country'        => $r['country'],
            'vat_id'         => $r['vat_id'],
            'is_customer'    => (int)$r['is_customer'],
            'notes'          => $r['notes'],
            'created_by'     => isset($r['user_id']) ? (int)$r['user_id'] : null,
            'created_by_name'=> $r['created_by_name'] ?? null,
            'created_at'     => $r['created_at'],
        ];
    }
}
