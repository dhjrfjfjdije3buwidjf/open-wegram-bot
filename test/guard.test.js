import test from 'node:test';
import assert from 'node:assert/strict';
import {createGuard, parseBlacklist} from '../src/guard.js';

test('parseBlacklist 支持逗号、空格和分号分隔', () => {
    const set = parseBlacklist('111, 222 333;444');
    assert.deepEqual([...set], ['111', '222', '333', '444']);
});

test('黑名单命中判断', () => {
    const guard = createGuard({blacklist: '111,222'});
    assert.equal(guard.isBlacklisted(111), true);
    assert.equal(guard.isBlacklisted('222'), true);
    assert.equal(guard.isBlacklisted('333'), false);
});

test('用户滑动窗口限速', () => {
    const guard = createGuard({rateLimitMax: 2, rateLimitWindow: 60, globalRateLimitMax: 0});
    assert.equal(guard.checkRateLimit('1').allowed, true);
    assert.equal(guard.checkRateLimit('1').allowed, true);
    const third = guard.checkRateLimit('1');
    assert.equal(third.allowed, false);
    assert.equal(third.reason, 'user');
    // 其他用户不受影响
    assert.equal(guard.checkRateLimit('2').allowed, true);
});

test('全局限速保护', () => {
    const guard = createGuard({rateLimitMax: 0, rateLimitWindow: 60, globalRateLimitMax: 2});
    assert.equal(guard.checkRateLimit('1').allowed, true);
    assert.equal(guard.checkRateLimit('2').allowed, true);
    const third = guard.checkRateLimit('3');
    assert.equal(third.allowed, false);
    assert.equal(third.reason, 'global');
});

test('验证令牌生成与校验，伪造令牌被拒绝', async () => {
    const guard = createGuard({signingSecret: 'test-secret'});
    const token = await guard.createVerifyToken('12345');
    const ok = await guard.verifyToken(token);
    assert.equal(ok.ok, true);
    assert.equal(ok.uid, '12345');

    const forged = token.slice(0, -1) + (token.endsWith('0') ? '1' : '0');
    const bad = await guard.verifyToken(forged);
    assert.equal(bad.ok, false);

    assert.equal((await guard.verifyToken('other:data')).ok, false);
    assert.equal((await guard.verifyToken(null)).ok, false);
});

test('验证状态标记与查询', async () => {
    const guard = createGuard({});
    assert.equal(await guard.isVerified('777'), false);
    await guard.markVerified('777');
    assert.equal(await guard.isVerified('777'), true);
});

test('关闭验证时默认视为已验证', async () => {
    const guard = createGuard({verifyEnabled: false});
    assert.equal(await guard.isVerified('777'), true);
});
