/**
 * Open Wegram Bot - 轻量防护模块
 * 提供黑名单、限速、挑战式人机验证与刷屏检测，尽量保持零依赖与无状态部署兼容。
 *
 * 说明：
 * - 黑名单来自环境变量 BLACKLIST（逗号/空格/分号分隔的 UID 列表）。
 * - 限速、验证与挑战状态优先写入 Cache API（Cloudflare Workers 可用），
 *   其余平台自动降级为进程内存存储，属于尽力而为的轻量防护。
 */

const MAX_MEMORY_ENTRIES = 5000;
// 存储键版本号：升级验证逻辑后递增，让旧的验证/挑战状态立即失效
const STORE_VERSION = 'v2';
const DEFAULT_VERIFY_TTL_HOURS = 24;
const VERIFY_PROMPT_COOLDOWN_MS = 30 * 1000;
const CHALLENGE_TTL_MS = 10 * 60 * 1000;
const SPAM_REPEAT_WINDOW_MS = 60 * 1000;
const SPAM_REPEAT_LIMIT = 3;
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

async function storeDelete(key) {
    const cache = getCache();
    if (cache) {
        try {
            await cache.delete(cacheKey(key));
        } catch (e) {
            // 忽略缓存删除异常
        }
    }
    memoryStore.delete(key);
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

function makeChallenge() {
    const a = 2 + Math.floor(Math.random() * 8);
    const b = 2 + Math.floor(Math.random() * 8);
    const multiply = Math.random() < 0.5;
    const answer = multiply ? a * b : a + b;
    return {
        question: `${a} ${multiply ? '×' : '+'} ${b} = ?`,
        answer: String(answer)
    };
}

function randomInviteCode(length = 10) {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, b => chars[b % chars.length]).join('');
}

