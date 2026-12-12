<?php
declare(strict_types=1);

namespace Nyza\Routes;

use Nyza\Database;
use Nyza\Json;
use Nyza\Mailer;
use Nyza\Middleware\AuthMiddleware;
use Nyza\RateLimiter;
use Nyza\Storage;
use Nyza\WorkspaceContext;
use Psr\Http\Message\ResponseInterface as Response;
use Psr\Http\Message\ServerRequestInterface as Request;
use Slim\App;

/**
 * Server-to-server move.
 *
 * Old server ("source"): the Hauptadmin creates a move code (24 h, stored hashed).
 * With it, /api/migrate/export/* hands out the table list, table rows in batches
 * and every file below the storage root.
 *
 * New server ("target", a fresh install): the Hauptadmin enters the old address +
 * code; the browser then calls /api/migrate/step again and again. Each step does
 * a few seconds of work (one table batch or a handful of files) and remembers where
 * it is in app_kv, so a closed tab or timeout just means "press Weiter".
 *
 * Safety: only into an empty target (no files, no documents) and only between the
 * same schema version — the target's data is replaced by the source's.
 */
final class MigrateRoutes
{
    private const BATCH = 400;
    private const STEP_SECONDS = 15;
    // Never copied: the move itself, and things that belong to the new address.
    private const SKIP_KV = ['migrate_code', 'migrate_code_exp', 'migrate_job', 'app_url'];

    public static function mount(App $app): void
    {
        // source side (public, guarded by the move code)
        $app->get('/api/migrate/export/manifest', [self::class, 'manifest']);
        $app->get('/api/migrate/export/table/{name}', [self::class, 'table']);
        $app->get('/api/migrate/export/file', [self::class, 'file']);
        // admin side
        $app->post('/api/migrate/code', [self::class, 'createCode'])->add(new AuthMiddleware());
        $app->delete('/api/migrate/code', [self::class, 'deleteCode'])->add(new AuthMiddleware());
        $app->get('/api/migrate/status', [self::class, 'status'])->add(new AuthMiddleware());
        $app->post('/api/migrate/start', [self::class, 'start'])->add(new AuthMiddleware());
        $app->post('/api/migrate/step', [self::class, 'step'])->add(new AuthMiddleware());
    }

    private static function primary(Request $req): bool
    {
        return WorkspaceContext::isPrimary((int)$req->getAttribute('uid'));
    }

    // ───── source ─────────────────────────────────────────────────────────────

    public static function createCode(Request $req, Response $res): Response
    {
        if (!self::primary($req)) return Json::err($res, 'Nur Hauptadmin', 403, 'forbidden');
        $code = implode('-', str_split(bin2hex(random_bytes(12)), 6)); // 4 groups of 6 hex
        Mailer::kvSet('migrate_code', hash('sha256', $code));
        Mailer::kvSet('migrate_code_exp', (string)(time() + 86400));
        return Json::ok($res, ['code' => $code, 'expires' => date('d.m.Y H:i', time() + 86400)]);
    }

    public static function deleteCode(Request $req, Response $res): Response
    {
        if (!self::primary($req)) return Json::err($res, 'Nur Hauptadmin', 403, 'forbidden');
        Mailer::kvSet('migrate_code', null); Mailer::kvSet('migrate_code_exp', null);
        return Json::ok($res, ['ok' => true]);
    }

    private static function codeOk(Request $req): bool
    {
        if (!RateLimiter::allowReq($req, 'migrate_export', 3000, 600, '')) return false;
        $given = $req->getHeaderLine('X-Migrate-Code');
        $hash = Mailer::kv('migrate_code');
        if ($given === '' || !$hash || (int)Mailer::kv('migrate_code_exp') < time()) return false;
        if (hash_equals($hash, hash('sha256', $given))) return true;
        RateLimiter::allow('migrate_bad', 20, 600); // count wrong codes
        return false;
    }

    private static function tables(): array
    {
        return array_map(fn($r) => array_values($r)[0], Database::pdo()->query('SHOW TABLES')->fetchAll());
    }

    private static function schemaVersion(): string
    {
        $v = Database::pdo()->query('SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1')->fetchColumn();
        return (string)$v;
    }

    /** Every file below the storage root, relative paths. */
    private static function storageFiles(): array
    {
        $root = Storage::root();
        $out = [];
        $it = new \RecursiveIteratorIterator(new \RecursiveDirectoryIterator($root, \FilesystemIterator::SKIP_DOTS));
        foreach ($it as $f) {
            if (!$f->isFile()) continue;
            $rel = ltrim(str_replace('\\', '/', substr($f->getPathname(), strlen($root))), '/');
            $out[] = ['path' => $rel, 'size' => $f->getSize()];
        }
        return $out;
    }

