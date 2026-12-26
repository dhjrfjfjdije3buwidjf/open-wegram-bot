/**
 * Open Wegram Bot - Core Logic
 * Shared code between Cloudflare Worker and Vercel deployments
 */

import {createGuard, parseBlacklist} from './guard.js';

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

async function sendVerifyPrompt(botToken, chatId, guard) {
    const token = await guard.createVerifyToken(chatId);
    return postToTelegramApi(botToken, 'sendMessage', {
        chat_id: chatId,
        text: '为防骚扰，请先点击下方按钮完成验证。',
        reply_markup: {
            inline_keyboard: [[{
                text: '✅ 我是人类',
                callback_data: token
            }]]
        }
    });
}

export async function handleWebhook(request, ownerUid, botToken, secretToken, guard) {
    if (secretToken !== request.headers.get('X-Telegram-Bot-Api-Secret-Token')) {
        return new Response('Unauthorized', {status: 401});
    }

    const update = await request.json();

    if (update.callback_query) {
        const callback = update.callback_query;
        try {
            const result = await guard.verifyToken(callback.data);
            if (result.ok) {
                await guard.markVerified(result.uid);
                await postToTelegramApi(botToken, 'answerCallbackQuery', {
                    callback_query_id: callback.id,
                    text: '验证成功，现在可以发送消息了。'
                });
                if (callback.message) {
                    await postToTelegramApi(botToken, 'editMessageText', {
                        chat_id: callback.message.chat.id,
                        message_id: callback.message.message_id,
                        text: '✅ 验证通过，现在可以发送消息了。'
                    });
                }
            } else {
                await postToTelegramApi(botToken, 'answerCallbackQuery', {
                    callback_query_id: callback.id,
                    text: '验证已失效，请重新发送消息获取新的验证按钮。'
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
        if (reply && message.chat.id.toString() === ownerUid) {
            const rm = reply.reply_markup;
            if (rm && rm.inline_keyboard && rm.inline_keyboard.length > 0) {
                let senderUid = rm.inline_keyboard[0][0].callback_data;
                if (!senderUid) {
                    senderUid = rm.inline_keyboard[0][0].url.split('tg://user?id=')[1];
                }

                await postToTelegramApi(botToken, 'copyMessage', {
                    chat_id: parseInt(senderUid),
                    from_chat_id: message.chat.id,
                    message_id: message.message_id
                });
            }

            return new Response('OK');
        }

        const sender = message.chat;
        const senderUid = sender.id.toString();

        // 黑名单用户直接丢弃
        if (guard.isBlacklisted(senderUid)) {
            return new Response('OK');
        }

        // 限速检查
        const rate = guard.checkRateLimit(senderUid);
        if (!rate.allowed) {
            if (rate.reason === 'user' && guard.shouldNotifyRateLimit(senderUid)) {
                await postToTelegramApi(botToken, 'sendMessage', {
                    chat_id: sender.id,
                    text: '消息发送过于频繁，请稍后再试。'
                });
            }
            return new Response('OK');
        }

        if ("/start" === message.text) {
            if (!(await guard.isVerified(senderUid)) && guard.shouldPromptVerify(senderUid)) {
                await sendVerifyPrompt(botToken, sender.id, guard);
            }
            return new Response('OK');
        }

        // 轻量人机验证
        if (!(await guard.isVerified(senderUid))) {
            if (guard.shouldPromptVerify(senderUid)) {
                await sendVerifyPrompt(botToken, sender.id, guard);
            }
            return new Response('OK');
        }

        const senderName = sender.username ? `@${sender.username}` : [sender.first_name, sender.last_name].filter(Boolean).join(' ');

        const copyMessage = async function (withUrl = false) {
            const ik = [[{
                text: `🔏 From: ${senderName} (${senderUid})`,
                callback_data: senderUid,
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

    let match;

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