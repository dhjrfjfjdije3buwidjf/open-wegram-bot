/**
 * Open Wegram Bot - Cloudflare Worker Entry Point
 * A two-way private messaging Telegram bot
 *
 * GitHub Repository: https://github.com/wozulong/open-wegram-bot
 */

import {handleRequest} from './core.js';

export default {
    async fetch(request, env, ctx) {
        const config = {
            prefix: env.PREFIX || 'public',
            secretToken: env.SECRET_TOKEN || '',
            blacklist: env.BLACKLIST || '',
            verifyEnabled: String(env.VERIFY_ENABLED ?? 'true').toLowerCase() !== 'false',
            verifyTtlHours: env.VERIFY_TTL_HOURS,
            rateLimitMax: env.RATE_LIMIT_MAX,
            rateLimitWindow: env.RATE_LIMIT_WINDOW,
            globalRateLimitMax: env.GLOBAL_RATE_LIMIT_MAX
        };

        return handleRequest(request, config);
    }
};