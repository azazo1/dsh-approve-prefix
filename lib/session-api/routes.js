/**
 * 会话级管理面 (临时前缀表与 night 开关) 的认证 HTTP 路由.
 *
 * WebServer 在分派前完成认证, 管理面只接受 owner 的请求.
 *
 * @module dsh-approve-prefix/session-api/routes
 */
import { effectiveBlockedTools } from '../night/blocked.js';
import { NIGHT_SUFFIX, PREFIXES_SUFFIX, STATE_SUFFIX, SESSION_PREFIX_ROOT, sessionResourceFromUrl } from './paths.js';
/** 请求体上限. */
const MAX_REQUEST_BODY_BYTES = 16 * 1024;
/**
 * 注册会话级管理面路由.
 * @param ctx - 已经拿到 webServer 的宿主上下文.
 * @param host - 临时前缀表与 night 开关入口.
 */
export function mountSessionPrefixRoutes(ctx, host) {
    ctx.effect(() => ctx.webServer.register({
        kind: 'prefix',
        path: SESSION_PREFIX_ROOT,
        auth: 'required',
        handler: (req, res, peer) => {
            if (peer?.principal.kind !== 'owner')
                return sendEmpty(res, 403);
            return handle(req, res, host);
        },
    }));
}
async function handle(req, res, host) {
    const resolved = sessionResourceFromUrl(req.url);
    if (resolved === undefined) {
        sendEmpty(res, 404);
        return;
    }
    const { sessionId, resource } = resolved;
    const method = req.method ?? '';
    if (method === 'GET') {
        sendJson(res, 200, resourcePayloadOf(host, sessionId, resource));
        return;
    }
    if (method === 'PUT') {
        await handlePut(req, res, host, sessionId, resource);
        return;
    }
    sendEmpty(res, 405, 'GET, PUT');
}
/** 先校验整个请求, 再由同步 update 一次提交, 不发布中间状态. */
async function handlePut(req, res, host, sessionId, resource) {
    if (contentTypeOf(req) !== 'application/json') {
        sendJson(res, 400, { error: 'content-type' });
        return;
    }
    const body = await readBody(req);
    if (body === undefined) {
        sendJson(res, 400, { error: 'body' });
        return;
    }
    let parsed;
    try {
        parsed = JSON.parse(body);
    }
    catch {
        sendJson(res, 400, { error: 'body' });
        return;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        sendJson(res, 400, { error: 'body' });
        return;
    }
    const record = parsed;
    const hasEntries = resource === PREFIXES_SUFFIX || (resource === STATE_SUFFIX && 'entries' in record);
    const hasNight = resource === NIGHT_SUFFIX || (resource === STATE_SUFFIX && 'night' in record);
    const entries = hasEntries ? decodeEntries(record) : undefined;
    const night = hasNight ? record['night'] : undefined;
    if ((!hasEntries && !hasNight)
        || (hasEntries && entries === undefined)
        || (hasNight && typeof night !== 'boolean')) {
        sendJson(res, 400, { error: 'body' });
        return;
    }
    const error = host.update(sessionId, {
        ...(entries === undefined ? {} : { entries }),
        ...(typeof night === 'boolean' ? { night } : {}),
    });
    if (error !== undefined) {
        sendJson(res, 400, { error });
        return;
    }
    sendJson(res, 200, resourcePayloadOf(host, sessionId, resource));
}
function resourcePayloadOf(host, sessionId, resource) {
    if (resource === NIGHT_SUFFIX)
        return nightPayloadOf(host, sessionId);
    if (resource === STATE_SUFFIX)
        return { ...payloadOf(host, sessionId), ...nightPayloadOf(host, sessionId) };
    return payloadOf(host, sessionId);
}
function payloadOf(host, sessionId) {
    return {
        entries: host.list(sessionId),
        defaultTool: typeof host.defaultTool === 'function' ? host.defaultTool() : host.defaultTool,
        limit: host.limit,
    };
}
function nightPayloadOf(host, sessionId) {
    return {
        night: host.night(sessionId),
        blockedTools: effectiveBlockedTools(host.blockedTools, host.exemptTools),
        // 免拦名单是独立的一份, 不要求同时出现在被拦名单里: 它只是叠加在被拦名单上的例外.
        exemptTools: [...host.exemptTools],
    };
}
function contentTypeOf(req) {
    const headers = req.headers;
    if (typeof headers !== 'object' || headers === null)
        return '';
    const raw = headers['content-type'];
    const value = Array.isArray(raw) ? raw[0] : raw;
    return typeof value === 'string' ? value.split(';')[0]?.trim().toLowerCase() ?? '' : '';
}
async function readBody(req) {
    if (typeof req[Symbol.asyncIterator] !== 'function')
        return '';
    let text = '';
    try {
        for await (const chunk of req) {
            text += chunkToString(chunk);
            if (text.length > MAX_REQUEST_BODY_BYTES)
                return undefined;
        }
    }
    catch {
        return undefined;
    }
    return text;
}
function chunkToString(chunk) {
    if (typeof chunk === 'string')
        return chunk;
    if (typeof chunk === 'object' && chunk !== null && 'toString' in chunk) {
        return chunk.toString('utf8');
    }
    throw new TypeError('unsupported request chunk');
}
function decodeEntries(parsed) {
    if (typeof parsed !== 'object' || parsed === null)
        return undefined;
    const entries = parsed['entries'];
    if (!Array.isArray(entries))
        return undefined;
    const result = [];
    for (const entry of entries) {
        if (typeof entry !== 'object' || entry === null)
            return undefined;
        const tool = entry['tool'];
        const prefix = entry['prefix'];
        if (typeof tool !== 'string' || typeof prefix !== 'string')
            return undefined;
        result.push({ tool, prefix });
    }
    return result;
}
function sendJson(res, status, body) {
    res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
    });
    res.end(JSON.stringify(body));
}
function sendEmpty(res, status, allow) {
    res.writeHead(status, allow === undefined ? {} : { allow });
    res.end();
}
//# sourceMappingURL=routes.js.map