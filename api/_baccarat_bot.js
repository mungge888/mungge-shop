/* @mungge365_bot — 「멍게의 바카라」 미니앱 봇 + 실시간 연습칩 랭킹
 *
 * Vercel 서버리스 함수가 "아닙니다". webhook.js 가 require 해서 쓰는 모듈입니다.
 *  (api/ 파일 이름이 `_` 로 시작하면 Vercel 이 함수로 배포하지 않으므로
 *   Hobby 플랜의 12개 함수 한도를 그대로 유지합니다.)
 *
 * 라우팅 (vercel.json rewrite)
 *   /api/baccarat-webhook → /api/webhook?__baccarat=1   텔레그램 업데이트
 *   /api/baccarat-rank    → /api/webhook?__rank=1       실시간 랭킹 GET/POST
 *
 * 저장소: Upstash Redis (KV_REST_API_URL / KV_REST_API_TOKEN)
 *   baccarat:rank      ZSET    member = u:<텔레그램id> | a:<기기id>  score = 보유 연습 칩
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

const WELCOME = [
  '🃏 멍게의 바카라',
  '',
  '가상 연습 칩으로 즐기는 100% 무료 연습 게임입니다.',
  '· 실제 돈 충전·환전·베팅 없음',
  '· 시작 연습 칩 1,000,000원 · 바닥나면 무료 리필',
  '· 8덱 정통 룰 · 스피드 10초 회차 · 실시간 TOP 10 랭킹',
  '',
  '아래 버튼을 눌러 바로 시작하세요.'
].join('\n');

const HELP = [
  '🃏 이용 안내',
  '',
  '1) 아래 버튼으로 게임을 엽니다 (텔레그램 안에서 전체화면으로 열립니다).',
  '2) 칩을 고른 뒤 플레이어 / 무승부 / 뱅커에 베팅하고, 10초 카운트가 끝나면 카드가 열립니다.',
  '3) 보유 연습 칩이 바닥나면 [무료 칩 리필]을 누르세요.',
  '4) 헤더의 🏆 랭킹에서 실시간 TOP 10과 내 순위를 볼 수 있어요.',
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
    const cmd = text.split(/\s+/)[0].toLowerCase();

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
    ['ZCARD', RANK_KEY]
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
    entries.push({ member: String(flat[i]), balance: Number(flat[i + 1] || 0) });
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

    await kv(['ZADD', RANK_KEY, String(balance), who.member]);
    await kv(['SET', NAME_PREFIX + who.member, who.name, 'EX', String(NAME_TTL)]);
    await kv(['ZREMRANGEBYRANK', RANK_KEY, '0', String(-MAX_KEEP - 1)]);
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

module.exports = { webhook, rank, BOT_TOKEN, GAME_URL };
