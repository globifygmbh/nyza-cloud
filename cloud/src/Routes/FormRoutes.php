<?php
declare(strict_types=1);

namespace Nyza\Routes;

use Nyza\CompanyContext;
use Nyza\Database;
use Nyza\Json;
use Nyza\Storage;
use Nyza\Middleware\AuthMiddleware;
use Psr\Http\Message\ResponseInterface as Response;
use Psr\Http\Message\ServerRequestInterface as Request;
use Slim\App;
use Slim\Psr7\Stream;
use Slim\Routing\RouteCollectorProxy;

/**
 * Custom intake forms. The owner designs fields (text/email/number/name/date/
 * select/checkbox/textarea/file); the public form at /f/<token> collects
 * submissions (multipart, so file fields work). Answers are stored as JSON,
 * uploaded files in form_files for later review/download.
 */
final class FormRoutes
{
    private const TYPES = ['text', 'textarea', 'email', 'number', 'name', 'date', 'select', 'checkbox', 'file'];
    private const FILE_MAX = 20 * 1024 * 1024;

    public static function mount(App $app): void
    {
        $app->get('/api/form-settings', [self::class, 'settings'])->add(new AuthMiddleware());
        $app->put('/api/form-settings', [self::class, 'saveSettings'])->add(new AuthMiddleware());
        $app->group('/api/forms', function (RouteCollectorProxy $g) {
            $g->get('',                 [self::class, 'list']);
            $g->post('',                [self::class, 'create']);
            $g->get('/{id}',            [self::class, 'show']);
            $g->patch('/{id}',          [self::class, 'update']);
            $g->delete('/{id}',         [self::class, 'delete']);
            $g->get('/{id}/submissions',[self::class, 'submissions']);
            $g->get('/files/{fid}',     [self::class, 'downloadFile']);
        })->add(new AuthMiddleware());

        // Public — the form respondent.
        $app->get('/api/form/{token}',  [self::class, 'publicForm']);
        $app->post('/api/form/{token}', [self::class, 'submit']);
    }

