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

test('用户滑动窗口限速', async () => {
    const guard = createGuard({rateLimitMax: 2, rateLimitWindow: 60, globalRateLimitMax: 0});
    assert.equal((await guard.checkRateLimit('1')).allowed, true);
    assert.equal((await guard.checkRateLimit('1')).allowed, true);
    const third = await guard.checkRateLimit('1');
    assert.equal(third.allowed, false);
    assert.equal(third.reason, 'user');
    // 其他用户不受影响
    assert.equal((await guard.checkRateLimit('2')).allowed, true);
});

test('全局限速保护', async () => {
    const guard = createGuard({rateLimitMax: 0, rateLimitWindow: 60, globalRateLimitMax: 2});
    assert.equal((await guard.checkRateLimit('1')).allowed, true);
    assert.equal((await guard.checkRateLimit('2')).allowed, true);
    const third = await guard.checkRateLimit('3');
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

test('挑战式验证：答对通过，答错拒绝', async () => {
    const guard = createGuard({});
    const question = await guard.startChallenge('555');
    assert.match(question, /\d+ [×+] \d+ = \?/);

    const challenge = await guard.getChallenge('555');
    assert.ok(challenge);

    const wrong = await guard.verifyChallenge('555', 'not-a-number');
    assert.equal(wrong.ok, false);
    assert.equal(await guard.isVerified('555'), false);

    const right = await guard.verifyChallenge('555', challenge.answer);
    assert.equal(right.ok, true);
    assert.equal(await guard.isVerified('555'), true);
    // 挑战用后即焚
    assert.equal(await guard.getChallenge('555'), null);
});

test('重复内容刷屏检测', () => {
    const guard = createGuard({});
    assert.equal(guard.isRepeatedSpam('1', '广告'), false);
    assert.equal(guard.isRepeatedSpam('1', '广告'), false);
    assert.equal(guard.isRepeatedSpam('1', '广告'), true);
    // 不同内容不算刷屏
    assert.equal(guard.isRepeatedSpam('1', '正常聊天'), false);
    // 不同用户互不影响
    assert.equal(guard.isRepeatedSpam('2', '广告'), false);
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
