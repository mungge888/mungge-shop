/* 사장님 전용 — 상품 삭제
 * POST /api/admin-delete  { initData, id }
 *   → initData 서명 + 관리자 ID(8238353945) 검증 후에만 삭제합니다.
 *   → 서명이 없거나 틀리거나 관리자가 아니면 403 Forbidden
 *
 * 삭제 방식
 *   · 봇·사장님이 등록한 상품(Redis shop_products)  : 해시에서 바로 지웁니다.
 *   · 정적 카탈로그 상품(data/products_bulk.json)   : Redis `deleted_ids` 집합에 넣어 숨깁니다.
 *   → 어느 쪽이든 미니앱은 /api/products 가 내려주는 deleted_ids 를 빼고 그리므로 즉시 사라집니다.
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
    const isBulk = /^b\d{3,}$/.test(id);
    if (!raw && !isBulk) return res.status(404).json({ ok: false, error: 'not_found' });

    let product = {};
    if (raw) {
      try {
        product = JSON.parse(raw);
      } catch (e) {}
      const removed = await kv(['HDEL', 'shop_products', id]);
      if (Number(removed) < 1) return res.status(404).json({ ok: false, error: 'not_found' });
    }

    /* 정적 카탈로그 상품 숨김 — Redis 상품이어도 남겨 두면 재등록 시 같은 id가 다시 숨는 일이 없도록
       이미 지운 흔적은 id 기준으로 한 곳(deleted_ids)에만 모읍니다. */
    await kv(['SADD', 'deleted_ids', id]);

    const { stamp } = kstNow();
    await kv([
      'LPUSH',
      'admin_audit',
      JSON.stringify({
        action: 'delete',
        id,
        seq: product.seq || Number(body.seq) || null,
        title: product.title || String(body.title || '').slice(0, 80),
        source: raw ? 'redis' : 'bulk',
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
