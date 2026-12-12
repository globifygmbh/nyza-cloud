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

/**
 * Calendar events. Datetimes are stored as naive local wall-clock
 * ('Y-m-d H:i:s') — a 14:00 meeting stays 14:00 regardless of timezone. Types:
 * 'event' (timed or all-day) and 'absence' (Urlaub, usually multi-day all-day).
 */
final class CalendarRoutes
{
    private const TYPES = ['event', 'absence'];

    public static function mount(App $app): void
    {
        // Public: calendar apps (iPhone, Google) can't log in, the secret token is the key.
        $app->get('/api/calendar/feed/{uid:[0-9]+}/{token:[a-f0-9]{32}}.ics', [self::class, 'feed']);
        $app->group('/api/calendar', function (RouteCollectorProxy $g) {
            $g->get('/feed-link',        [self::class, 'feedLink']);
            $g->post('/feed-link/reset', [self::class, 'feedReset']);
            $g->get('/events',        [self::class, 'list']);
            $g->post('/events',       [self::class, 'create']);
            $g->patch('/events/{id}', [self::class, 'update']);
            $g->delete('/events/{id}',[self::class, 'delete']);
            $g->get('/events/{id}/comments',        [self::class, 'comments']);
            $g->post('/events/{id}/comments',       [self::class, 'addComment']);
            $g->delete('/events/{id}/comments/{cid}',[self::class, 'deleteComment']);
        })->add(new AuthMiddleware());
    }

    // ───── Comments (shared calendar) ─────────────────────────────────────────
    private static function listComments(int $eventId): array
    {
        $s = Database::pdo()->prepare('SELECT id, user_id, author_name, body, created_at FROM event_comments WHERE event_id = ? ORDER BY id ASC');
        $s->execute([$eventId]);
        return array_map(static fn($c) => [
            'id' => (int)$c['id'], 'user_id' => $c['user_id'] !== null ? (int)$c['user_id'] : null,
            'author_name' => $c['author_name'], 'body' => $c['body'], 'created_at' => $c['created_at'],
        ], $s->fetchAll());
    }

    public static function comments(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        if (!self::fetchOne($uid, (int)$args['id'])) return Json::err($res, 'Not found', 404);
        return Json::ok($res, ['comments' => self::listComments((int)$args['id'])]);
    }

    public static function addComment(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $ev = self::fetchOne($uid, (int)$args['id']);
        if (!$ev) return Json::err($res, 'Not found', 404);
        $b = (array) $req->getParsedBody();
        $body = trim((string)($b['body'] ?? ''));
        if ($body === '') return Json::err($res, 'Kommentar leer', 422);
        $body = mb_substr($body, 0, 5000);
        $name = Database::pdo()->query("SELECT name FROM users WHERE id = $uid")->fetch()['name'] ?? 'Nutzer';
        Database::pdo()->prepare('INSERT INTO event_comments (event_id, user_id, author_name, body) VALUES (?, ?, ?, ?)')
            ->execute([(int)$ev['id'], $uid, $name, $body]);
        \Nyza\Mentions::notify($uid, $name, $b['mentions'] ?? [], 'Termin „' . $ev['title'] . '"', $body);
        return Json::ok($res, ['comments' => self::listComments((int)$ev['id'])], 201);
    }

    public static function deleteComment(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        if (!self::fetchOne($uid, (int)$args['id'])) return Json::err($res, 'Not found', 404);
        Database::pdo()->prepare('DELETE FROM event_comments WHERE id = ? AND event_id = ?')
            ->execute([(int)$args['cid'], (int)$args['id']]);
        return Json::ok($res, ['ok' => true]);
    }

