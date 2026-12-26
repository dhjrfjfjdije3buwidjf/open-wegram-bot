/**
 * Open Wegram Bot - 轻量防护模块
 * 提供黑名单、限速与轻量人机验证，尽量保持零依赖与无状态部署兼容。
 *
 * 说明：
 * - 黑名单来自环境变量 BLACKLIST（逗号/空格/分号分隔的 UID 列表）。
 * - 限速与验证状态优先写入 Cache API（Cloudflare Workers 可用），
 *   其余平台自动降级为进程内存存储，属于尽力而为的轻量防护。
 */

const MAX_MEMORY_ENTRIES = 5000;
const DEFAULT_VERIFY_TTL_HOURS = 24;
const VERIFY_PROMPT_COOLDOWN_MS = 30 * 1000;
const VERIFY_CALLBACK_PREFIX = 'verify:';
const VERIFY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

// 进程内存储：key -> { value, expires }
const memoryStore = new Map();

function getCache() {
    try {
        return (typeof caches !== 'undefined' && caches.default) ? caches.default : null;
    } catch (e) {
        return null;
    }
}

function cacheKey(key) {
    return new Request(`https://wegram-guard.internal/${encodeURIComponent(key)}`);
}

function pruneMemory() {
    if (memoryStore.size <= MAX_MEMORY_ENTRIES) return;
    const now = Date.now();
    for (const [key, item] of memoryStore) {
        if (item.expires < now) {
            memoryStore.delete(key);
        } else if (memoryStore.size > MAX_MEMORY_ENTRIES) {
            // 简单淘汰最早写入的条目
            memoryStore.delete(key);
        }
    }
}

async function storeGet(key) {
    const cache = getCache();
    if (cache) {
        try {
            const response = await cache.match(cacheKey(key));
            if (response) {
                return await response.text();
            }
        } catch (e) {
            // 忽略缓存读取异常，降级到内存
        }
    }

    const item = memoryStore.get(key);
    if (!item) return null;
    if (item.expires < Date.now()) {
        memoryStore.delete(key);
        return null;
    }
    return item.value;
}

async function storeSet(key, value, ttlMs) {
    const cache = getCache();
    if (cache) {
        try {
            const ttlSeconds = Math.max(1, Math.ceil(ttlMs / 1000));
            await cache.put(
                cacheKey(key),
                new Response(value, {
                    headers: {'Cache-Control': `max-age=${ttlSeconds}`}
                })
            );
        } catch (e) {
            // 忽略缓存写入异常，降级到内存
        }
    }

    memoryStore.set(key, {value, expires: Date.now() + ttlMs});
    pruneMemory();
}

export function parseBlacklist(raw) {
    const set = new Set();
    String(raw || '')
        .split(/[\s,;]+/)
        .map(item => item.trim())
        .filter(Boolean)
        .forEach(item => set.add(item));
    return set;
}

function toInt(value, fallback) {
    const n = parseInt(value, 10);
    return Number.isFinite(n) ? n : fallback;
}

