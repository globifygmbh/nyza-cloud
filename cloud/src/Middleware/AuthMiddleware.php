<?php
declare(strict_types=1);

namespace Nyza\Middleware;

use Nyza\Auth;
use Nyza\Json;
use Psr\Http\Message\ResponseInterface as Response;
use Psr\Http\Message\ServerRequestInterface as Request;
use Psr\Http\Server\MiddlewareInterface;
use Psr\Http\Server\RequestHandlerInterface as Handler;
use Slim\Psr7\Response as SlimResponse;

final class AuthMiddleware implements MiddlewareInterface
{
    public function process(Request $request, Handler $handler): Response
    {
        $uid = Auth::userId($request);
        if ($uid === null) {
            return Json::err(new SlimResponse(), 'Unauthorized', 401, 'unauthorized');
        }
        try { // "zuletzt aktiv" for the admin list; throttled so it's one cheap no-op UPDATE most of the time
            \Nyza\Database::pdo()->prepare('UPDATE users SET last_seen_at = NOW() WHERE id = ? AND (last_seen_at IS NULL OR last_seen_at < NOW() - INTERVAL 5 MINUTE)')->execute([$uid]);
        } catch (\Throwable $e) {} // column missing until the migration ran
        \Nyza\Crypt::bind($request); // keys of unlocked encrypted folders for this request only
        $request = $request->withAttribute('uid', $uid);
        return $handler->handle($request);
    }
}
