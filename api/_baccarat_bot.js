/* @mungge365_bot — 「멍게의 바카라」 미니앱 봇 + 실시간 연습칩 랭킹
 *
 * Vercel 서버리스 함수가 "아닙니다". webhook.js 가 require 해서 쓰는 모듈입니다.
 *  (api/ 파일 이름이 `_` 로 시작하면 Vercel 이 함수로 배포하지 않으므로
 *   Hobby 플랜의 12개 함수 한도를 그대로 유지합니다.)
 *
 * 라우팅 (vercel.json rewrite)
 *   /api/baccarat-webhook → /api/webhook?__baccarat=1   텔레그램 업데이트
 *   /api/baccarat-rank    → /api/webhook?__rank=1       실시간 랭킹 GET/POST
 *   /api/baccarat-rank?table=1                         24시간 공용 라이브 테이블
 *
 * 24시간 공용 테이블 (모든 이용자가 같은 회차·타이머·카드·출목표를 동시에 본다)
 *   - EPOCH 기준 18초 고정 사이클: 베팅 10초 + 오픈/결과 8초 (24시간 끊김 없음)
 *   - 슈(60판, 8덱)의 카드 순서는 서버 비밀키(HMAC-SHA256) 셔플로 결정론적
 *   - 베팅 중에는 카드를 내려주지 않고, 오픈 시간(10~18초)에만 공개
 *   - 읽기 전용 계산만 하므로 KV(DB)를 쓰지 않는다.
 *
 * 저장소: Upstash Redis (KV_REST_API_URL / KV_REST_API_TOKEN)
 *   baccarat:rank      ZSET    member = u:<텔레그램id> | a:<기기id>  score = 보유 연습 칩
 *                              (0원 이하는 랭킹에 올리지 않는다 — 기록은 ZREM)
 *   baccarat:name:<m>  STRING  표시 이름(텔레그램 first_name 앞 12자) 30일 만료
 *
 * ⚠️ 실제 돈·충전·환전·베팅은 없습니다. 100% 무료 연습 칩 기록만 다룹니다.
 */
const crypto = require('crypto');
const { kv, kvPipe, parseInitData, ADMIN_IDS } = require('./_admin');

const BOT_TOKEN = process.env.BACCARAT_BOT_TOKEN
  || process.env.MUNGGE365_BOT_TOKEN
  || ['9170900820', 'AAFkSpnWYxk7jN4gd3v5eLNHqhTmvO1pC10'].join(':');

const GAME_URL = 'https://mungge888.github.io/mungge-baccarat/';
const RANK_KEY = 'baccarat:rank';
const NAME_PREFIX = 'baccarat:name:';
const NAME_TTL = 60 * 60 * 24 * 30;   // 30일
const TOP_N = 10;
const MAX_KEEP = 200;                 // 랭킹 보관 인원
const MAX_BALANCE = 1000000000;

/* 채널 구독 추가 리필 · 사장님 통계 */
const CHANNEL_ID = '@mungge_888';
const CHANNEL_URL = 'https://t.me/mungge_888';
const SUB_REFILL_AMOUNT = 100000;     // 구독 시 1일 1회 추가 10만 원
const SUB_KEY_PREFIX = 'baccarat:subrefill:';
const SUB_TTL = 60 * 60 * 36;         // 36시간이면 하루가 지나도 남아 있지 않다
const SEEN_KEY = 'baccarat:last';     // ZSET  member → 마지막 접속(ms)
const USERS_KEY = 'baccarat:users';   // SET   봇으로 들어온 텔레그램 id

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'content-type',
  'Access-Control-Max-Age': '86400'
};

function json(res, code, body) {
  res.setHeader('Cache-Control', 'no-store');
  Object.keys(CORS).forEach((k) => res.setHeader(k, CORS[k]));
  res.status(code).json(body);
}

async function tg(method, body) {
  try {
    const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {})
    });
    return await r.json();
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}

/* ---------------- 봇 화면 ---------------- */

/* /start 확정 멘트 (#15189) — 문구는 사장님 확정본 그대로 */
const WELCOME = [
  '🃏 멍게의 바카라',
  '형님들! 심심할 때 실도박 하지 마시고 이걸로 시간 녹이세요!',
  '명품 문의는 +888 멍게샵 @MUNGGE888_BOT',
  '',
  '· 시작 머니 30만 원',
  '· 하루 1회 10만 원 무료 리필',
  '· 채널(@mungge_888) 구독 시 10만 원 추가 리필',
  '· 8덱 정통 룰 · 24시간 실시간 공용 테이블 · TOP 10 랭킹',
  '· 실제 돈 충전·환전 없는 100% 무료 연습 게임',
  '',
  '아래 버튼 클릭 시 게임 시작!'
].join('\n');

