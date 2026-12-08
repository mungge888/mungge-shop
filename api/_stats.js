/* 멍게샵 방문자·봇 이용 통계 (Upstash Redis)
 *
 * 미니앱 방문
 *   vis:all            Set    누적 방문자 ID
 *   vis:day:{KST날짜}  Set    그날 방문자 ID
 *   vis:pv:{KST날짜}   String 그날 조회수(PV)
 *   vis:pv_total       String 누적 조회수(PV)
 *   vis:seen:{id}      String 30분 중복 방지 (SET NX EX 1800)
 *   vis:log            List   최근 방문 50건 (JSON)
 *
 * 봇 이용
 *   bot_all            Set    봇으로 들어온 사람 전체
 *   bot:day:{KST날짜}  Set    그날 봇 이용자
 *   bot:log            List   최근 이용 50건 (JSON)
 *   bot_users / bot_user_info  기존 전체 공지 대상 (그대로 유지)
 */
const { kstNow, displayName, kvPipe } = require('./_admin');

const RECENT_MAX = 50;
const DEDUPE_SEC = 30 * 60;

async function recordVisit(kv, user) {
  if (!kv || !user || !user.id || user.is_bot) return false;
  const uid = String(user.id);
  const { date, stamp } = kstNow();

  await kv(['SADD', 'vis:all', uid]);
  await kv(['SADD', 'vis:day:' + date, uid]);

  const fresh = await kv(['SET', 'vis:seen:' + uid, '1', 'NX', 'EX', String(DEDUPE_SEC)]);
  if (fresh !== 'OK') return false;

  await kv(['INCR', 'vis:pv:' + date]);
  await kv(['INCR', 'vis:pv_total']);
  const info = JSON.stringify({
    id: uid,
    username: user.username ? '@' + user.username : '',
    name: displayName(user),
    at: stamp
  });
  await kv(['LPUSH', 'vis:log', info]);
  await kv(['LTRIM', 'vis:log', '0', String(RECENT_MAX - 1)]);
  return true;
}

async function recordBotUse(kv, from) {
  if (!kv || !from || !from.id || from.is_bot) return false;
  const uid = String(from.id);
  const { date, stamp } = kstNow();

  await kv(['SADD', 'bot_all', uid]);
  await kv(['SADD', 'bot:day:' + date, uid]);

  const fresh = await kv(['SET', 'bot:seen:' + uid, '1', 'NX', 'EX', String(DEDUPE_SEC)]);
  if (fresh !== 'OK') return false;

  const info = JSON.stringify({
    id: uid,
    username: from.username ? '@' + from.username : '',
    name: displayName(from),
    at: stamp
  });
  await kv(['LPUSH', 'bot:log', info]);
  await kv(['LTRIM', 'bot:log', '0', String(RECENT_MAX - 1)]);
  return true;
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function parseList(arr) {
  const out = [];
  if (!Array.isArray(arr)) return out;
  for (const raw of arr) {
    if (typeof raw !== 'string') continue;
    try {
      const o = JSON.parse(raw);
      if (o && o.id) out.push(o);
    } catch (e) {}
  }
  return out;
}

/* 최근 목록 — 같은 사람은 마지막(=가장 최근) 한 줄만 남깁니다. */
function dedupe(list, limit) {
  const seen = new Set();
  const out = [];
  for (const it of list) {
    if (seen.has(it.id)) continue;
    seen.add(it.id);
    out.push(it);
    if (out.length >= limit) break;
  }
  return out;
}

async function getStats(kv) {
  const today = kstNow(0);
  const yesterday = kstNow(-1);
  const empty = {
    ok: true,
    db: false,
    updatedAt: today.stamp,
    visitors: {
      todayUV: 0, todayPV: 0, yesterdayUV: 0, yesterdayPV: 0,
      totalUV: 0, totalPV: 0, recent: []
    },
    bot: { todayUsers: 0, totalUsers: 0, totalChats: 0, recent: [] }
  };
  if (!kv) return empty;

  const cmds = [
    ['SCARD', 'vis:all'],
    ['SCARD', 'vis:day:' + today.date],
    ['GET', 'vis:pv:' + today.date],
    ['SCARD', 'vis:day:' + yesterday.date],
    ['GET', 'vis:pv:' + yesterday.date],
    ['GET', 'vis:pv_total'],
    ['SCARD', 'bot_all'],
    ['SCARD', 'bot:day:' + today.date],
    ['SCARD', 'bot_users'],
    ['LRANGE', 'vis:log', '0', String(RECENT_MAX - 1)],
    ['LRANGE', 'bot:log', '0', String(RECENT_MAX - 1)]
  ];

  let r = null;
  try {
    r = await kvPipe(cmds);
  } catch (e) {
    r = null;
  }
  if (!Array.isArray(r)) {
    /* 파이프라인을 쓸 수 없는 경우 하나씩 조회 */
    r = [];
    for (const c of cmds) r.push(await kv(c));
  }

  return {
    ok: true,
    db: true,
    updatedAt: today.stamp,
    visitors: {
      todayUV: num(r[1]),
      todayPV: num(r[2]),
      yesterdayUV: num(r[3]),
      yesterdayPV: num(r[4]),
      totalUV: num(r[0]),
      totalPV: num(r[5]),
      recent: dedupe(parseList(r[9]), 20)
    },
    bot: {
      todayUsers: num(r[7]),
      totalUsers: num(r[6]),
      totalChats: num(r[8]),
      recent: dedupe(parseList(r[10]), 20)
    }
  };
}

module.exports = { recordVisit, recordBotUse, getStats, RECENT_MAX };
