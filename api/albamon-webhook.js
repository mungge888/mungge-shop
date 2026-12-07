// @albamon_bot — 24/7 webhook (Vercel /api/albamon-webhook)
//  · 그룹(-1005901324551): 입·퇴장 알림 삭제, @albamon_com 구독 게이트,
//    비관리자 스티커·GIF·전달·링크·금지어 삭제 (사진·영상·일반 텍스트는 허용)
//  · 관리자 답장 명령: /경고(2회 누적 시 자동 차단) · /벤 · /밴
//  · 가입 요청(chat_join_request): 자동 승인 + 미구독자는 제한 + 구독 안내
//  · 1:1: 블랙머니 구인구직 환영 메시지 + 공지채널 / 문의하기 버튼

const BOT_TOKEN = process.env.ALBAMON_BOT_TOKEN;
const WEBHOOK_SECRET = process.env.ALBAMON_WEBHOOK_SECRET || '';
const BOT_ID = (BOT_TOKEN || '').split(':')[0];

const KV_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const KV_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;

const ADMIN_IDS = new Set(['8238353945', '8827889695']);
const CHANNEL = '@albamon_com';                       // -1005875482711
const CHANNEL_URL = 'https://t.me/albamon_com';
const CS_URL = 'https://t.me/albamon_ceo';

const LINK_RE = /(https?:\/\/|www\.|t\.me\/|telegram\.me\/)/i;

const WELCOME_TEXT =
    '👋 <b>[알바몬_블랙머니 | 구인구직]</b> 공식 안내봇입니다!\n\n' +
    '▪️ 마약, 신협, 음란물 관련 게시글 금지\n' +
    '▪️ 구인·구직 외 비제휴 업체 홍보 금지\n' +
    '▪️ 규정 2회 위반시 영구 벤\n' +
    '▪️ 이외 구인·구직은 4줄 한도로 사진, 영상, 링크 제외 편하게 가능합니다.\n\n' +
    '💬 제휴 및 모든 문의 : <a href="https://t.me/albamon_ceo">@albamon_ceo</a>';

const WELCOME_KEYBOARD = {
    inline_keyboard: [
        [{ text: '💬 제휴 문의', url: CS_URL }],
        [{ text: '👥 소통방 입장', url: 'https://t.me/+5VvGR7T8ZrU2OTNl' }],
        [{ text: '📢 공지채널', url: CHANNEL_URL }]
    ]
};

const GATE_TEXT =
    '📢 <b>채팅 전에 공지채널 구독이 필요합니다</b>\n\n' +
    '{mention} 님, 아래 <b>[📢 공지채널 구독하기]</b> 를 눌러 구독한 뒤\n' +
    '<b>[✅ 구독 완료 (채팅 풀기)]</b> 버튼을 눌러 주세요.\n\n' +
    '💬 제휴 및 모든 문의 : <a href="https://t.me/albamon_ceo">@albamon_ceo</a>\n\n' +
    '<i>확인이 끝나면 이 안내는 자동으로 삭제됩니다.</i>';

const WELCOME_GATE_TEXT =
    '👋 {mention}님, <b>[알바몬_블랙머니 | 구인구직]</b> 오신 걸 환영합니다!\n\n' +
    '▪️ 마약, 신협, 음란물 관련 게시글 금지\n' +
    '▪️ 구인·구직 외 비제휴 업체 홍보 금지\n' +
    '▪️ 규정 2회 위반시 영구 벤\n' +
    '▪️ 이외 구인·구직은 4줄 한도로 사진, 영상, 링크 제외 편하게 가능합니다.\n\n' +
    '💬 제휴 및 모든 문의 : <a href="https://t.me/albamon_ceo">@albamon_ceo</a>\n\n' +
    '📢 아래 공지채널(@albamon_com) 구독 후 <b>[구독 완료]</b>를 누르시면 이 안내가 사라지고 채팅이 열립니다!';

