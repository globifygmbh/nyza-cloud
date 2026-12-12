<?php
declare(strict_types=1);

namespace Nyza;

use Psr\Http\Message\ServerRequestInterface as Request;

/**
 * Encrypted folders (PHP's built-in libsodium, nothing to install).
 *
 * - The folder password → Argon2id → 32-byte key. Only a salt and an encrypted
 *   check value are stored; the key itself is never written anywhere.
 * - File contents: XChaCha20-Poly1305 secretstream in 64 KB chunks, so big files
 *   never sit in memory. Name, type and kind are sealed into files.enc_meta;
 *   files.name only holds a neutral placeholder.
 * - After unlocking, the browser gets a short-lived token: the key sealed with a
 *   server-side key (from jwt_secret) + expiry. It travels as X-Folder-Key /
 *   ?ek=<folderId>:<token>; nothing is stored server-side.
 *
 * Lose the password → the files are gone. That is the point.
 */
final class Crypt
{
    private const CHUNK = 65536;
    private const TTL = 43200; // 12 h
    private const CHECK = 'nyza-folder-ok';

    /** folderId => key, bound from the current request only. */
    private static array $keys = [];

    public static function available(): bool
    {
        return function_exists('sodium_crypto_secretstream_xchacha20poly1305_init_push') && function_exists('sodium_crypto_pwhash');
    }

    private static function derive(string $password, string $salt): string
    {
        return sodium_crypto_pwhash(SODIUM_CRYPTO_SECRETBOX_KEYBYTES, $password, $salt,
            SODIUM_CRYPTO_PWHASH_OPSLIMIT_INTERACTIVE, SODIUM_CRYPTO_PWHASH_MEMLIMIT_INTERACTIVE, SODIUM_CRYPTO_PWHASH_ALG_ARGON2ID13);
    }

    /** New folder: [salt_b64, check_b64, key]. */
    public static function setup(string $password): array
    {
        $salt = random_bytes(SODIUM_CRYPTO_PWHASH_SALTBYTES);
        $key = self::derive($password, $salt);
        return [base64_encode($salt), self::seal(self::CHECK, $key), $key];
    }

    /** The key if $password is right, else null. */
    public static function unlock(string $password, string $saltB64, string $checkB64): ?string
    {
        $salt = base64_decode($saltB64, true);
        if ($salt === false || strlen($salt) !== SODIUM_CRYPTO_PWHASH_SALTBYTES) return null;
        $key = self::derive($password, $salt);
        return self::open($checkB64, $key) === self::CHECK ? $key : null;
    }

    // ───── small values (names, check) ──────────────────────────────────────
    public static function seal(string $plain, string $key): string
    {
        $nonce = random_bytes(SODIUM_CRYPTO_SECRETBOX_NONCEBYTES);
        return base64_encode($nonce . sodium_crypto_secretbox($plain, $nonce, $key));
    }

    public static function open(?string $b64, string $key): ?string
    {
        $raw = $b64 ? base64_decode($b64, true) : false;
        if ($raw === false || strlen($raw) <= SODIUM_CRYPTO_SECRETBOX_NONCEBYTES) return null;
        $plain = sodium_crypto_secretbox_open(substr($raw, SODIUM_CRYPTO_SECRETBOX_NONCEBYTES), substr($raw, 0, SODIUM_CRYPTO_SECRETBOX_NONCEBYTES), $key);
        return $plain === false ? null : $plain;
    }

    // ───── unlock tokens ─────────────────────────────────────────────────────
    private static function serverKey(int $folderId): string
    {
        return sodium_crypto_generichash('nyza-folder-token|' . $folderId, hash('sha256', Auth::secret(), true), SODIUM_CRYPTO_SECRETBOX_KEYBYTES);
    }

    public static function token(int $folderId, string $key): string
    {
        $exp = time() + self::TTL;
        return rtrim(strtr(base64_encode(pack('N', $exp) . base64_decode(self::seal($key . pack('N', $exp), self::serverKey($folderId)))), '+/', '-_'), '=');
    }

    public static function fromToken(int $folderId, string $tok): ?string
    {
        $raw = base64_decode(strtr($tok, '-_', '+/'), true);
        if ($raw === false || strlen($raw) < 4 + SODIUM_CRYPTO_SECRETBOX_NONCEBYTES + 16) return null;
        $exp = unpack('N', substr($raw, 0, 4))[1];
        if ($exp < time()) return null;
        $plain = self::open(base64_encode(substr($raw, 4)), self::serverKey($folderId));
        if ($plain === null || strlen($plain) !== SODIUM_CRYPTO_SECRETBOX_KEYBYTES + 4) return null;
        if (unpack('N', substr($plain, -4))[1] !== $exp) return null; // expiry can't be swapped
        return substr($plain, 0, SODIUM_CRYPTO_SECRETBOX_KEYBYTES);
    }