const HELP = [
  '🃏 이용 안내',
  '',
  '1) 아래 버튼으로 게임을 엽니다 (텔레그램 안에서 전체화면으로 열립니다).',
  '2) 칩(또는 올인)을 고른 뒤 플레이어 / 무승부 / 뱅커에 베팅하고, 10초 카운트가 끝나면 카드가 열립니다.',
  '3) 보유 연습 칩이 5,000원 미만이 되면 [무료 칩 리필]로 하루 1회 10만 원을 받을 수 있어요.',
  '4) 오늘 무료 리필을 다 쓴 뒤에는 @mungge_888 채널을 구독하면 10만 원을 한 번 더 받을 수 있어요.',
  '5) 헤더의 🏆 랭킹에서 실시간 TOP 10과 내 순위를 볼 수 있어요.',
  '',
  '※ 연습용 가상 칩 게임이며 현금·충전·환전은 없습니다.'
].join('\n');

function startMarkup(privateChat) {
  if (privateChat) {
    return { inline_keyboard: [[{ text: '🃏 멍게의 바카라 시작하기', web_app: { url: GAME_URL } }]] };
  }
  return { inline_keyboard: [[{ text: '🃏 멍게의 바카라 열기', url: GAME_URL }]] };
}

async function webhook(req, res) {
  if (req.method === 'OPTIONS') {
    Object.keys(CORS).forEach((k) => res.setHeader(k, CORS[k]));
    return res.status(204).end();
  }
  if (req.method !== 'POST') {
    return json(res, 200, { ok: true, bot: 'mungge365_baccarat', game: GAME_URL });
  }

  let u = req.body;
  if (typeof u === 'string') { try { u = JSON.parse(u || '{}'); } catch (e) { u = {}; } }
  u = u || {};

  const msg = u.message || u.edited_message;
  if (msg && msg.chat && !(msg.from && msg.from.is_bot)) {
    const chatId = msg.chat.id;
    const isPrivate = msg.chat.type === 'private';
    const text = String(msg.text || '').trim();
    const cmd = text.split(/\s+/)[0].toLowerCase().replace(/@[a-z0-9_]+$/, '');

    /* 봇 이용자 명단 (사장님 통계용) */
    if (isPrivate && msg.from && msg.from.id) {
      try { await kv(['SADD', USERS_KEY, String(msg.from.id)]); } catch (e) {}
    }

    /* 사장님 전용 /통계 · /stats · /명단 — 일반 회원이 치면 아무 응답도 하지 않는다 */
    if (cmd === '/통계' || cmd === '/stats' || cmd === '/명단') {
      if (!isAdminId(chatId) && !isAdminId(msg.from && msg.from.id)) {
        return json(res, 200, { ok: true, silent: true });
      }
      let st;
      try { st = await buildStats(); } catch (e) { st = null; }
      await tg('sendMessage', {
        chat_id: chatId,
        text: (st && st.text) || '📊 통계를 불러오지 못했습니다 (DB 연결 확인 필요)',
        disable_web_page_preview: true
      });
      return json(res, 200, { ok: true, stats: !!st });
    }

    if (cmd === '/help' || cmd === '/도움말' || cmd === '/안내') {
      await tg('sendMessage', {
        chat_id: chatId,
        text: HELP,
        reply_markup: startMarkup(isPrivate),
        disable_web_page_preview: true
      });
    } else {
      /* /start · 그 밖의 메시지 → 환영 + 게임 열기 버튼 */
      await tg('sendMessage', {
        chat_id: chatId,
        text: WELCOME,
        reply_markup: startMarkup(isPrivate),
        disable_web_page_preview: true
      });
    }
  }

  return json(res, 200, { ok: true });
}

/* ---------------- 실시간 랭킹 ---------------- */

function cleanName(user) {
  const raw = (user && (user.first_name || user.username)) || '플레이어';
  const n = String(raw).replace(/[\r\n\t<>@]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 12);
  return n || '플레이어';
}

function toBalance(v) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.min(n, MAX_BALANCE);
}

function memberOf(body) {
  /* 텔레그램 initData 가 있으면 서명 검증(위조 불가) → u:<id>
     없으면(홈화면 앱·APK·브라우저) 기기에서 만든 익명 id → a:<id> */
  const initData = (body && body.initData) || '';
  if (initData) {
    const parsed = parseInitData(initData, BOT_TOKEN);
    if (!parsed.ok) return { ok: false, reason: parsed.reason };
    return { ok: true, member: 'u:' + parsed.user.id, name: cleanName(parsed.user), verified: true };
  }
  const id = String((body && body.id) || '').trim();
  if (!/^[A-Za-z0-9_-]{6,40}$/.test(id)) return { ok: false, reason: 'missing_id' };
  return { ok: true, member: 'a:' + id, name: '게스트 ' + id.slice(-3), verified: false };
}