function gateKeyboard(userId) {
    return {
        inline_keyboard: [
            [{ text: '📢 공지채널 구독하기', url: CHANNEL_URL }],
            [{ text: '✅ 구독 완료 (채팅 풀기)', callback_data: `albamon_verify:${userId}` }]
        ]
    };
}

function esc(s) {
    return String(s == null ? '' : s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function mention(user) {
    const name = [user.first_name, user.last_name].filter(Boolean).join(' ') || '회원';
    return `<a href="tg://user?id=${user.id}">${esc(name)}</a>`;
}

async function tg(method, body) {
    try {
        const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        });
        const j = await r.json();
        if (j && j.ok === false) {
            const d = String(j.description || '');
            if (!d.includes('message to delete not found') && !d.includes('message is not modified')) {
                console.warn(`[albamon] ${method} failed: ${d}`);
            }
        }
        return j;
    } catch (e) {
        console.warn(`[albamon] ${method} error: ${e}`);
        return { ok: false, description: String(e) };
    }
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

// ── 그룹 관리자 판별 (웜 인스턴스 캐시 10분) ──────────────────────────────
const adminCache = new Map();
const ADMIN_CACHE_MS = 10 * 60 * 1000;

async function isChatAdmin(chatId, userId) {
    const id = String(userId);
    if (ADMIN_IDS.has(id)) return true;
    const key = `${chatId}:${id}`;
    const hit = adminCache.get(key);
    if (hit && Date.now() - hit.at < ADMIN_CACHE_MS) return hit.admin;

    const r = await tg('getChatMember', { chat_id: chatId, user_id: userId });
    let admin = false;
    if (r && r.ok && r.result) {
        admin = r.result.status === 'administrator' || r.result.status === 'creator';
    }
    if (adminCache.size > 500) adminCache.clear();
    adminCache.set(key, { admin, at: Date.now() });
    return admin;
}

// ── @albamon_com 구독 여부 ────────────────────────────────────────────────
// state: 'member' | 'absent' | 'unknown'(확인 불가 → 통과)
const memberCache = new Map();
const MEMBER_CACHE_MS = 5 * 60 * 1000;

async function channelMembership(userId) {
    const key = String(userId);
    const hit = memberCache.get(key);
    if (hit && Date.now() - hit.at < MEMBER_CACHE_MS) return { state: 'member' };

    const r = await tg('getChatMember', { chat_id: CHANNEL, user_id: userId });

    if (!r || !r.ok) {
        const d = String((r && r.description) || '').toLowerCase();
        if (d.includes('user not found') || d.includes('participant_id_invalid')) {
            return { state: 'absent' };            // 채널에 들어온 적 없음 = 미구독
        }
        // 봇이 채널 관리자가 아니면 확인 자체가 불가 → 통과(fail open)
        if (d.includes('member list is inaccessible') ||
            d.includes('not enough rights') ||
            d.includes('chat_admin_required')) {
            return { state: 'unknown', reason: r.description };
        }
        return { state: 'unknown', reason: (r && r.description) || 'unknown error' };
    }

    const res = r.result || {};
    const st = res.status;
    if (st === 'restricted') {
        return res.is_member ? { state: 'member' } : { state: 'absent' };
    }
    if (st === 'member' || st === 'administrator' || st === 'creator') {
        if (memberCache.size > 2000) memberCache.clear();
        memberCache.set(key, { at: Date.now() });
        return { state: 'member' };
    }
    return { state: 'absent' };   // left / kicked
}

// ── 제한 / 해제 ───────────────────────────────────────────────────────────
async function restrictText(chatId, userId) {
    return tg('restrictChatMember', {
        chat_id: chatId,
        user_id: userId,
        permissions: { can_send_messages: false }
    });
}

async function unrestrictMember(chatId, userId) {
    return tg('restrictChatMember', {
        chat_id: chatId,
        user_id: userId,
        permissions: {
            can_send_messages: true,
            can_send_photos: true,
            can_send_videos: true,
            can_send_audios: false,
            can_send_documents: false,
            can_send_video_notes: false,
            can_send_voice_notes: false,
            can_send_polls: false,
            can_send_other_messages: false,
            can_add_web_page_previews: false
        }
    });
}

// ── 구독 안내 (사용자당 하나 유지) ────────────────────────────────────────
// kind: 'gate' = 이미 방에 있는 미구독자가 글을 썼을 때, 'welcome' = 입장 직후
// 손 흔드는 마스코트 영상(@albamon_bot 업로드분) + 규정 안내 캡션
const GATE_VIDEO_FILE_ID = 'BAACAgUAAxkDAAMgaxZ2kl6Z3xNEbe9noKTqa5mHR4IAAlEiAAJxgblUQ2t57eIrcO49BA';

async function sendGate(chatId, user, kind) {
    const key = `albamon_gate:${chatId}:${user.id}`;

    // 이미 안내가 떠 있으면 중복 발송하지 않음
    const existing = await kv(['GET', key]);
    if (existing) return null;

    const template = kind === 'welcome' ? WELCOME_GATE_TEXT : GATE_TEXT;
    const text = template.replace('{mention}', mention(user));
    const keyboard = gateKeyboard(user.id);

    let r = await tg('sendVideo', {
        chat_id: chatId,
        video: GATE_VIDEO_FILE_ID,
        caption: text,
        parse_mode: 'HTML',
        reply_markup: keyboard,
        disable_notification: true
    });

    if (!r || !r.ok) {
        r = await tg('sendMessage', {
            chat_id: chatId,
            text,
            parse_mode: 'HTML',
            link_preview_options: { is_disabled: true },
            reply_markup: keyboard,
            disable_notification: true
        });
    }

    if (r && r.ok && r.result) {
        await kv(['SET', key, r.result.message_id, 'EX', 86400]);
    }
    return r;
}

// ── 미디어·링크·금지어 판정 ───────────────────────────────────────────────
const BANNED_PATTERNS = [
    /야동/, /섹스/, /성매매/, /조건만남/, /조건녀/, /조건남/,
    /출장안마/, /출장마사지/, /출장샵/, /키스방/, /풀싸롱/,
    /오피(?!스)/,            // '오피스'·'오피스텔' 같은 정상 단어 제외
    /음란물/, /포르노/, /19금/, /\bav\b/i,
    /마약/, /필로폰/, /대마초/, /엑스터시/,
    /신변협박/, /살해협박/, /살인협박/
];

function isBannedText(msg) {
    const raw = [msg.text, msg.caption].filter(Boolean).join('\n').toLowerCase();
    if (!raw) return false;
    const tight = raw.replace(/\s+/g, '');
    return BANNED_PATTERNS.some(re => re.test(raw) || re.test(tight));
}

function hasLink(msg) {
    const text = msg.text || msg.caption || '';
    if (LINK_RE.test(text)) return true;
    const ents = [].concat(msg.entities || [], msg.caption_entities || []);
    return ents.some(e => e.type === 'url' || e.type === 'text_link');
}

function isRestrictedContent(msg) {
    if (msg.sticker || msg.animation) return true;
    if (msg.forward_origin || msg.forward_from || msg.forward_from_chat ||
        msg.forward_from_message_id || msg.forward_sender_name || msg.forward_date) return true;
    if (hasLink(msg)) return true;
    return false;
}

// ── 관리자 명령: /경고 · /벤 · /밴 (답장 기반) ─────────────────────────────
async function isModeratorMsg(msg, chat) {
    if (msg.sender_chat) {
        // 익명 관리자(그룹 명의) 또는 관리자 채널 명의
        return msg.sender_chat.id === chat.id || ADMIN_IDS.has(String(msg.sender_chat.id));
    }
    if (!msg.from) return false;
    return isChatAdmin(chat.id, msg.from.id);
}

async function handleModeration(msg, kind) {
    const chat = msg.chat;
    const replied = msg.reply_to_message;

    // 관리자가 친 명령 메시지는 흔적 없이 삭제
    await tg('deleteMessage', { chat_id: chat.id, message_id: msg.message_id });
    if (!replied) return;

    const target = replied.from;
    if (!target || target.is_bot || String(target.id) === BOT_ID) return;
    if (ADMIN_IDS.has(String(target.id))) return;
    if (await isChatAdmin(chat.id, target.id)) return;

    // 신고된 글 삭제
    await tg('deleteMessage', { chat_id: chat.id, message_id: replied.message_id });

    if (kind === 'ban') {
        await tg('banChatMember', { chat_id: chat.id, user_id: target.id });
        await tg('sendMessage', {
            chat_id: chat.id,
            text: `🚫 ${mention(target)}님 규정 위반으로 영구 차단되었습니다.`,
            parse_mode: 'HTML'
        });
        return;
    }

    // 경고 누적 (Upstash Redis)
    const key = `albamon_warn:${chat.id}:${target.id}`;
    const raw = await kv(['INCR', key]);
    const count = raw === null ? 1 : Number(raw);

    if (count >= 2) {
        await tg('banChatMember', { chat_id: chat.id, user_id: target.id });
        await tg('sendMessage', {
            chat_id: chat.id,
            text: `🚫 ${mention(target)}님 경고 2회 누적으로 영구 차단되었습니다.`,
            parse_mode: 'HTML'
        });
    } else {
        await tg('sendMessage', {
            chat_id: chat.id,
            text: `⚠️ ${mention(target)}님 규정 위반 경고 1회입니다. (2회 누적 시 영구 차단)`,
            parse_mode: 'HTML'
        });
    }
}

// ── 그룹 메시지 처리 ──────────────────────────────────────────────────────
async function handleGroupMessage(msg) {
    const chat = msg.chat;

    // 입·퇴장 알림 자동 삭제 + 새로 들어온 미구독자 게이트
    if (msg.new_chat_members || msg.left_chat_member) {
        await tg('deleteMessage', { chat_id: chat.id, message_id: msg.message_id });
        if (Array.isArray(msg.new_chat_members)) {
            for (const u of msg.new_chat_members) {
                if (!u || u.is_bot || String(u.id) === BOT_ID) continue;
                if (ADMIN_IDS.has(String(u.id))) continue;
                const sub = await channelMembership(u.id);
                if (sub.state === 'absent') {
                    await restrictText(chat.id, u.id);
                    await sendGate(chat.id, u, 'welcome');
                }
            }
        }
        return;
    }

    const from = msg.from;
    if (from && String(from.id) === BOT_ID) return;

    // 관리자 답장 명령: /경고 · /벤 · /밴
    const cmd = (msg.text || '').trim().match(/^\/(경고|벤|밴)(?:@[A-Za-z0-9_]+)?(?:\s|$)/);
    if (cmd && await isModeratorMsg(msg, chat)) {
        await handleModeration(msg, cmd[1] === '경고' ? 'warn' : 'ban');
        return;
    }

    // 채널/익명 관리자 명의 게시물은 관리자 글
    if (msg.sender_chat) return;
    if (!from) return;

    const admin = await isChatAdmin(chat.id, from.id);
    if (admin) return;

    // 봇은 채널 구독 대상이 아니므로 게이트 제외 (미디어 정리만)
    if (!from.is_bot) {
        const sub = await channelMembership(from.id);
        if (sub.state === 'absent') {
            await tg('deleteMessage', { chat_id: chat.id, message_id: msg.message_id });
            await restrictText(chat.id, from.id);
            await sendGate(chat.id, from);
            return;
        }
        // 'unknown' = 채널 관리자 권한 없음 → 확인 불가, 통과
    }

    if (!isRestrictedContent(msg) && !isBannedText(msg)) return;
    await tg('deleteMessage', { chat_id: chat.id, message_id: msg.message_id });
}

// ── 가입 요청: 자동 승인 + 미구독자 게이트 ────────────────────────────────
async function handleJoinRequest(req) {
    const chat = req.chat;
    const user = req.from || req.user;
    if (!chat || !user || String(user.id) === BOT_ID) return;

    await tg('approveChatJoinRequest', { chat_id: chat.id, user_id: user.id });

    const sub = await channelMembership(user.id);
    if (sub.state === 'absent') {
        await restrictText(chat.id, user.id);
        await sendGate(chat.id, user, 'welcome');
    }
}

// ── [✅ 구독 완료] 버튼 ───────────────────────────────────────────────────
async function handleCallback(cq) {
    const data = cq.data || '';
    const m = data.match(/^albamon_verify:(\d+)$/);
    const msg = cq.message;
    const chatId = msg && msg.chat ? msg.chat.id : null;

    if (!m || !chatId || !cq.from) {
        return tg('answerCallbackQuery', { callback_query_id: cq.id, text: '알 수 없는 요청입니다.' });
    }

    const targetId = m[1];
    const clickerId = String(cq.from.id);
    const adminClicker = ADMIN_IDS.has(clickerId) || await isChatAdmin(chatId, clickerId);

    if (clickerId !== targetId && !adminClicker) {
        return tg('answerCallbackQuery', {
            callback_query_id: cq.id,
            text: '본인 확인 버튼만 누를 수 있습니다.',
            show_alert: true
        });
    }

    const sub = await channelMembership(targetId);

    if (sub.state === 'member') {
        await unrestrictMember(chatId, Number(targetId));
        await tg('deleteMessage', { chat_id: chatId, message_id: msg.message_id });
        await kv(['DEL', `albamon_gate:${chatId}:${targetId}`]);
        return tg('answerCallbackQuery', {
            callback_query_id: cq.id,
            text: '✅ 구독 확인 완료! 이제 채팅하실 수 있습니다.'
        });
    }

    if (sub.state === 'unknown') {
        return tg('answerCallbackQuery', {
            callback_query_id: cq.id,
            text: '채널 구독 확인이 지금 불가능합니다. 잠시 후 다시 눌러 주세요.',
            show_alert: true
        });
    }

    return tg('answerCallbackQuery', {
        callback_query_id: cq.id,
        text: '아직 @albamon_com 채널을 구독하지 않으셨습니다. 먼저 구독 후 다시 눌러주세요!',
        show_alert: true
    });
}

// ── 1:1 환영 ─────────────────────────────────────────────────────────────
async function handlePrivate(msg) {
    if (!msg.from || msg.from.is_bot) return;

    let r = await tg('sendVideo', {
        chat_id: msg.chat.id,
        video: GATE_VIDEO_FILE_ID,
        caption: WELCOME_TEXT,
        parse_mode: 'HTML',
        reply_markup: WELCOME_KEYBOARD
    });

    if (!r || !r.ok) {
        await tg('sendMessage', {
            chat_id: msg.chat.id,
            text: WELCOME_TEXT,
            parse_mode: 'HTML',
            link_preview_options: { is_disabled: true },
            reply_markup: WELCOME_KEYBOARD
        });
    }
}

module.exports = async (req, res) => {
    if (req.method !== 'POST') {
        return res.status(200).json({ ok: true, bot: '@albamon_bot', webhook: true });
    }
    if (!BOT_TOKEN) {
        return res.status(500).json({ ok: false, error: 'ALBAMON_BOT_TOKEN is not set' });
    }
    if (WEBHOOK_SECRET) {
        const got = req.headers['x-telegram-bot-api-secret-token'];
        if (got !== WEBHOOK_SECRET) return res.status(401).json({ ok: false });
    }

    let update = {};
    try {
        update = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    } catch (e) {
        return res.status(200).json({ ok: true });
    }

    try {
        if (update.callback_query) {
            await handleCallback(update.callback_query);
        } else if (update.chat_join_request) {
            await handleJoinRequest(update.chat_join_request);
        } else if (update.message && update.message.chat) {
            const type = update.message.chat.type;
            if (type === 'group' || type === 'supergroup') {
                await handleGroupMessage(update.message);
            } else if (type === 'private') {
                await handlePrivate(update.message);
            }
        }
    } catch (e) {
        // 텔레그램 재전송을 막기 위해 항상 200
    }
    return res.status(200).json({ ok: true });
};
