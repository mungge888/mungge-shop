const BOT_TOKEN = process.env.BOT_TOKEN;
const CHANNEL_ID = process.env.CHANNEL_ID || '-1005950185159';
const ADMIN_ID = process.env.ADMIN_ID || '8238353945';
const KV_URL = process.env.KV_REST_API_URL;
const KV_TOKEN = process.env.KV_REST_API_TOKEN;
const SHOP_URL = 'https://mungge888.github.io/mungge-shop/?v=22';

const SHOP_BTN = {
    text: '멍게샵 쇼핑몰 바로가기',
    web_app: { url: SHOP_URL },
    icon_custom_emoji_id: '6098396777663178526',
    style: 'primary'
};

async function tg(method, body) {
    const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
    return r.json();
}

async function kv(args) {
    if (!KV_URL || !KV_TOKEN) return null;
    try {
        const r = await fetch(KV_URL, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${KV_TOKEN}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(args)
        });
        const j = await r.json();
        return j && j.result !== undefined ? j.result : null;
    } catch (e) {
        return null;
    }
}

async function isSub(userId) {
    const j = await tg('getChatMember', { chat_id: CHANNEL_ID, user_id: userId });
    if (!j.ok || !j.result) return false;
    const s = j.result.status;
    return s === 'creator' || s === 'administrator' || s === 'member' || (s === 'restricted' && j.result.is_member === true);
}

module.exports = async (req, res) => {
    if (req.method !== 'POST') return res.status(200).json({ ok: true });
    if (!BOT_TOKEN) return res.status(500).json({ ok: false });
    try {
        const u = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
        const msg = u.message;
        if (msg) {
            const chat = msg.chat || {};
            const uid = msg.from && msg.from.id ? String(msg.from.id) : '';
            const txt = (msg.text || '').trim();

            if ((chat.type === 'group' || chat.type === 'supergroup') && (msg.new_chat_members || msg.left_chat_member)) {
                await tg('deleteMessage', { chat_id: chat.id, message_id: msg.message_id });
            } else if (chat.type === 'private') {
                if (uid && !msg.from.is_bot) {
                    const kst = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
                    const fullName = [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' ') || '이름없음';
                    const info = JSON.stringify({
                        id: uid,
                        username: msg.from.username ? '@' + msg.from.username : '',
                        name: fullName,
                        at: kst
                    });
                    await kv(['SADD', 'bot_users', uid]);
                    await kv(['HSET', 'bot_user_info', uid, info]);
                }

                if (uid === ADMIN_ID && (txt === '/통계' || txt === '/stats' || txt === '/명단')) {
                    const cnt = await kv(['SCARD', 'bot_users']);
                    const rawList = await kv(['HGETALL', 'bot_user_info']);
                    const lines = [];
                    if (Array.isArray(rawList)) {
                        for (let i = 0; i < rawList.length; i += 2) {
                            try {
                                const uinfo = JSON.parse(rawList[i + 1]);
                                const tag = uinfo.username ? `${uinfo.username} (${uinfo.name})` : `${uinfo.name} [ID:${uinfo.id}]`;
                                lines.push(`• ${tag} · ${uinfo.at || ''}`);
                            } catch (e) {}
                        }
                    }
                    const preview = lines.slice(-30).reverse().join('\n');
                    await tg('sendMessage', {
                        chat_id: chat.id,
                        text: `📊 현재 저장된 봇 이용자: ${cnt === null ? 'DB 미연결' : cnt + '명'}` + (preview ? `\n\n${preview}` : '')
                    });
                } else if (uid === ADMIN_ID && (txt === '/공지' || txt.startsWith('/공지 ') || txt === '/broadcast' || txt.startsWith('/broadcast '))) {
                    const bodyText = txt.replace(/^\/(공지|broadcast)\s*/, '').trim();
                    const replyMsg = msg.reply_to_message;
                    if (!replyMsg && !bodyText) {
                        await tg('sendMessage', {
                            chat_id: chat.id,
                            text: '📢 사용법:\n1) `/공지 보낼 내용` 으로 입력하거나\n2) 사진/글에 답장(Reply)으로 `/공지` 치시면 전체 발송됩니다!'
                        });
                    } else {
                        const users = (await kv(['SMEMBERS', 'bot_users'])) || [];
                        let okCnt = 0;
                        let failCnt = 0;
                        const markup = { inline_keyboard: [[SHOP_BTN]] };
                        for (const targetId of users) {
                            let r;
                            if (replyMsg) {
                                r = await tg('copyMessage', {
                                    chat_id: targetId,
                                    from_chat_id: chat.id,
                                    message_id: replyMsg.message_id,
                                    reply_markup: replyMsg.reply_markup || markup
                                });
                            } else {
                                r = await tg('sendMessage', {
                                    chat_id: targetId,
                                    text: bodyText,
                                    reply_markup: markup
                                });
                            }
                            if (r && r.ok) okCnt++;
                            else failCnt++;
                        }
                        await tg('sendMessage', {
                            chat_id: chat.id,
                            text: `✅ 전체 공지 발송 완료!\n• 대상: ${users.length}명\n• 성공: ${okCnt}명\n• 차단/실패: ${failCnt}명`
                        });
                    }
                } else if (txt.startsWith('/start')) {
                    await tg('sendMessage', {
                        chat_id: chat.id,
                        text: '안녕하세요, +888 멍게샵입니다!\n\n아래 버튼을 눌러 쇼핑몰에 바로 입장해 주세요.\n(채널 @mungge_888 구독 후 이용 가능합니다)',
                        reply_markup: {
                            inline_keyboard: [
                                [SHOP_BTN],
                                [{ text: '📢 공지 채널', url: 'https://t.me/mungge_888' }, { text: '💬 1:1 문의', url: 'https://t.me/mungge888' }]
                            ]
                        }
                    });
                }
            }
        }
        const jr = u.chat_join_request;
        if (jr) {
            const uid = jr.from && jr.from.id;
            const cid = jr.chat && jr.chat.id;
            if (uid && cid && await isSub(uid)) {
                await tg('approveChatJoinRequest', { chat_id: cid, user_id: uid });
            } else if (jr.user_chat_id) {
                await tg('sendMessage', {
                    chat_id: jr.user_chat_id,
                    text: '📢 먼저 아래 채널을 구독해 주세요!\n\n구독 후 다시 입장 요청을 누르시면 자동 승인됩니다.',
                    reply_markup: { inline_keyboard: [[{ text: '📢 멍게샵 채널 구독하기', url: 'https://t.me/mungge_888' }]] }
                });
            }
        }
    } catch (e) {}
    return res.status(200).json({ ok: true });
};
