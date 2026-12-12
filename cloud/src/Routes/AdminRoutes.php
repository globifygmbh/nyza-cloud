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
 * Admin user management. No public registration — only an admin (role='admin')
 * may create, edit or delete accounts. Every route runs behind AuthMiddleware
 * AND requireAdmin(); a non-admin (or unknown) caller gets 403 "Nur Admin".
 *
 * An admin manages the accounts of their OWN Kontogruppe only; new accounts are
 * created into that group. The Hauptadmin (is_primary) manages every group and
 * is the only role that may move an account between groups.
 */
final class AdminRoutes
{
    public static function mount(App $app): void
    {
        $app->group('/api/admin', function (RouteCollectorProxy $g) {
            $g->get('/users',          [self::class, 'list']);
            $g->post('/users',         [self::class, 'create']);
            $g->patch('/users/{id}',   [self::class, 'update']);
            $g->delete('/users/{id}',  [self::class, 'delete']);
            $g->post('/users/{id}/invite', [self::class, 'invite']);
            $g->get('/cron',           [self::class, 'cronInfo']);
        })->add(new AuthMiddleware());
    }

    /** Cron token + ready-to-copy command for the admin settings. */
    public static function cronInfo(Request $req, Response $res): Response
    {
        if (!self::requireAdmin($req)) return Json::err($res, 'Nur Admin', 403, 'forbidden');
        return Json::ok($res, ['token' => PushRoutes::effectiveCronToken()]);
    }

    /**
     * Load the current user (by attached `uid`) and return their row, or null
     * if missing / not an admin. Routes call this and 403 on null.
     */
    private static function requireAdmin(Request $req): ?array
    {
        $uid = (int)$req->getAttribute('uid');
        $stmt = Database::pdo()->prepare('SELECT id, email, name, role, active, is_primary FROM users WHERE id = ?');
        $stmt->execute([$uid]);
        $u = $stmt->fetch();
        if (!$u || ($u['role'] ?? 'user') !== 'admin') return null;
        return $u;
    }

    /** Whether the users table carries a storage_used column. Cached per request. */
    private static function hasStorageUsed(): bool
    {
        static $has = null;
        if ($has !== null) return $has;
        try {
            Database::pdo()->query('SELECT storage_used FROM users LIMIT 0');
            $has = true;
        } catch (\Throwable $e) {
            $has = false;
        }
        return $has;
    }

    /** Public admin view of a user row. */
    private static function shape(array $u): array
    {
        $out = [
            'id' => (int)$u['id'],
            'email' => $u['email'],
            'name' => $u['name'],
            'role' => $u['role'] ?? 'user',
            'active' => isset($u['active']) ? (int)$u['active'] : 1,
            'is_primary' => !empty($u['is_primary']),
            'workspace_id' => isset($u['workspace_id']) && $u['workspace_id'] !== null ? (int)$u['workspace_id'] : null,
            'created_at' => $u['created_at'] ?? null,
            'last_seen_at' => $u['last_seen_at'] ?? null,
            'last_login_at' => $u['last_login_at'] ?? null,
        ];
        if (array_key_exists('storage_used', $u)) {
            $out['storage_used'] = (int)$u['storage_used'];
        }
        return $out;
    }

    private static function fetchOne(int $id): ?array
    {
        $cols = 'id, email, name, role, active, is_primary, workspace_id, created_at';
        if (self::hasStorageUsed()) $cols .= ', storage_used';
        $stmt = Database::pdo()->prepare("SELECT $cols FROM users WHERE id = ?");
        $stmt->execute([$id]);
        $u = $stmt->fetch();
        return $u ?: null;
    }

    /**
     * Whether the calling admin may manage the target account: same Kontogruppe,
     * or the caller is the Hauptadmin. Reported as 404 so accounts in other
     * groups are indistinguishable from non-existent ones.
     */
    private static function manages(array $me, array $target): bool
    {
        if (WorkspaceContext::isPrimary((int)$me['id'])) return true;
        return isset($target['workspace_id'])
            && (int)$target['workspace_id'] === WorkspaceContext::of((int)$me['id']);
    }

