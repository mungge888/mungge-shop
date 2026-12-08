/* @Mungge_bot — 테더(TRC-20) 입출금 알림 + 시세·김프·계산기 텔레그램 봇
 * =====================================================================
 * 기존 downloads/usdt_alert_bot.py (사장님 사무실 PC에서 돌던 봇)를
 * Vercel 웹훅 + Upstash Redis 로 그대로 옮긴 버전입니다.
 *
 *  - api/usdt-webhook.js : 텔레그램 웹훅 (/start, 인라인 버튼, 텍스트, 인라인 쿼리)
 *  - api/usdt-poll.js    : 등록된 모든 회원 지갑을 훑어 새 입출금만 그 주인에게 알림
 *
 * 개인정보 격리
 *   지갑·별칭·감시 기록은 전부 chat_id 별 키로만 저장합니다.
 *     usdt:wallets:{chat_id}       등록 지갑 (최대 3개)
 *     usdt:watch:{chat_id}:{주소}  그 사람 기준으로 본 트랜잭션 기록
 *     usdt:user:{chat_id}          알림 설정
 *   어떤 경로로도 다른 회원의 키를 읽지 않습니다.
 *
 * 필요한 환경변수 (Vercel Production)
 *   USDT_BOT_TOKEN       @Mungge_bot 토큰
 *   USDT_WEBHOOK_SECRET  setWebhook secret_token (이 값이 맞는 요청만 처리)
 *   USDT_POLL_SECRET     /api/usdt-poll?secret=... 호출용 (외부 남용 방지)
 *   KV_REST_API_URL / KV_REST_API_TOKEN  Upstash Redis (기존 멍게샵과 공용)
 * =====================================================================
 */
const crypto = require('crypto');

const KV_URL = process.env.KV_REST_API_URL;
const KV_TOKEN = process.env.KV_REST_API_TOKEN;
const BOT_TOKEN = (process.env.USDT_BOT_TOKEN || '').trim();
const WEBHOOK_SECRET = (process.env.USDT_WEBHOOK_SECRET || '').trim();
const POLL_SECRET = (process.env.USDT_POLL_SECRET || '').trim();

const USDT_CONTRACT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const USDT_DECIMALS = 6;
const TRX_DECIMALS = 6;
const MAX_WALLETS = 3;
const SEEN_MAX = 300;
const MAX_TX_PER_CYCLE = 10;
const QUOTE_CACHE_SEC = 20;
const ADD_TIMEOUT_SEC = 600;
const CALC_TIMEOUT_SEC = 600;
const RECENT_KEEP = 60;
const RECENT_SHOW = 10;

/* 사장님(관리자) 전용 이용 통계 — 이 텔레그램 ID 에게만 /통계 를 보여 줍니다.
 * 다른 회원이 /통계 를 보내면 아무 답도 하지 않고 조용히 넘깁니다. */
const ADMIN_ID = Number(String(process.env.USDT_ADMIN_ID || '8238353945').trim());

const HTTP_TIMEOUT = 12000;
const TRONSCAN_TX_URL = 'https://tronscan.org/#/transaction/%s';
const WEBHOOK_URL = 'https://mungge-shop.vercel.app/api/usdt-webhook';
const ALLOWED_UPDATES = ['message', 'callback_query', 'inline_query'];

const ADDR_RE = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;
const USDT_UNIT_PAT = '(?:usdt|테더|티더|tether|usd|달러)';

const MENU_PRICE = '📊 실시간 시세 & 김프';
const MENU_BALANCE = '👛 지갑 잔액 조회';
const MENU_CALC_KRW = '🧮 원화 → 테더';
const MENU_CALC_USDT = '💵 테더 → 원화';
const MENU_WALLET = '⚙️ 지갑 관리';

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

/* =====================================================================
 * 공통 유틸
 * ===================================================================== */
function kvReady() {
  return Boolean(KV_URL && KV_TOKEN);
}

let lastKvError = '';

async function kv(args) {
  if (!kvReady()) {
    lastKvError = 'KV env missing';
    return null;
  }
  try {
    const r = await fetch(KV_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${KV_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(args)
    });
    const text = await r.text();
    let j = null;
    try {
      j = JSON.parse(text);
    } catch (e) {
      lastKvError = `HTTP ${r.status} non-json: ${text.slice(0, 120)}`;
      return null;
    }
    if (j && j.error) lastKvError = `HTTP ${r.status} ${String(j.error).slice(0, 120)}`;
    return j && j.result !== undefined ? j.result : null;
  } catch (e) {
    lastKvError = String((e && e.message) || e).slice(0, 160);
    return null;
  }
}

async function kvPipe(cmds) {
  /* Upstash REST 파이프라인(배열 전송)을 이 인스턴스가 거부해서
   * 명령을 하나씩 보내고 결과를 순서대로 모읍니다. (명령 수가 적어 비용 차이 없음) */
  if (!kvReady() || !Array.isArray(cmds) || !cmds.length) return null;
  const out = [];
  for (const cmd of cmds) out.push(await kv(cmd));
  return out;
}

async function tg(method, body) {
  if (!BOT_TOKEN) throw new Error('USDT_BOT_TOKEN missing');
  const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {})
  });
  let j = null;
  try {
    j = await r.json();
  } catch (e) {
    j = null;
  }
  if (!j || !j.ok) {
    const d = new Error(`${method}: ${(j && j.description) || 'HTTP ' + r.status}`);
    d.code = (j && j.error_code) || r.status;
    throw d;
  }
  return j.result;
}

async function httpJson(url, headers) {
  const h = { 'User-Agent': USER_AGENT, Accept: 'application/json, text/html;q=0.9, */*;q=0.8' };
  Object.assign(h, headers || {});
  const r = await fetch(url, { headers: h, signal: AbortSignal.timeout(HTTP_TIMEOUT) });
  const text = await r.text();
  if (!r.ok) throw new Error('HTTP ' + r.status + ' : ' + text.slice(0, 160));
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error('JSON 아님: ' + text.slice(0, 160));
  }
}

async function httpText(url) {
  const r = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,application/xhtml+xml' },
    signal: AbortSignal.timeout(HTTP_TIMEOUT)
  });
  const text = await r.text();
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return text;
}

function toFloat(v, dflt) {
  if (v === null || v === undefined || v === '') return dflt === undefined ? null : dflt;
  const n = Number(String(v).replace(/,/g, '').trim());
  return Number.isFinite(n) ? n : dflt === undefined ? null : dflt;
}

function fmtKrw(n) {
  const v = Math.round(Number(n) || 0);
  return v.toLocaleString('en-US');
}

function fmtUsdt(n) {
  const v = Number(n) || 0;
  if (v >= 1000) return v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (v >= 1) {
    return (Math.round(v * 10000) / 10000).toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
  }
  return (Math.round(v * 1000000) / 1000000).toFixed(6).replace(/0+$/, '').replace(/\.$/, '') || '0';
}

