/**
 * Open Wegram Bot - Core Logic
 * Shared code between Cloudflare Worker and Vercel deployments
 */

import {createGuard, parseBlacklist} from './guard.js';
import {renderAdminPage} from './admin.js';

// 复用 guard 实例，保证限速计数在同一实例内跨请求生效
let cachedGuard = null;
let cachedGuardKey = '';

function getGuard(config) {
    const options = {
        blacklist: parseBlacklist(config.blacklist),
        verifyEnabled: config.verifyEnabled !== false,
        verifyTtlHours: config.verifyTtlHours || 24,
        rateLimitMax: config.rateLimitMax,
        rateLimitWindow: config.rateLimitWindow,
        globalRateLimitMax: config.globalRateLimitMax,
        signingSecret: config.secretToken
    };
    const key = JSON.stringify({
        blacklist: config.blacklist || '',
        verifyEnabled: config.verifyEnabled !== false,
        verifyTtlHours: config.verifyTtlHours || 24,
        rateLimitMax: config.rateLimitMax,
        rateLimitWindow: config.rateLimitWindow,
        globalRateLimitMax: config.globalRateLimitMax,
        secretToken: config.secretToken || ''
    });
    if (!cachedGuard || cachedGuardKey !== key) {
        cachedGuard = createGuard(options);
        cachedGuardKey = key;
    }
    return cachedGuard;
}

export function validateSecretToken(token) {
    return token.length > 15 && /[A-Z]/.test(token) && /[a-z]/.test(token) && /[0-9]/.test(token);
}

export function jsonResponse(data, status = 200) {
    return new Response(JSON.stringify(data), {
        status,
        headers: {'Content-Type': 'application/json'}
    });
}

export async function postToTelegramApi(token, method, body) {
    return fetch(`https://api.telegram.org/bot${token}/${method}`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(body)
    });
}

export async function handleInstall(request, ownerUid, botToken, prefix, secretToken) {
    if (!validateSecretToken(secretToken)) {
        return jsonResponse({
            success: false,
            message: 'Secret token must be at least 16 characters and contain uppercase letters, lowercase letters, and numbers.'
        }, 400);
    }

    const url = new URL(request.url);
    const baseUrl = `${url.protocol}//${url.hostname}`;
    const webhookUrl = `${baseUrl}/${prefix}/webhook/${ownerUid}/${botToken}`;

    try {
        const response = await postToTelegramApi(botToken, 'setWebhook', {
            url: webhookUrl,
            allowed_updates: ['message', 'callback_query'],
            secret_token: secretToken
        });

        const result = await response.json();
        if (result.ok) {
            return jsonResponse({success: true, message: 'Webhook successfully installed.'});
        }

        return jsonResponse({success: false, message: `Failed to install webhook: ${result.description}`}, 400);
    } catch (error) {
        return jsonResponse({success: false, message: `Error installing webhook: ${error.message}`}, 500);
    }
}

export async function handleUninstall(botToken, secretToken) {
    if (!validateSecretToken(secretToken)) {
        return jsonResponse({
            success: false,
            message: 'Secret token must be at least 16 characters and contain uppercase letters, lowercase letters, and numbers.'
        }, 400);
    }

    try {
        const response = await postToTelegramApi(botToken, 'deleteWebhook', {})

        const result = await response.json();
        if (result.ok) {
            return jsonResponse({success: true, message: 'Webhook successfully uninstalled.'});
        }

        return jsonResponse({success: false, message: `Failed to uninstall webhook: ${result.description}`}, 400);
    } catch (error) {
        return jsonResponse({success: false, message: `Error uninstalling webhook: ${error.message}`}, 500);
    }
}

function extractSenderUid(reply) {
    const rm = reply && reply.reply_markup;
    if (!rm || !rm.inline_keyboard || rm.inline_keyboard.length === 0) return null;
    const button = rm.inline_keyboard[0][0];
    if (!button) return null;
    if (button.callback_data) return String(button.callback_data);
    if (button.url) return (button.url.split('tg://user?id=')[1] || null);
    return null;
}

