/* 멀티 라우터 — Hobby 12개 함수 한도 때문에 새 함수 파일을 만들지 않고 여기서 위임합니다.
   vercel.json rewrites:
     /api/baccarat-webhook → /api/webhook?__baccarat=1   「멍게의 바카라」 봇(@mungge365_bot)
     /api/baccarat-rank    → /api/webhook?__rank=1       바카라 실시간 랭킹/테이블 API
     /api/agency-inquiry   → /api/webhook?__agency=1     구축 대행 랜딩 상담 신청

   멍게샵 미니앱·쇼핑몰 봇 웹훅은 2027-01-01 종료 — 직행 요청은 410 Gone. */
const agencyInquiry = require('./_agency');
const baccarat = require('./_baccarat_bot');

module.exports = async (req, res) => {
    if (req.query && req.query.__baccarat) return baccarat.webhook(req, res);
    if (req.query && req.query.__rank) return baccarat.rank(req, res);

    if (req.query && req.query.__agency) return agencyInquiry(req, res);
    if (req.method === 'POST' && req.body) {
        let b = req.body;
        if (typeof b === 'string') { try { b = JSON.parse(b || '{}'); } catch (e) { b = null; } }
        if (b && typeof b === 'object' && b.contact && b.update_id === undefined) return agencyInquiry(req, res);
    }

    res.setHeader('Cache-Control', 'no-store');
    return res.status(410).json({ ok: false, error: 'gone' });
};
