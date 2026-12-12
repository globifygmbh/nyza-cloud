<?php
declare(strict_types=1);

namespace Nyza\Routes;

use Nyza\Database;
use Nyza\Json;
use Nyza\Middleware\AuthMiddleware;
use Psr\Http\Message\ResponseInterface as Response;
use Psr\Http\Message\ServerRequestInterface as Request;
use Slim\App;
use Slim\Routing\RouteCollectorProxy;

/**
 * Generic per-user settings store, namespaced (ns). Each (user, ns) holds a
 * JSON document. PUT shallow-merges the posted object into the stored one so
 * partial saves are fine. Reads and writes are always the caller's own row.
 *
 * The allowlist is deliberately narrow: a namespace listed here is writable by
 * ANY signed-in account with no further check, so nothing privileged may be
 * read from one. 'company' used to be listed and still held the accounting
 * profile; that moved to companies.profile (behind company membership checks)
 * and the namespace is retired rather than left writable with no owner.
 * Installation branding lives under ns 'branding' and is intentionally NOT
 * listed — it is written only through the Hauptadmin-gated /api/branding.
 */
final class SettingsRoutes
{
    private const ALLOWED_NS = ['notifications', 'apps'];
    private const MAX_BYTES = 256 * 1024;

    public static function mount(App $app): void
    {
        $app->group('/api/settings', function (RouteCollectorProxy $g) {
            $g->get('/{ns}', [self::class, 'get']);
            $g->put('/{ns}', [self::class, 'put']);
        })->add(new AuthMiddleware());
        // Outgoing mail (Resend) — one sender for the whole installation, Hauptadmin only.
        $app->group('/api/mail-settings', function (RouteCollectorProxy $g) {
            $g->get('', [self::class, 'mailGet']);
            $g->put('', [self::class, 'mailPut']);
            $g->post('/test', [self::class, 'mailTest']);
        })->add(new AuthMiddleware());
    }

    private static function primaryOnly(Request $req): bool
    {
        return \Nyza\WorkspaceContext::isPrimary((int)$req->getAttribute('uid'));
    }

    public static function mailGet(Request $req, Response $res): Response
    {
        if (!self::primaryOnly($req)) return Json::err($res, 'Nur Hauptadmin', 403, 'forbidden');
        $key = \Nyza\Mailer::kv('mail_resend_key');
        return Json::ok($res, [
            'has_key' => $key !== null,
            'key_hint' => $key ? '…' . substr($key, -4) : null, // never send the key back
            'from' => \Nyza\Mailer::kv('mail_from'),
            'from_name' => \Nyza\Mailer::kv('mail_from_name'),
            'active' => \Nyza\Mailer::resend() !== null,
            'app_url' => \Nyza\Mailer::kv('app_url'),
        ]);
    }

    public static function mailPut(Request $req, Response $res): Response
    {
        if (!self::primaryOnly($req)) return Json::err($res, 'Nur Hauptadmin', 403, 'forbidden');
        $b = (array)$req->getParsedBody();
        if (array_key_exists('from', $b)) {
            $from = trim((string)$b['from']);
            if ($from !== '' && !filter_var($from, FILTER_VALIDATE_EMAIL)) return Json::err($res, 'Ungültige Absender-Adresse', 422);
            \Nyza\Mailer::kvSet('mail_from', $from);
        }
        if (array_key_exists('from_name', $b)) \Nyza\Mailer::kvSet('mail_from_name', mb_substr(trim((string)$b['from_name']), 0, 80));
        // The address links in mails point to (reset/invite). Sent by the admin's own browser.
        if (!empty($b['app_url']) && preg_match('~^https?://[^\s"<>]+$~', (string)$b['app_url'])) \Nyza\Mailer::kvSet('app_url', rtrim((string)$b['app_url'], '/'));
        if (!empty($b['clear_key'])) \Nyza\Mailer::kvSet('mail_resend_key', null);
        elseif (!empty($b['resend_key'])) {
            $k = trim((string)$b['resend_key']);
            if (!preg_match('/^re_[A-Za-z0-9_]{10,}$/', $k)) return Json::err($res, 'Das sieht nicht wie ein Resend-Key aus (beginnt mit re_)', 422);
            \Nyza\Mailer::kvSet('mail_resend_key', $k);
        }
        return self::mailGet($req, $res);
    }

    public static function mailTest(Request $req, Response $res): Response
    {
        if (!self::primaryOnly($req)) return Json::err($res, 'Nur Hauptadmin', 403, 'forbidden');
        $rs = \Nyza\Mailer::resend();
        if (!$rs) return Json::err($res, 'Erst API-Key und Absender speichern', 422);
        $u = Database::pdo()->prepare('SELECT email FROM users WHERE id = ?');
        $u->execute([(int)$req->getAttribute('uid')]);
        $to = (string)$u->fetchColumn();
        try {
            \Nyza\Mailer::viaResend($rs, $to, 'Test: Mailversand funktioniert', 'Diese Testmail kam über Resend.', \Nyza\Mailer::html([
                'brand' => \Nyza\Brand::mailBrand((int)$req->getAttribute('uid')),
                'title' => 'Mailversand funktioniert', 'intro' => 'Diese Testmail kam über Resend. Ab jetzt verschickt die Cloud alle Mails über diesen Absender und in diesem Design.',
                'message' => ['from' => \Nyza\Brand::name(), 'text' => "So sieht eine persönliche Nachricht aus, z. B. wenn du einen Ordner teilst.\nLG"],
                'cta_label' => 'Cloud öffnen', 'cta_url' => (string)(\Nyza\Mailer::kv('app_url') ?: ''),
                'rows' => [['Absender', $rs['from']], ['Empfänger', $to]],
            ]), null, [], true);
        } catch (\Throwable $e) {
            return Json::err($res, 'Resend: ' . $e->getMessage(), 502);
        }
        return Json::ok($res, ['ok' => true, 'to' => $to]);
    }

    public static function get(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $ns = (string)$args['ns'];
        if (!in_array($ns, self::ALLOWED_NS, true)) return Json::err($res, 'Unknown settings', 404);
        return Json::ok($res, ['settings' => self::read($uid, $ns)]);
    }

    public static function put(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $ns = (string)$args['ns'];
        if (!in_array($ns, self::ALLOWED_NS, true)) return Json::err($res, 'Unknown settings', 404);

        $body = (array) $req->getParsedBody();
        $merged = array_merge(self::read($uid, $ns), $body);
        $json = json_encode($merged, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
        if ($json === false || strlen($json) > self::MAX_BYTES) {
            return Json::err($res, 'Settings zu groß', 413);
        }
        // Portable UPSERT (no ON DUPLICATE assumptions about column list).
        $pdo = Database::pdo();
        $pdo->prepare(
            'INSERT INTO app_settings (user_id, ns, data) VALUES (?, ?, ?) '
            . 'ON DUPLICATE KEY UPDATE data = VALUES(data)'
        )->execute([$uid, $ns, $json]);
        return Json::ok($res, ['settings' => $merged]);
    }

    private static function read(int $uid, string $ns): array
    {
        $s = Database::pdo()->prepare('SELECT data FROM app_settings WHERE user_id = ? AND ns = ?');
        $s->execute([$uid, $ns]);
        $row = $s->fetch();
        if (!$row || $row['data'] === null) return [];
        $d = json_decode((string)$row['data'], true);
        return is_array($d) ? $d : [];
    }
}