    public static function list(Request $req, Response $res): Response
    {
        $me = self::requireAdmin($req);
        if (!$me) return Json::err($res, 'Nur Admin', 403, 'forbidden');
        $cols = 'id, email, name, role, active, is_primary, workspace_id, created_at';
        if (self::hasStorageUsed()) $cols .= ', storage_used';
        $cols .= ', (SELECT MAX(created_at) FROM login_events le WHERE le.user_id = users.id AND le.ok = 1) AS last_login_at';
        try { Database::pdo()->query('SELECT last_seen_at FROM users LIMIT 0'); $cols .= ', last_seen_at'; } catch (\Throwable $e) {}
        if (WorkspaceContext::isPrimary((int)$me['id'])) {
            $rows = Database::pdo()->query("SELECT $cols FROM users ORDER BY id")->fetchAll();
        } else {
            $st = Database::pdo()->prepare("SELECT $cols FROM users WHERE workspace_id = ? ORDER BY id");
            $st->execute([WorkspaceContext::of((int)$me['id'])]);
            $rows = $st->fetchAll();
        }
        return Json::ok($res, ['users' => array_map([self::class, 'shape'], $rows)]);
    }

    /** Mail a "set your password" link to an existing account (invite again / admin-triggered reset). */
    public static function invite(Request $req, Response $res, array $args): Response
    {
        $me = self::requireAdmin($req);
        if (!$me) return Json::err($res, 'Nur Admin', 403, 'forbidden');
        $target = self::fetchOne((int)$args['id']);
        if (!$target || !self::manages($me, $target)) return Json::err($res, 'Not found', 404);
        if (!\Nyza\RateLimiter::allow('admin_invite:' . (int)$args['id'], 5, 3600)) return Json::err($res, 'Zu oft verschickt — bitte später', 429, 'rate_limited');
        $ok = \Nyza\PasswordLinks::send((int)$args['id'], 'invite', (string)($me['name'] ?? ''));
        if (!$ok) return Json::err($res, 'Konnte nicht senden — Mail-Versand eingerichtet?', 502);
        return Json::ok($res, ['ok' => true]);
    }

    public static function create(Request $req, Response $res): Response
    {
        $me = self::requireAdmin($req);
        if (!$me) return Json::err($res, 'Nur Admin', 403, 'forbidden');
        $b = (array) $req->getParsedBody();

        $email = trim((string)($b['email'] ?? ''));
        if (!filter_var($email, FILTER_VALIDATE_EMAIL)) {
            return Json::err($res, 'Ungültige E-Mail', 422, 'invalid_email');
        }
        $invite = !empty($b['invite']);
        $password = (string)($b['password'] ?? '');
        if ($invite) {
            if (!\Nyza\Mailer::resend() && !(getenv('SMTP_HOST') ?: '')) return Json::err($res, 'Für Einladungen erst den Mail-Versand einrichten (Einstellungen → Mail-Versand)', 422, 'mail_missing');
            $password = bin2hex(random_bytes(24)); // unusable until the person sets their own
        } elseif (strlen($password) < 8) {
            return Json::err($res, 'Passwort muss mindestens 8 Zeichen haben', 422, 'weak_password');
        }
        $name = trim((string)($b['name'] ?? ''));
        $role = ((string)($b['role'] ?? 'user') === 'admin') ? 'admin' : 'user';

        $pdo = Database::pdo();
        $chk = $pdo->prepare('SELECT 1 FROM users WHERE email = ?');
        $chk->execute([$email]);
        if ($chk->fetch()) return Json::err($res, 'E-Mail bereits vergeben', 409, 'email_taken');

        $wid = WorkspaceContext::of((int)$me['id']);
        if (WorkspaceContext::isPrimary((int)$me['id']) && (int)($b['workspace_id'] ?? 0) > 0) {
            $wid = (int)$b['workspace_id'];
        }

        $pdo->prepare('INSERT INTO users (email, password_hash, name, role, active, workspace_id) VALUES (?, ?, ?, ?, 1, ?)')
            ->execute([$email, password_hash($password, PASSWORD_BCRYPT), $name, $role, $wid]);
        $id = (int)$pdo->lastInsertId();
        $invited = $invite ? \Nyza\PasswordLinks::send($id, 'invite', (string)($me['name'] ?? '')) : false;

        return Json::ok($res, ['user' => self::shape(self::fetchOne($id) ?? []), 'invited' => $invited], 201);
    }