export function createGuard(options = {}) {
    const blacklist = options.blacklist instanceof Set
        ? options.blacklist
        : parseBlacklist(options.blacklist);

    const verifyEnabled = options.verifyEnabled !== false;
    const verifyTtlMs = Math.max(1, toInt(options.verifyTtlHours, DEFAULT_VERIFY_TTL_HOURS)) * 60 * 60 * 1000;

    const rateLimitMax = Math.max(0, toInt(options.rateLimitMax, 5));
    const rateLimitWindowMs = Math.max(1, toInt(options.rateLimitWindow, 60)) * 1000;
    const globalRateLimitMax = Math.max(0, toInt(options.globalRateLimitMax, 200));

    const signingSecret = String(options.signingSecret || 'wegram-verify-secret');

    // 验证提示节流：uid -> 上次提示时间
    const promptTimes = new Map();
    // 限速提示节流：uid -> 上次提示时间
    const ratePromptTimes = new Map();
    // 刷屏检测：uid -> {text, count, ts}
    const recentTexts = new Map();
    // 内存降级用的滑动窗口
    const memoryWindows = new Map();
    let memoryGlobalWindow = [];

    async function readWindow(key) {
        const raw = await storeGet(key);
        if (!raw) return [];
        try {
            const list = JSON.parse(raw);
            return Array.isArray(list) ? list : [];
        } catch (e) {
            return [];
        }
    }

    async function checkRateLimit(uid) {
        const now = Date.now();
        const uidKey = String(uid);

        if (rateLimitMax > 0) {
            const key = `rate:${STORE_VERSION}:user:${uidKey}`;
            const raw = await readWindow(key);
            const list = raw.filter(t => now - t < rateLimitWindowMs);
            if (list.length >= rateLimitMax) {
                return {allowed: false, reason: 'user'};
            }
            list.push(now);
            await storeSet(key, JSON.stringify(list), rateLimitWindowMs);
        }

        if (globalRateLimitMax > 0) {
            const key = `rate:${STORE_VERSION}:global`;
            const raw = await readWindow(key);
            const list = raw.filter(t => now - t < rateLimitWindowMs);
            if (list.length >= globalRateLimitMax) {
                return {allowed: false, reason: 'global'};
            }
            list.push(now);
            await storeSet(key, JSON.stringify(list), rateLimitWindowMs);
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

    async function getDynamicBlacklist() {
        const raw = await storeGet(`blacklist:${STORE_VERSION}`);
        if (!raw) return [];
        try {
            const list = JSON.parse(raw);
            return Array.isArray(list) ? list.map(String) : [];
        } catch (e) {
            return [];
        }
    }

    async function saveDynamicBlacklist(list) {
        const unique = [...new Set(list.map(String).map(s => s.trim()).filter(Boolean))];
        await storeSet(`blacklist:${STORE_VERSION}`, JSON.stringify(unique), 365 * 24 * 60 * 60 * 1000);
        return unique;
    }

    async function isBlacklistedAsync(uid) {
        const uidKey = String(uid);
        if (blacklist.has(uidKey)) return true;
        const dynamic = await getDynamicBlacklist();
        return dynamic.includes(uidKey);
    }

    async function addBlacklist(uid) {
        const uidKey = String(uid || '').trim();
        if (!uidKey) return null;
        const dynamic = await getDynamicBlacklist();
        if (!dynamic.includes(uidKey)) {
            dynamic.push(uidKey);
            await saveDynamicBlacklist(dynamic);
        }
        return uidKey;
    }

    async function removeBlacklist(uid) {
        const uidKey = String(uid || '').trim();
        const dynamic = await getDynamicBlacklist();
        const next = dynamic.filter(item => item !== uidKey);
        if (next.length !== dynamic.length) {
            await saveDynamicBlacklist(next);
        }
        return uidKey;
    }

    async function listBlacklist() {
        return {
            static: [...blacklist],
            dynamic: await getDynamicBlacklist()
        };
    }

    async function getInviteCodes() {
        const raw = await storeGet(`invites:${STORE_VERSION}`);
        if (!raw) return [];
        try {
            const list = JSON.parse(raw);
            return Array.isArray(list) ? list.map(String) : [];
        } catch (e) {
            return [];
        }
    }

    async function saveInviteCodes(list) {
        const unique = [...new Set(list.map(s => String(s).trim().toUpperCase()).filter(Boolean))];
        await storeSet(`invites:${STORE_VERSION}`, JSON.stringify(unique), 365 * 24 * 60 * 60 * 1000);
        return unique;
    }

    async function createInviteCode() {
        const codes = await getInviteCodes();
        let code = randomInviteCode();
        while (codes.includes(code)) {
            code = randomInviteCode();
        }
        codes.push(code);
        await saveInviteCodes(codes);
        return code;
    }

    async function revokeInviteCode(code) {
        const target = String(code || '').trim().toUpperCase();
        const codes = await getInviteCodes();
        const next = codes.filter(item => item !== target);
        if (next.length !== codes.length) {
            await saveInviteCodes(next);
            return true;
        }
        return false;
    }

    async function verifyInviteCode(uid, code) {
        const target = String(code || '').trim().toUpperCase();
        if (!target) return false;
        const codes = await getInviteCodes();
        if (!codes.includes(target)) return false;
        await markVerified(uid);
        return true;
    }

    async function isVerified(uid) {
        if (!verifyEnabled) return true;
        const value = await storeGet(`verified:${STORE_VERSION}:${uid}`);
        return Boolean(value);
    }

    async function markVerified(uid) {
        await storeSet(`verified:${STORE_VERSION}:${uid}`, '1', verifyTtlMs);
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

    async function startChallenge(uid) {
        const challenge = makeChallenge();
        await storeSet(
            `challenge:${STORE_VERSION}:${uid}`,
            JSON.stringify({answer: challenge.answer, expires: Date.now() + CHALLENGE_TTL_MS}),
            CHALLENGE_TTL_MS
        );
        return challenge.question;
    }

    async function getChallenge(uid) {
        const raw = await storeGet(`challenge:${STORE_VERSION}:${uid}`);
        if (!raw) return null;
        try {
            const data = JSON.parse(raw);
            if (!data || !data.answer || data.expires < Date.now()) {
                await storeDelete(`challenge:${STORE_VERSION}:${uid}`);
                return null;
            }
            return data;
        } catch (e) {
            return null;
        }
    }

    async function verifyChallenge(uid, text) {
        const data = await getChallenge(uid);
        if (!data) return {ok: false, reason: 'no_challenge'};
        const answer = String(text == null ? '' : text).trim();
        if (answer === data.answer) {
            await storeDelete(`challenge:${STORE_VERSION}:${uid}`);
            await markVerified(uid);
            return {ok: true};
        }
        return {ok: false, reason: 'wrong'};
    }

    function isRepeatedSpam(uid, text) {
        if (!text) return false;
        const key = String(uid);
        const now = Date.now();
        const entry = recentTexts.get(key);
        if (entry && entry.text === text && now - entry.ts < SPAM_REPEAT_WINDOW_MS) {
            entry.count += 1;
            entry.ts = now;
            return entry.count >= SPAM_REPEAT_LIMIT;
        }
        recentTexts.set(key, {text, count: 1, ts: now});
        if (recentTexts.size > MAX_MEMORY_ENTRIES) {
            recentTexts.delete(recentTexts.keys().next().value);
        }
        return false;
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
        isBlacklistedAsync,
        addBlacklist,
        removeBlacklist,
        listBlacklist,
        createInviteCode,
        getInviteCodes,
        revokeInviteCode,
        verifyInviteCode,
        checkRateLimit,
        shouldNotifyRateLimit,
        isVerified,
        markVerified,
        shouldPromptVerify,
        startChallenge,
        getChallenge,
        verifyChallenge,
        isRepeatedSpam,
        createVerifyToken,
        verifyToken,
        verifyEnabled
    };
}
