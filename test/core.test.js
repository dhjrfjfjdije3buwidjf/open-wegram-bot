import test from 'node:test';
import assert from 'node:assert/strict';
import {handleWebhook} from '../src/core.js';
import {createGuard} from '../src/guard.js';

const OWNER = '999';
const BOT_TOKEN = '000:TEST';
const SECRET = 'Abcdefghijklmnop1234';

function makeRequest(update) {
    return new Request('https://example.com/public/webhook/999/000:TEST', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'X-Telegram-Bot-Api-Secret-Token': SECRET
        },
        body: JSON.stringify(update)
    });
}

function mockFetch() {
    const calls = [];
    globalThis.fetch = async (url, init) => {
        calls.push({url, body: JSON.parse(init.body)});
        return new Response(JSON.stringify({ok: true, result: {}}), {status: 200});
    };
    return calls;
}

function makeMessage(uid, text, extra = {}) {
    return {
        update_id: 1,
        message: {
            message_id: 10,
            chat: {id: Number(uid), username: 'tester', first_name: 'Tester'},
            text,
            ...extra
        }
    };
}

test('黑名单用户消息被丢弃', async () => {
    const calls = mockFetch();
    const guard = createGuard({blacklist: '123', verifyEnabled: false});
    const res = await handleWebhook(makeRequest(makeMessage('123', 'hi')), OWNER, BOT_TOKEN, SECRET, guard);
    assert.equal(res.status, 200);
    assert.equal(calls.length, 0);
});

test('未验证用户收到验证按钮且消息不转发', async () => {
    const calls = mockFetch();
    const guard = createGuard({signingSecret: SECRET});
    const res = await handleWebhook(makeRequest(makeMessage('456', 'hello')), OWNER, BOT_TOKEN, SECRET, guard);
    assert.equal(res.status, 200);
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /sendMessage$/);
    assert.equal(calls[0].body.chat_id, 456);
    const token = calls[0].body.reply_markup.inline_keyboard[0][0].callback_data;
    assert.match(token, /^verify:/);
});

test('点击验证按钮后标记已验证并允许转发', async () => {
    const calls = mockFetch();
    const guard = createGuard({signingSecret: SECRET});
    const token = await guard.createVerifyToken('456');

    const callbackRes = await handleWebhook(makeRequest({
        update_id: 2,
        callback_query: {
            id: 'cb1',
            data: token,
            message: {message_id: 20, chat: {id: 456}}
        }
    }), OWNER, BOT_TOKEN, SECRET, guard);
    assert.equal(callbackRes.status, 200);
    assert.equal(calls.some(c => c.url.endsWith('/answerCallbackQuery')), true);
    assert.equal(calls.some(c => c.url.endsWith('/editMessageText')), true);
    assert.equal(await guard.isVerified('456'), true);

    calls.length = 0;
    const res = await handleWebhook(makeRequest(makeMessage('456', 'hello')), OWNER, BOT_TOKEN, SECRET, guard);
    assert.equal(res.status, 200);
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /copyMessage$/);
    assert.equal(calls[0].body.chat_id, Number(OWNER));
});

test('限速超限后消息被丢弃且只提示一次', async () => {
    const calls = mockFetch();
    const guard = createGuard({verifyEnabled: false, rateLimitMax: 1, rateLimitWindow: 60, globalRateLimitMax: 0});
    await handleWebhook(makeRequest(makeMessage('789', 'first')), OWNER, BOT_TOKEN, SECRET, guard);
    calls.length = 0;

    await handleWebhook(makeRequest(makeMessage('789', 'second')), OWNER, BOT_TOKEN, SECRET, guard);
    await handleWebhook(makeRequest(makeMessage('789', 'third')), OWNER, BOT_TOKEN, SECRET, guard);
    // 第一次超限会发送一次提示，第二次超限不再重复提示
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /sendMessage$/);
    assert.match(calls[0].body.text, /频繁/);
});

test('主人回复转发消息不受验证与限速限制', async () => {
    const calls = mockFetch();
    const guard = createGuard({blacklist: OWNER});
    const update = {
        update_id: 3,
        message: {
            message_id: 30,
            chat: {id: Number(OWNER)},
            text: 'reply',
            reply_to_message: {
                message_id: 10,
                reply_markup: {
                    inline_keyboard: [[{text: 'From: x (456)', callback_data: '456'}]]
                }
            }
        }
    };
    const res = await handleWebhook(makeRequest(update), OWNER, BOT_TOKEN, SECRET, guard);
    assert.equal(res.status, 200);
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /copyMessage$/);
    assert.equal(calls[0].body.chat_id, 456);
});