async function handleAdmin(request, url, path, prefix, secretToken, guard) {
    const noStoreHeaders = {'Cache-Control': 'no-store'};

    if (!secretToken) {
        return new Response('Admin panel is disabled: SECRET_TOKEN is not configured.', {status: 403});
    }
    const token = url.searchParams.get('token') || request.headers.get('X-Admin-Token') || '';
    if (token !== secretToken) {
        return new Response('Unauthorized', {status: 401});
    }

    const apiPattern = new RegExp(`^/${prefix}/admin/api/(list|block|unblock)$`);
    const apiMatch = path.match(apiPattern);
    if (apiMatch) {
        const action = apiMatch[1];
        try {
            if (action === 'list') {
                const data = await guard.listBlacklist();
                return new Response(JSON.stringify(data), {headers: {'Content-Type': 'application/json', ...noStoreHeaders}});
            }
            if (request.method !== 'POST') {
                return new Response(JSON.stringify({success: false, message: 'Method Not Allowed'}), {status: 405, headers: {'Content-Type': 'application/json', ...noStoreHeaders}});
            }
            let body = {};
            try {
                body = await request.json();
            } catch (e) {
                body = {};
            }
            const uid = String(body.uid || '').trim();
            if (!uid) {
                return new Response(JSON.stringify({success: false, message: '请输入 UID'}), {status: 400, headers: {'Content-Type': 'application/json', ...noStoreHeaders}});
            }
            if (action === 'block') {
                await guard.addBlacklist(uid);
            } else {
                await guard.removeBlacklist(uid);
            }
            const data = await guard.listBlacklist();
            return new Response(JSON.stringify({success: true, ...data}), {headers: {'Content-Type': 'application/json', ...noStoreHeaders}});
        } catch (error) {
            return new Response(JSON.stringify({success: false, message: error.message}), {status: 500, headers: {'Content-Type': 'application/json', ...noStoreHeaders}});
        }
    }

    return new Response(renderAdminPage(prefix), {
        headers: {'Content-Type': 'text/html; charset=utf-8', ...noStoreHeaders}
    });
}