    public static function list(Request $req, Response $res): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $qp = $req->getQueryParams();
        // Shared calendar — but only within the caller's Kontogruppe.
        $where = 'e.workspace_id = ?';
        $params = [WorkspaceContext::of($uid)];
        // Overlap: event starts before window end AND ends after window start.
        if (!empty($qp['from'])) { $where .= ' AND e.ends_at >= ?';   $params[] = $qp['from'] . ' 00:00:00'; }
        if (!empty($qp['to']))   { $where .= ' AND e.starts_at <= ?'; $params[] = $qp['to'] . ' 23:59:59'; }
        $stmt = Database::pdo()->prepare(
            'SELECT e.*, c.name AS contact_name, u.name AS created_by_name FROM calendar_events e '
            . 'LEFT JOIN contacts c ON c.id = e.contact_id '
            . 'LEFT JOIN users u ON u.id = e.user_id '
            . "WHERE $where ORDER BY e.starts_at ASC"
        );
        $stmt->execute($params);
        return Json::ok($res, ['events' => array_map([self::class, 'shape'], $stmt->fetchAll())]);
    }

    public static function create(Request $req, Response $res): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $b = (array) $req->getParsedBody();
        $title = trim((string)($b['title'] ?? ''));
        if ($title === '') return Json::err($res, 'Titel erforderlich', 422);
        $f = self::fields($b, true);
        Database::pdo()->prepare(
            'INSERT INTO calendar_events (user_id, workspace_id, title, type, all_day, starts_at, ends_at, location, note, color, contact_id, person, remind_min) '
            . 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        )->execute([$uid, WorkspaceContext::of($uid), mb_substr($title, 0, 300), $f['type'], $f['all_day'], $f['starts_at'], $f['ends_at'], $f['location'], $f['note'], $f['color'], $f['contact_id'], $f['person'], $f['remind_min']]);
        $id = (int)Database::pdo()->lastInsertId();
        return Json::ok($res, ['event' => self::shape(self::joined($uid, $id))], 201);
    }

    public static function update(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $id = (int)$args['id'];
        if (!self::fetchOne($uid, $id)) return Json::err($res, 'Not found', 404);
        $b = (array) $req->getParsedBody();
        if (array_key_exists('title', $b) && trim((string)$b['title']) === '') return Json::err($res, 'Titel erforderlich', 422);
        $map = self::fields($b, false);
        if (array_key_exists('title', $b)) $map['title'] = mb_substr(trim((string)$b['title']), 0, 300);
        if ($map) {
            $sets = implode(', ', array_map(static fn($k) => "$k = ?", array_keys($map)));
            Database::pdo()->prepare("UPDATE calendar_events SET $sets WHERE id = ?")
                ->execute(array_merge(array_values($map), [$id]));
        }
        return Json::ok($res, ['event' => self::shape(self::joined($uid, $id))]);
    }

    public static function delete(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $id = (int)$args['id'];
        if (!self::fetchOne($uid, $id)) return Json::err($res, 'Not found', 404);
        Database::pdo()->prepare('DELETE FROM calendar_events WHERE id = ?')->execute([$id]);
        return Json::ok($res, ['ok' => true]);
    }

    // ───── Calendar subscription (webcal) ─────────────────────────────────────
    /** Secret per user; "Link erneuern" bumps the version, so the old link stops working. */
    private static function feedToken(int $uid): string
    {
        $ver = \Nyza\Mailer::kv('cal_feed_v:' . $uid) ?? '1';
        return substr(hash_hmac('sha256', 'calfeed:' . $uid . ':' . $ver, (string)getenv('JWT_SECRET')), 0, 32);
    }

    public static function feedLink(Request $req, Response $res): Response
    {
        $uid = (int)$req->getAttribute('uid');
        return Json::ok($res, ['path' => '/api/calendar/feed/' . $uid . '/' . self::feedToken($uid) . '.ics']);
    }

    public static function feedReset(Request $req, Response $res): Response
    {
        $uid = (int)$req->getAttribute('uid');
        \Nyza\Mailer::kvSet('cal_feed_v:' . $uid, (string)(((int)(\Nyza\Mailer::kv('cal_feed_v:' . $uid) ?? '1')) + 1));
        return self::feedLink($req, $res);
    }

    /** The Kontogruppe's calendar as iCalendar, with each event's reminder as an alarm. */
    public static function feed(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$args['uid'];
        $u = Database::pdo()->prepare('SELECT active FROM users WHERE id = ?');
        $u->execute([$uid]);
        if ((int)$u->fetchColumn() !== 1 || !hash_equals(self::feedToken($uid), (string)$args['token'])) return Json::err($res, 'Not found', 404);
        $s = Database::pdo()->prepare('SELECT e.*, c.name AS contact_name FROM calendar_events e LEFT JOIN contacts c ON c.id = e.contact_id WHERE e.workspace_id = ? AND e.ends_at >= ? ORDER BY e.starts_at');
        $s->execute([WorkspaceContext::of($uid), date('Y-m-d', strtotime('-90 days'))]);
        $res->getBody()->write(self::ics($s->fetchAll(), (\Nyza\Brand::forUser($uid)['name'] ?: 'Nyza') . ' Kalender', $req->getUri()->getHost() ?: 'nyza'));
        return $res->withHeader('Content-Type', 'text/calendar; charset=utf-8')->withHeader('Cache-Control', 'no-cache')
            ->withHeader('Content-Disposition', 'inline; filename="kalender.ics"');
    }

    /** RFC 5545 text. Times stay floating (no time zone), like in the app: 14:00 is 14:00 on the phone too. */
    public static function ics(array $events, string $name, string $host): string
    {
        $esc = static fn(?string $v): string => str_replace(["\\", ';', ',', "\r\n", "\n", "\r"], ['\\\\', '\;', '\,', '\n', '\n', ''], (string)$v);
        $out = '';
        $line = static function (string $l) use (&$out): void { // fold at 75 bytes without splitting a UTF-8 character
            $max = 75;
            while (strlen($l) > $max) {
                $cut = $max;
                while ($cut > 0 && (ord($l[$cut]) & 0xC0) === 0x80) $cut--;
                $out .= substr($l, 0, $cut) . "\r\n ";
                $l = substr($l, $cut);
                $max = 74;
            }
            $out .= $l . "\r\n";
        };
        foreach (['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Nyza Cloud//Kalender//DE', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
                  'X-WR-CALNAME:' . $esc($name), 'REFRESH-INTERVAL;VALUE=DURATION:PT15M', 'X-PUBLISHED-TTL:PT15M'] as $l) $line($l);
        $host = preg_replace('/[^a-z0-9.-]/i', '', $host) ?: 'nyza';
        foreach ($events as $e) {
            $start = strtotime((string)$e['starts_at']);
            $end = strtotime((string)$e['ends_at']);
            $allDay = (int)$e['all_day'] === 1 || $e['type'] === 'absence';
            $stamp = gmdate('Ymd\THis\Z', strtotime((string)($e['updated_at'] ?? 'now')) ?: time());
            $line('BEGIN:VEVENT');
            $line('UID:event-' . (int)$e['id'] . '@' . $host);
            $line('DTSTAMP:' . $stamp);
            $line('LAST-MODIFIED:' . $stamp);
            if ($allDay) {
                $line('DTSTART;VALUE=DATE:' . date('Ymd', $start));
                $line('DTEND;VALUE=DATE:' . date('Ymd', strtotime(date('Y-m-d', max($end, $start)) . ' +1 day'))); // end date is exclusive
            } else {
                $line('DTSTART:' . date('Ymd\THis', $start));
                $line('DTEND:' . date('Ymd\THis', max($end, $start)));
            }
            $line('SUMMARY:' . $esc($e['title'] . (!empty($e['person']) ? ' – ' . $e['person'] : '')));
            if (!empty($e['location'])) $line('LOCATION:' . $esc($e['location']));
            $desc = trim((!empty($e['contact_name']) ? 'Kunde: ' . $e['contact_name'] . "\n" : '') . (string)($e['note'] ?? ''));
            if ($desc !== '') $line('DESCRIPTION:' . $esc($desc));
            if (isset($e['remind_min']) && $e['remind_min'] !== null) {
                $m = (int)$e['remind_min'];
                $line('BEGIN:VALARM');
                $line('ACTION:DISPLAY');
                $line('DESCRIPTION:' . $esc((string)$e['title']));
                $line('TRIGGER:' . ($m > 0 ? '-' : '') . 'PT' . abs($m) . 'M');
                $line('END:VALARM');
            }
            $line('END:VEVENT');
        }
        $line('END:VCALENDAR');
        return $out;
    }

    // ───── helpers ───────────────────────────────────────────────────────────
    private static function fields(array $b, bool $defaults): array
    {
        $out = [];
        if (array_key_exists('type', $b) || $defaults) { $v = $b['type'] ?? 'event'; $out['type'] = in_array($v, self::TYPES, true) ? $v : 'event'; }
        if (array_key_exists('all_day', $b) || $defaults) $out['all_day'] = !empty($b['all_day']) ? 1 : 0;
        if (array_key_exists('starts_at', $b) || $defaults) $out['starts_at'] = self::dt($b['starts_at'] ?? null) ?? date('Y-m-d H:i:s');
        if (array_key_exists('ends_at', $b) || $defaults) $out['ends_at'] = self::dt($b['ends_at'] ?? null) ?? ($out['starts_at'] ?? date('Y-m-d H:i:s'));
        if (array_key_exists('location', $b) || $defaults) $out['location'] = self::str($b['location'] ?? null, 255);
        if (array_key_exists('note', $b) || $defaults) $out['note'] = self::str($b['note'] ?? null, 5000);
        if (array_key_exists('color', $b) || $defaults) { $v = trim((string)($b['color'] ?? 'violet')); $out['color'] = $v === '' ? 'violet' : mb_substr($v, 0, 20); }
        if (array_key_exists('contact_id', $b) || $defaults) { $v = $b['contact_id'] ?? null; $out['contact_id'] = ($v !== null && $v !== '' && (int)$v > 0) ? (int)$v : null; }
        if (array_key_exists('person', $b) || $defaults) $out['person'] = self::str($b['person'] ?? null, 120);
        if (array_key_exists('remind_min', $b) || $defaults) {
            // Not given on create: 15 min for timed events, none for all-day / absences (as before).
            $v = array_key_exists('remind_min', $b) ? $b['remind_min'] : (empty($out['all_day']) && ($out['type'] ?? 'event') === 'event' ? 15 : null);
            $out['remind_min'] = ($v === null || $v === '') ? null : max(-1440, min(40320, (int)$v)); // up to 4 weeks before
        }
        // Guard: ensure end >= start.
        if (isset($out['starts_at'], $out['ends_at']) && strtotime($out['ends_at']) < strtotime($out['starts_at'])) {
            $out['ends_at'] = $out['starts_at'];
        }
        return $out;
    }

    private static function str($v, int $max): ?string
    {
        if ($v === null) return null;
        $v = trim((string)$v);
        return $v === '' ? null : mb_substr($v, 0, $max);
    }

    /** Accept 'Y-m-d H:i(:s)' or 'Y-m-dTH:i' → 'Y-m-d H:i:s' (naive, no tz shift). */
    private static function dt($v): ?string
    {
        if ($v === null || $v === '') return null;
        $v = str_replace('T', ' ', (string)$v);
        if (preg_match('/^(\d{4}-\d{2}-\d{2})[ ](\d{2}):(\d{2})(?::(\d{2}))?$/', $v, $m)) {
            return $m[1] . ' ' . $m[2] . ':' . $m[3] . ':' . ($m[4] ?? '00');
        }
        if (preg_match('/^\d{4}-\d{2}-\d{2}$/', $v)) return $v . ' 00:00:00';
        $ts = strtotime($v);
        return $ts !== false ? date('Y-m-d H:i:s', $ts) : null;
    }

    private static function fetchOne(int $uid, int $id): ?array
    {
        // Shared calendar: any member of the SAME Kontogruppe may load/edit/delete
        // an event. update() and delete() both gate on this.
        $s = Database::pdo()->prepare('SELECT * FROM calendar_events WHERE id = ? AND workspace_id = ?');
        $s->execute([$id, WorkspaceContext::of($uid)]);
        return $s->fetch() ?: null;
    }

    private static function joined(int $uid, int $id): array
    {
        $s = Database::pdo()->prepare('SELECT e.*, c.name AS contact_name, u.name AS created_by_name FROM calendar_events e LEFT JOIN contacts c ON c.id = e.contact_id LEFT JOIN users u ON u.id = e.user_id WHERE e.id = ?');
        $s->execute([$id]);
        return $s->fetch() ?: [];
    }

    private static function shape(array $r): array
    {
        return [
            'id'           => (int)$r['id'],
            'title'        => $r['title'],
            'type'         => $r['type'],
            'all_day'      => (int)$r['all_day'],
            'starts_at'    => $r['starts_at'],
            'ends_at'      => $r['ends_at'],
            'location'     => $r['location'],
            'note'         => $r['note'],
            'color'        => $r['color'],
            'contact_id'   => $r['contact_id'] !== null ? (int)$r['contact_id'] : null,
            'contact_name' => $r['contact_name'] ?? null,
            'person'       => $r['person'],
            'remind_min'   => isset($r['remind_min']) ? (int)$r['remind_min'] : null,
            'created_by'   => isset($r['user_id']) ? (int)$r['user_id'] : null,
            'created_by_name' => $r['created_by_name'] ?? null,
        ];
    }
}