/* 계산 결과용: 소수 둘째 자리 + 천단위 쉼표 (파이썬 {:,.2f} 와 같게) */
function fmtUsdt2(n) {
  const v = Number(n) || 0;
  return v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtDiffKrw(n) {
  if (n === null || n === undefined) return '-';
  const v = Math.round(Number(n) || 0);
  return (v > 0 ? '+' : '') + v.toLocaleString('en-US');
}

function shortAddr(a) {
  a = String(a || '');
  if (a.length <= 12) return a;
  return a.slice(0, 6) + '...' + a.slice(-6);
}

function esc(s) {
  return String(s === null || s === undefined ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function kstDate(ms) {
  return new Date((ms ? Number(ms) : Date.now()) + 9 * 3600 * 1000);
}

function kstStr(ms) {
  const d = kstDate(ms);
  const iso = d.toISOString();
  return iso.slice(0, 10) + ' ' + iso.slice(11, 19);
}

function kstStamp() {
  return kstStr();
}

function kstHms() {
  return kstStr().slice(11, 19);
}

function addressOk(a) {
  a = String(a || '').trim();
  return Boolean(a) && ADDR_RE.test(a);
}

/* =====================================================================
 * 시세 (빗썸 USDT / 기준 환율 / TRX)
 * ===================================================================== */
let quoteMem = { at: 0, data: null };

async function getUsdtKrw() {
  try {
    const obj = await httpJson('https://api.bithumb.com/v1/ticker?markets=KRW-USDT');
    const item = Array.isArray(obj) ? obj[0] : obj;
    const price = toFloat(item && item.trade_price);
    const change = toFloat(item && item.signed_change_rate);
    if (price) return { price, change_pct: change === null ? null : change * 100 };
  } catch (e) {}
  const obj = await httpJson('https://api.bithumb.com/public/ticker/USDT_KRW');
  const data = (obj && obj.data) || {};
  const price = toFloat(data.closing_price);
  const change = toFloat(data.fluctate_rate_24H);
  if (!price) throw new Error('빗썸 USDT 시세를 읽지 못했습니다.');
  return { price, change_pct: change };
}

async function getTrxKrw() {
  try {
    const obj = await httpJson('https://api.bithumb.com/v1/ticker?markets=KRW-TRX');
    const item = Array.isArray(obj) ? obj[0] : obj;
    const price = toFloat(item && item.trade_price);
    if (price) return price;
  } catch (e) {}
  return null;
}

async function usdKrwGoogle() {
  const html = await httpText('https://www.google.com/finance/quote/USD-KRW?hl=ko');
  const pats = [
    /미국 달러 \/ 대한민국 원[\s\S]{0,800}?Pdsbrc[^>]*>\s*<span>\s*([\d,]+\.?\d*)\s*<\/span>/,
    /data-last-price="([\d.]+)"/,
    /class="YMlKec fxKbKc"[^>]*>\s*([\d,]+\.?\d*)/
  ];
  for (const p of pats) {
    const m = html.match(p);
    if (!m) continue;
    const v = toFloat(m[1]);
    if (v && v > 500 && v < 3000) return { price: v, source: '구글 기준' };
  }
  throw new Error('구글 환율 값을 찾지 못했습니다.');
}

async function usdKrwNaver() {
  const obj = await httpJson(
    'https://m.stock.naver.com/front-api/marketIndex/prices?category=exchange&reutersCode=FX_USDKRW',
    { Referer: 'https://m.stock.naver.com/' }
  );
  const rows = (obj && obj.result) || [];
  if (rows.length) {
    const v = toFloat(rows[0].closePrice);
    if (v && v > 500 && v < 3000) return { price: v, source: '네이버 기준' };
  }
  throw new Error('네이버 환율 값을 찾지 못했습니다.');
}

async function usdKrwErApi() {
  const obj = await httpJson('https://open.er-api.com/v6/latest/USD');
  const v = toFloat((obj && obj.rates && obj.rates.KRW) || null);
  if (v && v > 500 && v < 3000) return { price: v, source: '시장 평균' };
  throw new Error('환율 API 값을 찾지 못했습니다.');
}

async function getUsdKrw() {
  const sources = [usdKrwGoogle, usdKrwNaver, usdKrwErApi];
  let lastErr = null;
  for (const fn of sources) {
    try {
      const v = await fn();
      if (v && v.price) return v;
    } catch (e) {
      lastErr = e;
    }
  }
  throw new Error('기준 환율을 가져오지 못했습니다. (' + (lastErr ? lastErr.message : '') + ')');
}

function quoteFresh(q) {
  return q && q.at_ms && Date.now() - q.at_ms < QUOTE_CACHE_SEC * 1000;
}

async function getQuote(force) {
  if (!force && quoteFresh(quoteMem.data)) return quoteMem.data;
  if (!force) {
    const cached = await kv(['GET', 'usdt:quote']);
    if (cached) {
      try {
        const q = JSON.parse(cached);
        if (quoteFresh(q)) {
          quoteMem = { at: Date.now(), data: q };
          return q;
        }
      } catch (e) {}
    }
  }
  const quote = {
    usdt_krw: null,
    usdt_change_pct: null,
    usd_krw: null,
    usd_src: null,
    trx_krw: null,
    at_ms: Date.now(),
    at: kstStr(),
    errors: []
  };
  const [u, f, t] = await Promise.allSettled([getUsdtKrw(), getUsdKrw(), getTrxKrw()]);
  if (u.status === 'fulfilled' && u.value) {
    quote.usdt_krw = u.value.price;
    quote.usdt_change_pct = u.value.change_pct;
  } else {
    quote.errors.push('빗썸 USDT: ' + (u.reason && u.reason.message));
  }
  if (f.status === 'fulfilled' && f.value) {
    quote.usd_krw = f.value.price;
    quote.usd_src = f.value.source;
  } else {
    quote.errors.push('기준환율: ' + (f.reason && f.reason.message));
  }
  if (t.status === 'fulfilled' && t.value) quote.trx_krw = t.value;
  quoteMem = { at: Date.now(), data: quote };
  await kv(['SET', 'usdt:quote', JSON.stringify(quote), 'EX', String(QUOTE_CACHE_SEC)]);
  return quote;
}

function kimchiPct(q) {
  if (q && q.usdt_krw && q.usd_krw) return (q.usdt_krw / q.usd_krw - 1) * 100;
  return null;
}

function pctStr(v) {
  if (v === null || v === undefined) return '-';
  const s = (v >= 0 ? '+' : '') + v.toFixed(2) + '%';
  return s.replace('+-', '-');
}

/* =====================================================================
 * 트론 조회 (TronGrid 우선, TronScan 보조)
 * ===================================================================== */
function normTx(txid, from, to, rawValue, decimals, tsMs, confirmed, via) {
  const dec = decimals === null || decimals === undefined ? USDT_DECIMALS : Number(decimals);
  let amount = 0;
  const raw = rawValue === null || rawValue === undefined || rawValue === '' ? 0 : Number(rawValue);
  if (Number.isFinite(raw)) amount = raw / Math.pow(10, dec);
  return {
    txid: txid || '',
    from: from || '',
    to: to || '',
    amount,
    ts: Number(tsMs || 0),
    confirmed: confirmed !== false,
    via
  };
}

async function trongridTransfers(addr) {
  const url =
    `https://api.trongrid.io/v1/accounts/${addr}/transactions/trc20` +
    `?contract_address=${USDT_CONTRACT}&limit=20`;
  const obj = await httpJson(url);
  if (obj.success !== true) throw new Error(String(obj.Error || JSON.stringify(obj)).slice(0, 160));
  const out = [];
  for (const it of obj.data || []) {
    const info = it.token_info || {};
    if (String(info.address || '').toLowerCase() !== USDT_CONTRACT.toLowerCase()) continue;
    if ((it.type || 'Transfer') !== 'Transfer') continue;
    out.push(
      normTx(it.transaction_id, it.from, it.to, it.value, info.decimals, it.block_timestamp, it.confirmed !== false, 'TronGrid')
    );
  }
  return out;
}

async function tronscanTransfers(addr) {
  const url =
    `https://apilist.tronscanapi.com/api/token_trc20/transfers` +
    `?limit=20&start=0&relatedAddress=${addr}&contract_address=${USDT_CONTRACT}`;
  const obj = await httpJson(url);
  const out = [];
  for (const it of obj.token_transfers || []) {
    const info = it.tokenInfo || {};
    if (String(info.tokenId || '').toLowerCase() !== USDT_CONTRACT.toLowerCase()) continue;
    if ((it.event_type || 'Transfer') !== 'Transfer') continue;
    const confirmed = Boolean(it.confirmed) && (!it.contractRet || it.contractRet === 'SUCCESS');
    out.push(
      normTx(it.transaction_id, it.from_address, it.to_address, it.quant, info.tokenDecimal, it.block_ts, confirmed, 'TronScan')
    );
  }
  return out;
}

async function getTransfers(addr) {
  try {
    return await trongridTransfers(addr);
  } catch (e1) {
    try {
      return await tronscanTransfers(addr);
    } catch (e2) {
      throw new Error(`TronGrid(${String(e1.message).slice(0, 80)}) / TronScan(${String(e2.message).slice(0, 80)})`);
    }
  }
}

async function trongridBalance(addr) {
  const obj = await httpJson(`https://api.trongrid.io/v1/accounts/${addr}`);
  const data = obj.data || [];
  if (!data.length) return { usdt: 0, trx: 0, exists: false };
  const acc = data[0];
  const trx = (toFloat(acc.balance, 0) || 0) / Math.pow(10, TRX_DECIMALS);
  let usdt = 0;
  for (const item of acc.trc20 || []) {
    for (const [k, v] of Object.entries(item || {})) {
      if (String(k).toLowerCase() === USDT_CONTRACT.toLowerCase()) {
        usdt += (toFloat(v, 0) || 0) / Math.pow(10, USDT_DECIMALS);
      }
    }
  }
  return { usdt, trx, exists: true };
}

async function tronscanBalance(addr) {
  const obj = await httpJson(`https://apilist.tronscanapi.com/api/account?address=${addr}`);
  const trx = (toFloat(obj.balance, 0) || 0) / Math.pow(10, TRX_DECIMALS);
  let usdt = 0;
  for (const bal of obj.trc20token_balances || []) {
    if (String(bal.tokenId || '').toLowerCase() === USDT_CONTRACT.toLowerCase()) {
      const dec = bal.tokenDecimal === undefined ? USDT_DECIMALS : Number(bal.tokenDecimal);
      usdt += (toFloat(bal.balance, 0) || 0) / Math.pow(10, dec);
    }
  }
  return { usdt, trx, exists: Boolean(obj.address) };
}

async function getBalance(addr) {
  try {
    return await trongridBalance(addr);
  } catch (e1) {
    try {
      return await tronscanBalance(addr);
    } catch (e2) {
      throw new Error(`TronGrid(${String(e1.message).slice(0, 80)}) / TronScan(${String(e2.message).slice(0, 80)})`);
    }
  }
}

/* =====================================================================
 * 사용자별 상태 (Redis) — 모든 키에 chat_id 가 들어갑니다
 * ===================================================================== */
const K = {
  users: 'usdt:users',
  user: (cid) => `usdt:user:${cid}`,
  wallets: (cid) => `usdt:wallets:${cid}`, // 명세서에 적힌 키 이름 그대로
  watch: (cid, addr) => `usdt:watch:${cid}:${String(addr).toLowerCase()}`,
  ui: (cid) => `usdt:ui:${cid}`,
  pending: (cid) => `usdt:pending:${cid}`,
  calc: (cid) => `usdt:calc:${cid}`,
  /* 이용 통계 — 사람 수만 세는 키들. 지갑 주소·잔액은 담지 않습니다. */
  uvAll: 'usdt:uv:all',
  uvDay: (date) => `usdt:uv:day:${date}`,
  iqDay: (date) => `usdt:iq:day:${date}`,
  iqTotal: 'usdt:iq:total',
  recent: 'usdt:recent'
};

async function getUsers() {
  const list = (await kv(['SMEMBERS', K.users])) || [];
  return list.map(String);
}

async function ensureUser(cid) {
  await kvPipe([
    ['SADD', K.users, String(cid)],
    ['HSETNX', K.user(cid), 'notify', '1'],
    ['HSETNX', K.user(cid), 'started_at', kstStamp()]
  ]);
}

async function userInfo(cid) {
  const raw = (await kv(['HGETALL', K.user(cid)])) || [];
  const out = {};
  for (let i = 0; i < raw.length; i += 2) out[raw[i]] = raw[i + 1];
  return out;
}

async function notifyEnabled(cid) {
  const v = await kv(['HGET', K.user(cid), 'notify']);
  return v === null || v === undefined ? true : String(v) !== '0';
}

async function setNotify(cid, value) {
  await kvPipe([
    ['SADD', K.users, String(cid)],
    ['HSET', K.user(cid), 'notify', value ? '1' : '0']
  ]);
}

async function getWallets(cid) {
  const raw = (await kv(['LRANGE', K.wallets(cid), '0', '-1'])) || [];
  const out = [];
  for (const r of raw) {
    if (!r) continue;
    let w;
    try {
      w = JSON.parse(r);
    } catch (e) {
      continue;
    }
    if (!w || !addressOk(w.address)) continue;
    out.push({ address: w.address, alias: String(w.alias || '').slice(0, 20), added_at: String(w.added_at || '') });
  }
  return out;
}

async function walletCount(cid) {
  return (await getWallets(cid)).length;
}

function findWalletIndex(wallets, addr) {
  const a = String(addr || '').trim().toLowerCase();
  for (let i = 0; i < wallets.length; i++) {
    if (wallets[i].address.toLowerCase() === a) return i + 1;
  }
  return 0;
}

function walletLabel(wallets, addr) {
  const n = findWalletIndex(wallets, addr);
  if (!n) return '지갑';
  const alias = (wallets[n - 1].alias || '').trim();
  return `${n}번 지갑${alias ? ' (' + alias + ')' : ''}`;
}

/* 지갑 추가: {code:'ok'|'invalid'|'duplicate'|'full', num} */
async function addWallet(cid, addr, alias) {
  addr = String(addr || '').trim();
  alias = String(alias || '').trim();
  if (!addressOk(addr)) return { code: 'invalid', num: 0 };
  const wallets = await getWallets(cid);
  const dup = findWalletIndex(wallets, addr);
  if (dup) return { code: 'duplicate', num: dup };
  if (wallets.length >= MAX_WALLETS) return { code: 'full', num: 0 };
  const w = { address: addr, alias: alias.slice(0, 20), added_at: kstStamp() };
  await kvPipe([
    ['SADD', K.users, String(cid)],
    ['RPUSH', K.wallets(cid), JSON.stringify(w)],
    ['DEL', K.watch(cid, addr)]
  ]);
  return { code: 'ok', num: wallets.length + 1 };
}

async function removeWallet(cid, number) {
  const n = Number(number);
  const wallets = await getWallets(cid);
  if (!Number.isInteger(n) || n < 1 || n > wallets.length) return null;
  const removed = wallets[n - 1];
  const rest = wallets.filter((_, i) => i !== n - 1);
  const cmds = [['DEL', K.wallets(cid)]];
  for (const w of rest) cmds.push(['RPUSH', K.wallets(cid), JSON.stringify(w)]);
  cmds.push(['DEL', K.watch(cid, removed.address)]);
  await kvPipe(cmds);
  return removed;
}

async function watchEntry(cid, addr) {
  const raw = (await kv(['HGETALL', K.watch(cid, addr)])) || [];
  const h = {};
  for (let i = 0; i < raw.length; i += 2) h[raw[i]] = raw[i + 1];
  let seen = [];
  try {
    const arr = JSON.parse(h.seen || '[]');
    if (Array.isArray(arr)) seen = arr.map(String);
  } catch (e) {}
  return { initialized: String(h.init || '0') === '1', seen };
}

async function setInitialized(cid, addr, value) {
  await kv(['HSET', K.watch(cid, addr), 'init', value ? '1' : '0']);
}

async function resetSeen(cid, addr, ids) {
  await kvPipe([
    ['HSET', K.watch(cid, addr), 'seen', JSON.stringify((ids || []).slice(-SEEN_MAX))],
    ['HSET', K.watch(cid, addr), 'init', '0']
  ]);
}

async function markSeen(cid, addr, ids) {
  if (!ids || !ids.length) return;
  const entry = await watchEntry(cid, addr);
  const set = new Set(entry.seen);
  for (const t of ids) if (t) set.add(String(t));
  const arr = Array.from(set).slice(-SEEN_MAX);
  await kv(['HSET', K.watch(cid, addr), 'seen', JSON.stringify(arr)]);
}

/* 지갑 주소 → 그 지갑을 등록한 회원 목록 (알림 켠 사람만) */
async function watchTargets() {
  const cids = await getUsers();
  const out = {};
  for (const cid of cids) {
    if (!(await notifyEnabled(cid))) continue;
    const wallets = await getWallets(cid);
    for (const w of wallets) {
      const key = w.address.toLowerCase();
      if (!out[key]) out[key] = { address: w.address, chats: [] };
      if (!out[key].chats.includes(String(cid))) out[key].chats.push(String(cid));
    }
  }
  return out;
}

/* =====================================================================
 * 화면 1개 유지 (이전 봇 화면 삭제)
 * ===================================================================== */
async function deleteMessage(chatId, messageId) {
  if (!messageId) return false;
  try {
    await tg('deleteMessage', { chat_id: chatId, message_id: Number(messageId) });
    return true;
  } catch (e) {
    return false;
  }
}

async function editOrSend(chatId, text, keyboard, messageId) {
  if (messageId) {
    const params = {
      chat_id: chatId,
      message_id: Number(messageId),
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true
    };
    if (keyboard) params.reply_markup = keyboard;
    try {
      await tg('editMessageText', params);
      return Number(messageId);
    } catch (e) {
      if (String(e.message).includes('message is not modified')) return Number(messageId);
      /* 수정 실패(너무 오래된 메시지 등)하면 새로 보냅니다 */
    }
  }
  try {
    const params = { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true };
    if (keyboard) params.reply_markup = keyboard;
    const res = await tg('sendMessage', params);
    return res && res.message_id ? res.message_id : null;
  } catch (e) {
    return null;
  }
}

async function showUi(chatId, text, keyboard, messageId) {
  const prev = await kv(['GET', K.ui(chatId)]);
  const mid = await editOrSend(chatId, text, keyboard, messageId);
  if (!mid) return null;
  await kv(['SET', K.ui(chatId), String(mid)]);
  if (prev && String(prev) !== String(mid)) await deleteMessage(chatId, prev);
  return mid;
}

async function clearReplyKeyboard(chatId) {
  try {
    const res = await tg('sendMessage', {
      chat_id: chatId,
      text: '👋 메뉴를 불러오는 중...',
      parse_mode: 'HTML',
      disable_notification: true,
      reply_markup: { remove_keyboard: true }
    });
    const mid = res && res.message_id;
    if (mid) await deleteMessage(chatId, mid);
  } catch (e) {}
}

async function tryDeleteUserMessage(chatId, messageId) {
  if (!messageId) return false;
  try {
    await tg('deleteMessage', { chat_id: chatId, message_id: Number(messageId) });
    return true;
  } catch (e) {
    return false;
  }
}

/* =====================================================================
 * 버튼 / 화면 문구
 * ===================================================================== */
function btn(text, data, url) {
  const b = { text };
  if (url) b.url = url;
  else b.callback_data = data;
  return b;
}

function mainInlineKeyboard(walletCnt) {
  const n = walletCnt;
  return {
    inline_keyboard: [
      [btn(MENU_PRICE, 'm:price'), btn(MENU_BALANCE, 'm:bal')],
      [btn(MENU_CALC_KRW, 'm:calc'), btn(MENU_CALC_USDT, 'm:calc2')],
      [btn(`${MENU_WALLET} (${n}/${MAX_WALLETS})`, 'm:wallet')]
    ]
  };
}

function calcInlineKeyboard(active) {
  const label = (text, mode) => (active === mode ? '✅ ' : '') + text;
  return {
    inline_keyboard: [
      [btn(label(MENU_CALC_KRW, 'krw'), 'm:calc'), btn(label(MENU_CALC_USDT, 'usdt'), 'm:calc2')],
      [btn('🏠 메인으로', 'm:home')]
    ]
  };
}

function walletInlineKeyboard(wallets) {
  const n = wallets.length;
  const rows = [];
  if (n < MAX_WALLETS) rows.push([btn(`➕ 지갑 추가 (${MAX_WALLETS - n}자리 남음)`, 'w:add')]);
  else rows.push([btn('➕ 지갑 추가 (3/3 가득 참)', 'w:full')]);
  if (n) rows.push(Array.from({ length: n }, (_, i) => btn(`🗑️ ${i + 1}번 삭제`, 'w:del:' + (i + 1))));
  rows.push([btn('🏠 메인으로', 'm:home')]);
  return { inline_keyboard: rows };
}

function subInlineKeyboard(refreshData) {
  return { inline_keyboard: [[btn('🔄 새로고침', refreshData), btn('🏠 메인으로', 'm:home')]] };
}

function buildMainMenu(wallets, note) {
  const n = wallets.length;
  const lines = ['🤖 <b>USDT 알림봇</b>', '━━━━━━━━━━━━━━'];
  if (wallets.length) {
    wallets.forEach((w, i) => {
      const alias = w.alias ? ` (${esc(w.alias)})` : '';
      lines.push(`${i + 1}. <code>${shortAddr(w.address)}</code>${alias}`);
    });
  } else {
    lines.push('· 아직 등록된 지갑이 없습니다.');
    lines.push(`  <b>⚙️ 지갑 관리</b>에서 추가해 주세요. (최대 ${MAX_WALLETS}개)`);
  }
  lines.push('');
  lines.push(`등록 지갑 <b>${n}/${MAX_WALLETS}</b> · 감시 주기 1분`);
  lines.push('🔒 지갑·잔액·알림은 <b>내 계정에만</b> 보입니다.');
  lines.push('🧮 계산기: <b>원화 → 테더</b> · <b>테더 → 원화</b>');
  lines.push('아래 버튼을 눌러 주세요.');
  if (note) {
    lines.push('');
    lines.push(note);
  }
  return lines.join('\n');
}

function buildWalletScreen(wallets, note) {
  const n = wallets.length;
  const lines = [`⚙️ <b>지갑 관리</b> (${n}/${MAX_WALLETS})`, '━━━━━━━━━━━━━━'];
  if (wallets.length) {
    wallets.forEach((w, i) => {
      const alias = w.alias ? ` (${esc(w.alias)})` : '';
      lines.push(`${i + 1}. <code>${w.address}</code>${alias}`);
    });
    lines.push('');
    lines.push('· 새 지갑을 추가하면 바로 입출금 감시가 시작됩니다.');
  } else {
    lines.push('· 아직 등록된 지갑이 없습니다.');
    lines.push('· <b>➕ 지갑 추가</b>를 눌러 감시할 트론 지갑 주소를 보내 주세요.');
  }
  lines.push('· 이 목록은 <b>본인 계정에만</b> 보이고, 알림도 본인에게만 갑니다.');
  if (note) {
    lines.push('');
    lines.push(note);
  }
  lines.push('');
  lines.push('🕒 ' + kstHms());
  return lines.join('\n');
}

const ADD_GUIDE =
  '👛 <b>지갑 추가</b>\n' +
  '감시할 트론 지갑 주소(T로 시작하는 34자)를 입력해 주세요.\n' +
  '예) <code>TQrY8tryqsYVnoNKN3rBBMKfMtpFbZJy6S</code>\n' +
  '주소 뒤에 별칭을 붙여도 됩니다. 예) <code>TQrY8...Jy6S 메인지갑</code>\n\n' +
  '취소하려면 /cancel';

function buildAddGuide(note) {
  return note ? ADD_GUIDE + '\n\n' + note : ADD_GUIDE;
}

function addPromptKeyboard() {
  return { inline_keyboard: [[btn('✖️ 취소', 'w:cancel')]] };
}

function buildAlert(addr, tx, quote, label) {
  const incoming = String(tx.to || '').toLowerCase() === String(addr).toLowerCase();
  const head = incoming ? '🟢 <b>USDT 입금</b>' : '🔴 <b>USDT 출금</b>';
  const amt = tx.amount || 0;
  const sign = incoming ? '+' : '-';
  const lines = [head, '━━━━━━━━━━━━━━', `💰 <b>${sign}${fmtUsdt(amt)} USDT</b>`];
  if (quote && quote.usdt_krw) lines.push(`· 빗썸가 환산: 약 <b>${fmtKrw(amt * quote.usdt_krw)}원</b>`);
  if (quote && quote.usd_krw) lines.push(`· 기준환율 환산: 약 ${fmtKrw(amt * quote.usd_krw)}원`);
  if (!(quote && (quote.usdt_krw || quote.usd_krw))) lines.push('· 원화 환산: 시세 조회 실패');
  const other = incoming ? tx.from : tx.to;
  if (label) lines.push(`👛 ${esc(label)} · <code>${shortAddr(addr)}</code>`);
  else lines.push(`👛 내 지갑: <code>${shortAddr(addr)}</code>`);
  lines.push(`👤 상대 주소: <code>${shortAddr(other)}</code>`);
  lines.push('🕒 ' + kstStr(tx.ts));
  if (tx.confirmed === false) lines.push('⏳ 아직 확정 전입니다. (확인 대기)');
  return lines.join('\n');
}

function alertKeyboard(txid) {
  return {
    inline_keyboard: [[btn('🔗 트론스캔에서 보기', null, TRONSCAN_TX_URL.replace('%s', txid)), btn('📊 실시간 시세', 'a:price')]]
  };
}

function buildPrice(quote) {
  const lines = ['📊 <b>실시간 시세 &amp; 김프</b>'];
  if (quote.usdt_krw) {
    lines.push(`· 빗썸 USDT: <b>${fmtKrw(quote.usdt_krw)}원</b> (${pctStr(quote.usdt_change_pct)})`);
  } else {
    lines.push('· 빗썸 USDT: 조회 실패');
  }
  if (quote.usd_krw) {
    lines.push(`· 기준 환율(${quote.usd_src || '시장'}): ${quote.usd_krw.toFixed(2)}원`);
  } else {
    lines.push('· 기준 환율: 조회 실패');
  }
  const k = kimchiPct(quote);
  if (k !== null) {
    lines.push(`· 김프: <b>${pctStr(k)}</b>`);
    if (k >= 0) lines.push(`\n빗썸 테더가 기준 환율보다 <b>${Math.abs(k).toFixed(2)}%</b> 비쌉니다.`);
    else lines.push(`\n빗썸 테더가 기준 환율보다 <b>${Math.abs(k).toFixed(2)}%</b> 쌉니다.`);
  }
  if (quote.trx_krw) lines.push(`· TRX: ${fmtKrw(quote.trx_krw)}원`);
  lines.push('\n🕒 ' + quote.at);
  return lines.join('\n');
}

function buildBalance(bal, quote) {
  const amt = bal.usdt || 0;
  const trx = bal.trx || 0;
  const lines = [];
  if (!bal.exists) lines.push('· 지갑이 아직 트론 네트워크에 없습니다(잔액 0).');
  lines.push(`· USDT: <b>${fmtUsdt(amt)} USDT</b>`);
  if (quote.usdt_krw) lines.push(`   └ 약 ${fmtKrw(amt * quote.usdt_krw)}원`);
  lines.push('· TRX: ' + (trx.toFixed(6).replace(/0+$/, '').replace(/\.$/, '') || '0') + ' TRX');
  if (quote.trx_krw && trx) lines.push(`   └ 약 ${fmtKrw(trx * quote.trx_krw)}원`);
  let total = 0;
  if (quote.usdt_krw) total += amt * quote.usdt_krw;
  if (quote.trx_krw) total += trx * quote.trx_krw;
  if (total) lines.push(`· 합계: 약 <b>${fmtKrw(total)}원</b>`);
  return lines.join('\n');
}

function buildCalc(krw, quote) {
  const lines = [`🧮 <b>원화 → 테더</b> (${fmtKrw(krw)}원)`];
  if (quote.usdt_krw) {
    lines.push(`· 빗썸가 ${fmtKrw(quote.usdt_krw)}원 기준: <b>${fmtUsdt2(krw / quote.usdt_krw)} USDT</b>`);
  }
  if (quote.usd_krw) {
    lines.push(`· 기준환율 ${quote.usd_krw.toFixed(2)}원 기준: ${fmtUsdt2(krw / quote.usd_krw)} USDT`);
  }
  const k = kimchiPct(quote);
  if (k !== null) lines.push(`· 김프: ${pctStr(k)}`);
  if (!quote.usdt_krw && !quote.usd_krw) {
    lines.push('지금은 시세를 가져오지 못했습니다. 잠시 뒤 다시 시도해 주세요.');
  }
  lines.push('\n🕒 ' + kstHms());
  return lines.join('\n');
}

function buildCalcUsdt(usdt, quote) {
  const qty = Number(usdt).isInteger ? String(usdt) : fmtUsdt(usdt);
  const qtyText = Number.isInteger(Number(usdt)) ? fmtKrw(usdt) : qty;
  const lines = [`💵 <b>테더 → 원화</b> (${qtyText} 테더)`];
  const base = quote.usd_krw ? usdt * quote.usd_krw : null;
  const bith = quote.usdt_krw ? usdt * quote.usdt_krw : null;
  if (base !== null) {
    lines.push(`· 기준환율(${quote.usd_src || '시장'}) ${quote.usd_krw.toFixed(2)}원 기준: <b>${fmtKrw(base)}원</b>`);
  } else {
    lines.push('· 기준 환율: 조회 실패');
  }
  if (bith !== null) {
    lines.push(`· 빗썸 시세 ${fmtKrw(quote.usdt_krw)}원 기준: <b>${fmtKrw(bith)}원</b>`);
  } else {
    lines.push('· 빗썸 시세: 조회 실패');
  }
  if (base !== null && bith !== null) {
    const diff = bith - base;
    lines.push(`· 두 금액 차이: <b>${fmtDiffKrw(diff)}원</b>`);
    const k = kimchiPct(quote);
    if (k !== null) lines.push(`· 김프: ${pctStr(k)}`);
    if (diff > 0) lines.push(`\n빗썸에서 팔면 기준환율보다 <b>${fmtKrw(Math.abs(diff))}원</b> 더 받습니다.`);
    else if (diff < 0) lines.push(`\n빗썸에서 팔면 기준환율보다 <b>${fmtKrw(Math.abs(diff))}원</b> 덜 받습니다.`);
    else lines.push('\n두 금액이 같습니다.');
  }
  if (base === null && bith === null) {
    lines.push('지금은 시세를 가져오지 못했습니다. 잠시 뒤 다시 시도해 주세요.');
  }
  lines.push('\n🕒 ' + kstHms());
  return lines.join('\n');
}

function buildCalcReply(mode, value, quote) {
  return mode === 'usdt' ? buildCalcUsdt(value, quote) : buildCalc(value, quote);
}

async function buildBalanceScreen(wallets, quote) {
  const blocks = [`👛 <b>지갑 잔액</b> (${wallets.length}개)`];
  const results = await Promise.all(
    wallets.map(async (w) => {
      const alias = w.alias ? ` (${esc(w.alias)})` : '';
      try {
        const bal = await getBalance(w.address);
        return `\n${0}번${alias} · <code>${shortAddr(w.address)}</code>\n${buildBalance(bal, quote)}`;
      } catch (e) {
        return `\n${0}번${alias} · <code>${shortAddr(w.address)}</code>\n· 조회 실패: ${esc(String(e.message).slice(0, 120))}`;
      }
    })
  );
  results.forEach((text, i) => {
    blocks.push(text.replace(`\n${0}번`, `\n${i + 1}번`));
  });
  blocks.push('\n🕒 ' + kstStr());
  return blocks.join('\n');
}

/* =====================================================================
 * 금액 파싱 (파이썬판과 동일 규칙)
 * ===================================================================== */
function parseKrwAmount(text) {
  if (text === null || text === undefined) return null;
  const s = String(text).trim().replace(/,/g, '').replace(/\s/g, '').replace(/원/g, '').replace(/₩/g, '');
  const m = s.match(/^([0-9]+(?:\.[0-9]+)?)(만|억|천)?$/);
  if (!m) return null;
  let val = Number(m[1]);
  const unit = m[2];
  if (unit === '만') val *= 10000;
  else if (unit === '억') val *= 100000000;
  else if (unit === '천') val *= 1000;
  if (!(val > 0) || val < 100) return null;
  return Math.round(val);
}

function parseUsdtAmount(text) {
  if (text === null || text === undefined) return null;
  const s = String(text).trim().replace(/,/g, '').replace(/\s/g, '');
  let m = s.match(new RegExp('^([0-9]+(?:\\.[0-9]+)?)(만|억|천)?' + USDT_UNIT_PAT + '$', 'i'));
  let num;
  let unit = '';
  if (m) {
    num = m[1];
    unit = m[2] || '';
  } else {
    m = s.match(new RegExp('^' + USDT_UNIT_PAT + '([0-9]+(?:\\.[0-9]+)?)(만|억|천)?$', 'i'));
    if (!m) return null;
    num = m[1];
    unit = m[2] || '';
  }
  let val = Number(num);
  if (unit === '만') val *= 10000;
  else if (unit === '억') val *= 100000000;
  else if (unit === '천') val *= 1000;
  if (!(val > 0)) return null;
  return val;
}

function parseUsdtPlain(text) {
  if (text === null || text === undefined) return null;
  const s = String(text).trim().replace(/,/g, '').replace(/\s/g, '').replace(/테더/g, '').replace(/개/g, '');
  const m = s.match(/^([0-9]+(?:\.[0-9]+)?)(만|억|천)?$/);
  if (!m) return null;
  let val = Number(m[1]);
  const unit = m[2];
  if (unit === '만') val *= 10000;
  else if (unit === '억') val *= 100000000;
  else if (unit === '천') val *= 1000;
  if (!(val > 0)) return null;
  return val;
}

function looksLikeKrwText(text) {
  const t = String(text || '');
  if (t.includes('원') || t.includes('₩')) return true;
  return /(만|억|천)\s*$/.test(t.replace(/\s/g, ''));
}

function detectCalcInput(text, pendingMode) {
  const qty = parseUsdtAmount(text);
  if (qty) return ['usdt', qty];
  const krw = parseKrwAmount(text);
  if (krw && looksLikeKrwText(text)) return ['krw', krw];
  if (pendingMode === 'usdt') {
    const plain = parseUsdtPlain(text);
    if (plain) return ['usdt', plain];
  }
  if (krw) return ['krw', krw];
  return [null, null];
}

function normalizeMenu(text) {
  const t = String(text || '').trim().replace(/✅/g, '').trim();
  if (!t) return null;
  if (t === MENU_PRICE || t.endsWith('실시간 시세 & 김프')) return 'price';
  if (t === MENU_BALANCE || t.endsWith('지갑 잔액 조회')) return 'balance';
  if (t.startsWith(MENU_WALLET)) return 'wallet';
  const flat = t.replace(/\s/g, '');
  if (flat.includes('→') || t.includes('계산')) {
    const iKrw = flat.indexOf('원화');
    let iUsdt = flat.indexOf('테더');
    if (iUsdt < 0) iUsdt = flat.toLowerCase().indexOf('usdt');
    if (iKrw >= 0 && iUsdt >= 0) return iKrw < iUsdt ? 'calc' : 'calc2';
  }
  return null;
}

/* =====================================================================
 * 입력 대기 상태 (지갑 추가 / 계산기 방향) — chat_id 별
 * ===================================================================== */
async function pendingAddStart(cid) {
  await kv(['SET', K.pending(cid), String(Date.now()), 'EX', String(ADD_TIMEOUT_SEC + 60)]);
}

async function pendingAddActive(cid) {
  const v = await kv(['GET', K.pending(cid)]);
  if (!v) return false;
  if (Date.now() - Number(v) > ADD_TIMEOUT_SEC * 1000) {
    await kv(['DEL', K.pending(cid)]);
    return false;
  }
  return true;
}

async function pendingAddClear(cid) {
  await kv(['DEL', K.pending(cid)]);
}

async function calcModeSet(cid, mode) {
  await kv(['SET', K.calc(cid), mode, 'EX', String(CALC_TIMEOUT_SEC + 60)]);
}

async function calcModeGet(cid) {
  const v = await kv(['GET', K.calc(cid)]);
  if (!v) return null;
  return String(v);
}

async function calcModeClear(cid) {
  await kv(['DEL', K.calc(cid)]);
}

/* =====================================================================
 * 화면 표시
 * ===================================================================== */
async function showMainMenu(cid, messageId, note) {
  await calcModeClear(cid);
  const wallets = await getWallets(cid);
  return showUi(cid, buildMainMenu(wallets, note), mainInlineKeyboard(wallets.length), messageId);
}

async function showWalletScreen(cid, messageId, note) {
  await calcModeClear(cid);
  const wallets = await getWallets(cid);
  return showUi(cid, buildWalletScreen(wallets, note), walletInlineKeyboard(wallets), messageId);
}

async function showPrice(cid, messageId) {
  await calcModeClear(cid);
  const quote = await getQuote(!messageId);
  return showUi(cid, buildPrice(quote), subInlineKeyboard('m:price'), messageId);
}

async function showBalance(cid, messageId) {
  await calcModeClear(cid);
  const wallets = await getWallets(cid);
  if (!wallets.length) {
    const body = '👛 등록된 지갑이 없습니다.\n<b>⚙️ 지갑 관리</b>에서 지갑을 먼저 추가해 주세요.';
    const kb = { inline_keyboard: [[btn('⚙️ 지갑 관리', 'm:wallet'), btn('🏠 메인으로', 'm:home')]] };
    return showUi(cid, body, kb, messageId);
  }
  const quote = await getQuote(false);
  return showUi(cid, await buildBalanceScreen(wallets, quote), subInlineKeyboard('m:bal'), messageId);
}

async function showCalcPrompt(cid, messageId, mode) {
  await pendingAddClear(cid);
  await calcModeSet(cid, mode);
  const body =
    mode === 'usdt'
      ? '💵 <b>테더 → 원화 계산</b>\n테더(USDT) 수량을 보내 주세요.\n예) <code>2949</code>, <code>2,949.83</code>, <code>1000</code>\n· \'2949 usdt\', \'100 테더\' 처럼 보내도 됩니다.'
      : '🧮 <b>원화 → 테더 계산</b>\n원화 금액을 보내 주세요.\n예) <code>100000</code>, <code>50만</code>, <code>100,000원</code>\n· \'3920000\' 처럼 숫자만 보내도 됩니다.';
  return showUi(cid, body, calcInlineKeyboard(mode), messageId);
}

async function sendAddPrompt(cid, note, messageId) {
  const mid = await showUi(cid, buildAddGuide(note), addPromptKeyboard(), messageId);
  return mid;
}

/* =====================================================================
 * 지갑 등록 (기준선 잡기)
 * ===================================================================== */
async function baselineWallet(cid, addr) {
  try {
    const txs = await getTransfers(addr);
    const ids = txs.map((t) => t.txid).filter(Boolean);
    await resetSeen(cid, addr, ids);
    await setInitialized(cid, addr, true);
    return { ok: true, count: ids.length };
  } catch (e) {
    await resetSeen(cid, addr, []);
    await setInitialized(cid, addr, false);
    return { ok: false, count: 0 };
  }
}

async function registerWalletFromText(cid, text) {
  const raw = String(text || '').trim();
  const parts = raw.split(/\s+/);
  const addr = parts[0] || '';
  const alias = parts.slice(1).join(' ').trim();
  const res = await addWallet(cid, addr, alias);
  if (res.code === 'invalid') {
    return {
      code: res.code,
      num: 0,
      note:
        '❌ 주소 형식이 맞지 않습니다.\nT로 시작하는 34자리 트론 주소(TRC-20)만 등록할 수 있어요.\n예) <code>TQrY8tryqsYVnoNKN3rBBMKfMtpFbZJy6S</code>'
    };
  }
  if (res.code === 'duplicate') {
    return { code: res.code, num: res.num, note: `이미 <b>${res.num}번 지갑</b>으로 등록되어 있습니다.` };
  }
  if (res.code === 'full') {
    return {
      code: res.code,
      num: 0,
      note: `지갑은 최대 <b>${MAX_WALLETS}개</b>까지 등록할 수 있습니다.\n하나를 삭제한 뒤 다시 추가해 주세요.`
    };
  }
  const base = await baselineWallet(cid, addr);
  const note = base.ok
    ? `✅ <b>${res.num}번 지갑</b>으로 등록했습니다.\n· 기존 내역 ${base.count}건은 알리지 않고 기준선으로 잡았습니다. 지금부터 입출금을 알려 드려요.`
    : `✅ <b>${res.num}번 지갑</b>으로 등록했습니다.\n· 지금은 트론 API 응답이 없어, 첫 감시 때 기준선을 잡습니다. 그때까지는 알림이 오지 않아요.`;
  return { code: 'ok', num: res.num, note };
}

/* =====================================================================
 * 메시지 처리
 * ===================================================================== */
async function answerCallback(cbId, text, alert) {
  const params = { callback_query_id: cbId };
  if (text) params.text = text;
  if (alert) params.show_alert = true;
  try {
    await tg('answerCallbackQuery', params);
  } catch (e) {}
}

async function handleMessage(msg) {
  const chat = msg.chat || {};
  const cid = chat.id;
  if (cid === undefined || cid === null) return { handled: false };
  const text = String(msg.text || '').trim();
  let cmd = text ? text.split(/\s+/)[0].toLowerCase() : '';
  if (cmd.startsWith('/')) cmd = cmd.split('@')[0];

  if (cmd === '/start' || cmd === '/menu' || cmd === '/메뉴') {
    await pendingAddClear(cid);
    await calcModeClear(cid);
    await ensureUser(cid);
    await setNotify(cid, true);
    await clearReplyKeyboard(cid);
    await showMainMenu(cid);
    return { handled: true, action: 'start' };
  }

  if (cmd === '/id') {
    await showUi(
      cid,
      `🆔 이 채팅방 ID: <code>${cid}</code>\n· 지갑·알림은 이 ID의 채팅방에만 저장됩니다.`,
      mainInlineKeyboard((await getWallets(cid)).length)
    );
    return { handled: true, action: 'id' };
  }

  if (cmd === '/stop') {
    await ensureUser(cid);
    await setNotify(cid, false);
    await showUi(cid, '🔕 입출금 알림을 껐습니다.\n지갑은 그대로 두었으니 다시 받으려면 /start 를 눌러 주세요.', null);
    return { handled: true, action: 'stop' };
  }

  if (['/wallet', '/wallets', '/지갑', '/관리'].includes(cmd)) {
    await pendingAddClear(cid);
    await showWalletScreen(cid);
    return { handled: true, action: 'wallet' };
  }

  if (cmd === '/add' || cmd === '/추가') {
    await pendingAddClear(cid);
    const wallets = await getWallets(cid);
    if (wallets.length >= MAX_WALLETS) {
      await showWalletScreen(cid, null, `지갑이 이미 ${MAX_WALLETS}개입니다. 하나를 삭제한 뒤 추가해 주세요.`);
      return { handled: true, action: 'add-full' };
    }
    await pendingAddStart(cid);
    await sendAddPrompt(cid);
    return { handled: true, action: 'add-prompt' };
  }

  if (cmd === '/cancel' || cmd === '/취소') {
    const had = await pendingAddActive(cid);
    await pendingAddClear(cid);
    const prev = await kv(['GET', K.ui(cid)]);
    await showWalletScreen(cid, prev, had ? '취소했습니다.' : '취소할 입력이 없습니다.');
    return { handled: true, action: 'cancel' };
  }

  if (cmd === '/price' || cmd === '/시세' || normalizeMenu(text) === 'price') {
    await showPrice(cid);
    return { handled: true, action: 'price' };
  }

  if (cmd === '/balance' || cmd === '/잔액' || normalizeMenu(text) === 'balance') {
    await showBalance(cid);
    return { handled: true, action: 'balance' };
  }

  if (cmd === '/calc' || cmd === '/계산' || normalizeMenu(text) === 'calc') {
    const parts = text.split(/\s+/).length > 1 ? text.split(/\s+/) : null;
    if (parts) {
      const arg = text.slice(text.indexOf(parts[0]) + parts[0].length).trim();
      const [mode, value] = detectCalcInput(arg);
      if (value) {
        await calcModeClear(cid);
        const quote = await getQuote(true);
        await showUi(cid, buildCalcReply(mode, value, quote), calcInlineKeyboard(mode));
        return { handled: true, action: 'calc' };
      }
    }
    await showCalcPrompt(cid, null, 'krw');
    return { handled: true, action: 'calc-prompt' };
  }

  if (cmd === '/usdt' || cmd === '/테더' || cmd === '/tether' || cmd === '/calc2' || normalizeMenu(text) === 'calc2') {
    const head = text.split(/\s+/)[0] || '';
    const arg = text.slice(head.length).trim();
    if (arg) {
      const [mode, value] = detectCalcInput(arg, 'usdt');
      if (value) {
        await calcModeClear(cid);
        const quote = await getQuote(true);
        await showUi(cid, buildCalcReply(mode, value, quote), calcInlineKeyboard(mode));
        return { handled: true, action: 'calc2' };
      }
    }
    await showCalcPrompt(cid, null, 'usdt');
    return { handled: true, action: 'calc2-prompt' };
  }

  if (normalizeMenu(text) === 'wallet') {
    await showWalletScreen(cid);
    return { handled: true, action: 'wallet' };
  }

  if (cmd === '/통계' || cmd === '/stats') {
    /* 사장님 전용. 일반 회원에게는 아무 답도 하지 않습니다.
     * 단체방에서 보내면 단체방에는 아무것도 쓰지 않고 사장님 개인 채팅으로만 보냅니다.
     * (다른 회원 아이디·이름 목록이 단체방에 노출되지 않게) */
    if (!isAdmin(msg.from && msg.from.id)) return { handled: true, action: 'stats-denied' };
    await pendingAddClear(cid);
    await calcModeClear(cid);
    const target = !chat.type || chat.type === 'private' ? cid : Number(msg.from.id);
    await showStats(target);
    return { handled: true, action: 'stats' };
  }

  if (cmd === '/help' || cmd === '/도움') {
    await showUi(
      cid,
      '🤖 <b>사용법</b>\n\n' +
        `⚙️ 지갑 관리 — 내 지갑 최대 ${MAX_WALLETS}개 추가/삭제 (텔레그램에서 바로)\n` +
        '📊 실시간 시세 &amp; 김프 — 빗썸 USDT 시세 · 기준 환율 · 김프\n' +
        '👛 지갑 잔액 조회 — 내가 등록한 지갑의 USDT·TRX 잔액\n' +
        '🧮 원화 → 테더 — <code>/calc 100000</code> (금액만 보내도 됨)\n' +
        '💵 테더 → 원화 — <code>/usdt 2949</code> (수량만 보내도 됨)\n' +
        '· <code>2949 usdt</code>, <code>100 테더</code> 처럼 단위를 붙이면 자동으로 테더 → 원화\n' +
        '· 다른 사람과의 채팅에서 봇 이름만 치면(<code>@Mungge_bot</code>) 시세 카드가 뜹니다\n' +
        '/wallet — 지갑 관리 열기\n' +
        '/add — 지갑 추가 · /cancel — 입력 취소\n' +
        '/id — 이 채팅방 ID · /stop — 알림 끄기' +
        (isAdmin(msg.from && msg.from.id) ? '\n/통계 — 사장님 전용 이용 통계' : ''),
      mainInlineKeyboard((await getWallets(cid)).length)
    );
    return { handled: true, action: 'help' };
  }

  /* ---- 지갑 주소 입력 대기 중 ---- */
  if (await pendingAddActive(cid)) {
    if (text.startsWith('/')) {
      await pendingAddClear(cid);
      const prev = await kv(['GET', K.ui(cid)]);
      await showMainMenu(cid, prev, '지갑 추가를 취소했습니다.');
      return { handled: true, action: 'add-abort' };
    }
    const res = await registerWalletFromText(cid, text);
    if (res.code === 'invalid') {
      const prev = await kv(['GET', K.ui(cid)]);
      await sendAddPrompt(cid, res.note + '\n\n다시 보내 주시거나 /cancel 로 취소하세요.', prev);
      return { handled: true, action: 'add-invalid' };
    }
    await pendingAddClear(cid);
    const prev = await kv(['GET', K.ui(cid)]);
    if (res.code === 'ok') await tryDeleteUserMessage(cid, msg.message_id);
    await showWalletScreen(cid, prev, res.note);
    return { handled: true, action: 'add-' + res.code };
  }

  /* ---- 금액/수량 → 계산기 ---- */
  const pendingMode = await calcModeGet(cid);
  const [mode, value] = detectCalcInput(text, pendingMode);
  if (value) {
    await calcModeClear(cid);
    const quote = await getQuote(true);
    await showUi(cid, buildCalcReply(mode, value, quote), calcInlineKeyboard(mode));
    return { handled: true, action: 'calc-auto' };
  }

  /* ---- 주소만 보낸 경우 ---- */
  const first = text.split(/\s+/)[0] || '';
  if (first && ADDR_RE.test(first)) {
    const res = await registerWalletFromText(cid, text);
    if (res.code === 'ok') await tryDeleteUserMessage(cid, msg.message_id);
    await showWalletScreen(cid, null, res.note);
    return { handled: true, action: 'addr-' + res.code };
  }

  if (text) {
    await showUi(cid, '아래 버튼을 눌러 주세요.', mainInlineKeyboard((await getWallets(cid)).length));
    return { handled: true, action: 'fallback' };
  }
  return { handled: false };
}

async function handleCallback(cb) {
  const data = String(cb.data || '').trim();
  const msg = cb.message || {};
  const chat = msg.chat || {};
  const cid = chat.id;
  const messageId = msg.message_id;
  const cbId = cb.id;
  if (cid === undefined || cid === null) {
    await answerCallback(cbId);
    return { handled: false };
  }
  await ensureUser(cid);

  if (data === 'm:home') {
    await answerCallback(cbId);
    await showMainMenu(cid, messageId);
  } else if (data === 'm:wallet') {
    await answerCallback(cbId);
    await showWalletScreen(cid, messageId);
  } else if (data === 'm:price') {
    await answerCallback(cbId);
    await showPrice(cid, messageId);
  } else if (data === 'm:bal') {
    await answerCallback(cbId);
    await showBalance(cid, messageId);
  } else if (data === 'm:calc') {
    await answerCallback(cbId);
    await showCalcPrompt(cid, messageId, 'krw');
  } else if (data === 'm:calc2') {
    await answerCallback(cbId);
    await showCalcPrompt(cid, messageId, 'usdt');
  } else if (data === 'a:price') {
    await answerCallback(cbId);
    await showPrice(cid);
  } else if (data === 's:stats') {
    if (!isAdmin(cb.from && cb.from.id)) {
      await answerCallback(cbId);
      return { handled: true, action: 'stats-denied' };
    }
    await answerCallback(cbId);
    /* 단체방 메시지를 통계로 바꾸지 않습니다 — 사장님 개인 채팅에만 새로 보냅니다. */
    if (chat.type && chat.type !== 'private') await showStats(Number(cb.from.id));
    else await showStats(cid, messageId);
  } else if (data === 'w:add') {
    const wallets = await getWallets(cid);
    if (wallets.length >= MAX_WALLETS) {
      await answerCallback(cbId, `지갑이 이미 ${MAX_WALLETS}개입니다.`, true);
      await showWalletScreen(cid, messageId, '하나를 삭제한 뒤 추가해 주세요.');
      return { handled: true, action: 'w:full' };
    }
    await pendingAddStart(cid);
    await answerCallback(cbId, '주소를 채팅으로 보내 주세요');
    await sendAddPrompt(cid);
  } else if (data === 'w:full') {
    await answerCallback(cbId, `지갑은 최대 ${MAX_WALLETS}개까지 등록할 수 있습니다.`, true);
  } else if (data === 'w:cancel') {
    await pendingAddClear(cid);
    await answerCallback(cbId, '취소했습니다.');
    await showWalletScreen(cid, messageId, '취소했습니다.');
  } else if (data.startsWith('w:del:')) {
    const num = data.split(':').pop();
    const removed = await removeWallet(cid, num);
    if (!removed) {
      await answerCallback(cbId, '이미 삭제되었거나 없는 번호입니다.', true);
      await showWalletScreen(cid, messageId);
      return { handled: true, action: 'w:del-miss' };
    }
    await pendingAddClear(cid);
    const label = `${num}번 지갑` + (removed.alias ? ` (${removed.alias})` : '');
    await answerCallback(cbId, `${label} 삭제 완료`);
    await showWalletScreen(cid, messageId, `🗑️ ${esc(label)} <code>${shortAddr(removed.address)}</code> 을(를) 삭제했습니다.`);
  } else {
    await answerCallback(cbId);
  }
  return { handled: true, action: data };
}

/* =====================================================================
 * 인라인 쿼리 (다른 사람과의 대화 중 시세·계산)
 *   - 개인 지갑·잔액 정보는 절대 넣지 않습니다. 시세와 계산 결과만.
 * ===================================================================== */
function inlinePriceLine(quote) {
  const parts = [];
  if (quote.usdt_krw) parts.push(`빗썸 ${fmtKrw(quote.usdt_krw)}원`);
  if (quote.usd_krw) parts.push(`기준 ${quote.usd_krw.toFixed(2)}원`);
  const k = kimchiPct(quote);
  if (k !== null) parts.push(`김프 ${pctStr(k)}`);
  return parts.join(' · ') || '시세 조회 실패';
}

function inlineResults(q, quote) {
  const results = [];
  const k = kimchiPct(quote);
  const priceTitle =
    '📊 ' +
    (quote.usdt_krw ? `빗썸 USDT ${fmtKrw(quote.usdt_krw)}원` : 'USDT 시세') +
    (k !== null ? ` · 김프 ${pctStr(k)}` : '');

  results.push({
    type: 'article',
    id: 'price-' + (quote.usdt_krw || '0') + '-' + (quote.usd_krw || '0'),
    title: priceTitle.slice(0, 90),
    description: (inlinePriceLine(quote) + ' · ' + quote.at.slice(5, 16) + ' 기준').slice(0, 120),
    input_message_content: {
      message_text: buildPrice(quote),
      parse_mode: 'HTML',
      disable_web_page_preview: true
    },
    reply_markup: { inline_keyboard: [[btn('📊 실시간 시세', null, 'https://t.me/Mungge_bot?start=price')]] }
  });

  const raw = String(q || '').trim();
  if (!raw) return results;

  const hasNumber = /[0-9]/.test(raw);
  if (!hasNumber) return results;

  const usdtUnit = parseUsdtAmount(raw);
  const krwVal = parseKrwAmount(raw);
  const plain = parseUsdtPlain(raw);
  const isKrwWord = looksLikeKrwText(raw);

  const addKrw = (amount) => {
    const usdtByBithumb = quote.usdt_krw ? amount / quote.usdt_krw : null;
    const usdtByBase = quote.usd_krw ? amount / quote.usd_krw : null;
    const title =
      '🧮 ' +
      fmtKrw(amount) +
      '원 → ' +
      (usdtByBithumb !== null
        ? fmtUsdt2(usdtByBithumb) + ' USDT'
        : usdtByBase !== null
        ? fmtUsdt2(usdtByBase) + ' USDT'
        : '시세 조회 실패');
    results.push({
      type: 'article',
      id: 'krw-' + amount,
      title: title.slice(0, 90),
      description: (inlinePriceLine(quote) + ' · 원화 → 테더').slice(0, 120),
      input_message_content: { message_text: buildCalc(amount, quote), parse_mode: 'HTML', disable_web_page_preview: true }
    });
  };

  const addUsdt = (qty) => {
    const byBithumb = quote.usdt_krw ? qty * quote.usdt_krw : null;
    const byBase = quote.usd_krw ? qty * quote.usd_krw : null;
    const title =
      '💵 ' +
      (Number.isInteger(qty) ? fmtKrw(qty) : fmtUsdt(qty)) +
      ' 테더 → ' +
      (byBithumb !== null ? fmtKrw(byBithumb) + '원' : byBase !== null ? fmtKrw(byBase) + '원' : '시세 조회 실패');
    results.push({
      type: 'article',
      id: 'usdt-' + qty,
      title: title.slice(0, 90),
      description: (inlinePriceLine(quote) + ' · 테더 → 원화').slice(0, 120),
      input_message_content: {
        message_text: buildCalcUsdt(qty, quote),
        parse_mode: 'HTML',
        disable_web_page_preview: true
      }
    });
  };

  if (usdtUnit) {
    addUsdt(usdtUnit);
    addKrw(Math.round(usdtUnit));
  } else if (krwVal !== null && isKrwWord) {
    addKrw(krwVal);
    addUsdt(plain || krwVal);
  } else if (plain) {
    /* 단위 없는 숫자: 원화로도, 테더로도 보여 줍니다 */
    addKrw(Math.round(plain));
    addUsdt(plain);
  } else if (krwVal !== null) {
    addKrw(krwVal);
  }
  return results.slice(0, 4);
}

async function handleInlineQuery(iq) {
  const id = iq.id;
  const q = String(iq.query || '').trim();
  let quote;
  try {
    quote = await getQuote(false);
  } catch (e) {
    quote = { usdt_krw: null, usd_krw: null, at: kstStr(), errors: [String(e.message)] };
  }
  let results = [];
  try {
    results = inlineResults(q, quote);
  } catch (e) {
    results = [];
  }
  await tg('answerInlineQuery', {
    inline_query_id: id,
    results,
    cache_time: 10,
    is_personal: false
  });
  return { handled: true, action: 'inline', results: results.length };
}

/* =====================================================================
 * 웹훅 진입점
 * ===================================================================== */
async function handleUpdate(update) {
  if (!update || typeof update !== 'object') return { handled: false };
  if (update.inline_query) {
    try {
      await recordInlineUse();
    } catch (e) {}
    return handleInlineQuery(update.inline_query);
  }
  if (update.callback_query) {
    const cb = update.callback_query;
    try {
      const cid = (cb.message && cb.message.chat && cb.message.chat.id) || (cb.from && cb.from.id);
      await recordUse(cb.from, cid);
    } catch (e) {}
    return handleCallback(cb);
  }
  if (update.message) {
    const msg = update.message;
    try {
      await recordUse(msg.from, msg.chat && msg.chat.id);
    } catch (e) {}
    return handleMessage(msg);
  }
  return { handled: false };
}

/* =====================================================================
 * 입출금 감시 (cron/ scheduled-action 이 1분마다 호출)
 * ===================================================================== */
/* 웹훅이 지워졌으면(예: PC판 봇을 다시 켜면 그 봇이 deleteWebhook 을 부릅니다) 다시 겁니다.
 * 24시간 서버가 주인이 되도록 5분마다 스스로 확인합니다. */
async function ensureWebhook() {
  try {
    const info = await tg('getWebhookInfo', {});
    if (info && info.url === WEBHOOK_URL) return { webhook: 'ok', pending: info.pending_update_count || 0 };
    const params = { url: WEBHOOK_URL, allowed_updates: ALLOWED_UPDATES, max_connections: 40 };
    if (WEBHOOK_SECRET) params.secret_token = WEBHOOK_SECRET;
    await tg('setWebhook', params);
    return { webhook: 'restored', previous: (info && info.url) || '' };
  } catch (e) {
    return { webhook: 'error', error: String((e && e.message) || e).slice(0, 120) };
  }
}

async function pollOnce(options) {
  const opts = options || {};
  const budgetMs = opts.budgetMs || 50000;
  const started = Date.now();
  const targets = await watchTargets();
  const summary = { wallets: Object.keys(targets).length, alerts: 0, errors: [], detail: [] };
  let quote = null;

  for (const key of Object.keys(targets)) {
    if (Date.now() - started > budgetMs) {
      summary.errors.push('시간 예산 초과로 남은 지갑은 다음 차례로 넘깁니다.');
      break;
    }
    const item = targets[key];
    const addr = item.address;
    const cids = item.chats;
    let txs;
    try {
      txs = await getTransfers(addr);
    } catch (e) {
      summary.errors.push(`${shortAddr(addr)}: ${String(e.message).slice(0, 100)}`);
      summary.detail.push({ address: shortAddr(addr), error: true });
      continue;
    }
    const idsNow = [];
    for (const t of txs) if (t.txid && !idsNow.includes(t.txid)) idsNow.push(t.txid);

    for (const cid of cids) {
      const entry = await watchEntry(cid, addr);
      if (!entry.initialized) {
        await resetSeen(cid, addr, idsNow);
        await setInitialized(cid, addr, true);
        summary.detail.push({ chat: cid, address: shortAddr(addr), baseline: idsNow.length });
        continue;
      }
      const known = new Set(entry.seen);
      const freshIds = new Set();
      let fresh = [];
      for (const t of txs) {
        if (!t.txid || known.has(t.txid) || freshIds.has(t.txid)) continue;
        freshIds.add(t.txid);
        fresh.push(t);
      }
      fresh.sort((a, b) => (a.ts || 0) - (b.ts || 0));
      let skipIds = [];
      if (fresh.length > MAX_TX_PER_CYCLE) {
        skipIds = fresh.slice(0, fresh.length - MAX_TX_PER_CYCLE).map((t) => t.txid);
        fresh = fresh.slice(fresh.length - MAX_TX_PER_CYCLE);
      }
      if (fresh.length && !quote) {
        try {
          quote = await getQuote(true);
        } catch (e) {
          quote = null;
        }
      }
      const wallets = await getWallets(cid);
      const label = walletLabel(wallets, addr);
      for (const tx of fresh) {
        const text = buildAlert(addr, tx, quote, label);
        try {
          await tg('sendMessage', {
            chat_id: cid,
            text,
            parse_mode: 'HTML',
            disable_web_page_preview: true,
            reply_markup: alertKeyboard(tx.txid)
          });
          summary.alerts += 1;
          const dir = String(tx.to || '').toLowerCase() === addr.toLowerCase() ? '입금' : '출금';
          summary.detail.push({ chat: cid, address: shortAddr(addr), dir, amount: tx.amount, txid: tx.txid.slice(0, 16) });
        } catch (e) {
          summary.errors.push(`알림 발송 실패(${cid}): ${String(e.message).slice(0, 80)}`);
        }
        await markSeen(cid, addr, [tx.txid]);
      }
      if (skipIds.length) await markSeen(cid, addr, skipIds);
    }
  }
  Object.assign(summary, await ensureWebhook());
  summary.ms = Date.now() - started;
  return summary;
}

function secretOk(provided, expected) {
  if (!expected) return false;
  const a = Buffer.from(String(provided || ''));
  const b = Buffer.from(String(expected));
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(a, b);
  } catch (e) {
    return false;
  }
}

function kvLastError() {
  return lastKvError;
}

/* =====================================================================
 * 사장님 전용 이용 통계
 *   - 봇 메시지/버튼 이용 때마다 chat_id·username·first_name·KST 시각 기록
 *   - 인라인 쿼리는 chat 없이 from 만 오므로 횟수만 셉니다
 *   - 지갑은 "전체 등록 지갑 수"만 노출하고 주소·잔액은 절대 담지 않습니다
 * ===================================================================== */
function isAdmin(id) {
  return Number(id) === ADMIN_ID && Number.isFinite(ADMIN_ID);
}

function kstDay(offsetDays) {
  const d = kstDate(Date.now() + (Number(offsetDays) || 0) * 86400000);
  return d.toISOString().slice(0, 10);
}

function personName(from) {
  return String((from && from.first_name) || '').trim().slice(0, 40);
}

/* 봇 이용 1건 기록 (같은 사람이 여러 번 써도 사람 수는 Set 이 알아서 셉니다) */
async function recordUse(from, chatId) {
  if (!from || from.is_bot || from.id === undefined || from.id === null) return false;
  const uid = String(from.id);
  const cid = chatId === undefined || chatId === null ? uid : String(chatId);
  const info = JSON.stringify({
    id: uid,
    chat: cid,
    username: from.username ? '@' + String(from.username).slice(0, 32) : '',
    name: personName(from),
    at: kstStr()
  });
  await Promise.all([
    kv(['SADD', K.uvAll, uid]),
    kv(['SADD', K.uvDay(kstDay(0)), uid]),
    kv(['LPUSH', K.recent, info]),
    kv(['LTRIM', K.recent, '0', String(RECENT_KEEP - 1)])
  ]);
  return true;
}

/* 인라인 쿼리 1건 기록 */
async function recordInlineUse() {
  await Promise.all([
    kv(['INCR', K.iqDay(kstDay(0))]),
    kv(['INCR', K.iqTotal])
  ]);
  return true;
}

function countNum(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function parseRecent(raw) {
  const out = [];
  if (!Array.isArray(raw)) return out;
  for (const line of raw) {
    if (typeof line !== 'string') continue;
    try {
      const o = JSON.parse(line);
      if (o && o.id !== undefined && o.id !== null) out.push(o);
    } catch (e) {}
  }
  return out;
}

/* 최근 목록은 LPUSH 라 앞쪽이 가장 최근 — 같은 사람은 첫 줄(최근 시각)만 남깁니다. */
function recentUnique(list, limit) {
  const seen = new Set();
  const out = [];
  for (const it of list) {
    const id = String(it.id);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(it);
    if (out.length >= limit) break;
  }
  return out;
}

async function countWallets(cids) {
  if (!cids.length) return 0;
  const counts = await Promise.all(
    cids.map(async (cid) => {
      try {
        return (await getWallets(cid)).length;
      } catch (e) {
        return 0;
      }
    })
  );
  let total = 0;
  for (const n of counts) total += Number(n) || 0;
  return total;
}

function statsKeyboard() {
  return { inline_keyboard: [[btn('🔄 새로고침', 's:stats'), btn('🏠 메인으로', 'm:home')]] };
}

async function buildStatsScreen() {
  const today = kstDay(0);
  const [todayUv, uvAll, iqToday, iqTotal, recentRaw, members] = await Promise.all([
    kv(['SCARD', K.uvDay(today)]),
    kv(['SMEMBERS', K.uvAll]),
    kv(['GET', K.iqDay(today)]),
    kv(['GET', K.iqTotal]),
    kv(['LRANGE', K.recent, '0', '99']),
    getUsers()
  ]);

  /* 누적 이용자 = 이 통계로 기록된 사람 ∪ 기존 usdt:users 회원 */
  const everybody = new Set((Array.isArray(members) ? members : []).map(String));
  for (const u of Array.isArray(uvAll) ? uvAll : []) everybody.add(String(u));
  const wallets = await countWallets(Array.from(everybody));
  const recent = recentUnique(parseRecent(recentRaw), RECENT_SHOW);

  const lines = ['📊 <b>@Mungge_bot 이용 통계</b>', '━━━━━━━━━━━━━━'];
  lines.push(`👥 오늘 이용자: <b>${fmtKrw(countNum(todayUv))}명</b>`);
  lines.push(`👥 누적 이용자: <b>${fmtKrw(everybody.size)}명</b>`);
  lines.push(`🔎 오늘 인라인 쿼리: <b>${fmtKrw(countNum(iqToday))}회</b>`);
  lines.push(`🔎 누적 인라인 쿼리: <b>${fmtKrw(countNum(iqTotal))}회</b>`);
  lines.push(`👛 전체 등록 지갑: <b>${fmtKrw(wallets)}개</b>`);
  lines.push('');
  lines.push('🕐 <b>최근 이용자</b> (KST · 최근 10명)');
  if (!recent.length) {
    lines.push('· 아직 기록이 없습니다.');
  } else {
    recent.forEach((it, i) => {
      const who = it.username ? String(it.username) : String(it.id);
      const nm = it.name ? ` (${esc(it.name)})` : '';
      const at = String(it.at || '').slice(5, 16);
      lines.push(`${i + 1}. ${esc(who)}${nm} · ${at}`);
    });
  }
  lines.push('');
  lines.push('🔒 지갑 주소·잔액은 표시하지 않습니다.');
  lines.push('🕒 ' + kstStr());
  return lines.join('\n');
}

async function showStats(cid, messageId) {
  return showUi(cid, await buildStatsScreen(), statsKeyboard(), messageId);
}

/* 운영 현황 (회원 수·등록 지갑 수). 개인정보는 담지 않습니다. */
async function stats() {
  const users = await getUsers();
  let wallets = 0;
  const perUser = [];
  for (const cid of users) {
    const list = await getWallets(cid);
    wallets += list.length;
    perUser.push({ chat: cid, wallets: list.length, notify: await notifyEnabled(cid) });
  }
  return { users: users.length, wallets, perUser, kv_error: lastKvError || '' };
}

/* 회원 한 명의 저장 데이터를 모두 지웁니다 (본인 요청 시 / 점검용 정리). */
async function forgetUser(cid) {
  const id = String(cid);
  const keys = [K.user(id), K.wallets(id), K.ui(id), K.pending(id), K.calc(id)];
  let cursor = '0';
  const prefix = `usdt:watch:${id}:`;
  for (let i = 0; i < 20; i++) {
    const res = await kv(['SCAN', cursor, 'MATCH', prefix + '*', 'COUNT', '100']);
    if (!Array.isArray(res)) break;
    cursor = String(res[0]);
    for (const k of res[1] || []) keys.push(k);
    if (cursor === '0') break;
  }
  let removed = 0;
  for (const k of keys) {
    const n = await kv(['DEL', k]);
    if (Number(n) > 0) removed += 1;
  }
  await kv(['SREM', K.users, id]);
  return { chat: id, removed };
}

/* 시세 조회 점검 — 봇이 실제로 보여 줄 시세 화면을 그대로 돌려줍니다. */
async function quoteProbe() {
  const q = await getQuote(true);
  return {
    usdt_krw: q.usdt_krw,
    usdt_change_pct: q.usdt_change_pct,
    usd_krw: q.usd_krw,
    usd_src: q.usd_src,
    trx_krw: q.trx_krw,
    kimchi_pct: kimchiPct(q),
    at: q.at,
    errors: q.errors,
    price_text: buildPrice(q)
  };
}

/* Redis 연결 점검 (시크릿을 아는 사람만) */
async function kvProbe() {
  const out = { host: '', set: '', get: '', error: '' };
  try {
    out.host = new URL(KV_URL).host;
  } catch (e) {}
  const token = String(Date.now());
  try {
    const r1 = await fetch(KV_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${KV_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(['SET', 'usdt:probe', token, 'EX', '120'])
    });
    out.set = `HTTP ${r1.status} ${(await r1.text()).slice(0, 120)}`;
    const r2 = await fetch(KV_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${KV_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(['GET', 'usdt:probe'])
    });
    out.get = `HTTP ${r2.status} ${(await r2.text()).slice(0, 120)}`;
  } catch (e) {
    out.error = String((e && e.message) || e).slice(0, 160);
  }
  return out;
}

module.exports = {
  handleUpdate,
  handleInlineQuery,
  pollOnce,
  ensureWebhook,
  secretOk,
  stats,
  kvProbe,
  quoteProbe,
  forgetUser,
  kvLastError,
  WEBHOOK_SECRET,
  POLL_SECRET,
  BOT_TOKEN,
  ADMIN_ID,
  isAdmin,
  buildStatsScreen,
  recordUse,
  recordInlineUse,
  kvReady,
  /* 테스트용 내부 함수 */
  __test: {
    fmtKrw,
    fmtUsdt,
    fmtDiffKrw,
    shortAddr,
    parseKrwAmount,
    parseUsdtAmount,
    parseUsdtPlain,
    looksLikeKrwText,
    detectCalcInput,
    normalizeMenu,
    buildPrice,
    buildCalc,
    buildCalcUsdt,
    buildAlert,
    buildMainMenu,
    buildWalletScreen,
    buildBalanceScreen,
    inlineResults,
    addressOk,
    kimchiPct,
    pctStr,
    getQuote,
    getTransfers,
    getBalance,
    getWallets,
    addWallet,
    removeWallet,
    watchTargets,
    markSeen,
    watchEntry,
    setInitialized,
    resetSeen,
    handleMessage,
    handleUpdate,
    handleCallback,
    recordUse,
    recordInlineUse,
    buildStatsScreen,
    statsKeyboard,
    recentUnique,
    parseRecent,
    kstDay,
    K
  }
};