    public static function list(Request $req, Response $res): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $s = Database::pdo()->prepare(
            'SELECT f.*, (SELECT COUNT(*) FROM form_submissions s WHERE s.form_id = f.id) AS subs
             FROM forms f WHERE f.user_id = ? ORDER BY f.created_at DESC LIMIT 200'
        );
        $s->execute([$uid]);
        return Json::ok($res, ['forms' => array_map([self::class, 'shape'], $s->fetchAll())]);
    }

    public static function create(Request $req, Response $res): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $cid = CompanyContext::active($req, $uid);
        $b = (array)$req->getParsedBody();
        $title = trim((string)($b['title'] ?? ''));
        if ($title === '') $title = 'Neues Formular';
        $token = bin2hex(random_bytes(16));
        Database::pdo()->prepare(
            'INSERT INTO forms (user_id, company_id, title, description, fields, token, active) VALUES (?, ?, ?, ?, ?, ?, ?)'
        )->execute([
            $uid, $cid, mb_substr($title, 0, 255), self::str($b['description'] ?? null, 4000),
            self::encodeFields($b['fields'] ?? []), $token, !empty($b['active']) || !isset($b['active']) ? 1 : 0,
        ]);
        return Json::ok($res, ['form' => self::shape(self::fetchOwned($uid, (int)Database::pdo()->lastInsertId()))], 201);
    }

    public static function show(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $f = self::fetchOwned($uid, (int)$args['id']);
        if (!$f) return Json::err($res, 'Not found', 404);
        return Json::ok($res, ['form' => self::shape($f)]);
    }

    public static function update(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $id = (int)$args['id'];
        if (!self::fetchOwned($uid, $id)) return Json::err($res, 'Not found', 404);
        $b = (array)$req->getParsedBody();
        $sets = []; $vals = [];
        if (array_key_exists('title', $b)) { $sets[] = 'title = ?'; $vals[] = mb_substr(trim((string)$b['title']) ?: 'Formular', 0, 255); }
        if (array_key_exists('description', $b)) { $sets[] = 'description = ?'; $vals[] = self::str($b['description'], 4000); }
        if (array_key_exists('fields', $b)) { $sets[] = 'fields = ?'; $vals[] = self::encodeFields($b['fields']); }
        if (array_key_exists('active', $b)) { $sets[] = 'active = ?'; $vals[] = !empty($b['active']) ? 1 : 0; }
        if (!$sets) return Json::err($res, 'Nichts zu ändern', 422);
        $vals[] = $id; $vals[] = $uid;
        Database::pdo()->prepare('UPDATE forms SET ' . implode(', ', $sets) . ' WHERE id = ? AND user_id = ?')->execute($vals);
        return Json::ok($res, ['form' => self::shape(self::fetchOwned($uid, $id))]);
    }

    public static function delete(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $id = (int)$args['id'];
        $f = self::fetchOwned($uid, $id);
        if (!$f) return Json::err($res, 'Not found', 404);
        // Remove stored attachment blobs before the rows cascade away.
        $ff = Database::pdo()->prepare('SELECT storage_path FROM form_files ff JOIN form_submissions s ON s.id = ff.submission_id WHERE s.form_id = ?');
        $ff->execute([$id]);
        foreach ($ff->fetchAll() as $r) Storage::deleteRel($r['storage_path']);
        Database::pdo()->prepare('DELETE FROM forms WHERE id = ? AND user_id = ?')->execute([$id, $uid]);
        return Json::ok($res, ['ok' => true]);
    }

    public static function submissions(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $id = (int)$args['id'];
        if (!self::fetchOwned($uid, $id)) return Json::err($res, 'Not found', 404);
        $s = Database::pdo()->prepare('SELECT * FROM form_submissions WHERE form_id = ? ORDER BY created_at DESC LIMIT 1000');
        $s->execute([$id]);
        $subs = $s->fetchAll();
        $fileStmt = Database::pdo()->prepare('SELECT id, field_key, name, mime, size FROM form_files WHERE submission_id = ?');
        $out = [];
        foreach ($subs as $sub) {
            $fileStmt->execute([(int)$sub['id']]);
            $out[] = [
                'id'         => (int)$sub['id'],
                'data'       => json_decode((string)$sub['data'], true) ?: [],
                'created_at' => $sub['created_at'],
                'files'      => array_map(static fn($f) => [
                    'id' => (int)$f['id'], 'field_key' => $f['field_key'], 'name' => $f['name'], 'mime' => $f['mime'], 'size' => (int)$f['size'],
                ], $fileStmt->fetchAll()),
            ];
        }
        return Json::ok($res, ['submissions' => $out]);
    }

    public static function downloadFile(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $s = Database::pdo()->prepare(
            'SELECT ff.* FROM form_files ff
             JOIN form_submissions s ON s.id = ff.submission_id
             JOIN forms f ON f.id = s.form_id
             WHERE ff.id = ? AND f.user_id = ?'
        );
        $s->execute([(int)$args['fid'], $uid]);
        $f = $s->fetch();
        if (!$f) return Json::err($res, 'Not found', 404);
        $abs = Storage::abs($f['storage_path']);
        if (!is_file($abs)) return Json::err($res, 'Not found', 404);
        $download = !empty($req->getQueryParams()['download']);
        return $res
            ->withHeader('Content-Type', $f['mime'] ?: 'application/octet-stream')
            ->withHeader('Content-Disposition', ($download ? 'attachment' : 'inline') . '; filename="' . addslashes((string)$f['name']) . '"')
            ->withHeader('X-Content-Type-Options', 'nosniff')
            ->withBody(new Stream(fopen($abs, 'rb')))
            ->withStatus(200);
    }

    // ───── public ─────────────────────────────────────────────────────────────
    public static function publicForm(Request $req, Response $res, array $args): Response
    {
        $f = self::byToken((string)$args['token']);
        if (!$f || (int)$f['active'] !== 1) return Json::err($res, 'Formular nicht verfügbar', 404);
        return Json::ok($res, ['form' => [
            'title'       => $f['title'],
            'description' => $f['description'],
            'fields'      => json_decode((string)$f['fields'], true) ?: [],
            'turnstile'   => self::turnstileKeys() ? \Nyza\Mailer::kv('turnstile_site') : null,
        ]]);
    }

    public static function submit(Request $req, Response $res, array $args): Response
    {
        $f = self::byToken((string)$args['token']);
        if (!$f || (int)$f['active'] !== 1) return Json::err($res, 'Formular nicht verfügbar', 404);
        $fields = json_decode((string)$f['fields'], true) ?: [];
        $body = (array)$req->getParsedBody();
        $uploads = $req->getUploadedFiles();
        if (!self::turnstileOk($req, $body)) return Json::err($res, 'Spamschutz nicht bestanden, bitte nochmal versuchen', 422, 'turnstile');

        $data = [];
        foreach ($fields as $fld) {
            $key = (string)($fld['key'] ?? '');
            if ($key === '' || ($fld['type'] ?? '') === 'file') continue;
            $v = $body['field_' . $key] ?? null;
            if (is_array($v)) $v = implode(', ', array_map('strval', $v));
            $v = $v === null ? '' : trim((string)$v);
            if (!empty($fld['required']) && $v === '') return Json::err($res, 'Bitte alle Pflichtfelder ausfüllen', 422);
            $data[$key] = mb_substr($v, 0, 5000);
        }

        $pdo = Database::pdo();
        $pdo->prepare('INSERT INTO form_submissions (form_id, data, ip) VALUES (?, ?, ?)')
            ->execute([(int)$f['id'], json_encode($data, JSON_UNESCAPED_UNICODE), self::clientIp($req)]);
        $subId = (int)$pdo->lastInsertId();

        // File fields.
        foreach ($fields as $fld) {
            if (($fld['type'] ?? '') !== 'file') continue;
            $key = (string)($fld['key'] ?? '');
            $file = $uploads['field_' . $key] ?? null;
            if (is_array($file)) $file = $file[0] ?? null;
            if (!$file || $file->getError() !== UPLOAD_ERR_OK) {
                if (!empty($fld['required'])) return Json::err($res, 'Datei erforderlich: ' . ($fld['label'] ?? $key), 422);
                continue;
            }
            if ((int)$file->getSize() > self::FILE_MAX) return Json::err($res, 'Datei zu groß (max 20 MB)', 413);
            $name = $file->getClientFilename() ?: 'upload.bin';
            $mime = $file->getClientMediaType() ?: 'application/octet-stream';
            $rel = Storage::relPath((int)$f['user_id'], $name);
            $file->moveTo(Storage::abs($rel));
            $pdo->prepare('INSERT INTO form_files (submission_id, field_key, name, storage_path, mime, size) VALUES (?, ?, ?, ?, ?, ?)')
                ->execute([$subId, $key, mb_substr($name, 0, 255), $rel, mb_substr($mime, 0, 100), (int)$file->getSize()]);
        }

        // "Kontaktdaten anfragen": fields named contact_* create or update the contact.
        $contactNote = null;
        try { $contactNote = self::contactFromSubmission($f, $data); } catch (\Throwable $e) {}

        // Owner mail with the answers (forms are one-off submissions, so no bundling needed).
        try {
            $o = $pdo->prepare('SELECT email FROM users WHERE id = ?'); $o->execute([(int)$f['user_id']]);
            $to = (string)$o->fetchColumn();
            if ($to !== '' && \Nyza\RateLimiter::allow('form_mail:' . (int)$f['id'], 60, 3600)) {
                $rows = []; $replyTo = null;
                foreach ($fields as $fld) {
                    $k = (string)($fld['key'] ?? '');
                    if ($k === '' || !isset($data[$k]) || $data[$k] === '') continue;
                    $rows[] = [(string)($fld['label'] ?? $k), mb_substr($data[$k], 0, 500)];
                    if (!$replyTo && filter_var($data[$k], FILTER_VALIDATE_EMAIL)) $replyTo = $data[$k];
                }
                $title = (string)($f['title'] ?? 'Formular');
                $text = "Neue Einsendung: $title\n\n" . implode("\n", array_map(fn($r) => $r[0] . ': ' . $r[1], $rows));
                \Nyza\Mailer::send($to, 'Neue Einsendung: ' . $title, $text, $replyTo, null,
                    \Nyza\Mailer::html(['brand' => \Nyza\Brand::mailBrand((int)$f['user_id']), 'title' => 'Neue Einsendung: ' . $title, 'rows' => $rows, 'note' => trim(($contactNote ? 'Kontakt ' . $contactNote . '. ' : '') . ($replyTo ? 'Antworten geht direkt an ' . $replyTo . '.' : '')) ?: null]));
            }
        } catch (\Throwable $e) {}

        return Json::ok($res, ['ok' => true], 201);
    }

    // ───── Spam protection (Cloudflare Turnstile) ──────────────────────────────
    private static function turnstileKeys(): bool
    {
        return \Nyza\Mailer::kv('turnstile_site') !== null && \Nyza\Mailer::kv('turnstile_secret') !== null;
    }

    /** With keys saved, every submission needs a valid Turnstile token (checked at Cloudflare). */
    private static function turnstileOk(Request $req, array $body): bool
    {
        if (!self::turnstileKeys()) return true;
        $token = (string)($body['cf-turnstile-response'] ?? '');
        if ($token === '') return false;
        $ctx = stream_context_create(['http' => ['method' => 'POST', 'timeout' => 8, 'header' => "Content-Type: application/x-www-form-urlencoded\r\n",
            'content' => http_build_query(['secret' => \Nyza\Mailer::kv('turnstile_secret'), 'response' => $token, 'remoteip' => self::clientIp($req)])]]);
        $r = @file_get_contents('https://challenges.cloudflare.com/turnstile/v0/siteverify', false, $ctx);
        $d = $r ? json_decode($r, true) : null;
        return !empty($d['success']);
    }

    public static function settings(Request $req, Response $res): Response
    {
        return Json::ok($res, ['site_key' => (string)(\Nyza\Mailer::kv('turnstile_site') ?? ''), 'has_secret' => \Nyza\Mailer::kv('turnstile_secret') !== null,
            'can_edit' => \Nyza\WorkspaceContext::isPrimary((int)$req->getAttribute('uid'))]);
    }

    /** Hauptadmin only: {site_key, secret_key}; empty site key switches the protection off. */
    public static function saveSettings(Request $req, Response $res): Response
    {
        if (!\Nyza\WorkspaceContext::isPrimary((int)$req->getAttribute('uid'))) return Json::err($res, 'Nur der Hauptadmin', 403, 'forbidden');
        $b = (array)$req->getParsedBody();
        $site = trim((string)($b['site_key'] ?? ''));
        \Nyza\Mailer::kvSet('turnstile_site', $site !== '' ? mb_substr($site, 0, 120) : null);
        if ($site === '') \Nyza\Mailer::kvSet('turnstile_secret', null);
        elseif (trim((string)($b['secret_key'] ?? '')) !== '') \Nyza\Mailer::kvSet('turnstile_secret', mb_substr(trim((string)$b['secret_key']), 0, 120));
        return self::settings($req, $res);
    }

    // ───── "Kontaktdaten anfragen" ─────────────────────────────────────────────
    /** Creates the contact (or updates the one with the same e-mail / name) in the form's company. Returns "angelegt: X" / "aktualisiert: X". */
    private static function contactFromSubmission(array $f, array $data): ?string
    {
        $g = static fn(string $k): string => trim((string)($data['contact_' . $k] ?? ''));
        $person = trim($g('first') . ' ' . $g('last'));
        $company = $g('company');
        if ($person === '' && $company === '') return null;
        $vals = array_filter(['email' => $g('email'), 'phone' => $g('phone'), 'street' => $g('street'), 'zip' => $g('zip'), 'city' => $g('city'), 'country' => $g('country'), 'vat_id' => $g('uid')], static fn($v) => $v !== '');
        $name = $company !== '' ? $company : $person;
        $cid = !empty($f['company_id']) ? (int)$f['company_id'] : null;
        $pdo = Database::pdo();
        $find = $pdo->prepare(!empty($vals['email']) ? 'SELECT id FROM contacts WHERE email = ? AND company_id <=> ? LIMIT 1' : 'SELECT id FROM contacts WHERE name = ? AND company_id <=> ? LIMIT 1');
        $find->execute([$vals['email'] ?? $name, $cid]);
        $id = $find->fetchColumn();
        if ($company !== '' && $person !== '') $vals['contact_person'] = $person;
        if ($id) {
            if ($vals) $pdo->prepare('UPDATE contacts SET ' . implode(', ', array_map(static fn($k) => "$k = ?", array_keys($vals))) . ', is_customer = 1 WHERE id = ?')->execute([...array_values($vals), (int)$id]);
            return 'aktualisiert: ' . $name;
        }
        $cols = ['user_id' => (int)$f['user_id'], 'company_id' => $cid, 'kind' => $company !== '' ? 'company' : 'person', 'name' => mb_substr($name, 0, 255), 'is_customer' => 1] + $vals;
        $pdo->prepare('INSERT INTO contacts (' . implode(', ', array_keys($cols)) . ') VALUES (' . implode(', ', array_fill(0, count($cols), '?')) . ')')->execute(array_values($cols));
        return 'angelegt: ' . $name;
    }

    // ───── helpers ─────────────────────────────────────────────────────────────
    private static function encodeFields($fields): string
    {
        if (!is_array($fields)) return '[]';
        $out = [];
        foreach ($fields as $f) {
            if (!is_array($f)) continue;
            $type = in_array($f['type'] ?? '', self::TYPES, true) ? $f['type'] : 'text';
            $key = preg_replace('/[^a-z0-9_]/', '', strtolower((string)($f['key'] ?? ''))) ?: ('f' . substr(md5((string)mt_rand()), 0, 6));
            $opts = [];
            if ($type === 'select' && is_array($f['options'] ?? null)) {
                foreach ($f['options'] as $o) { $o = trim((string)$o); if ($o !== '') $opts[] = mb_substr($o, 0, 120); }
            }
            $out[] = [
                'key' => mb_substr($key, 0, 40),
                'type' => $type,
                'label' => mb_substr(trim((string)($f['label'] ?? 'Feld')), 0, 160) ?: 'Feld',
                'required' => !empty($f['required']),
                'placeholder' => mb_substr(trim((string)($f['placeholder'] ?? '')), 0, 160),
                'options' => $opts,
            ];
        }
        return json_encode($out, JSON_UNESCAPED_UNICODE);
    }

    private static function byToken(string $token): ?array
    {
        $s = Database::pdo()->prepare('SELECT * FROM forms WHERE token = ? LIMIT 1');
        $s->execute([$token]);
        return $s->fetch() ?: null;
    }

    private static function fetchOwned(int $uid, int $id): array
    {
        $s = Database::pdo()->prepare(
            'SELECT f.*, (SELECT COUNT(*) FROM form_submissions s WHERE s.form_id = f.id) AS subs FROM forms f WHERE f.id = ? AND f.user_id = ?'
        );
        $s->execute([$id, $uid]);
        return $s->fetch() ?: [];
    }

    private static function shape(array $r): array
    {
        return [
            'id'          => (int)$r['id'],
            'title'       => $r['title'],
            'description' => $r['description'],
            'fields'      => json_decode((string)($r['fields'] ?? '[]'), true) ?: [],
            'token'       => $r['token'],
            'active'      => (int)$r['active'],
            'submissions' => (int)($r['subs'] ?? 0),
            'created_at'  => $r['created_at'] ?? null,
        ];
    }

    private static function str($v, int $max): ?string
    {
        if ($v === null) return null;
        $v = trim((string)$v);
        return $v === '' ? null : mb_substr($v, 0, $max);
    }

    private static function clientIp(Request $req): string
    {
        $h = $req->getHeaderLine('X-Forwarded-For');
        if ($h !== '') return trim(explode(',', $h)[0]);
        return (string)(($req->getServerParams())['REMOTE_ADDR'] ?? '');
    }
}
