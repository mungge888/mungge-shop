const BOT_TOKEN = process.env.BOT_TOKEN;
const ADMIN_ID = process.env.ADMIN_ID || '8238353945';
const KV_URL = process.env.KV_REST_API_URL;
const KV_TOKEN = process.env.KV_REST_API_TOKEN;
const SHOP_URL = 'https://mungge888.github.io/mungge-shop/?v=33';
const { recordBotUse, getStats } = require('./_stats');
const agencyInquiry = require('./_agency');
const baccarat = require('./_baccarat_bot');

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

module.exports = async (req, res) => {
    /* 「멍게의 바카라」 미니앱 봇(@mungge365_bot) + 실시간 랭킹 API
       vercel.json rewrite: /api/baccarat-webhook → /api/webhook?__baccarat=1
                            /api/baccarat-rank    → /api/webhook?__rank=1
       (Hobby 12개 함수 한도 때문에 새 함수 파일을 만들지 않고 여기서 위임합니다) */
    if (req.query && req.query.__baccarat) return baccarat.webhook(req, res);
    if (req.query && req.query.__rank) return baccarat.rank(req, res);

    /* 구축 대행 랜딩 상담 신청 — vercel.json rewrite: /api/agency-inquiry → /api/webhook?__agency=1
       (rewrite가 query를 못 실어도 본문 모양으로 한 번 더 판별) */
    if (req.query && req.query.__agency) return agencyInquiry(req, res);
    if (req.method === 'POST' && req.body) {
        let b = req.body;
        if (typeof b === 'string') { try { b = JSON.parse(b || '{}'); } catch (e) { b = null; } }
        if (b && typeof b === 'object' && b.contact && b.update_id === undefined) return agencyInquiry(req, res);
    }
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

                    /* 봇 이용 통계 (사장님만 조회) — 오늘/누적 이용자, 최근 이용자 */
                    try {
                        await recordBotUse(kv, msg.from);
                    } catch (e) {}
                }

                if (uid === ADMIN_ID && (txt === '/통계' || txt === '/stats' || txt === '/명단')) {
                    const s = await getStats(kv);
                    const v = s.visitors || {};
                    const b = s.bot || {};
                    const fmt = (list) => (list || []).slice(0, 12)
                        .map((x) => `• ${x.username || '[ID:' + x.id + ']'} (${x.name}) · ${x.at}`)
                        .join('\n');
                    let text = `📊 멍게샵 통계 · ${s.updatedAt || ''} (KST)\n\n`;
                    text += `[미니앱 방문]\n• 오늘 ${v.todayUV || 0}명 / 조회 ${v.todayPV || 0}회\n• 누적 ${v.totalUV || 0}명 / 조회 ${v.totalPV || 0}회\n`;
                    text += `\n[봇 이용 @MUNGGE888_BOT]\n• 오늘 ${b.todayUsers || 0}명\n• 누적 ${b.totalUsers || 0}명`;
                    if (b.totalChats) text += `\n• 봇 대화 대상 전체 ${b.totalChats}명`;
                    if (v.recent && v.recent.length) text += `\n\n[최근 미니앱 방문]\n${fmt(v.recent)}`;
                    if (b.recent && b.recent.length) text += `\n\n[최근 봇 이용]\n${fmt(b.recent)}`;
                    if (!s.db) text += '\n\n⚠️ DB 미연결';
                    await tg('sendMessage', { chat_id: chat.id, text });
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
    } catch (e) {}
    return res.status(200).json({ ok: true });
};
