/* 사장님 전용 — 방문자·봇 이용 통계 조회
 * POST /api/admin-stats  { initData }
 *   → initData 서명 + 관리자 ID(8238353945) 검증 후에만 통계를 돌려줍니다.
 *   → 서명이 없거나 틀리거나 관리자가 아니면 403 Forbidden
 */
const { requireAdmin, kv } = require('./_admin');
const { getStats } = require('./_stats');

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'method_not_allowed' });

  const BOT_TOKEN = process.env.BOT_TOKEN;
  if (!BOT_TOKEN) return res.status(500).json({ ok: false, error: 'missing_bot_token' });

  const admin = requireAdmin(req, res, BOT_TOKEN);
  if (!admin) return; // requireAdmin이 이미 403을 보냈습니다.

  try {
    const stats = await getStats(kv);
    return res.status(200).json(stats);
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'server_error' });
  }
};
