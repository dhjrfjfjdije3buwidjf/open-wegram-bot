/**
 * Open Wegram Bot - EdgeOne Entry Point
 * A two-way private messaging Telegram bot
 *
 * GitHub Repository: https://github.com/wozulong/open-wegram-bot
 */

import {handleRequest} from '../src/core.js';

export default async function onRequest(context) {
    const req = context.request;
    const request = new Request(req.url, {
        method: req.method,
        headers: new Headers(req.headers),
        body: req.method !== 'GET' && req.method !== 'HEAD' ? await req.text() : null
    });

    const config = {
        prefix: context.env.EDGEONE_PREFIX || 'public',
        secretToken: context.env.SECRET_TOKEN || '',
        blacklist: context.env.BLACKLIST || '',
        verifyEnabled: String(context.env.VERIFY_ENABLED ?? 'true').toLowerCase() !== 'false',
        verifyTtlHours: context.env.VERIFY_TTL_HOURS,
        rateLimitMax: context.env.RATE_LIMIT_MAX,
        rateLimitWindow: context.env.RATE_LIMIT_WINDOW,
        globalRateLimitMax: context.env.GLOBAL_RATE_LIMIT_MAX
    };

    const response = await handleRequest(request, config);

    const body = await response.text();

    return new Response(body, {
        status: response.status,
        headers: {
            'Content-Type': response.headers.get('Content-Type') || 'text/plain',
        },
    });
}