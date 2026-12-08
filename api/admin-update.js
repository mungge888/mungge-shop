/* 사장님 전용 — 상품 금액(가격) 수정
 * POST /api/admin-update  { initData, id, price, title?, seq? }
 *   → initData 서명 + 관리자 ID(8238353945) 검증 후에만 가격을 바꿉니다.
 *   → 서명이 없거나 틀리거나 관리자가 아니면 403 Forbidden
 *
 * 저장 위치
 *   · 봇·사장님이 등록한 상품(Redis shop_products 해시)  → 상품 JSON의 price 를 직접 고치고
 *   · 정적 카탈로그 상품(data/products_bulk.json, id = b<상품번호>) → Redis `price_overrides` 해시에 덮어쓰기 값을 남깁니다.
 *   → 미니앱은 /api/products 가 내려주는 price_overrides 를 항상 마지막에 적용하므로
 *     정적 상품이든 Redis 상품이든 화면 가격이 즉시 바뀝니다.
 */
const { requireAdmin, kv, kstNow } = require('./_admin');

const MAX_PRICE = 100000000; // 1억 원 — 그 위는 오타로 봅니다.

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

  const rawPrice = body && body.price;
  let price;
  if (typeof rawPrice === 'number') {
    price = rawPrice;
  } else if (typeof rawPrice === 'string') {
    const digits = rawPrice.trim();
    if (!/^\d{1,9}$/.test(digits)) return res.status(400).json({ ok: false, error: 'invalid_price' });
    price = Number(digits);
  } else {
    return res.status(400).json({ ok: false, error: 'invalid_price' });
  }
  if (!Number.isFinite(price) || price < 0 || price > MAX_PRICE) {
    return res.status(400).json({ ok: false, error: 'invalid_price' });
  }
  const next = Math.round(price);

  if (!process.env.KV_REST_API_URL || !process.env.KV_REST_API_TOKEN) {
    return res.status(500).json({ ok: false, error: 'db_not_connected' });
  }

  try {
    const raw = await kv(['HGET', 'shop_products', id]);
    const isBulk = /^b\d{3,}$/.test(id);
    if (!raw && !isBulk) return res.status(404).json({ ok: false, error: 'not_found' });

    let product = null;
    let prev = null;
    if (raw) {
      try {
        product = JSON.parse(raw);
      } catch (e) {
        product = null;
      }
      if (!product) return res.status(500).json({ ok: false, error: 'broken_product' });
      prev = Number(product.price || 0);
      product.price = next;
      product.updatedAt = kstNow().stamp;
      await kv(['HSET', 'shop_products', id, JSON.stringify(product)]);
    }

    /* 정적 카탈로그 상품은 원본 JSON을 건드릴 수 없으므로 덮어쓰기 값을 남깁니다. */
    await kv(['HSET', 'price_overrides', id, String(next)]);

    const { stamp } = kstNow();
    const audit = {
      action: 'price',
      id,
      seq: (product && product.seq) || Number(body.seq) || null,
      title: (product && product.title) || String(body.title || '').slice(0, 80),
      from: prev,
      to: next,
      source: product ? 'redis' : 'bulk',
      by: String(admin.id),
      at: stamp
    };
    await kv(['LPUSH', 'admin_audit', JSON.stringify(audit)]);
    await kv(['LTRIM', 'admin_audit', '0', '99']);

    return res.status(200).json({
      ok: true,
      id,
      price: next,
      prev,
      source: audit.source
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