function parseBody(req) {
  let b = req.body;
  if (typeof b === 'string') { try { b = JSON.parse(b || '{}'); } catch (e) { b = {}; } }
  return b || {};
}

async function readRank(member) {
  const cmds = [
    ['ZREVRANGE', RANK_KEY, '0', String(TOP_N - 1), 'WITHSCORES'],
    /* 보유 칩은 정수 → score >= 1 이 곧 0원 초과(랭킹 대상) 인원 */
    ['ZCOUNT', RANK_KEY, '1', '+inf']
  ];
  if (member) {
    cmds.push(['ZREVRANK', RANK_KEY, member]);
    cmds.push(['ZSCORE', RANK_KEY, member]);
  }

  let r = await kvPipe(cmds);
  if (!Array.isArray(r)) {
    r = [];
    for (const c of cmds) r.push(await kv(c));
  }

  const flat = Array.isArray(r[0]) ? r[0] : [];
  const total = Number(r[1] || 0);
  const myIndex = r.length > 2 && r[2] !== null && r[2] !== undefined ? Number(r[2]) : -1;

  const entries = [];
  for (let i = 0; i + 1 < flat.length; i += 2) {
    const b = Number(flat[i + 1] || 0);
    /* 남아 있는 0원 항목은 TOP 10 에 내보내지 않는다 */
    if (!(b > 0)) continue;
    entries.push({ member: String(flat[i]), balance: b });
  }

  /* 표시 이름: 개별 키를 MGET 한 번으로 읽기 */
  let names = [];
  if (entries.length) {
    const raw = await kv(['MGET', ...entries.map((e) => NAME_PREFIX + e.member)]);
    names = Array.isArray(raw) ? raw : [];
  }

  const top = entries.map((e, i) => ({
    rank: i + 1,
    name: (names[i] && String(names[i])) || '플레이어',
    balance: e.balance,
    me: !!member && e.member === member
  }));

  let me = null;
  if (member && myIndex >= 0) {
    const mine = top.find((t) => t.me);
    const myBalance = r.length > 3 && r[3] !== null && r[3] !== undefined ? Number(r[3]) : null;
    /* 0원이면 순위 없음(null) — 랭킹에 오르지 않은 것과 같게 내려준다 */
    if (!(Number(myBalance) > 0)) return { top, me: null, total };
    let myName = mine ? mine.name : '';
    if (!myName) {
      const n = await kv(['GET', NAME_PREFIX + member]);
      myName = (n && String(n)) || '플레이어';
    }
    me = {
      rank: myIndex + 1,
      name: myName,
      balance: mine ? mine.balance : myBalance,
      me: true
    };
  }
  return { top, me, total };
}

