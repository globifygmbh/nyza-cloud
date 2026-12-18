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

final class FolderRoutes
{
    /** Allowed folder colour/tone keys (Google-Drive-style colour tags + legacy). */
    private const TONES = ['violet', 'blue', 'teal', 'green', 'yellow', 'orange', 'red', 'pink', 'gray', 'sunset', 'aurora', 'mono'];

    public static function mount(App $app): void
    {
        $app->group('/api/folders', function (RouteCollectorProxy $g) {
            $g->get('',           [self::class, 'list']);
            $g->post('',          [self::class, 'create']);
            $g->get('/{id}',      [self::class, 'show']);
            $g->patch('/{id}',    [self::class, 'rename']);
            $g->post('/{id}/copy', [self::class, 'copy']);
            $g->post('/{id}/pin', [self::class, 'pin']);
            $g->post('/{id}/star', [self::class, 'star']);
            $g->post('/{id}/lock',   [self::class, 'lock']);
            $g->post('/{id}/unlock', [self::class, 'unlock']);
            $g->post('/{id}/open',   [self::class, 'openEncrypted']);
            $g->post('/{id}/restore', [self::class, 'restore']);
            $g->delete('/{id}',   [self::class, 'delete']);
        })->add(new AuthMiddleware());
    }

    /**
     * Copy a folder with everything below it into parent_id (null = top level).
     * Same parent = duplicate ("Name (Kopie)"). Not into itself, not from or into encrypted folders.
     */
    public static function copy(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $pdo = Database::pdo();
        $id = (int)$args['id'];
        $b = (array)$req->getParsedBody();
        $parent = array_key_exists('parent_id', $b) && $b['parent_id'] !== null ? (int)$b['parent_id'] : null;
        $all = $pdo->prepare('SELECT * FROM folders WHERE user_id = ? AND deleted_at IS NULL');
        $all->execute([$uid]);
        $byId = []; $kids = [];
        foreach ($all->fetchAll() as $f) { $byId[(int)$f['id']] = $f; $kids[(int)($f['parent_id'] ?? 0)][] = (int)$f['id']; }
        if (!isset($byId[$id])) return Json::err($res, 'Ordner nicht gefunden', 404);
        if ($parent !== null && !isset($byId[$parent])) return Json::err($res, 'Zielordner nicht gefunden', 404);
        $tree = [$id];
        for ($i = 0; $i < count($tree); $i++) foreach ($kids[$tree[$i]] ?? [] as $k) $tree[] = $k;
        if ($parent !== null && in_array($parent, $tree, true)) return Json::err($res, 'Ein Ordner kann nicht in sich selbst kopiert werden', 422);
        foreach ($tree as $t) if (!empty($byId[$t]['encrypted'])) return Json::err($res, 'Verschlüsselte Ordner lassen sich nicht kopieren', 422, 'encrypted');
        if ($parent !== null && !empty($byId[$parent]['encrypted'])) return Json::err($res, 'In verschlüsselte Ordner kann nicht kopiert werden', 422, 'encrypted');
        $place = implode(',', array_fill(0, count($tree), '?'));
        $fs = $pdo->prepare("SELECT * FROM files WHERE user_id = ? AND folder_id IN ($place) AND deleted_at IS NULL");
        $fs->execute(array_merge([$uid], $tree));
        $files = [];
        foreach ($fs->fetchAll() as $f) $files[(int)$f['folder_id']][] = $f;
        $total = array_sum(array_map(fn($l) => array_sum(array_map(fn($f) => (int)$f['size'], $l)), $files));
        $u = $pdo->prepare('SELECT storage_quota, storage_used FROM users WHERE id = ?'); $u->execute([$uid]); $q = $u->fetch();
        if ($q && (int)$q['storage_used'] + $total > (int)$q['storage_quota']) return Json::err($res, 'Nicht genug Speicherplatz', 413, 'quota_exceeded');

        // Top folder name: free among the target's subfolders ("Name (Kopie)", "Name (Kopie 2)" …).
        $taken = array_map(fn($k) => mb_strtolower((string)$byId[$k]['name']), $kids[$parent ?? 0] ?? []);
        $name = (string)$byId[$id]['name'];
        if (in_array(mb_strtolower($name), $taken, true)) {
            for ($n = 1; ; $n++) { $cand = $name . ($n === 1 ? ' (Kopie)' : " (Kopie $n)"); if (!in_array(mb_strtolower($cand), $taken, true)) { $name = $cand; break; } }
        }
        // lock_hash travels along, so a PIN-locked folder doesn't come out unlocked as a copy
        $ins = $pdo->prepare('INSERT INTO folders (user_id, parent_id, name, kind, tone, auto_rename, lock_hash) VALUES (?, ?, ?, ?, ?, ?, ?)');
        $copyTree = function (int $from, ?int $to, string $as) use (&$copyTree, $byId, $kids, $files, $ins, $pdo, $uid): int {
            $src = $byId[$from];
            $ins->execute([$uid, $to, $as, $src['kind'] ?? 'normal', $src['tone'] ?? 'violet', (int)($src['auto_rename'] ?? 0), $src['lock_hash'] ?? null]);
            $newId = (int)$pdo->lastInsertId();
            foreach ($files[$from] ?? [] as $f) FileRoutes::copyRow($uid, $f, $newId);
            foreach ($kids[$from] ?? [] as $k) $copyTree($k, $newId, (string)$byId[$k]['name']);
            return $newId;
        };
        $newId = $copyTree($id, $parent, $name);
        return Json::ok($res, ['ok' => true, 'folder_id' => $newId, 'files' => array_sum(array_map('count', $files)), 'folders' => count($tree)], 201);
    }

