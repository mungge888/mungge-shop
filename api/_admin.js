/* 사장님(관리자) 전용 API 공통 모듈
 * - 텔레그램 WebApp initData 서명 검증 (BOT_TOKEN, HMAC-SHA256)
 * - 관리자 ID 확인
 * - Upstash Redis REST 래퍼
 *
 * 파일 이름이 `_`로 시작하므로 Vercel이 API 함수로 배포하지 않습니다.
 */
const crypto = require('crypto');

const KV_URL = process.env.KV_REST_API_URL;
const KV_TOKEN = process.env.KV_REST_API_TOKEN;

/* 관리자 ID — 기본값은 사장님 계정. 필요하면 ADMIN_IDS=1,2 형태로 늘릴 수 있습니다. */
const ADMIN_IDS = (process.env.ADMIN_IDS || process.env.ADMIN_ID || '8238353945')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

/* initData 발급 후 이 시간(초)이 지나면 거부합니다. 텔레그램 권장값 24시간. */
const MAX_AUTH_AGE = 24 * 60 * 60;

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

/* 여러 명령을 한 번에 보냅니다 (Upstash pipeline). 결과는 명령 순서대로. */
async function kvPipe(cmds) {
  if (!KV_URL || !KV_TOKEN || !Array.isArray(cmds) || !cmds.length) return null;
  try {
    const r = await fetch(KV_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${KV_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(cmds)
    });
    const j = await r.json();
    if (Array.isArray(j)) return j.map((x) => (x && x.result !== undefined ? x.result : null));
    if (j && Array.isArray(j.result)) return j.result;
    return null;
  } catch (e) {
    return null;
  }
}

/* initData → { ok, user } / { ok:false, reason } */
function parseInitData(initData, botToken) {
  if (!botToken) return { ok: false, reason: 'missing_bot_token' };
  if (!initData || typeof initData !== 'string') return { ok: false, reason: 'missing_init_data' };

  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return { ok: false, reason: 'missing_hash' };

  params.delete('hash');
  const dataCheckString = Array.from(params.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');

  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const computed = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  if (computed !== hash) return { ok: false, reason: 'invalid_hash' };

  const authDate = Number(params.get('auth_date') || 0);
  if (authDate && Date.now() / 1000 - authDate > MAX_AUTH_AGE) {
    return { ok: false, reason: 'expired' };
  }

  const userRaw = params.get('user');
  if (!userRaw) return { ok: false, reason: 'missing_user' };
  let user;
  try {
    user = JSON.parse(userRaw);
  } catch (e) {
    return { ok: false, reason: 'invalid_user' };
  }
  if (!user || !user.id) return { ok: false, reason: 'invalid_user' };

  return { ok: true, user };
}

/* 요청을 검증하고 관리자면 user를 돌려줍니다.
 * 실패하면 여기서 403 응답을 끝내고 null을 돌려줍니다. */
function requireAdmin(req, res, botToken) {
  const body = typeof req.body === 'string' ? safeJson(req.body) : req.body || {};
  const initData =
    (body && body.initData) ||
    (req.headers && (req.headers['x-init-data'] || req.headers['x-telegram-init-data'])) ||
    '';

  const parsed = parseInitData(initData, botToken);
  if (!parsed.ok) {
    res.status(403).json({ ok: false, error: 'forbidden' });
    return null;
  }
  if (!ADMIN_IDS.includes(String(parsed.user.id))) {
    res.status(403).json({ ok: false, error: 'forbidden' });
    return null;
  }
  return parsed.user;
}

function safeJson(s) {
  try {
    return JSON.parse(s || '{}');
  } catch (e) {
    return {};
  }
}

/* 한국 시간 기준 날짜/시각 */
function kstNow(offsetDays) {
  const d = new Date(Date.now() + 9 * 3600 * 1000 + (offsetDays || 0) * 86400 * 1000);
  const iso = d.toISOString();
  return {
    date: iso.slice(0, 10),
    stamp: iso.slice(0, 16).replace('T', ' ')
  };
}

function displayName(from) {
  const full = [from && from.first_name, from && from.last_name].filter(Boolean).join(' ');
  return full || '이름없음';
}

function userTag(info) {
  if (!info) return '';
  if (info.username) return info.username;
  return `[ID:${info.id}]`;
}

module.exports = {
  ADMIN_IDS,
  kv,
  kvPipe,
  parseInitData,
  requireAdmin,
  kstNow,
  displayName,
  userTag
};