    public static function manifest(Request $req, Response $res): Response
    {
        if (!self::codeOk($req)) return Json::err($res, 'Ungültiger oder abgelaufener Umzugs-Code', 403, 'bad_code');
        $pdo = Database::pdo();
        $tables = [];
        foreach (self::tables() as $t) $tables[] = ['name' => $t, 'rows' => (int)$pdo->query('SELECT COUNT(*) FROM `' . str_replace('`', '', $t) . '`')->fetchColumn()];
        return Json::ok($res, ['schema' => self::schemaVersion(), 'tables' => $tables, 'files' => self::storageFiles()]);
    }

    public static function table(Request $req, Response $res, array $args): Response
    {
        if (!self::codeOk($req)) return Json::err($res, 'Ungültiger oder abgelaufener Umzugs-Code', 403, 'bad_code');
        $name = (string)$args['name'];
        if (!in_array($name, self::tables(), true)) return Json::err($res, 'Not found', 404);
        $offset = max(0, (int)($req->getQueryParams()['offset'] ?? 0));
        $rows = Database::pdo()->query('SELECT * FROM `' . $name . '` LIMIT ' . self::BATCH . ' OFFSET ' . $offset)->fetchAll();
        if ($name === 'app_kv') $rows = array_values(array_filter($rows, fn($r) => !in_array($r['k'], self::SKIP_KV, true)));
        foreach ($rows as &$r) foreach ($r as $k => $v) { // binary-safe JSON
            if (is_string($v) && !mb_check_encoding($v, 'UTF-8')) $r[$k] = ['__b64' => base64_encode($v)];
        }
        return Json::ok($res, ['rows' => $rows]);
    }

    public static function file(Request $req, Response $res): Response
    {
        if (!self::codeOk($req)) return Json::err($res, 'Ungültiger oder abgelaufener Umzugs-Code', 403, 'bad_code');
        $root = Storage::root();
        $abs = realpath($root . '/' . (string)($req->getQueryParams()['path'] ?? ''));
        if (!$abs || !str_starts_with($abs, $root . DIRECTORY_SEPARATOR) || !is_file($abs)) return Json::err($res, 'Not found', 404);
        while (ob_get_level() > 0) { @ob_end_clean(); }
        header('Content-Type: application/octet-stream');
        header('Content-Length: ' . filesize($abs));
        readfile($abs);
        exit;
    }

    // ───── target ─────────────────────────────────────────────────────────────

    private static function job(): ?array
    {
        $j = Mailer::kv('migrate_job');
        return $j ? json_decode($j, true) : null;
    }

    private static function saveJob(?array $j): void
    {
        Mailer::kvSet('migrate_job', $j ? json_encode($j) : null);
    }

    private static function call(array $j, string $path, ?string $toFile = null): array
    {
        $ch = curl_init(rtrim($j['url'], '/') . $path);
        $fh = $toFile ? fopen($toFile, 'wb') : null;
        curl_setopt_array($ch, [CURLOPT_HTTPHEADER => ['X-Migrate-Code: ' . $j['code']], CURLOPT_TIMEOUT => 300, CURLOPT_FOLLOWLOCATION => true, CURLOPT_FAILONERROR => false]);
        if ($fh) curl_setopt($ch, CURLOPT_FILE, $fh); else curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
        $body = curl_exec($ch);
        $code = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
        $err = curl_error($ch);
        curl_close($ch);
        if ($fh) fclose($fh);
        if ($err) throw new \DomainException('Alter Server nicht erreichbar: ' . $err, 502);
        if ($code === 403) throw new \DomainException('Der Umzugs-Code wurde abgelehnt (falsch oder abgelaufen)', 403);
        if ($code >= 400) throw new \DomainException('Alter Server antwortet mit Fehler ' . $code, 502);
        return $fh ? [] : (json_decode((string)$body, true) ?: []);
    }

    public static function status(Request $req, Response $res): Response
    {
        if (!self::primary($req)) return Json::err($res, 'Nur Hauptadmin', 403, 'forbidden');
        $j = self::job();
        $hasCode = Mailer::kv('migrate_code') && (int)Mailer::kv('migrate_code_exp') > time();
        return Json::ok($res, ['job' => $j ? array_diff_key($j, ['code' => 1, 'manifest' => 1, 'step_key' => 1]) : null, 'code_active' => $hasCode, 'code_expires' => $hasCode ? date('d.m.Y H:i', (int)Mailer::kv('migrate_code_exp')) : null]);
    }