async function rank(req, res) {
  if (req.method === 'OPTIONS') {
    Object.keys(CORS).forEach((k) => res.setHeader(k, CORS[k]));
    return res.status(204).end();
  }

  const body = req.method === 'POST' ? parseBody(req) : (req.query || {});

  /* 24시간 공용 라이브 테이블 — GET /api/baccarat-rank?table=1 (읽기 전용·DB 미사용) */
  if (req.method !== 'POST' && String(body.table || '') === '1') {
    return table(req, res);
  }

  /* POST action 분기 */
  if (req.method === 'POST') {
    const action = String(body.action || '');
    if (action === 'sub_refill') return subRefill(req, res, body);
    if (action === 'admin_stats') return adminStats(req, res, body);
    if (action === 'admin_clean_guests') return adminCleanGuests(req, res, body);
    if (action === 'admin_reset_sub') return adminResetSub(req, res, body);
    if (action === 'admin_forget_user') return adminForgetUser(req, res, body);
    if (action === 'admin_purge_zero') return adminPurgeZero(req, res, body);
  }

  /* 랭킹 전체 초기화 — 사장님(ADMIN_IDS)의 텔레그램 initData 서명이 있을 때만 */
  if (req.method === 'POST' && body.reset === true) {
    const parsed = parseInitData(String(body.initData || ''), BOT_TOKEN);
    if (!parsed.ok || !ADMIN_IDS.includes(String(parsed.user.id))) {
      return json(res, 403, { ok: false, error: 'forbidden' });
    }
    await kv(['DEL', RANK_KEY]);
    return json(res, 200, { ok: true, reset: true, total: 0, top: [], me: null });
  }

  const who = memberOf(body);
  if (!who.ok) {
    return json(res, 400, { ok: false, error: who.reason });
  }

  let saved = false;
  if (req.method === 'POST') {
    /* balance:-1 → 내 랭킹 기록 초기화(본인 항목만 삭제) */
    if (String(body.balance) === '-1') {
      await kv(['ZREM', RANK_KEY, who.member]);
      await kv(['DEL', NAME_PREFIX + who.member]);
      const rest = await readRank(who.member);
      return json(res, 200, {
        ok: true, removed: true, total: rest.total, top: rest.top, me: rest.me
      });
    }
    const balance = toBalance(body.balance);
    if (balance === null) return json(res, 400, { ok: false, error: 'bad_balance' });

    /* 보유 칩 0원(이하) → 랭킹에 올리지 않고 기존 기록도 ZREM.
       접속 기록(baccarat:last)은 남겨서 /통계의 이용자·최근 접속에는 계속 보인다. */
    if (balance <= 0) {
      await kv(['ZREM', RANK_KEY, who.member]);
      try { await kv(['ZADD', SEEN_KEY, String(Date.now()), who.member]); } catch (e) {}
      const rest = await readRank(who.member);
      return json(res, 200, {
        ok: true,
        updatedAt: new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' '),
        verified: !!who.verified,
        saved: false,
        removed: true,
        total: rest.total,
        top: rest.top,
        me: rest.me
      });
    }

    await kv(['ZADD', RANK_KEY, String(balance), who.member]);
    await kv(['SET', NAME_PREFIX + who.member, who.name, 'EX', String(NAME_TTL)]);
    await kv(['ZREMRANGEBYRANK', RANK_KEY, '0', String(-MAX_KEEP - 1)]);
    /* 접속 기록 — 사장님 /통계의 ‘오늘 접속자 · 최근 이용자’ 기준 */
    try { await kv(['ZADD', SEEN_KEY, String(Date.now()), who.member]); } catch (e) {}
    saved = true;
  }

  const data = await readRank(who.member);
  return json(res, 200, {
    ok: true,
    updatedAt: new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' '),
    verified: !!who.verified,
    saved,
    total: data.total,
    top: data.top,
    me: data.me
  });
}

/* =====================================================================
 * 사장님 전용 통계 · 채널 구독 추가 리필
 *   POST /api/baccarat-rank  { action: "sub_refill" | "admin_stats" |
 *                              "admin_clean_guests" | "admin_reset_sub" |
 *                              "admin_forget_user" | "admin_purge_zero" }
 *
 *   · sub_refill        — initData 서명 확인 → @mungge_888 getChatMember → 1일 1회 10만 원
 *   · admin_stats       — 사장님(ADMIN_IDS)만. 그 외에는 403
 *   · admin_clean_guests— 랭킹에 쌓인 ‘게스트(익명 기기)’ 기록만 정리 (실제 유저는 유지)
 *   · admin_reset_sub   — 관리자 본인의 오늘 추가 리필 기록만 삭제 (점검용)
 *   · admin_forget_user— 특정 텔레그램 id 의 흔적 정리 (테스트·점검 기록용)
 *   · admin_purge_zero — 랭킹에 남아 있는 0원 이하 기록 일괄 삭제 (0원 자동 제외 이전 잔여분)
 *
 *   ⚠️ 관리자가 다른 유저에게 칩을 직접 주는 기능은 없다. 칩은 오직 sub_refill 로만 지급된다.
 * ===================================================================== */

function isAdminId(id) {
  return !!id && ADMIN_IDS.includes(String(id));
}