    public static function update(Request $req, Response $res, array $args): Response
    {
        $me = self::requireAdmin($req);
        if (!$me) return Json::err($res, 'Nur Admin', 403, 'forbidden');
        $id = (int)$args['id'];
        $target = self::fetchOne($id);
        if (!$target || !self::manages($me, $target)) return Json::err($res, 'Not found', 404);
        $b = (array) $req->getParsedBody();
        $isSelf = ((int)$me['id'] === $id);

        $sets = [];
        $params = [];

        if (isset($b['workspace_id'])) {
            if (!WorkspaceContext::isPrimary((int)$me['id'])) {
                return Json::err($res, 'Nur der Hauptadmin kann die Kontogruppe ändern', 403, 'forbidden');
            }
            if (!empty($target['is_primary'])) {
                return Json::err($res, 'Der Hauptadmin kann die Gruppe nicht wechseln', 422, 'primary_admin');
            }
            $wid = (int)$b['workspace_id'];
            $chk = Database::pdo()->prepare('SELECT 1 FROM workspaces WHERE id = ?');
            $chk->execute([$wid]);
            if (!$chk->fetch()) return Json::err($res, 'Kontogruppe nicht gefunden', 404);
            $sets[] = 'workspace_id = ?';
            $params[] = $wid;
        }

        if (isset($b['name'])) {
            $sets[] = 'name = ?';
            $params[] = trim((string)$b['name']);
        }

        if (isset($b['role'])) {
            $role = ((string)$b['role'] === 'admin') ? 'admin' : 'user';
            if ($isSelf && $role !== 'admin') {
                return Json::err($res, 'Du kannst dich nicht selbst sperren/herabstufen', 422, 'self_lockout');
            }
            if (!empty($target['is_primary']) && $role !== 'admin') {
                return Json::err($res, 'Der Hauptadmin kann nicht herabgestuft werden', 422, 'primary_admin');
            }
            $sets[] = 'role = ?';
            $params[] = $role;
        }

        if (isset($b['active'])) {
            $active = (int)((bool)$b['active']);
            if ($isSelf && $active === 0) {
                return Json::err($res, 'Du kannst dich nicht selbst sperren/herabstufen', 422, 'self_lockout');
            }
            if (!empty($target['is_primary']) && $active === 0) {
                return Json::err($res, 'Der Hauptadmin kann nicht deaktiviert werden', 422, 'primary_admin');
            }
            $sets[] = 'active = ?';
            $params[] = $active;
        }

        if (isset($b['password'])) {
            $password = (string)$b['password'];
            if (strlen($password) < 8) {
                return Json::err($res, 'Passwort muss mindestens 8 Zeichen haben', 422, 'weak_password');
            }
            $sets[] = 'password_hash = ?';
            $params[] = password_hash($password, PASSWORD_BCRYPT);
        }

        if ($sets) {
            $params[] = $id;
            Database::pdo()->prepare('UPDATE users SET ' . implode(', ', $sets) . ' WHERE id = ?')
                ->execute($params);
        }

        return Json::ok($res, ['user' => self::shape(self::fetchOne($id) ?? [])]);
    }

    public static function delete(Request $req, Response $res, array $args): Response
    {
        $me = self::requireAdmin($req);
        if (!$me) return Json::err($res, 'Nur Admin', 403, 'forbidden');
        $id = (int)$args['id'];
        if ((int)$me['id'] === $id) {
            return Json::err($res, 'Du kannst dich nicht selbst löschen', 422, 'self_delete');
        }
        $target = self::fetchOne($id);
        if (!$target || !self::manages($me, $target)) return Json::err($res, 'Not found', 404);
        if (!empty($target['is_primary'])) {
            return Json::err($res, 'Der Hauptadmin kann nicht gelöscht werden', 422, 'primary_admin');
        }

        Database::pdo()->prepare('DELETE FROM users WHERE id = ?')->execute([$id]);
        return Json::ok($res, ['ok' => true]);
    }
}