    public static function start(Request $req, Response $res): Response
    {
        if (!self::primary($req)) return Json::err($res, 'Nur Hauptadmin', 403, 'forbidden');
        $b = (array)$req->getParsedBody();
        $url = rtrim(trim((string)($b['url'] ?? '')), '/');
        $code = trim((string)($b['code'] ?? ''));
        if (!preg_match('~^https?://[^\s]+$~', $url) || $code === '') return Json::err($res, 'Adresse und Code angeben', 422);
        $pdo = Database::pdo();
        if ((int)$pdo->query('SELECT COUNT(*) FROM files')->fetchColumn() > 0 || (int)$pdo->query('SELECT COUNT(*) FROM documents')->fetchColumn() > 0) {
            return Json::err($res, 'Dieser Server ist nicht leer. Ein Umzug geht nur in eine frische Installation, weil alle Daten hier ersetzt werden.', 409, 'not_empty');
        }
        $j = ['url' => $url, 'code' => $code];
        $m = self::call($j, '/api/migrate/export/manifest');
        if (($m['schema'] ?? '') !== self::schemaVersion()) {
            return Json::err($res, 'Beide Server müssen auf demselben Stand sein (alt: ' . ($m['schema'] ?? '?') . ', neu: ' . self::schemaVersion() . '). Bitte vorher beide aktualisieren.', 409, 'schema');
        }
        $j += ['step_key' => bin2hex(random_bytes(16)), 'phase' => 'tables', 'table_i' => 0, 'offset' => 0, 'file_i' => 0, 'manifest' => $m,
            'tables_total' => count($m['tables']), 'files_total' => count($m['files']),
            'bytes_total' => array_sum(array_column($m['files'], 'size')), 'bytes_done' => 0, 'started' => date('c')];
        self::saveJob($j);
        return Json::ok($res, ['job' => array_diff_key($j, ['code' => 1, 'manifest' => 1, 'step_key' => 1]), 'step_key' => $j['step_key']]);
    }

    /** One slice of work (≈15 s). The browser calls this until phase === 'done'. */
    public static function step(Request $req, Response $res): Response
    {
        $j = self::job();
        if (!$j) return Json::err($res, 'Kein Umzug gestartet', 404);
        // The users table is replaced during the move, so after that the step key from start() is what counts.
        $sk = $req->getHeaderLine('X-Migrate-Step');
        if (!self::primary($req) && !($sk !== '' && hash_equals((string)($j['step_key'] ?? ''), $sk))) return Json::err($res, 'Nur Hauptadmin', 403, 'forbidden');
        @set_time_limit(120);
        $until = time() + self::STEP_SECONDS;
        $pdo = Database::pdo();
        $tables = $j['manifest']['tables'];

        while ($j['phase'] === 'tables' && time() < $until) {
            if ($j['table_i'] >= count($tables)) { $j['phase'] = 'files'; break; }
            $t = $tables[$j['table_i']]['name'];
            if ($t === 'schema_migrations') { $j['table_i']++; $j['offset'] = 0; continue; } // same version on both, keep ours
            $local = array_map(fn($r) => array_values($r)[0], $pdo->query('SHOW TABLES')->fetchAll());
            if (!in_array($t, $local, true)) { $j['table_i']++; $j['offset'] = 0; continue; }
            $pdo->exec('SET FOREIGN_KEY_CHECKS = 0');
            if ($j['offset'] === 0) {
                if ($t === 'app_kv') $pdo->exec("DELETE FROM app_kv WHERE k NOT IN ('" . implode("','", self::SKIP_KV) . "')");
                else $pdo->exec('DELETE FROM `' . $t . '`');
            }
            $d = self::call($j, '/api/migrate/export/table/' . rawurlencode($t) . '?offset=' . $j['offset']);
            $rows = $d['rows'] ?? [];
            foreach ($rows as $r) {
                foreach ($r as $k => $v) if (is_array($v) && isset($v['__b64'])) $r[$k] = base64_decode($v['__b64']);
                $cols = array_keys($r);
                $pdo->prepare('REPLACE INTO `' . $t . '` (`' . implode('`,`', array_map(fn($c) => str_replace('`', '', $c), $cols)) . '`) VALUES (' . implode(',', array_fill(0, count($cols), '?')) . ')')
                    ->execute(array_values($r));
            }
            $pdo->exec('SET FOREIGN_KEY_CHECKS = 1');
            if (count($rows) < self::BATCH) { $j['table_i']++; $j['offset'] = 0; }
            else $j['offset'] += self::BATCH;
            self::saveJob($j);
        }

        $files = $j['manifest']['files'];
        $root = Storage::root();
        while ($j['phase'] === 'files' && time() < $until) {
            if ($j['file_i'] >= count($files)) { $j['phase'] = 'done'; $j['finished'] = date('c'); break; }
            $f = $files[$j['file_i']];
            $rel = str_replace(['..', '\\'], ['', '/'], (string)$f['path']);
            $abs = $root . '/' . $rel;
            if (!is_file($abs) || filesize($abs) !== (int)$f['size']) { // already there → skip (resume)
                if (!is_dir(dirname($abs))) mkdir(dirname($abs), 0775, true);
                self::call($j, '/api/migrate/export/file?path=' . rawurlencode($rel), $abs . '.part');
                if (filesize($abs . '.part') !== (int)$f['size']) { @unlink($abs . '.part'); throw new \DomainException('Datei unvollständig übertragen: ' . $rel . ' — bitte „Weiter“ drücken', 502); }
                rename($abs . '.part', $abs);
            }
            $j['bytes_done'] += (int)$f['size'];
            $j['file_i']++;
            self::saveJob($j);
        }
        self::saveJob($j);
        return Json::ok($res, ['job' => array_diff_key($j, ['code' => 1, 'manifest' => 1, 'step_key' => 1])]);
    }
}
