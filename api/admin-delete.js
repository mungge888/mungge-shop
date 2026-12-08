/* 사장님 전용 — 상품 삭제
 * POST /api/admin-delete  { initData, id }
 *   → initData 서명 + 관리자 ID(8238353945) 검증 후에만 삭제합니다.
 *   → 서명이 없거나 틀리거나 관리자가 아니면 403 Forbidden
 */
const { requireAdmin, kv, kstNow } = require('./_admin');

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

  const body = typeof req.body === 'string' ? safeJson(req.body) : req.body || {};
  const id = String((body && body.id) || '').trim();
  if (!id) return res.status(400).json({ ok: false, error: 'missing_id' });

  if (!process.env.KV_REST_API_URL || !process.env.KV_REST_API_TOKEN) {
    return res.status(500).json({ ok: false, error: 'db_not_connected' });
  }

  try {
    const raw = await kv(['HGET', 'shop_products', id]);
    if (!raw) return res.status(404).json({ ok: false, error: 'not_found' });

    let product = {};
    try {
      product = JSON.parse(raw);
    } catch (e) {}

    const removed = await kv(['HDEL', 'shop_products', id]);
    if (Number(removed) < 1) return res.status(404).json({ ok: false, error: 'not_found' });

    const { stamp } = kstNow();
    await kv([
      'LPUSH',
      'admin_audit',
      JSON.stringify({
        action: 'delete',
        id,
        seq: product.seq || null,
        title: product.title || '',
        by: String(admin.id),
        at: stamp
      })
    ]);
    await kv(['LTRIM', 'admin_audit', '0', '99']);

    return res.status(200).json({
      ok: true,
      deleted: { id, seq: product.seq || null, title: product.title || '' }
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'server_error' });
  }
};

function safeJson(s) {
  try {
    return JSON.parse(s || '{}');
  } catch (e) {
    return {};
  }
}
