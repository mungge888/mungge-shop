/* 임시 등록 관리자 — 작업 후 삭제합니다.
   POST /api/seed
   headers: x-seed-token: <BOT_TOKEN>
   body: { action: 'ship' | 'add' | 'delete' | 'stats', products?: [], seqs?: [] }
*/
const KV_URL = process.env.KV_REST_API_URL;
const KV_TOKEN = process.env.KV_REST_API_TOKEN;
const SEED_TOKEN = process.env.BOT_TOKEN;

async function kv(args) {
    const r = await fetch(KV_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${KV_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(args)
    });
    const j = await r.json();
    return j && j.result !== undefined ? j.result : null;
}

async function allProducts() {
    const raw = await kv(['HGETALL', 'shop_products']);
    const out = [];
    if (Array.isArray(raw)) {
        for (let i = 0; i < raw.length; i += 2) {
            try { out.push([raw[i], JSON.parse(raw[i + 1])]); } catch (e) {}
        }
    }
    return out;
}

module.exports = async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'post_only' });
    if (!SEED_TOKEN || req.headers['x-seed-token'] !== SEED_TOKEN) return res.status(401).json({ ok: false, error: 'unauthorized' });
    if (!KV_URL || !KV_TOKEN) return res.status(500).json({ ok: false, error: 'no_kv' });

    let body;
    try { body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {}); }
    catch (e) { return res.status(400).json({ ok: false, error: 'bad_json' }); }

    const action = body.action;
    try {
        if (action === 'stats') {
            const items = await allProducts();
            const byShip = {};
            const byCat = {};
            for (const [, p] of items) {
                const s = p.ship === 'kr' ? 'kr' : 'overseas';
                byShip[s] = (byShip[s] || 0) + 1;
                byCat[p.cat] = (byCat[p.cat] || 0) + 1;
            }
            return res.status(200).json({ ok: true, total: items.length, byShip, byCat, seqMax: Math.max(0, ...items.map(([, p]) => p.seq || 0)) });
        }

        if (action === 'ship') {
            const items = await allProducts();
            const pairs = [];
            let changed = 0;
            for (const [field, p] of items) {
                if (!p.ship) { p.ship = body.ship || 'overseas'; changed++; }
                pairs.push(field, JSON.stringify(p));
            }
            for (let i = 0; i < pairs.length; i += 40) {
                await kv(['HSET', 'shop_products', ...pairs.slice(i, i + 40)]);
            }
            return res.status(200).json({ ok: true, total: items.length, changed });
        }

        if (action === 'add') {
            const list = Array.isArray(body.products) ? body.products : [];
            const pairs = [];
            for (const p of list) {
                if (!p || !p.id) continue;
                const field = String(p.seq || p.id).replace(/^p_/, '');
                pairs.push(field, JSON.stringify(p));
            }
            for (let i = 0; i < pairs.length; i += 40) {
                await kv(['HSET', 'shop_products', ...pairs.slice(i, i + 40)]);
            }
            const seqs = list.map(p => Number(String(p.seq || p.id).replace(/^p_/, ''))).filter(Boolean);
            if (seqs.length) await kv(['SET', 'shop_seq', Math.max(...seqs)]);
            return res.status(200).json({ ok: true, added: pairs.length / 2, seqMax: seqs.length ? Math.max(...seqs) : 0 });
        }

        if (action === 'delete') {
            const seqs = (Array.isArray(body.seqs) ? body.seqs : []).map(String);
            const fields = [];
            if (seqs.length) {
                const items = await allProducts();
                for (const [field, p] of items) {
                    if (seqs.includes(String(p.seq)) || seqs.includes(field)) fields.push(field);
                }
            }
            if (fields.length) await kv(['HDEL', 'shop_products', ...fields]);
            return res.status(200).json({ ok: true, deleted: fields });
        }

        return res.status(400).json({ ok: false, error: 'unknown_action' });
    } catch (e) {
        return res.status(500).json({ ok: false, error: String(e && e.message || e) });
    }
};
