/* 구축 대행 랜딩(https://mungge-shop.vercel.app/agency/) 상담 신청 알림
 *
 * Vercel Hobby 플랜은 배포당 서버리스 함수 12개까지만 허용해서(이 저장소는 이미 12개)
 * 별도 함수 파일로 두지 못하고, api/webhook.js 가 넘겨받아 실행하는 헬퍼로 둔다.
 *   vercel.json:  /api/agency-inquiry  →  /api/webhook?__agency=1  (rewrite)
 *   webhook.js  :  req.query.__agency 이면 이 모듈을 호출
 *
 * POST /api/agency-inquiry
 *   body: { industry, pkg, interests:[...], contact, message }
 *   → @MUNGGE888_BOT 으로 사장님(ADMIN_ID, 기본 8238353945)에게 알림 전송
 *   → { ok:true }
 *
 * GET  /api/agency-inquiry           → { ok:true, ready:true|false }   (헬스체크)
 * GET  /api/agency-inquiry?probe=1   → 텔레그램 getMe 로 토큰 유효성까지 확인
 *
 * 환경변수는 api/webhook.js 와 동일하게 맞춤:
 *   BOT_TOKEN   — @MUNGGE888_BOT 토큰
 *   ADMIN_ID    — 사장님 텔레그램 ID (없으면 8238353945)
 *   KV_REST_API_URL / KV_REST_API_TOKEN — Upstash Redis (도배 방어용, 없으면 건너뜀)
 */

const BOT_TOKEN = process.env.BOT_TOKEN;
const ADMIN_ID = process.env.ADMIN_ID || '8238353945';
const KV_URL = process.env.KV_REST_API_URL;
const KV_TOKEN = process.env.KV_REST_API_TOKEN;

/* 길이 제한 — 폼에서 넘어오는 값은 전부 잘라서 씀 */
const LIMIT = {
    industry: 60,
    pkg: 20,
    interest: 30,
    interests: 6,
    contact: 120,
    message: 1000,
    total: 3500 // 텔레그램 메시지 한도(4096) 안쪽
};

const PKG_OK = ['기본형', '올인원형', '상담 후 결정'];

async function tg(method, body) {
    const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
    return r.json();
}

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

function clean(v, max) {
    if (typeof v !== 'string') return '';
    // 제어문자 제거 후 길이 제한
    return v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);
}

function esc(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function kstStamp() {
    const d = new Date(Date.now() + 9 * 3600 * 1000);
    return d.toISOString().slice(0, 16).replace('T', ' ');
}

/* 연락처가 텔레그램 아이디(@abc, abc_123)면 답장 버튼을 붙임 */
function tgHandle(contact) {
    const s = String(contact || '').trim().replace(/^https?:\/\/t\.me\//i, '').replace(/^@/, '');
    if (!/^[A-Za-z0-9_]{4,32}$/.test(s)) return '';
    if (!/[A-Za-z]/.test(s)) return '';
    return s;
}

module.exports = async function agencyInquiry(req, res) {
    /* ── 헬스체크 ── */
    if (req.method === 'GET' || req.method === 'HEAD') {
        const out = { ok: true, ready: !!BOT_TOKEN };
        if (req.query && req.query.probe) {
            if (!BOT_TOKEN) {
                out.telegram = { ok: false, error: 'missing_bot_token' };
            } else {
                const me = await tg('getMe', {}).catch(() => null);
                out.telegram = me && me.ok
                    ? { ok: true, bot: me.result.username || '' }
                    : { ok: false, error: (me && me.description) || 'unknown' };
            }
        }
        return res.status(200).json(out);
    }

    if (req.method !== 'POST') {
        res.setHeader('Allow', 'GET, POST');
        return res.status(405).json({ ok: false, error: 'method_not_allowed' });
    }

    try {
        const body = typeof req.body === 'string'
            ? (function () { try { return JSON.parse(req.body || '{}'); } catch (e) { return {}; } })()
            : (req.body || {});

        const industry = clean(body.industry, LIMIT.industry);
        const pkg = PKG_OK.indexOf(clean(body.pkg, LIMIT.pkg)) >= 0 ? clean(body.pkg, LIMIT.pkg) : '';
        const interests = (Array.isArray(body.interests) ? body.interests : [])
            .map((v) => clean(v, LIMIT.interest))
            .filter(Boolean)
            .slice(0, LIMIT.interests);
        const contact = clean(body.contact, LIMIT.contact);
        const message = clean(body.message, LIMIT.message);

        /* 필수값 */
        if (!contact || contact.length < 2) {
            return res.status(400).json({ ok: false, error: 'contact_required' });
        }
        if (!industry) {
            return res.status(400).json({ ok: false, error: 'industry_required' });
        }

        /* 도배 방어 — 같은 IP 60초에 5건까지 */
        const fwd = String(req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || '');
        const ip = fwd.split(',')[0].trim();
        if (ip) {
            const key = 'agency:rl:' + ip;
            const n = await kv(['INCR', key]);
            if (n === 1) await kv(['EXPIRE', key, '60']);
            if (typeof n === 'number' && n > 5) {
                return res.status(429).json({ ok: false, error: 'too_many_requests' });
            }
        }

        if (!BOT_TOKEN) {
            return res.status(500).json({ ok: false, error: 'server_not_configured' });
        }

        /* ── 알림 본문 ── */
        const lines = [];
        lines.push('🛠️ <b>구축 대행 · 새 상담 신청</b>');
        lines.push('');
        lines.push(`▪ <b>업종</b> ${esc(industry)}`);
        if (pkg) lines.push(`▪ <b>패키지</b> ${esc(pkg)}`);
        if (interests.length) lines.push(`▪ <b>관심</b> ${esc(interests.join(', '))}`);
        lines.push(`▪ <b>연락처</b> ${esc(contact)}`);
        if (message) {
            lines.push('');
            lines.push('💬 <b>문의 내용</b>');
            lines.push(esc(message));
        }
        lines.push('');
        lines.push(`🕒 ${kstStamp()} KST`);
        lines.push('🔗 mungge-shop.vercel.app/agency');

        let text = lines.join('\n');
        if (text.length > LIMIT.total) text = text.slice(0, LIMIT.total) + '…';

        const payload = {
            chat_id: ADMIN_ID,
            text,
            parse_mode: 'HTML',
            disable_web_page_preview: true
        };

        const handle = tgHandle(contact);
        if (handle) {
            payload.reply_markup = {
                inline_keyboard: [[{ text: '💬 @' + handle + ' 에게 답장', url: 'https://t.me/' + handle }]]
            };
        }

        const sent = await tg('sendMessage', payload);
        if (!sent || !sent.ok) {
            return res.status(502).json({
                ok: false,
                error: 'telegram_failed',
                detail: (sent && sent.description) || ''
            });
        }

        return res.status(200).json({ ok: true });
    } catch (e) {
        return res.status(500).json({ ok: false, error: 'server_error' });
    }
};
