<?php
declare(strict_types=1);

namespace Nyza\Routes;

use Nyza\Auth;
use Nyza\Database;
use Nyza\Json;
use Nyza\Mailer;
use Nyza\Middleware\AuthMiddleware;
use Nyza\RateLimiter;
use Psr\Http\Message\ResponseInterface as Response;
use Psr\Http\Message\ServerRequestInterface as Request;
use Slim\App;

/**
 * Passkeys (WebAuthn) without a library. The browser hands over the public key as SPKI
 * (AuthenticatorAttestationResponse.getPublicKey()), so there is no CBOR to parse; attestation is
 * "none" (no Apple/Google account needed). Checked here: challenge, origin, rpId hash, user
 * presence, the signature (openssl) and the counter. A passkey sign-in replaces password + 2FA.
 */
final class PasskeyRoutes
{
    private const ALGS = [-7, -257]; // ES256, RS256

    public static function mount(App $app): void
    {
        $app->post('/api/passkeys/login/options', [self::class, 'loginOptions']);
        $app->post('/api/passkeys/login', [self::class, 'login']);
        $app->get('/api/passkeys', [self::class, 'list'])->add(new AuthMiddleware());
        $app->post('/api/passkeys/register/options', [self::class, 'registerOptions'])->add(new AuthMiddleware());
        $app->post('/api/passkeys/register', [self::class, 'register'])->add(new AuthMiddleware());
        $app->delete('/api/passkeys/{id:[0-9]+}', [self::class, 'delete'])->add(new AuthMiddleware());
    }

    public static function b64u(string $bin): string { return rtrim(strtr(base64_encode($bin), '+/', '-_'), '='); }
    public static function unb64u(string $s): string { return (string)base64_decode(strtr($s, '-_', '+/') . str_repeat('=', (4 - strlen($s) % 4) % 4), true); }

    /** The page's origin (Origin header, only when it is this server), else the saved cloud address. */
    private static function origin(Request $req): string
    {
        $o = rtrim($req->getHeaderLine('Origin'), '/');
        $host = strtolower((string)preg_replace('/:\d+$/', '', $req->getHeaderLine('Host')));
        if ($o !== '' && strtolower((string)parse_url($o, PHP_URL_HOST)) === $host) return $o;
        $p = parse_url((string)(Mailer::kv('app_url') ?? ''));
        return !empty($p['host']) ? ($p['scheme'] ?? 'https') . '://' . $p['host'] . (isset($p['port']) ? ':' . $p['port'] : '') : '';
    }

    private static function newChallenge(?int $uid): array
    {
        $id = bin2hex(random_bytes(12));
        $c = self::b64u(random_bytes(32));
        Mailer::kvSet('pk_chal:' . $id, json_encode(['c' => $c, 'uid' => $uid, 'exp' => time() + 300]));
        return ['challenge_id' => $id, 'challenge' => $c];
    }

    /** One-time: the challenge is deleted when it is read. */
    private static function takeChallenge(string $id): ?array
    {
        if (!preg_match('/^[a-f0-9]{24}$/', $id)) return null;
        $raw = Mailer::kv('pk_chal:' . $id);
        Mailer::kvSet('pk_chal:' . $id, null);
        $d = $raw ? json_decode($raw, true) : null;
        return is_array($d) && ($d['exp'] ?? 0) >= time() ? $d : null;
    }

    /** clientDataJSON + authenticatorData checks shared by sign-up and sign-in. Returns the authData bytes or an error text. */
    private static function verifyCommon(Request $req, array $cred, string $type, array $chal): array
    {
        $origin = self::origin($req);
        $cdRaw = self::unb64u((string)($cred['clientDataJSON'] ?? ''));
        $cd = json_decode($cdRaw, true);
        if (!is_array($cd) || ($cd['type'] ?? '') !== $type) return [null, null, 'Antwort des Geräts ungültig'];
        if (!hash_equals($chal['c'], (string)($cd['challenge'] ?? ''))) return [null, null, 'Anfrage abgelaufen, bitte nochmal'];
        if ($origin === '' || ($cd['origin'] ?? '') !== $origin) return [null, null, 'Falsche Adresse'];
        $ad = self::unb64u((string)($cred['authenticatorData'] ?? ''));
        if (strlen($ad) < 37 || !hash_equals(hash('sha256', (string)parse_url($origin, PHP_URL_HOST), true), substr($ad, 0, 32))) return [null, null, 'Passkey gehört zu einer anderen Adresse'];
        if (!(ord($ad[32]) & 0x01)) return [null, null, 'Bestätigung am Gerät fehlt'];
        return [$ad, $cdRaw, null];
    }