export function createGuard(options = {}) {
    const blacklist = options.blacklist instanceof Set
        ? options.blacklist
        : parseBlacklist(options.blacklist);

    const verifyEnabled = options.verifyEnabled !== false;
    const verifyTtlMs = Math.max(1, toInt(options.verifyTtlHours, DEFAULT_VERIFY_TTL_HOURS)) * 60 * 60 * 1000;

    const rateLimitMax = Math.max(0, toInt(options.rateLimitMax, 10));
    const rateLimitWindowMs = Math.max(1, toInt(options.rateLimitWindow, 60)) * 1000;
    const globalRateLimitMax = Math.max(0, toInt(options.globalRateLimitMax, 200));

    const signingSecret = String(options.signingSecret || 'wegram-verify-secret');

    // 滑动窗口记录：uid -> 时间戳数组
    const userWindows = new Map();
    const globalWindow = [];
    // 验证提示节流：uid -> 上次提示时间
    const promptTimes = new Map();
    // 限速提示节流：uid -> 上次提示时间
    const ratePromptTimes = new Map();

    function pruneTimestamps(list, now) {
        while (list.length && now - list[0] > rateLimitWindowMs) {
            list.shift();
        }
    }

    function checkRateLimit(uid) {
        const now = Date.now();
        const uidKey = String(uid);

        if (rateLimitMax > 0) {
            let list = userWindows.get(uidKey);
            if (!list) {
                list = [];
                userWindows.set(uidKey, list);
            }
            pruneTimestamps(list, now);
            if (list.length >= rateLimitMax) {
                return {allowed: false, reason: 'user'};
            }
            list.push(now);
            if (userWindows.size > MAX_MEMORY_ENTRIES) {
                userWindows.delete(userWindows.keys().next().value);
            }
        }

        if (globalRateLimitMax > 0) {
            while (globalWindow.length && now - globalWindow[0] > rateLimitWindowMs) {
                globalWindow.shift();
            }
            if (globalWindow.length >= globalRateLimitMax) {
                return {allowed: false, reason: 'global'};
            }
            globalWindow.push(now);
        }

        return {allowed: true};
    }

    function shouldNotifyRateLimit(uid) {
        const now = Date.now();
        const key = String(uid);
        const last = ratePromptTimes.get(key) || 0;
        if (now - last < rateLimitWindowMs) {
            return false;
        }
        ratePromptTimes.set(key, now);
        if (ratePromptTimes.size > MAX_MEMORY_ENTRIES) {
            ratePromptTimes.delete(ratePromptTimes.keys().next().value);
        }
        return true;
    }

    function isBlacklisted(uid) {
        return blacklist.has(String(uid));
    }

    async function isVerified(uid) {
        if (!verifyEnabled) return true;
        const value = await storeGet(`verified:${uid}`);
        return Boolean(value);
    }

    async function markVerified(uid) {
        await storeSet(`verified:${uid}`, '1', verifyTtlMs);
    }

    function shouldPromptVerify(uid) {
        const now = Date.now();
        const key = String(uid);
        const last = promptTimes.get(key) || 0;
        if (now - last < VERIFY_PROMPT_COOLDOWN_MS) {
            return false;
        }
        promptTimes.set(key, now);
        if (promptTimes.size > MAX_MEMORY_ENTRIES) {
            promptTimes.delete(promptTimes.keys().next().value);
        }
        return true;
    }

    async function sign(payload) {
        const encoder = new TextEncoder();
        const key = await crypto.subtle.importKey(
            'raw',
            encoder.encode(signingSecret),
            {name: 'HMAC', hash: 'SHA-256'},
            false,
            ['sign']
        );
        const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(payload));
        return Array.from(new Uint8Array(signature))
            .map(b => b.toString(16).padStart(2, '0'))
            .join('')
            .slice(0, 12);
    }

    async function createVerifyToken(uid) {
        const ts = Date.now().toString(36);
        const sig = await sign(`${uid}:${ts}`);
        return `${VERIFY_CALLBACK_PREFIX}${uid}:${ts}:${sig}`;
    }

    async function verifyToken(data) {
        if (typeof data !== 'string' || !data.startsWith(VERIFY_CALLBACK_PREFIX)) {
            return {ok: false};
        }
        const rest = data.slice(VERIFY_CALLBACK_PREFIX.length);
        const parts = rest.split(':');
        if (parts.length !== 3) {
            return {ok: false};
        }
        const [uid, ts, sig] = parts;
        const tsMs = parseInt(ts, 36);
        if (!Number.isFinite(tsMs) || Date.now() - tsMs > VERIFY_MAX_AGE_MS || tsMs > Date.now() + 60 * 1000) {
            return {ok: false};
        }
        const expected = await sign(`${uid}:${ts}`);
        if (expected !== sig) {
            return {ok: false};
        }
        return {ok: true, uid};
    }

    return {
        isBlacklisted,
        checkRateLimit,
        shouldNotifyRateLimit,
        isVerified,
        markVerified,
        shouldPromptVerify,
        createVerifyToken,
        verifyToken,
        verifyEnabled
    };
}
