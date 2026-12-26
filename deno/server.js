/**
 * Open Wegram Bot - Deno Entry Point
 * A two-way private messaging Telegram bot
 *
 * GitHub Repository: https://github.com/wozulong/open-wegram-bot
 */

import {handleRequest} from "../src/core.js";

Deno.serve(async (req) => {
    const request = new Request(req.url, {
        method: req.method,
        headers: new Headers(req.headers),
        body: req.method !== "GET" && req.method !== "HEAD" ? await req.text() : null
    });

    const config = {
        prefix: Deno.env.get("PREFIX") || "public",
        secretToken: Deno.env.get("SECRET_TOKEN") || "",
        blacklist: Deno.env.get("BLACKLIST") || "",
        verifyEnabled: String(Deno.env.get("VERIFY_ENABLED") ?? "true").toLowerCase() !== "false",
        verifyTtlHours: Deno.env.get("VERIFY_TTL_HOURS"),
        rateLimitMax: Deno.env.get("RATE_LIMIT_MAX"),
        rateLimitWindow: Deno.env.get("RATE_LIMIT_WINDOW"),
        globalRateLimitMax: Deno.env.get("GLOBAL_RATE_LIMIT_MAX")
    };

    const response = await handleRequest(request, config);

    const body = await response.text();

    return new Response(body, {
        status: response.status,
        headers: {
            "Content-Type": response.headers.get("Content-Type") || "text/plain",
        },
    });
});
