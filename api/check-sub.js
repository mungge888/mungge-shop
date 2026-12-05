const crypto = require('crypto');

module.exports = async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') return res.status(204).end();
    if (req.method !== 'POST') return res.status(405).json({ ok: false });

    const BOT_TOKEN = process.env.BOT_TOKEN;
    const CHANNEL_ID = process.env.CHANNEL_ID || '-1005950185159';
    if (!BOT_TOKEN) return res.status(500).json({ ok: false });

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

      const tgRes = await fetch(
              `https://api.telegram.org/bot${BOT_TOKEN}/getChatMember?chat_id=${encodeURIComponent(CHANNEL_ID)}&user_id=${encodeURIComponent(user.id)}`
            );
          const tgJson = await tgRes.json();
          if (!tgJson.ok) return res.status(200).json({ ok: true, subscribed: false, status: 'not_found' });

      const st = tgJson.result && tgJson.result.status;
          const isMember = st === 'creator' || st === 'administrator' || st === 'member' || (st === 'restricted' && tgJson.result.is_member === true);
          return res.status(200).json({ ok: true, subscribed: isMember, status: st });
    } catch (err) {
          return res.status(500).json({ ok: false, subscribed: false, error: 'server_error' });
    }
};