    public static function list(Request $req, Response $res): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $qp = $req->getQueryParams();
        $pdo = Database::pdo();

        // ?all=1 → flat list of every folder (used by the move-target picker).
        if (isset($qp['all'])) {
            $stmt = $pdo->prepare('SELECT * FROM folders WHERE user_id = ? AND deleted_at IS NULL ORDER BY name');
            $stmt->execute([$uid]);
            return Json::ok($res, ['folders' => self::decorateWithStats($stmt->fetchAll(), $uid)]);
        }

        // ?starred=1 → the favourites, for "Favoriten"
        if (isset($qp['starred'])) {
            $stmt = $pdo->prepare('SELECT * FROM folders WHERE user_id = ? AND deleted_at IS NULL AND starred = 1 ORDER BY name');
            $stmt->execute([$uid]);
            return Json::ok($res, ['folders' => self::decorateWithStats($stmt->fetchAll(), $uid)]);
        }

        $parent = $qp['parent_id'] ?? null;
        $sql = 'SELECT * FROM folders WHERE user_id = ? AND deleted_at IS NULL '
             . ($parent === null ? 'AND parent_id IS NULL ' : 'AND parent_id = ? ')
             . 'ORDER BY pinned DESC, updated_at DESC';
        $stmt = $pdo->prepare($sql);
        $stmt->execute($parent === null ? [$uid] : [$uid, (int)$parent]);
        return Json::ok($res, ['folders' => self::decorateWithStats($stmt->fetchAll(), $uid)]);
    }

    /** Strip the lock hash from a folder row and expose a `locked` boolean. */
    public static function decorate(array $f): array
    {
        $f['locked'] = !empty($f['lock_hash']);
        $f['encrypted'] = !empty($f['encrypted']);
        unset($f['lock_hash'], $f['enc_salt'], $f['enc_check']); // never send the crypto material to the browser
        return $f;
    }

    /** decorate() each row plus merge in its recursive item_count/total_size. */
    public static function decorateWithStats(array $rows, int $ownerUid): array
    {
        $stats = self::recursiveStats($ownerUid);
        return array_map(function ($f) use ($stats) {
            $s = $stats[(int)$f['id']] ?? ['item_count' => 0, 'total_size' => 0];
            return array_merge(self::decorate($f), $s);
        }, $rows);
    }

    /**
     * Recursive (folder + every live descendant folder) file count/size for
     * every live folder owned by $ownerUid, computed in one pass over the
     * whole tree — avoids per-folder correlated subqueries and WITH RECURSIVE
     * (needs MySQL 8.0+ / MariaDB 10.2.2+, see delete() below for why that
     * matters here).
     * @return array<int, array{item_count:int, total_size:int}>
     */
    private static function recursiveStats(int $ownerUid): array
    {
        $pdo = Database::pdo();
        $direct = [];
        $stmt = $pdo->prepare(
            'SELECT folder_id, COUNT(*) AS c, COALESCE(SUM(size),0) AS s FROM files '
            . 'WHERE user_id = ? AND deleted_at IS NULL AND folder_id IS NOT NULL GROUP BY folder_id'
        );
        $stmt->execute([$ownerUid]);
        foreach ($stmt->fetchAll() as $r) { $direct[(int)$r['folder_id']] = [(int)$r['c'], (int)$r['s']]; }

        $children = [];
        $ids = [];
        $fstmt = $pdo->prepare('SELECT id, parent_id FROM folders WHERE user_id = ? AND deleted_at IS NULL');
        $fstmt->execute([$ownerUid]);
        foreach ($fstmt->fetchAll() as $r) {
            $id = (int)$r['id'];
            $ids[] = $id;
            $pid = $r['parent_id'] !== null ? (int)$r['parent_id'] : 0;
            $children[$pid][] = $id;
        }

        $memo = [];
        $compute = function (int $id) use (&$compute, &$memo, $children, $direct): array {
            if (isset($memo[$id])) return $memo[$id];
            $c = $direct[$id][0] ?? 0;
            $s = $direct[$id][1] ?? 0;
            foreach ($children[$id] ?? [] as $childId) {
                [$cc, $cs] = $compute($childId);
                $c += $cc;
                $s += $cs;
            }
            return $memo[$id] = [$c, $s];
        };
        foreach ($ids as $id) $compute($id);

        $out = [];
        foreach ($memo as $id => [$c, $s]) { $out[$id] = ['item_count' => $c, 'total_size' => $s]; }
        return $out;
    }

    /**
     * Who owns what $uid creates in $folderId: the folder's owner, so a team member's upload or subfolder in a
     * shared folder is the owner's like everything else in it (rename, delete, share links, counts, storage).
     * Null when $uid may not put anything there (not their folder and not shared with them).
     */
    public static function ownerForNew(int $uid, ?int $folderId): ?int
    {
        if ($folderId === null) return $uid;
        if (!InternalShareRoutes::accessibleFolder($uid, $folderId)) return null;
        $s = Database::pdo()->prepare('SELECT user_id FROM folders WHERE id = ? AND deleted_at IS NULL');
        $s->execute([$folderId]);
        $owner = $s->fetchColumn();
        return $owner === false ? null : (int)$owner;
    }

    public static function create(Request $req, Response $res): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $b = (array) $req->getParsedBody();
        $name = trim((string)($b['name'] ?? ''));
        if ($name === '') return Json::err($res, 'Name required', 422);

        $kind = in_array($b['kind'] ?? 'normal', ['normal', 'gallery'], true) ? $b['kind'] : 'normal';
        $tone = in_array($b['tone'] ?? 'violet', self::TONES, true) ? $b['tone'] : 'violet';
        $parent = isset($b['parent_id']) ? (int)$b['parent_id'] : null;
        $owner = self::ownerForNew($uid, $parent);
        if ($owner === null) return Json::err($res, 'Ordner nicht gefunden', 404);
        $autoRename = !empty($b['auto_rename']) ? 1 : 0;
        if ($parent && self::isEncrypted($parent)) return Json::err($res, 'In verschlüsselten Ordnern gibt es keine Unterordner', 422, 'encrypted');
        $encPw = (string)($b['encrypt_password'] ?? '');
        if ($encPw !== '' && $parent) return Json::err($res, 'Verschlüsselte Ordner gibt es nur auf der obersten Ebene', 422, 'encrypted');
        if ($encPw !== '') {
            if (!\Nyza\Crypt::available()) return Json::err($res, 'Verschlüsselung ist auf diesem Server nicht verfügbar (PHP sodium fehlt)', 501);
            if (strlen($encPw) < 8) return Json::err($res, 'Das Passwort braucht mindestens 8 Zeichen', 422);
        }

        $stmt = Database::pdo()->prepare(
            'INSERT INTO folders (user_id, parent_id, name, kind, tone, auto_rename, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)'
        );
        $stmt->execute([$owner, $parent, $name, $kind, $tone, $encPw !== '' ? 0 : $autoRename, $uid]);
        $id = (int)Database::pdo()->lastInsertId();
        if ($encPw !== '') {
            [$salt, $check] = \Nyza\Crypt::setup($encPw);
            Database::pdo()->prepare('UPDATE folders SET encrypted = 1, enc_salt = ?, enc_check = ? WHERE id = ?')->execute([$salt, $check, $id]);
        }
        return Json::ok($res, ['folder' => self::decorate(self::fetchOne($owner, $id) ?: [])], 201);
    }

    public static function show(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $id = (int)$args['id'];
        $folder = self::fetchOne($uid, $id);

        // Internal sharing: allow read access to a folder shared with this user
        // (directly or via an ancestor). For a shared folder we fall back to a
        // by-id fetch so the viewer can see the owner's folder + its contents.
        if (!$folder && InternalShareRoutes::accessibleFolder($uid, $id)) {
            $folder = self::fetchAny($id);
        }
        if (!$folder) return Json::err($res, 'Not found', 404);

        // Encrypted folder: needs an unlock token (X-Folder-Key, from POST /open).
        if (!empty($folder['encrypted']) && !\Nyza\Crypt::key($id)) {
            return Json::err($res, 'Verschlüsselter Ordner — bitte entsperren', 423, 'encrypted');
        }

        // Locked Vault: require the folder password before listing contents.
        if (!empty($folder['lock_hash'])) {
            $pass = $req->getHeaderLine('X-Folder-Pass');
            if ($pass === '') $pass = (string)($req->getQueryParams()['pass'] ?? '');
            if ($pass === '' || !password_verify($pass, (string)$folder['lock_hash'])) {
                return Json::err($res, 'Ordner gesperrt', 423, 'locked');
            }
        }

        // Fill missing capture times from EXIF so the gallery sorts correctly
        // (cheap once filled; no-op for already-processed folders).
        try { FileRoutes::backfillTakenAt($id, 500); } catch (\Throwable $e) {}

        // Once access is confirmed, list the folder's ACTUAL contents (owner's
        // files / subfolders) by folder_id — not by the viewer's user_id — so a
        // shared folder shows what's really inside it. deleted_at still filtered.
        $files = Database::pdo()->prepare('SELECT * FROM files WHERE folder_id = ? AND deleted_at IS NULL ORDER BY pinned DESC, created_at DESC');
        $files->execute([$id]);
        $sub = Database::pdo()->prepare('SELECT * FROM folders WHERE parent_id = ? AND deleted_at IS NULL ORDER BY pinned DESC, updated_at DESC');
        $sub->execute([$id]);
        // Counts are recursive (include nested subfolders' files), so a folder
        // that only contains subfolders still shows what's really inside it.
        $stats = self::recursiveStats((int)$folder['user_id']);
        return Json::ok($res, [
            'folder' => array_merge(self::decorate($folder), $stats[$id] ?? ['item_count' => 0, 'total_size' => 0]),
            'path' => self::ancestorPath($id),
            'files' => FileRoutes::reveal($files->fetchAll()),
            'subfolders' => array_map(function ($f) use ($stats) {
                return array_merge(self::decorate($f), $stats[(int)$f['id']] ?? ['item_count' => 0, 'total_size' => 0]);
            }, $sub->fetchAll()),
        ]);
    }

    /** Ancestor chain (root → parent), excluding the folder itself. */
    private static function ancestorPath(int $id): array
    {
        $pdo = Database::pdo();
        $stmt = $pdo->prepare('SELECT id, name, parent_id FROM folders WHERE id = ?');
        $chain = [];
        $cur = $id; $guard = 0;
        while ($cur !== null && $guard++ < 100) {
            $stmt->execute([$cur]);
            $row = $stmt->fetch();
            if (!$row) break;
            if ((int)$row['id'] !== $id) array_unshift($chain, ['id' => (int)$row['id'], 'name' => $row['name']]);
            $cur = $row['parent_id'] !== null ? (int)$row['parent_id'] : null;
        }
        return $chain;
    }

    /** Fetch a live folder row by id regardless of owner (used after a shared
     *  access check has already authorised the viewer). */
    private static function fetchAny(int $id): ?array
    {
        // item_count/total_size are filled in by the caller (show() merges in
        // recursiveStats() once it knows the folder's actual owner).
        $stmt = Database::pdo()->prepare('SELECT * FROM folders WHERE id = ? AND deleted_at IS NULL');
        $stmt->execute([$id]);
        $f = $stmt->fetch();
        return $f ?: null;
    }

    public static function rename(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $id = (int)$args['id'];
        $b = (array) $req->getParsedBody();
        $owner = $uid;
        if (!self::fetchOne($uid, $id)) {
            // The team in a shared folder may rename the folders in there and move them to another folder in there;
            // nothing else (not the shared folder itself, no colour or kind).
            $f = self::fetchAny($id);
            $b = array_intersect_key($b, ['parent_id' => 1, 'name' => 1]);
            if (!$f || !$b || $f['parent_id'] === null
                || !InternalShareRoutes::accessibleFolder($uid, (int)$f['parent_id'])) return Json::err($res, 'Not found', 404);
            $owner = (int)$f['user_id'];
        }

        // Moving: parent_id may be set (int) or explicitly null (→ root).
        $movingParent = array_key_exists('parent_id', $b);
        $newParent = $movingParent ? ($b['parent_id'] !== null ? (int)$b['parent_id'] : null) : null;
        // Encrypted folders stay on the top level (inside a shared folder they'd leak into shares) and take no subfolders.
        if ($movingParent && $newParent !== null && (self::isEncrypted((int)$args['id']) || self::isEncrypted($newParent))) {
            return Json::err($res, 'Verschlüsselte Ordner bleiben auf der obersten Ebene', 422, 'encrypted');
        }
        if ($movingParent && $newParent !== null) {
            if ($newParent === $id) return Json::err($res, 'Ordner kann nicht in sich selbst verschoben werden', 422);
            // target: a folder the mover may add to, of the same owner (the folder stays theirs), not inside $id
            if (self::ownerForNew($uid, $newParent) !== $owner) return Json::err($res, 'Zielordner nicht gefunden', 404);
            if (in_array($newParent, self::descendantIds($owner, $id), true)) {
                return Json::err($res, 'Ordner kann nicht in einen Unterordner verschoben werden', 422);
            }
        }
        if ($movingParent && $newParent === null && $owner !== $uid) return Json::err($res, 'Zielordner nicht gefunden', 404);

        $tone = (isset($b['tone']) && in_array($b['tone'], self::TONES, true)) ? $b['tone'] : null;
        $autoRename = array_key_exists('auto_rename', $b) ? (!empty($b['auto_rename']) ? 1 : 0) : null;
        $pdo = Database::pdo();
        $stmt = $pdo->prepare(
            'UPDATE folders SET name = COALESCE(?, name), kind = COALESCE(?, kind), tone = COALESCE(?, tone), auto_rename = COALESCE(?, auto_rename), updated_at = CURRENT_TIMESTAMP '
            . 'WHERE id = ? AND user_id = ?'
        );
        $stmt->execute([$b['name'] ?? null, $b['kind'] ?? null, $tone, $autoRename, $id, $owner]);

        if ($movingParent) {
            $pdo->prepare('UPDATE folders SET parent_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?')
                ->execute([$newParent, $id, $owner]);
        }
        return Json::ok($res, ['folder' => self::decorate(self::fetchOne($owner, $id) ?: [])]);
    }

    /** Set or change the folder's vault password. */
    public static function lock(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $id = (int)$args['id'];
        if (!self::fetchOne($uid, $id)) return Json::err($res, 'Not found', 404);
        $b = (array)$req->getParsedBody();
        $pw = (string)($b['password'] ?? '');
        if (strlen($pw) < 4) return Json::err($res, 'Passwort zu kurz (min. 4 Zeichen)', 422);
        Database::pdo()->prepare('UPDATE folders SET lock_hash = ? WHERE id = ? AND user_id = ?')
            ->execute([password_hash($pw, PASSWORD_BCRYPT), $id, $uid]);
        return Json::ok($res, ['ok' => true]);
    }

    /** Remove the lock (requires the current password). */
    /** True if the folder is encrypted or the file lies in one — such things are never shared. */
    public static function encGuard(?int $folderId, ?int $fileId = null): bool
    {
        if ($folderId && self::isEncrypted($folderId)) return true;
        if ($fileId) {
            try { $s = Database::pdo()->prepare('SELECT enc_meta IS NOT NULL FROM files WHERE id = ?'); $s->execute([$fileId]); return (bool)$s->fetchColumn(); }
            catch (\Throwable $e) { return false; }
        }
        return false;
    }

    public static function isEncrypted(int $folderId): bool
    {
        try { $s = Database::pdo()->prepare('SELECT encrypted FROM folders WHERE id = ?'); $s->execute([$folderId]); return (int)$s->fetchColumn() === 1; }
        catch (\Throwable $e) { return false; } // column missing until migration 073
    }

    /** Check the password of an encrypted folder and hand out a 12 h unlock token. */
    public static function openEncrypted(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $id = (int)$args['id'];
        $f = self::fetchOne($uid, $id);
        if (!$f || empty($f['encrypted'])) return Json::err($res, 'Not found', 404);
        if (!\Nyza\RateLimiter::allowReq($req, 'enc_open', 10, 300, (string)$id)) return Json::err($res, 'Zu viele Versuche — bitte später', 429, 'rate_limited');
        $key = \Nyza\Crypt::unlock((string)(((array)$req->getParsedBody())['password'] ?? ''), (string)$f['enc_salt'], (string)$f['enc_check']);
        if (!$key) return Json::err($res, 'Falsches Passwort', 403, 'bad_password');
        return Json::ok($res, ['token' => \Nyza\Crypt::token($id, $key)]);
    }

    public static function unlock(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $id = (int)$args['id'];
        $f = self::fetchOne($uid, $id);
        if (!$f) return Json::err($res, 'Not found', 404);
        $b = (array)$req->getParsedBody();
        $pw = (string)($b['password'] ?? '');
        if (!empty($f['lock_hash']) && !password_verify($pw, (string)$f['lock_hash'])) {
            return Json::err($res, 'Falsches Passwort', 403);
        }
        Database::pdo()->prepare('UPDATE folders SET lock_hash = NULL WHERE id = ? AND user_id = ?')->execute([$id, $uid]);
        return Json::ok($res, ['ok' => true]);
    }

    /** All descendant folder ids of $id (excluding $id), breadth-first. */
    private static function descendantIds(int $uid, int $id): array
    {
        $pdo = Database::pdo();
        $child = $pdo->prepare('SELECT id FROM folders WHERE parent_id = ? AND user_id = ?');
        $out = [];
        $frontier = [$id];
        $guard = 0;
        while ($frontier && $guard++ < 10000) {
            $next = [];
            foreach ($frontier as $fid) {
                $child->execute([$fid, $uid]);
                foreach ($child->fetchAll() as $r) { $out[] = (int)$r['id']; $next[] = (int)$r['id']; }
            }
            $frontier = $next;
        }
        return $out;
    }

    // Soft delete — moves the folder AND its entire subtree (nested subfolders
    // + all files within) to the Papierkorb, mirroring file soft-delete
    // (FileRoutes::delete sets deleted_at). Blobs stay on disk and quota still
    // counts them; permanent removal happens via empty-trash. The subtree is
    // walked in PHP (breadth-first) over LIVE folders only — WITH RECURSIVE
    // needs MySQL 8.0+ / MariaDB 10.2.2+, and this app must run on older shared
    // hosts too. Each soft-deleted file/subfolder is stamped with the SAME
    // deleted_at instant as the root so restore can bring back exactly the rows
    // that were trashed together.
    public static function delete(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $id = (int)$args['id'];
        $pdo = Database::pdo();

        // Guard: the folder must exist, belong to the user, and be live.
        if (!self::fetchOne($uid, $id)) {
            // A team member deletes a folder they made in a shared folder, as long as no one else's files are in it.
            $f = self::fetchAny($id);
            if (!$f || (int)($f['created_by'] ?? 0) !== $uid || $f['parent_id'] === null
                || !InternalShareRoutes::accessibleFolder($uid, (int)$f['parent_id'])) return Json::err($res, 'Not found', 404);
            $ids = self::liveSubtreeIds((int)$f['user_id'], $id);
            $others = $pdo->prepare('SELECT COUNT(*) FROM files WHERE deleted_at IS NULL AND NOT (created_by <=> ?) AND folder_id IN (' . implode(',', array_fill(0, count($ids), '?')) . ')');
            $others->execute(array_merge([$uid], $ids));
            if ((int)$others->fetchColumn() > 0) return Json::err($res, 'In diesem Ordner liegen Dateien von anderen, die kann nur der Besitzer löschen', 403);
            $uid = (int)$f['user_id']; // into the owner's trash, so the owner can bring it back
        }

        $allIds = self::liveSubtreeIds($uid, $id);

        // One shared timestamp marks the whole subtree as trashed together.
        $now = date('Y-m-d H:i:s');
        $place = implode(',', array_fill(0, count($allIds), '?'));

        // Soft-delete every LIVE file in the subtree (skip already-trashed ones
        // so an earlier individual trash time is preserved).
        $pdo->prepare(
            "UPDATE files SET deleted_at = ? WHERE user_id = ? AND deleted_at IS NULL AND folder_id IN ($place)"
        )->execute(array_merge([$now, $uid], $allIds));

        // Soft-delete the folder + every descendant folder.
        $pdo->prepare(
            "UPDATE folders SET deleted_at = ? WHERE user_id = ? AND deleted_at IS NULL AND id IN ($place)"
        )->execute(array_merge([$now, $uid], $allIds));

        return Json::ok($res, ['ok' => true, 'trashed' => true]);
    }

    // Restore a trashed folder and the files/subfolders that were trashed in the
    // same operation (matched by the shared deleted_at instant). Best-effort: if
    // the parent is still trashed, the restored folder surfaces at its original
    // parent only once that parent is itself restored — but its rows are no
    // longer lost. Mirrors FileRoutes::restore (deleted_at = NULL).
    public static function restore(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $id = (int)$args['id'];
        $pdo = Database::pdo();

        $stmt = $pdo->prepare('SELECT deleted_at FROM folders WHERE id = ? AND user_id = ? AND deleted_at IS NOT NULL');
        $stmt->execute([$id, $uid]);
        $row = $stmt->fetch();
        if (!$row) return Json::err($res, 'Not found', 404);
        $when = (string)$row['deleted_at'];

        // Restore the folder itself.
        $pdo->prepare('UPDATE folders SET deleted_at = NULL WHERE id = ? AND user_id = ?')
            ->execute([$id, $uid]);

        // Restore the rest of the subtree that was trashed at the SAME instant.
        // Walk the (now partially trashed) tree from this folder, keeping only
        // descendants whose deleted_at matches the root's trash time.
        $allIds = self::trashedSubtreeIds($uid, $id, $when);
        if ($allIds) {
            $place = implode(',', array_fill(0, count($allIds), '?'));
            $pdo->prepare(
                "UPDATE folders SET deleted_at = NULL WHERE user_id = ? AND deleted_at = ? AND id IN ($place)"
            )->execute(array_merge([$uid, $when], $allIds));
        }

        // Restore files in the whole (now-restored) subtree that share the trash
        // time. Include the root id so its own files come back too.
        $fileScope = array_merge([$id], $allIds);
        $fplace = implode(',', array_fill(0, count($fileScope), '?'));
        $pdo->prepare(
            "UPDATE files SET deleted_at = NULL WHERE user_id = ? AND deleted_at = ? AND folder_id IN ($fplace)"
        )->execute(array_merge([$uid, $when], $fileScope));

        return Json::ok($res, ['ok' => true, 'folder' => self::fetchOne($uid, $id)]);
    }

    /** Folder id + all LIVE descendant folder ids, breadth-first. */
    private static function liveSubtreeIds(int $uid, int $id): array
    {
        $pdo = Database::pdo();
        $childStmt = $pdo->prepare('SELECT id FROM folders WHERE parent_id = ? AND user_id = ? AND deleted_at IS NULL');
        $allIds = [$id];
        $frontier = [$id];
        $guard = 0;
        while ($frontier && $guard++ < 10000) {
            $next = [];
            foreach ($frontier as $fid) {
                $childStmt->execute([$fid, $uid]);
                foreach ($childStmt->fetchAll() as $row) {
                    $cid = (int)$row['id'];
                    $allIds[] = $cid;
                    $next[] = $cid;
                }
            }
            $frontier = $next;
        }
        return $allIds;
    }

    /** Descendant folder ids of $id that were trashed at $when (excluding $id). */
    private static function trashedSubtreeIds(int $uid, int $id, string $when): array
    {
        $pdo = Database::pdo();
        $childStmt = $pdo->prepare('SELECT id FROM folders WHERE parent_id = ? AND user_id = ? AND deleted_at = ?');
        $out = [];
        $frontier = [$id];
        $guard = 0;
        while ($frontier && $guard++ < 10000) {
            $next = [];
            foreach ($frontier as $fid) {
                $childStmt->execute([$fid, $uid, $when]);
                foreach ($childStmt->fetchAll() as $row) {
                    $cid = (int)$row['id'];
                    $out[] = $cid;
                    $next[] = $cid;
                }
            }
            $frontier = $next;
        }
        return $out;
    }

    // shortcut: the star sits on the folder row, so only the owner can star it (same as files.starred); a folder shared with you can't be a favourite yet. A per-user table if colleagues ask for it.
    public static function star(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $on = !empty(((array)$req->getParsedBody())['starred']) ? 1 : 0;
        $own = Database::pdo()->prepare('SELECT 1 FROM folders WHERE id = ? AND user_id = ? AND deleted_at IS NULL');
        $own->execute([(int)$args['id'], $uid]);
        if (!$own->fetchColumn()) return Json::err($res, 'Nur eigene Ordner können Favoriten sein', 404);
        Database::pdo()->prepare('UPDATE folders SET starred = ?, updated_at = updated_at WHERE id = ? AND user_id = ? AND deleted_at IS NULL') // a star is no change to the folder
            ->execute([$on, (int)$args['id'], $uid]);
        return Json::ok($res, ['ok' => true, 'starred' => (bool)$on]);
    }

    public static function pin(Request $req, Response $res, array $args): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $id = (int)$args['id'];
        $stmt = Database::pdo()->prepare('SELECT pinned FROM folders WHERE id = ? AND user_id = ?');
        $stmt->execute([$id, $uid]);
        $row = $stmt->fetch();
        if (!$row) return Json::err($res, 'Not found', 404);
        $newPin = $row['pinned'] ? 0 : 1;
        Database::pdo()->prepare('UPDATE folders SET pinned = ? WHERE id = ? AND user_id = ?')
            ->execute([$newPin, $id, $uid]);
        return Json::ok($res, ['ok' => true, 'pinned' => (bool)$newPin]);
    }

    public static function fetchOne(int $uid, int $id): ?array
    {
        $stmt = Database::pdo()->prepare('SELECT * FROM folders WHERE id = ? AND user_id = ? AND deleted_at IS NULL');
        $stmt->execute([$id, $uid]);
        $f = $stmt->fetch();
        if (!$f) return null;
        $stats = self::recursiveStats($uid)[$id] ?? ['item_count' => 0, 'total_size' => 0];
        return array_merge($f, $stats);
    }
}
