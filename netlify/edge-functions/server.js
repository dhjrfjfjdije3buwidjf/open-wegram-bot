/**
 * Open Wegram Bot - Netlify Entry Point
 * A two-way private messaging Telegram bot
 *
 * GitHub Repository: https://github.com/wozulong/open-wegram-bot
 */

import {handleRequest} from "../../src/core.js";

export default async (req) => {
    const request = new Request(req.url, {
        method: req.method,
        headers: new Headers(req.headers),
        body: req.method !== "GET" && req.method !== "HEAD" ? await req.text() : null
    });

    const config = {
        prefix: Netlify.env.get("NETLIFY_PREFIX") || "public",
        secretToken: Netlify.env.get("SECRET_TOKEN") || "",
        blacklist: Netlify.env.get("BLACKLIST") || "",
        verifyEnabled: String(Netlify.env.get("VERIFY_ENABLED") ?? "true").toLowerCase() !== "false",
        verifyTtlHours: Netlify.env.get("VERIFY_TTL_HOURS"),
        rateLimitMax: Netlify.env.get("RATE_LIMIT_MAX"),
        rateLimitWindow: Netlify.env.get("RATE_LIMIT_WINDOW"),
        globalRateLimitMax: Netlify.env.get("GLOBAL_RATE_LIMIT_MAX")
    };

    const response = await handleRequest(request, config);

    const body = await response.text();

    return new Response(body, {
        status: response.status,
        headers: {
            "Content-Type": response.headers.get("Content-Type") || "text/plain",
        },
    });
};