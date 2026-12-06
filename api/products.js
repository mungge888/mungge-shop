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

module.exports = async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'OPTIONS') return res.status(204).end();

    const raw = await kv(['HGETALL', 'shop_products']);
    const products = [];
    if (Array.isArray(raw)) {
        const toUrl = (v) => (typeof v === 'string' && v.startsWith('http')) ? v : `https://mungge-shop.vercel.app/api/img?id=${encodeURIComponent(v)}`;
        for (let i = 0; i < raw.length; i += 2) {
            try {
                const p = JSON.parse(raw[i + 1]);
                if (Array.isArray(p.images)) p.images = p.images.map(toUrl);
                if (p.imgUrl) p.imgUrl = toUrl(p.imgUrl);
                products.push(p);
            } catch (e) {}
        }
    }
    products.sort((a, b) => (b.seq || 0) - (a.seq || 0));
    return res.status(200).json({ ok: true, products });
};