export async function handleWebhook(request, ownerUid, botToken, secretToken, guard) {
    if (secretToken !== request.headers.get('X-Telegram-Bot-Api-Secret-Token')) {
        return new Response('Unauthorized', {status: 401});
    }

    const update = await request.json();

    if (update.callback_query) {
        const callback = update.callback_query;
        const data = callback.data || '';
        try {
            if (data.startsWith('block:') && callback.message && callback.message.chat.id.toString() === ownerUid) {
                const targetUid = data.slice('block:'.length).trim();
                if (targetUid) {
                    await guard.addBlacklist(targetUid);
                    await postToTelegramApi(botToken, 'answerCallbackQuery', {
                        callback_query_id: callback.id,
                        text: `已封禁用户：${targetUid}`
                    });
                    await postToTelegramApi(botToken, 'editMessageReplyMarkup', {
                        chat_id: callback.message.chat.id,
                        message_id: callback.message.message_id,
                        reply_markup: {
                            inline_keyboard: [[{
                                text: `🚫 已封禁 ${targetUid}`,
                                callback_data: 'noop'
                            }]]
                        }
                    });
                }
            } else if (data === 'noop') {
                await postToTelegramApi(botToken, 'answerCallbackQuery', {
                    callback_query_id: callback.id
                });
            } else {
                await postToTelegramApi(botToken, 'answerCallbackQuery', {
                    callback_query_id: callback.id,
                    text: '验证方式已升级，请直接回复机器人给出的算式答案。'
                });
            }
        } catch (error) {
            console.error('Error handling callback query:', error);
        }
        return new Response('OK');
    }

    if (!update.message) {
        return new Response('OK');
    }

    const message = update.message;
    const reply = message.reply_to_message;
    try {
        // 主人消息：支持黑名单命令与回复转发消息
        if (message.chat.id.toString() === ownerUid) {
            const text = (message.text || '').trim();
            const parts = text.split(/\s+/);
            const command = parts[0];
            let targetUid = parts[1] || extractSenderUid(reply);

            if (command === '/block' || command === '/ban') {
                if (!targetUid) {
                    await postToTelegramApi(botToken, 'sendMessage', {
                        chat_id: message.chat.id,
                        text: '用法：/block <UID>，或回复转发消息发送 /block'
                    });
                } else {
                    await guard.addBlacklist(targetUid);
                    await postToTelegramApi(botToken, 'sendMessage', {
                        chat_id: message.chat.id,
                        text: `已封禁用户：${targetUid}`
                    });
                }
                return new Response('OK');
            }

            if (command === '/unblock' || command === '/unban') {
                if (!targetUid) {
                    await postToTelegramApi(botToken, 'sendMessage', {
                        chat_id: message.chat.id,
                        text: '用法：/unblock <UID>，或回复转发消息发送 /unblock'
                    });
                } else {
                    await guard.removeBlacklist(targetUid);
                    await postToTelegramApi(botToken, 'sendMessage', {
                        chat_id: message.chat.id,
                        text: `已解除封禁：${targetUid}`
                    });
                }
                return new Response('OK');
            }

            if (command === '/blacklist') {
                const data = await guard.listBlacklist();
                const lines = [];
                if (data.dynamic.length) lines.push(`动态黑名单：${data.dynamic.join(', ')}`);
                if (data.static.length) lines.push(`静态黑名单：${data.static.join(', ')}`);
                await postToTelegramApi(botToken, 'sendMessage', {
                    chat_id: message.chat.id,
                    text: lines.length ? lines.join('\n') : '黑名单为空'
                });
                return new Response('OK');
            }

            if (command === '/mimi') {
                const sub = (parts[1] || '').toLowerCase();
                if (sub === 'new' || sub === 'create') {
                    const code = await guard.createInviteCode();
                    await postToTelegramApi(botToken, 'sendMessage', {
                        chat_id: message.chat.id,
                        text: `新邀请码：${code}\n让好友发送：/mimi ${code}`
                    });
                } else if (sub === 'list') {
                    const codes = await guard.getInviteCodes();
                    await postToTelegramApi(botToken, 'sendMessage', {
                        chat_id: message.chat.id,
                        text: codes.length ? `有效邀请码：\n${codes.join('\n')}` : '暂无邀请码，使用 /mimi new 生成'
                    });
                } else if (sub === 'revoke' || sub === 'delete') {
                    const target = parts[2];
                    if (!target) {
                        await postToTelegramApi(botToken, 'sendMessage', {
                            chat_id: message.chat.id,
                            text: '用法：/mimi revoke <邀请码>'
                        });
                    } else {
                        const removed = await guard.revokeInviteCode(target);
                        await postToTelegramApi(botToken, 'sendMessage', {
                            chat_id: message.chat.id,
                            text: removed ? `已撤销邀请码：${target.toUpperCase()}` : `未找到邀请码：${target}`
                        });
                    }
                } else {
                    await postToTelegramApi(botToken, 'sendMessage', {
                        chat_id: message.chat.id,
                        text: '用法：\n/mimi new 生成邀请码\n/mimi list 查看邀请码\n/mimi revoke <邀请码> 撤销邀请码'
                    });
                }
                return new Response('OK');
            }

            if (reply) {
                const senderUid = extractSenderUid(reply);
                if (senderUid) {
                    await postToTelegramApi(botToken, 'copyMessage', {
                        chat_id: parseInt(senderUid),
                        from_chat_id: message.chat.id,
                        message_id: message.message_id
                    });
                }
            }

            return new Response('OK');
        }

        const sender = message.chat;
        const senderUid = sender.id.toString();

        // 黑名单用户直接丢弃
        if (await guard.isBlacklistedAsync(senderUid)) {
            return new Response('OK');
        }

        // 限速检查
        const rate = await guard.checkRateLimit(senderUid);
        if (!rate.allowed) {
            if (rate.reason === 'user' && (await guard.isVerified(senderUid)) && guard.shouldNotifyRateLimit(senderUid)) {
                await postToTelegramApi(botToken, 'sendMessage', {
                    chat_id: sender.id,
                    text: '消息发送过于频繁，请稍后再试。'
                });
            }
            return new Response('OK');
        }

        // 邀请码验证：未验证用户保持静默，只有 /mimi <邀请码> 才能通过
        if (!(await guard.isVerified(senderUid))) {
            const text = message.text || '';
            const mimiMatch = text.match(/^\/mimi(?:\s+(\S+))?$/i);
            if (mimiMatch && mimiMatch[1]) {
                const ok = await guard.verifyInviteCode(senderUid, mimiMatch[1]);
                if (ok) {
                    await postToTelegramApi(botToken, 'sendMessage', {
                        chat_id: sender.id,
                        text: '✅ 验证成功，现在可以开始聊天了。'
                    });
                }
            }
            return new Response('OK');
        }

        // 非主人发送的任何命令都静默忽略
        if ((message.text || '').trim().startsWith('/')) {
            return new Response('OK');
        }

        // 重复内容刷屏检测
        if (guard.isRepeatedSpam(senderUid, message.text)) {
            return new Response('OK');
        }

        const senderName = sender.username ? `@${sender.username}` : [sender.first_name, sender.last_name].filter(Boolean).join(' ');

        const copyMessage = async function (withUrl = false) {
            const ik = [[{
                text: `🔏 From: ${senderName} (${senderUid})`,
                callback_data: senderUid,
            }], [{
                text: '🚫 封禁该用户',
                callback_data: `block:${senderUid}`,
            }]];

            if (withUrl) {
                ik[0][0].text = `🔓 From: ${senderName} (${senderUid})`
                ik[0][0].url = `tg://user?id=${senderUid}`;
            }

            return await postToTelegramApi(botToken, 'copyMessage', {
                chat_id: parseInt(ownerUid),
                from_chat_id: message.chat.id,
                message_id: message.message_id,
                reply_markup: {inline_keyboard: ik}
            });
        }

        const response = await copyMessage(true);
        if (!response.ok) {
            await copyMessage();
        }

        return new Response('OK');
    } catch (error) {
        console.error('Error handling webhook:', error);
        return new Response('Internal Server Error', {status: 500});
    }
}

export async function handleRequest(request, config) {
    const {prefix, secretToken} = config;
    const guard = getGuard(config);

    const url = new URL(request.url);
    const path = url.pathname;

    const INSTALL_PATTERN = new RegExp(`^/${prefix}/install/([^/]+)/([^/]+)$`);
    const UNINSTALL_PATTERN = new RegExp(`^/${prefix}/uninstall/([^/]+)$`);
    const WEBHOOK_PATTERN = new RegExp(`^/${prefix}/webhook/([^/]+)/([^/]+)$`);
    const ADMIN_PATTERN = new RegExp(`^/${prefix}/admin(?:/api/(?:list|block|unblock))?$`);

    let match;

    if (match = path.match(ADMIN_PATTERN)) {
        return handleAdmin(request, url, path, prefix, secretToken, guard);
    }

    if (match = path.match(INSTALL_PATTERN)) {
        return handleInstall(request, match[1], match[2], prefix, secretToken);
    }

    if (match = path.match(UNINSTALL_PATTERN)) {
        return handleUninstall(match[1], secretToken);
    }

    if (match = path.match(WEBHOOK_PATTERN)) {
        return handleWebhook(request, match[1], match[2], secretToken, guard);
    }

    return new Response('Not Found', {status: 404});
}