const crypto = require('crypto');
const { recordVisit } = require('./_stats');

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'method_not_allowed' });

  const BOT_TOKEN = process.env.BOT_TOKEN;
  const CHANNEL_ID = process.env.CHANNEL_ID || '-1005950185159';
  const KV_URL = process.env.KV_REST_API_URL;
  const KV_TOKEN = process.env.KV_REST_API_TOKEN;
  if (!BOT_TOKEN) return res.status(500).json({ ok: false, error: 'missing_bot_token' });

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

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const initData = body.initData || '';
    if (!initData) return res.status(400).json({ ok: false, subscribed: false, reason: 'missing_init_data' });

    const params = new URLSearchParams(initData);
    const hash = params.get('hash');
    if (!hash) return res.status(400).json({ ok: false, subscribed: false, reason: 'missing_hash' });

    params.delete('hash');
    const dataCheckString = Array.from(params.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join('\n');

    const secretKey = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
    const computed = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
    if (computed !== hash) {
      return res.status(401).json({ ok: false, subscribed: false, reason: 'invalid_init_data' });
    }

    const userRaw = params.get('user');
    if (!userRaw) return res.status(400).json({ ok: false, subscribed: false, reason: 'missing_user' });
    const user = JSON.parse(userRaw);
    const userId = user.id;

    if (userId && !user.is_bot) {
      const uid = String(userId);
      const kst = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
      const fullName = [user.first_name, user.last_name].filter(Boolean).join(' ') || '이름없음';
      const info = JSON.stringify({
        id: uid,
        username: user.username ? '@' + user.username : '',
        name: fullName,
        at: kst
      });
      await kv(['SADD', 'bot_users', uid]);
      await kv(['HSET', 'bot_user_info', uid, info]);

      /* 미니앱 방문 통계 (사장님만 조회) — 오늘/누적 UV·PV, 최근 방문자 */
      try {
        await recordVisit(kv, user);
      } catch (e) {}
    }

    const tgRes = await fetch(
      `https://api.telegram.org/bot${BOT_TOKEN}/getChatMember?chat_id=${encodeURIComponent(CHANNEL_ID)}&user_id=${encodeURIComponent(userId)}`
    );
    const tgJson = await tgRes.json();
    if (!tgJson.ok) {
      return res.status(200).json({ ok: true, subscribed: false, status: 'not_found' });
    }

    const st = tgJson.result && tgJson.result.status;
    const isMember =
      st === 'creator' ||
      st === 'administrator' ||
      st === 'member' ||
      (st === 'restricted' && tgJson.result.is_member === true);

    return res.status(200).json({ ok: true, subscribed: isMember, status: st });
  } catch (err) {
    return res.status(500).json({ ok: false, subscribed: false, error: 'server_error' });
  }
};
