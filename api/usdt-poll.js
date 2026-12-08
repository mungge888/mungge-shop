/* @Mungge_bot 입출금 감시 — 1분마다 호출되는 주소
 *   https://mungge-shop.vercel.app/api/usdt-poll?secret=...
 *   (헤더 x-poll-secret 으로 보내도 됩니다)
 *
 * 등록된 모든 회원 지갑을 TronGrid(TronScan 보조)로 조회해
 * 새 USDT 입출금이 있으면 그 지갑을 등록한 chat_id 에게만 알림을 보냅니다.
 * Vercel Hobby 는 1분 cron 이 안 되므로, 밖에서(스케줄) 이 주소를 불러 주세요.
 */
const { pollOnce, secretOk, POLL_SECRET, kvReady } = require('./_usdt');

module.exports = async (req, res) => {
  const provided =
    (req.query && (req.query.secret || req.query.s)) ||
    (req.headers && (req.headers['x-poll-secret'] || req.headers['x-secret'])) ||
    (req.body && req.body.secret) ||
    '';

  if (!secretOk(provided, POLL_SECRET)) {
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  }
  if (!kvReady()) {
    return res.status(500).json({ ok: false, error: 'db_not_connected' });
  }

  try {
    const summary = await pollOnce({ budgetMs: 45000 });
    return res.status(200).json({ ok: true, at: new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' '), ...summary });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String((e && e.message) || e).slice(0, 200) });
  }
};
