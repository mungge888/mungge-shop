/* 미니앱 상품 목록
 * GET /api/products
 *   → { ok, products:[...], deleted:[id...], overrides:{id:price}, count, v }
 *
 * 구조 (2026-12-08 — 14,000건 대응)
 *   · 해외상품 13,655건은 정적 파일(/data/products_bulk.json)로 내려가고, 이 함수는 그 위에 덮는
 *     "관리자 손질분"만 가볍게 돌려줍니다.
 *       - deleted   : 사장님이 지운 상품 id (정적 상품 포함)
 *       - overrides : 사장님이 금액을 고친 상품 id → 새 가격
 *       - products  : 봇·사장님이 새로 등록한 상품(Redis shop_products)
 *   · 상품 14,000건을 이 함수 응답에 담으면 Vercel 서버리스 응답 한도(4.5MB)를 넘길 수 있어,
 *     무거운 목록은 정적 JSON(GitHub Pages·Vercel CDN, 함수 응답 한도 없음)이 맡습니다.
 */
const KV_URL = process.env.KV_REST_API_URL;
const KV_TOKEN = process.env.KV_REST_API_TOKEN;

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

function overridesFrom(raw) {
    const out = {};
    if (Array.isArray(raw)) {
        for (let i = 0; i + 1 < raw.length; i += 2) {
            const n = Number(raw[i + 1]);
            if (Number.isFinite(n)) out[String(raw[i])] = n;
        }
    }
    return out;
}

module.exports = async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'OPTIONS') return res.status(204).end();

    const [raw, deletedRaw, overrideRaw] = await Promise.all([
        kv(['HGETALL', 'shop_products']),
        kv(['SMEMBERS', 'deleted_ids']),
        kv(['HGETALL', 'price_overrides'])
    ]);

    const deleted = Array.isArray(deletedRaw) ? deletedRaw.map(String) : [];
    const deletedSet = {};
    deleted.forEach((id) => { deletedSet[id] = 1; });
    const overrides = overridesFrom(overrideRaw);

    const products = [];
    if (Array.isArray(raw)) {
        const toUrl = (v) => (typeof v === 'string' && v.startsWith('http')) ? v : `https://mungge-shop.vercel.app/api/img?id=${encodeURIComponent(v)}`;
        for (let i = 0; i < raw.length; i += 2) {
            const id = String(raw[i]);
            if (deletedSet[id]) continue;
            try {
                const p = JSON.parse(raw[i + 1]);
                if (Array.isArray(p.images)) p.images = p.images.map(toUrl);
                if (p.imgUrl) p.imgUrl = toUrl(p.imgUrl);
                if (overrides[id] !== undefined) p.price = overrides[id];
                products.push(p);
            } catch (e) {}
        }
    }
    products.sort((a, b) => (b.seq || 0) - (a.seq || 0));
    return res.status(200).json({
        ok: true,
        products,
        deleted,
        overrides,
        count: products.length
    });
};
