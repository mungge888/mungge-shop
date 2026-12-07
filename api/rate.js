// USD/KRW 실시간 환율 — Yahoo Finance 1분봉 → 네이버 금융 → open.er-api 순 폴백
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36';

async function fromYahoo() {
    const url = 'https://query1.finance.yahoo.com/v8/finance/chart/KRW=X?interval=1m&range=1d';
    const r = await fetch(url, {
        headers: { 'User-Agent': UA, Accept: 'application/json' },
        cache: 'no-store'
    });
    if (!r.ok) return null;
    const j = await r.json();
    const meta = j && j.chart && j.chart.result && j.chart.result[0] && j.chart.result[0].meta;
    let p = meta && meta.regularMarketPrice;
    if (!p) {
        const q = j.chart.result[0].indicators && j.chart.result[0].indicators.quote;
        const closes = q && q[0] && q[0].close;
        if (Array.isArray(closes)) {
            for (let i = closes.length - 1; i >= 0; i--) {
                if (typeof closes[i] === 'number' && closes[i] > 0) { p = closes[i]; break; }
            }
        }
    }
    return (typeof p === 'number' && p > 500 && p < 3000) ? p : null;
}

async function fromNaver() {
    const url = 'https://m.stock.naver.com/front-api/marketIndex/productDetail?category=exchange&reutersCode=FX_USDKRW';
    const r = await fetch(url, {
        headers: { 'User-Agent': UA, Accept: 'application/json' },
        cache: 'no-store'
    });
    if (!r.ok) return null;
    const j = await r.json();
    const s = j && j.result && j.result.closePrice;
    const p = parseFloat(String(s || '').replace(/,/g, ''));
    return (typeof p === 'number' && p > 500 && p < 3000) ? p : null;
}

async function fromErApi() {
    const r = await fetch('https://open.er-api.com/v6/latest/USD', { cache: 'no-store' });
    if (!r.ok) return null;
    const j = await r.json();
    const p = j && j.rates && j.rates.KRW;
    return (typeof p === 'number' && p > 500 && p < 3000) ? p : null;
}

module.exports = async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=120');
    if (req.method === 'OPTIONS') return res.status(204).end();

    const sources = [['yahoo', fromYahoo], ['naver', fromNaver], ['er-api', fromErApi]];
    for (const [name, fn] of sources) {
        try {
            const price = await fn();
            if (price) {
                return res.status(200).json({
                    ok: true,
                    rate: Math.round(price),
                    raw: price,
                    source: name,
                    ts: new Date().toISOString()
                });
            }
        } catch (e) { /* 다음 소스로 */ }
    }
    return res.status(502).json({ ok: false, rate: null, raw: null, source: 'none' });
};