    public static function registerOptions(Request $req, Response $res): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $u = Database::pdo()->prepare('SELECT email, name FROM users WHERE id = ?');
        $u->execute([$uid]);
        $user = $u->fetch();
        $ex = Database::pdo()->prepare('SELECT credential_id FROM passkeys WHERE user_id = ?');
        $ex->execute([$uid]);
        $origin = self::origin($req);
        return Json::ok($res, self::newChallenge($uid) + [
            'rp' => ['id' => (string)parse_url($origin, PHP_URL_HOST), 'name' => 'Nyza Cloud'],
            'user' => ['id' => self::b64u('nyza-user-' . $uid), 'name' => (string)$user['email'], 'displayName' => (string)($user['name'] ?: $user['email'])],
            'exclude' => $ex->fetchAll(\PDO::FETCH_COLUMN),
        ]);
    }

    public static function register(Request $req, Response $res): Response
    {
        $uid = (int)$req->getAttribute('uid');
        $b = (array)$req->getParsedBody();
        $chal = self::takeChallenge((string)($b['challenge_id'] ?? ''));
        if (!$chal || (int)$chal['uid'] !== $uid) return Json::err($res, 'Anfrage abgelaufen, bitte nochmal', 400);
        $cred = (array)($b['credential'] ?? []);
        [$ad, , $err] = self::verifyCommon($req, $cred, 'webauthn.create', $chal);
        if ($err) return Json::err($res, $err, 400);
        $alg = (int)($cred['publicKeyAlgorithm'] ?? 0);
        $pem = "-----BEGIN PUBLIC KEY-----\n" . chunk_split(base64_encode(self::unb64u((string)($cred['publicKey'] ?? ''))), 64, "\n") . "-----END PUBLIC KEY-----\n";
        if (!in_array($alg, self::ALGS, true) || !openssl_pkey_get_public($pem)) return Json::err($res, 'Dieses Gerät wird nicht unterstützt', 400);
        $credId = (string)($cred['id'] ?? '');
        if (!preg_match('/^[A-Za-z0-9_-]{16,255}$/', $credId)) return Json::err($res, 'Antwort des Geräts ungültig', 400);
        $name = mb_substr(trim((string)($b['name'] ?? '')), 0, 80) ?: 'Passkey';
        try {
            Database::pdo()->prepare('INSERT INTO passkeys (user_id, name, credential_id, public_key, alg, sign_count) VALUES (?, ?, ?, ?, ?, ?)')
                ->execute([$uid, $name, $credId, $pem, $alg, unpack('N', substr($ad, 33, 4))[1]]);
        } catch (\PDOException $e) { return Json::err($res, 'Dieser Passkey ist schon gespeichert', 409); }
        return self::list($req, $res);
    }

    public static function list(Request $req, Response $res): Response
    {
        $s = Database::pdo()->prepare('SELECT id, name, created_at, last_used_at FROM passkeys WHERE user_id = ? ORDER BY created_at DESC');
        $s->execute([(int)$req->getAttribute('uid')]);
        return Json::ok($res, ['passkeys' => array_map(static fn($r) => ['id' => (int)$r['id'], 'name' => $r['name'], 'created_at' => $r['created_at'], 'last_used_at' => $r['last_used_at']], $s->fetchAll())]);
    }

    public static function delete(Request $req, Response $res, array $args): Response
    {
        Database::pdo()->prepare('DELETE FROM passkeys WHERE id = ? AND user_id = ?')->execute([(int)$args['id'], (int)$req->getAttribute('uid')]);
        return self::list($req, $res);
    }

    public static function loginOptions(Request $req, Response $res): Response
    {
        if (!RateLimiter::allowReq($req, 'passkey_opts', 30, 300)) return Json::err($res, 'Zu viele Versuche — bitte später', 429, 'rate_limited');
        return Json::ok($res, self::newChallenge(null) + ['rpId' => (string)parse_url(self::origin($req), PHP_URL_HOST)]);
    }

    public static function login(Request $req, Response $res): Response
    {
        if (!RateLimiter::allowReq($req, 'passkey_login', 10, 300)) return Json::err($res, 'Zu viele Versuche — bitte später', 429, 'rate_limited');
        $b = (array)$req->getParsedBody();
        $chal = self::takeChallenge((string)($b['challenge_id'] ?? ''));
        if (!$chal || $chal['uid'] !== null) return Json::err($res, 'Anfrage abgelaufen, bitte nochmal', 400);
        $cred = (array)($b['credential'] ?? []);
        $pdo = Database::pdo();
        $s = $pdo->prepare('SELECT p.*, u.email, u.active FROM passkeys p JOIN users u ON u.id = p.user_id WHERE p.credential_id = ?');
        $s->execute([(string)($cred['id'] ?? '')]);
        $pk = $s->fetch();
        if (!$pk) return Json::err($res, 'Dieser Passkey ist hier nicht (mehr) gespeichert', 401, 'unknown_passkey');
        if (empty($pk['active'])) return Json::err($res, 'Konto deaktiviert', 403, 'account_disabled');
        [$ad, $cdRaw, $err] = self::verifyCommon($req, $cred, 'webauthn.get', $chal);
        if ($err) return Json::err($res, $err, 401);
        $sig = self::unb64u((string)($cred['signature'] ?? ''));
        if (openssl_verify($ad . hash('sha256', $cdRaw, true), $sig, $pk['public_key'], OPENSSL_ALGO_SHA256) !== 1) {
            AuthRoutes::logLogin($req, (int)$pk['user_id'], (string)$pk['email'], false, 'bad_passkey');
            return Json::err($res, 'Passkey ungültig', 401);
        }
        $count = unpack('N', substr($ad, 33, 4))[1];
        if (($count > 0 || (int)$pk['sign_count'] > 0) && $count <= (int)$pk['sign_count']) return Json::err($res, 'Passkey ungültig (Zähler)', 401); // a cloned key
        $pdo->prepare('UPDATE passkeys SET sign_count = ?, last_used_at = NOW() WHERE id = ?')->execute([$count, (int)$pk['id']]);
        $u = $pdo->prepare('SELECT id, email, name, accent, logo_path, totp_enabled, role, active, is_primary FROM users WHERE id = ?');
        $u->execute([(int)$pk['user_id']]);
        $user = $u->fetch();
        AuthRoutes::logLogin($req, (int)$user['id'], (string)$user['email'], true, 'passkey');
        return Json::ok($res, ['token' => Auth::issue((int)$user['id'], (string)$user['email']), 'user' => AuthRoutes::publicUser($user)]);
    }
}
