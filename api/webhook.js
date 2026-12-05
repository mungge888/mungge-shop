const BOT_TOKEN = process.env.BOT_TOKEN;
const CHANNEL_ID = process.env.CHANNEL_ID || '-1005950185159';
const SHOP_URL = 'https://mungge888.github.io/mungge-shop/?v=11';

async function tg(method, body) {
    const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
    });
    return r.json();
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
                  if ((chat.type === 'group' || chat.type === 'supergroup') && (msg.new_chat_members || msg.left_chat_member)) {
                            await tg('deleteMessage', { chat_id: chat.id, message_id: msg.message_id });
                  } else if (chat.type === 'private' && (msg.text || '').trim().startsWith('/start')) {
                            await tg('sendMessage', {
                                        chat_id: chat.id,
                                        text: '안녕하세요, +888 멍게샵입니다!\n\n아래 버튼을 눌러 쇼핑몰에 바로 입장해 주세요.\n(채널 @mungge_888 구독 후 이용 가능합니다)',
                                        reply_markup: {
                                                      inline_keyboard: [
                                                                      [{ text: '멍게샵 쇼핑몰 바로가기', web_app: { url: SHOP_URL }, icon_custom_emoji_id: '6098396777663178526', style: 'primary' }],
                                                                      [{ text: '📢 공지 채널', url: 'https://t.me/mungge_888' }, { text: '💬 1:1 문의', url: 'https://t.me/mungge888' }]
                                                                    ]
                                        }
                            });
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