    /** Read "<fid>:<token>" pairs from X-Folder-Key (comma separated) or ?ek=. */
    public static function bind(Request $req): void
    {
        $raw = $req->getHeaderLine('X-Folder-Key') ?: (string)($req->getQueryParams()['ek'] ?? '');
        foreach (array_filter(explode(',', $raw)) as $pair) {
            [$fid, $tok] = array_pad(explode(':', trim($pair), 2), 2, '');
            if (ctype_digit($fid) && $tok !== '' && ($k = self::fromToken((int)$fid, $tok))) self::$keys[(int)$fid] = $k;
        }
    }

    public static function key(int $folderId): ?string
    {
        return self::$keys[$folderId] ?? null;
    }

    // ───── files ─────────────────────────────────────────────────────────────

    /** Encrypt a stored file in place (writes beside it, then swaps). */
    public static function encryptFile(string $abs, string $key): void
    {
        $tmp = $abs . '.enc-tmp';
        $in = fopen($abs, 'rb'); $out = fopen($tmp, 'wb');
        if (!$in || !$out) throw new \RuntimeException('Datei konnte nicht verschlüsselt werden');
        [$state, $header] = sodium_crypto_secretstream_xchacha20poly1305_init_push($key);
        fwrite($out, $header);
        $chunk = fread($in, self::CHUNK);
        while (true) {
            $next = feof($in) ? '' : fread($in, self::CHUNK);
            $last = $next === '' || $next === false;
            fwrite($out, sodium_crypto_secretstream_xchacha20poly1305_push($state, (string)$chunk, '',
                $last ? SODIUM_CRYPTO_SECRETSTREAM_XCHACHA20POLY1305_TAG_FINAL : SODIUM_CRYPTO_SECRETSTREAM_XCHACHA20POLY1305_TAG_MESSAGE));
            if ($last) break;
            $chunk = $next;
        }
        fclose($in); fclose($out);
        if (!rename($tmp, $abs)) { @unlink($tmp); throw new \RuntimeException('Datei konnte nicht verschlüsselt werden'); }
    }

    /** Decrypt a stored file chunk by chunk to a callback. False if the file was tampered with. */
    public static function decryptFile(string $abs, string $key, callable $sink): bool
    {
        $in = @fopen($abs, 'rb');
        if (!$in) return false;
        $header = fread($in, SODIUM_CRYPTO_SECRETSTREAM_XCHACHA20POLY1305_HEADERBYTES);
        try { $state = sodium_crypto_secretstream_xchacha20poly1305_init_pull((string)$header, $key); }
        catch (\Throwable $e) { fclose($in); return false; }
        $size = self::CHUNK + SODIUM_CRYPTO_SECRETSTREAM_XCHACHA20POLY1305_ABYTES;
        while (!feof($in)) {
            $c = fread($in, $size);
            if ($c === '' || $c === false) break;
            $r = sodium_crypto_secretstream_xchacha20poly1305_pull($state, $c);
            if ($r === false) { fclose($in); return false; }
            $sink($r[0]);
            if ($r[1] === SODIUM_CRYPTO_SECRETSTREAM_XCHACHA20POLY1305_TAG_FINAL) { fclose($in); return true; }
        }
        fclose($in);
        return false; // ended without the FINAL tag → truncated
    }

    /** Stream a decrypted file to the browser (no Range: the stream isn't seekable). */
    public static function send(array $file, array $meta, string $key, bool $download): void
    {
        while (ob_get_level() > 0) { @ob_end_clean(); }
        $name = (string)($meta['name'] ?? 'datei');
        header('Content-Type: ' . ($meta['mime'] ?? 'application/octet-stream'));
        header('Content-Disposition: ' . ($download ? 'attachment' : 'inline') . "; filename*=UTF-8''" . rawurlencode($name));
        header('Content-Length: ' . (int)$file['size']);
        header('Cache-Control: private, no-store');
        header('X-Content-Type-Options: nosniff');
        self::decryptFile(Storage::abs((string)$file['storage_path']), $key, static function (string $b) { echo $b; flush(); });
        exit;
    }
}