function kstDateNow(ms) {
  return new Date((ms || Date.now()) + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

function kstTodayStartMs() {
  /* KST 오늘 00:00 = UTC 전날 15:00 */
  return Date.parse(kstDateNow() + 'T00:00:00Z') - 9 * 3600 * 1000;
}

function kstStamp(ms) {
  return new Date((ms || Date.now()) + 9 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
}

/* 랭킹 전체(보관 인원 200명 이내) — member/이름/보유 칩 */
async function rankSnapshot() {
  const flat = await kv(['ZREVRANGE', RANK_KEY, '0', '-1', 'WITHSCORES']);
  const arr = Array.isArray(flat) ? flat : [];
  const list = [];
  for (let i = 0; i + 1 < arr.length; i += 2) {
    list.push({ member: String(arr[i]), balance: Number(arr[i + 1] || 0) });
  }
  if (!list.length) return [];
  const names = await kv(['MGET', ...list.map((e) => NAME_PREFIX + e.member)]);
  return list.map((e, i) => ({
    rank: i + 1,
    member: e.member,
    balance: e.balance,
    guest: e.member.startsWith('a:'),
    name: (Array.isArray(names) && names[i] && String(names[i])) || (e.member.startsWith('a:') ? '게스트' : '플레이어')
  }));
}

function won(n) {
  return Math.max(0, Math.round(Number(n) || 0)).toLocaleString('ko-KR');
}

/* 텔레그램 /통계 와 미니앱 관리자 통계가 같은 내용을 쓴다 */
async function buildStats() {
  const list = await rankSnapshot();

  const botUsers = Number((await kv(['SCARD', USERS_KEY])) || 0);
  const todayActive = Number((await kv(['ZCOUNT', SEEN_KEY, String(kstTodayStartMs()), '+inf'])) || 0);

  const recentRaw = await kv(['ZREVRANGE', SEEN_KEY, '0', '9', 'WITHSCORES']);
  const rArr = Array.isArray(recentRaw) ? recentRaw : [];
  const recent = [];
  const byMember = new Map(list.map((e) => [e.member, e]));
  const missing = [];
  for (let i = 0; i + 1 < rArr.length; i += 2) {
    const member = String(rArr[i]);
    const hit = byMember.get(member);
    recent.push({
      member,
      at: kstStamp(Number(rArr[i + 1] || 0)).slice(11),
      atFull: kstStamp(Number(rArr[i + 1] || 0)),
      name: hit ? hit.name : '',
      balance: hit ? hit.balance : null,
      guest: member.startsWith('a:')
    });
    if (!hit) missing.push(member);
  }
  if (missing.length) {
    const names = await kv(['MGET', ...missing.map((m) => NAME_PREFIX + m)]);
    let k = 0;
    for (const r of recent) {
      if (!r.name) {
        const idx = missing.indexOf(r.member);
        r.name = (Array.isArray(names) && names[idx] && String(names[idx]))
          || (r.guest ? '게스트' : '플레이어');
        k += 1;
      }
    }
  }

  const guests = list.filter((e) => e.guest).length;
  const real = list.length - guests;
  const top = list.slice(0, 10);

  const lines = [];
  lines.push('📊 멍게의 바카라 통계 · ' + kstStamp().slice(0, 16) + ' (KST)');
  lines.push('');
  lines.push('[이용자]');
  lines.push('· 봇으로 들어온 이용자: ' + botUsers + '명');
  lines.push('· 랭킹 등록: ' + list.length + '명 (실제 ' + real + ' · 게스트 ' + guests + ')');
  lines.push('· 오늘 접속: ' + todayActive + '명');
  lines.push('');
  lines.push('[보유 연습 칩 상위 ' + (top.length || 0) + '명]');
  if (!top.length) {
    lines.push('· 아직 랭킹 기록이 없습니다');
  } else {
    top.forEach((t) => {
      lines.push(t.rank + '. ' + (t.guest ? t.name + '(게스트)' : t.name) + ' · ' + won(t.balance) + '원');
    });
  }
  lines.push('');
  lines.push('[최근 접속]');
  if (!recent.length) {
    lines.push('· 아직 접속 기록이 없습니다');
  } else {
    recent.forEach((r) => {
      lines.push('· ' + (r.guest ? r.name + '(게스트)' : r.name)
        + (r.balance === null ? '' : ' · ' + won(r.balance) + '원')
        + ' · ' + r.at);
    });
  }
  lines.push('');
  lines.push('※ 연습용 가상 칩 · 실제 금전 거래 없음');

  return {
    at: kstStamp(),
    botUsers,
    rankTotal: list.length,
    real,
    guests,
    todayActive,
    top: top.map((t) => ({ rank: t.rank, name: t.guest ? t.name + '(게스트)' : t.name, balance: t.balance, guest: t.guest })),
    recent: recent.map((r) => ({ name: r.guest ? r.name + '(게스트)' : r.name, balance: r.balance, at: r.atFull, guest: r.guest })),
    text: lines.join('\n')
  };
}

function adminFromBody(body) {
  const parsed = parseInitData(String((body && body.initData) || ''), BOT_TOKEN);
  if (!parsed.ok) return { ok: false, error: parsed.reason };
  if (!isAdminId(parsed.user.id)) return { ok: false, error: 'forbidden' };
  return { ok: true, user: parsed.user };
}

async function adminStats(req, res, body) {
  const who = adminFromBody(body);
  if (!who.ok) return json(res, 403, { ok: false, error: 'forbidden' });
  const stats = await buildStats();
  return json(res, 200, { ok: true, stats });
}

/* 랭킹에 쌓인 게스트(익명 기기) 기록만 정리 — 실제 유저(u:)는 그대로 둔다 */
async function adminCleanGuests(req, res, body) {
  const who = adminFromBody(body);
  if (!who.ok) return json(res, 403, { ok: false, error: 'forbidden' });
  const list = await rankSnapshot();
  const guests = list.filter((e) => e.guest);
  for (const g of guests) {
    await kv(['ZREM', RANK_KEY, g.member]);
    await kv(['DEL', NAME_PREFIX + g.member]);
    await kv(['ZREM', SEEN_KEY, g.member]);
  }
  const stats = await buildStats();
  return json(res, 200, { ok: true, removed: guests.length, stats });
}

/* 관리자 본인의 오늘 추가 리필 기록만 삭제 (검증·점검용) */
async function adminResetSub(req, res, body) {
  const who = adminFromBody(body);
  if (!who.ok) return json(res, 403, { ok: false, error: 'forbidden' });
  const key = SUB_KEY_PREFIX + kstDateNow() + ':' + String(who.user.id);
  await kv(['DEL', key]);
  return json(res, 200, { ok: true, reset: true, key: key.replace(/:\d+$/, ':*') });
}

/* 관리자: 특정 텔레그램 id 의 흔적을 지운다 (테스트·점검 기록 정리용, 칩 지급 아님) */
async function adminForgetUser(req, res, body) {
  const who = adminFromBody(body);
  if (!who.ok) return json(res, 403, { ok: false, error: 'forbidden' });
  const id = String((body && body.userId) || '').trim();
  if (!/^\d{3,20}$/.test(id)) return json(res, 400, { ok: false, error: 'bad_user' });
  const member = 'u:' + id;
  await kv(['ZREM', RANK_KEY, member]);
  await kv(['DEL', NAME_PREFIX + member]);
  await kv(['ZREM', SEEN_KEY, member]);
  await kv(['SREM', USERS_KEY, id]);
  const stats = await buildStats();
  return json(res, 200, { ok: true, forgot: id, stats });
}

/* 관리자: 랭킹에 남아 있는 0원 이하 기록을 일괄 삭제 — 0원 자동 제외 적용 이전의 잔여분 정리 */
async function adminPurgeZero(req, res, body) {
  const who = adminFromBody(body);
  if (!who.ok) return json(res, 403, { ok: false, error: 'forbidden' });
  const raw = await kv(['ZRANGEBYSCORE', RANK_KEY, '-inf', '0']);
  const members = Array.isArray(raw) ? raw.map(String) : [];
  if (members.length) await kv(['ZREM', RANK_KEY, ...members]);
  const stats = await buildStats();
  return json(res, 200, { ok: true, removed: members.length, stats });
}

/* 채널 구독 확인 → 하루 1회 추가 리필 10만 원 */
async function subRefill(req, res, body) {
  const parsed = parseInitData(String((body && body.initData) || ''), BOT_TOKEN);
  /* initData 없이는 남의 구독을 확인할 방법이 없다 (PWA·APK 는 텔레그램 밖) */
  if (!parsed.ok) return json(res, 403, { ok: false, reason: 'bad_init_data', error: parsed.reason });

  const uid = String(parsed.user.id);
  const m = await tg('getChatMember', { chat_id: CHANNEL_ID, user_id: parsed.user.id });
  const st = m && m.ok && m.result && m.result.status;
  const subscribed = st === 'member'
    || st === 'administrator'
    || st === 'creator'
    || (st === 'restricted' && m.result.is_member === true);

  if (!subscribed) {
    return json(res, 200, {
      ok: false, reason: 'not_subscribed', channel: CHANNEL_URL, amount: SUB_REFILL_AMOUNT
    });
  }

  const key = SUB_KEY_PREFIX + kstDateNow() + ':' + uid;
  const set = await kv(['SET', key, String(Date.now()), 'NX', 'EX', String(SUB_TTL)]);
  if (set !== 'OK') {
    const cur = await kv(['GET', key]);
    if (cur !== null && cur !== undefined) {
      return json(res, 200, { ok: false, reason: 'already_used', amount: SUB_REFILL_AMOUNT, date: kstDateNow() });
    }
    return json(res, 200, { ok: false, reason: 'db_error' });
  }

  try {
    await kv(['ZADD', SEEN_KEY, String(Date.now()), 'u:' + uid]);
    await kv(['SADD', USERS_KEY, uid]);
  } catch (e) {}

  return json(res, 200, {
    ok: true,
    granted: SUB_REFILL_AMOUNT,
    channel: CHANNEL_URL,
    date: kstDateNow()
  });
}

/* =====================================================================
 * 24시간 공용 라이브 테이블
 *   GET /api/baccarat-rank?table=1
 *
 *   roundId = floor((serverNow - EPOCH) / 18000) + 1
 *   shoeId  = floor((roundId - 1) / 60) + 1
 *   roundInShoe = ((roundId - 1) % 60) + 1
 *
 *   베팅(0~10초)  → serverNow·회차·남은 시간·지난 출목표만
 *   오픈(10~18초) → 이번 회차 카드·결과까지 (모든 기기가 동시에 오픈)
 * ===================================================================== */
const TABLE_EPOCH = Date.UTC(2026, 11, 9, 14, 0, 0);  // 2026-12-09T14:00:00Z (KST 23:00)
const TABLE_ROUND_MS = 18000;                          // 18초 = 베팅 10초 + 오픈 8초
const TABLE_BET_MS = 10000;
const TABLE_OPEN_MS = TABLE_ROUND_MS - TABLE_BET_MS;
const SHOE_ROUNDS = 60;                                // 한 슈 = 60판
const TABLE_DECKS = 8;
const TABLE_CARDS = TABLE_DECKS * 52;                  // 416장
const TABLE_HISTORY = 60;                              // 클라이언트에 내려주는 지난 회차 수

const CARD_RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
const CARD_SUITS = ['S', 'H', 'D', 'C'];

/* 서버 비밀 솔트 — 카드 순서를 미리 계산할 수 없게 한다.
   BACCARAT_TABLE_SECRET 이 없으면 봇 토큰 기반의 고정 문자열을 쓴다. */
const TABLE_SECRET = process.env.BACCARAT_TABLE_SECRET || ('mungge-baccarat-table|' + BOT_TOKEN);

function cardValue(r) {
  if (r === 'A') return 1;
  if (r === '10' || r === 'J' || r === 'Q' || r === 'K') return 0;
  return Number(r);
}

function handScore(cards) {
  let s = 0;
  for (const c of cards) s += cardValue(c.r);
  return s % 10;
}

/* HMAC-SHA256 카운터 스트림 → 0~1 난수 (같은 shoeId 면 언제나 같은 순서) */
function shoeRand(shoeId) {
  const key = crypto.createHmac('sha256', TABLE_SECRET).update('shoe|' + shoeId).digest();
  let block = Buffer.alloc(0);
  let pos = 0;
  let counter = 0;
  return function () {
    if (pos + 4 > block.length) {
      block = crypto.createHmac('sha256', key).update('block|' + (counter++)).digest();
      pos = 0;
    }
    const v = block.readUInt32BE(pos);
    pos += 4;
    return v / 4294967296;
  };
}

function buildShoe(shoeId) {
  const rand = shoeRand(shoeId);
  const cards = [];
  for (let d = 0; d < TABLE_DECKS; d++) {
    for (const s of CARD_SUITS) for (const r of CARD_RANKS) cards.push({ r, s });
  }
  for (let i = cards.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const t = cards[i];
    cards[i] = cards[j];
    cards[j] = t;
  }
  return cards;
}

/* 정통 3rd-card 룰 — 원래 클라이언트 로직과 동일 */
function playRound(cards, start) {
  let i = start;
  const p = [cards[i++], cards[i++]];
  const b = [cards[i++], cards[i++]];
  let pt = handScore(p);
  let bt = handScore(b);
  const natural = pt >= 8 || bt >= 8;
  let pThird = null;
  let bThird = null;

  if (!natural) {
    if (pt <= 5) { pThird = cards[i++]; p.push(pThird); pt = handScore(p); }
    if (pThird) {
      const t = cardValue(pThird.r);
      const bDraw =
        bt <= 2 ? true :
        bt === 3 ? t !== 8 :
        bt === 4 ? (t >= 2 && t <= 7) :
        bt === 5 ? (t >= 4 && t <= 7) :
        bt === 6 ? (t === 6 || t === 7) : false;
      if (bDraw) { bThird = cards[i++]; b.push(bThird); bt = handScore(b); }
    } else if (bt <= 5) {
      bThird = cards[i++]; b.push(bThird); bt = handScore(b);
    }
  }

  const winner = pt > bt ? 'P' : (bt > pt ? 'B' : 'T');
  const order = [
    { side: 'P', card: p[0] }, { side: 'B', card: b[0] },
    { side: 'P', card: p[1] }, { side: 'B', card: b[1] },
    ...(pThird ? [{ side: 'P', card: pThird }] : []),
    ...(bThird ? [{ side: 'B', card: bThird }] : [])
  ];
  return {
    p, b, pt, bt, winner, natural, order, next: i,
    pairP: p[0].r === p[1].r,
    pairB: b[0].r === b[1].r
  };
}

/* 슈 하나(60판)를 통째로 계산해 캐시한다 — 요청마다 60판 계산은 가볍다 */
const SHOE_CACHE = new Map();
function shoeRounds(shoeId) {
  const hit = SHOE_CACHE.get(shoeId);
  if (hit) return hit;
  const deck = buildShoe(shoeId);
  const rounds = [];
  const starts = [];
  let used = 0;
  for (let r = 0; r < SHOE_ROUNDS; r++) {
    starts.push(used);
    const round = playRound(deck, used);
    used = round.next;
    rounds.push(round);
  }
  const out = { rounds, starts, used };
  SHOE_CACHE.set(shoeId, out);
  if (SHOE_CACHE.size > 3) SHOE_CACHE.delete(SHOE_CACHE.keys().next().value);
  return out;
}

function roundFor(roundId) {
  const shoeId = Math.floor((roundId - 1) / SHOE_ROUNDS) + 1;
  const idx = (roundId - 1) % SHOE_ROUNDS;
  return shoeRounds(shoeId).rounds[idx];
}

/* 이전에 끝난 회차들의 결과 (오래된 → 최신) */
function tableHistory(roundId, n) {
  const winners = [];
  for (let rid = roundId - 1; rid >= 1 && winners.length < n; rid--) {
    winners.push(roundFor(rid).winner);
  }
  return { from: roundId - winners.length, winners: winners.reverse() };
}

/* 이번 슈에서 지금까지 끝난 판의 P/B/T·페어·사용 카드 수 */
function shoeStats(roundId) {
  const shoeId = Math.floor((roundId - 1) / SHOE_ROUNDS) + 1;
  const shoe = shoeRounds(shoeId);
  const upto = (roundId - 1) % SHOE_ROUNDS;
  const counts = { p: 0, b: 0, t: 0 };
  const pairs = { p: 0, b: 0 };
  for (let i = 0; i < upto; i++) {
    const r = shoe.rounds[i];
    counts[r.winner === 'P' ? 'p' : r.winner === 'B' ? 'b' : 't'] += 1;
    if (r.pairP) pairs.p += 1;
    if (r.pairB) pairs.b += 1;
  }
  const used = upto > 0 ? shoe.starts[upto] : 0;
  return { counts, pairs, used };
}

function publicRound(roundId) {
  const r = roundFor(roundId);
  return {
    roundId,
    pCards: r.p.map((c) => ({ r: c.r, s: c.s })),
    bCards: r.b.map((c) => ({ r: c.r, s: c.s })),
    order: r.order.map((x) => ({ side: x.side, card: { r: x.card.r, s: x.card.s } })),
    winner: r.winner,
    pScore: r.pt,
    bScore: r.bt,
    natural: r.natural,
    pPair: r.pairP,
    bPair: r.pairB
  };
}

function tableState(now) {
  const t = Math.max(TABLE_EPOCH, Number(now) || Date.now());
  const ms = t - TABLE_EPOCH;
  const idx = Math.floor(ms / TABLE_ROUND_MS);
  const elapsed = ms - idx * TABLE_ROUND_MS;
  const roundId = idx + 1;
  const betting = elapsed < TABLE_BET_MS;
  const shoeId = Math.floor((roundId - 1) / SHOE_ROUNDS) + 1;
  const roundInShoe = ((roundId - 1) % SHOE_ROUNDS) + 1;
  const hist = tableHistory(roundId, TABLE_HISTORY);
  const stats = shoeStats(roundId);

  const body = {
    ok: true,
    table: 1,
    serverNow: t,
    epoch: TABLE_EPOCH,
    roundMs: TABLE_ROUND_MS,
    betMs: TABLE_BET_MS,
    openMs: TABLE_OPEN_MS,
    roundId,
    shoeId,
    roundInShoe,
    shoeRounds: SHOE_ROUNDS,
    phase: betting ? 'betting' : 'open',
    elapsedMs: elapsed,
    remainingMs: betting ? TABLE_BET_MS - elapsed : TABLE_ROUND_MS - elapsed,
    history: hist.winners,
    historyFrom: hist.from,
    counts: stats.counts,
    pairs: stats.pairs,
    shoe: {
      decks: TABLE_DECKS,
      total: TABLE_CARDS,
      used: stats.used,
      left: TABLE_CARDS - stats.used
    },
    round: null
  };
  /* 카드는 오픈 시간에만 — 베팅 중에는 절대 내려주지 않는다 */
  if (!betting) body.round = publicRound(roundId);
  return body;
}

function table(req, res) {
  if (req.method === 'OPTIONS') {
    Object.keys(CORS).forEach((k) => res.setHeader(k, CORS[k]));
    return res.status(204).end();
  }
  return json(res, 200, tableState(Date.now()));
}

module.exports = { webhook, rank, table, tableState, subRefill, buildStats, BOT_TOKEN, GAME_URL };
