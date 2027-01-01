import test from 'node:test';
import assert from 'node:assert/strict';
import {handleRequest, handleWebhook} from '../src/core.js';
import {createGuard} from '../src/guard.js';

const OWNER = '999';
const BOT_TOKEN = '000:TEST';
const SECRET = 'Abcdefghijklmnop1234';

function mockFetch() {
    const calls = [];
    globalThis.fetch = async (url, init) => {
        calls.push({url, body: JSON.parse(init.body)});
        return new Response(JSON.stringify({ok: true, result: {}}), {status: 200});
    };
    return calls;
}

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

function adminRequest(path, options = {}) {
    return new Request(`https://example.com/public/admin${path}`, options);
}

test('管理面板鉴权：token 错误返回 401，正确返回页面', async () => {
    const config = {prefix: 'public', secretToken: SECRET, verifyEnabled: false};
    const unauthorized = await handleRequest(adminRequest('?token=wrong'), config);
    assert.equal(unauthorized.status, 401);

    const page = await handleRequest(adminRequest(`?token=${SECRET}`), config);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /黑名单管理/);
});

test('管理面板 API：封禁、列表、解除', async () => {
    const config = {prefix: 'public', secretToken: SECRET, verifyEnabled: false};
    const blockRes = await handleRequest(adminRequest(`/api/block?token=${SECRET}`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({uid: '222333'})
    }), config);
    assert.equal(blockRes.status, 200);
    let data = await blockRes.json();
    assert.equal(data.success, true);
    assert.equal(data.dynamic.includes('222333'), true);

    const listRes = await handleRequest(adminRequest(`/api/list?token=${SECRET}`), config);
    data = await listRes.json();
    assert.equal(data.dynamic.includes('222333'), true);

    const unblockRes = await handleRequest(adminRequest(`/api/unblock?token=${SECRET}`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({uid: '222333'})
    }), config);
    assert.equal(unblockRes.status, 200);
    data = await unblockRes.json();
    assert.equal(data.dynamic.includes('222333'), false);
});

test('主人发送 /block 命令封禁用户后，该用户消息被丢弃', async () => {
    const calls = mockFetch();
    const guard = createGuard({verifyEnabled: false});

    await handleWebhook(makeRequest(makeMessage(OWNER, '/block 444555')), OWNER, BOT_TOKEN, SECRET, guard);
    assert.equal(calls.length, 1);
    assert.match(calls[0].body.text, /已封禁/);

    calls.length = 0;
    const res = await handleWebhook(makeRequest(makeMessage('444555', '广告')), OWNER, BOT_TOKEN, SECRET, guard);
    assert.equal(res.status, 200);
    assert.equal(calls.length, 0);
    assert.equal(await guard.isBlacklistedAsync('444555'), true);

    // 解除封禁后恢复
    await handleWebhook(makeRequest(makeMessage(OWNER, '/unblock 444555')), OWNER, BOT_TOKEN, SECRET, guard);
    assert.equal(await guard.isBlacklistedAsync('444555'), false);
});

test('主人回复转发消息发送 /block 可封禁原发送者', async () => {    const calls = mockFetch();
    const guard = createGuard({verifyEnabled: false});
    const update = {
        update_id: 3,
        message: {
            message_id: 30,
            chat: {id: Number(OWNER)},
            text: '/block',
            reply_to_message: {
                message_id: 10,
                reply_markup: {
                    inline_keyboard: [[{text: 'From: x (666777)', callback_data: '666777'}]]
                }
            }
        }
    };
    await handleWebhook(makeRequest(update), OWNER, BOT_TOKEN, SECRET, guard);
    assert.equal(await guard.isBlacklistedAsync('666777'), true);
    assert.equal(calls.some(c => c.url.endsWith('/copyMessage')), false);
});

test('转发消息带封禁按钮，点击后封禁该用户', async () => {
    const calls = mockFetch();
    const guard = createGuard({verifyEnabled: false});

    await handleWebhook(makeRequest(makeMessage('777888', '广告')), OWNER, BOT_TOKEN, SECRET, guard);
    const copy = calls.find(c => c.url.endsWith('/copyMessage'));
    assert.ok(copy);
    const keyboard = copy.body.reply_markup.inline_keyboard;
    assert.equal(keyboard[1][0].text, '🚫 封禁该用户');
    assert.equal(keyboard[1][0].callback_data, 'block:777888');

    calls.length = 0;
    await handleWebhook(makeRequest({
        update_id: 4,
        callback_query: {
            id: 'cb-block',
            data: 'block:777888',
            message: {message_id: 40, chat: {id: Number(OWNER)}}
        }
    }), OWNER, BOT_TOKEN, SECRET, guard);
    assert.equal(await guard.isBlacklistedAsync('777888'), true);
    assert.equal(calls.some(c => c.url.endsWith('/answerCallbackQuery')), true);
    assert.equal(calls.some(c => c.url.endsWith('/editMessageReplyMarkup')), true);
});

test('主人发送 /mimi new 生成随机邀请码，/mimi list 可查看', async () => {
    const calls = mockFetch();
    const guard = createGuard({verifyEnabled: false});

    await handleWebhook(makeRequest(makeMessage(OWNER, '/mimi new')), OWNER, BOT_TOKEN, SECRET, guard);
    assert.equal(calls.length, 1);
    assert.match(calls[0].body.text, /新邀请码：/);
    const code = calls[0].body.text.match(/新邀请码：([A-Z0-9]+)/)[1];
    assert.equal(code.length, 10);
    assert.equal((await guard.getInviteCodes()).includes(code), true);

    calls.length = 0;
    await handleWebhook(makeRequest(makeMessage(OWNER, '/mimi list')), OWNER, BOT_TOKEN, SECRET, guard);
    assert.equal(calls.length, 1);
    assert.match(calls[0].body.text, new RegExp(code));

    // 撤销邀请码
    await handleWebhook(makeRequest(makeMessage(OWNER, `/mimi revoke ${code}`)), OWNER, BOT_TOKEN, SECRET, guard);
    assert.equal((await guard.getInviteCodes()).includes(code), false);
});
