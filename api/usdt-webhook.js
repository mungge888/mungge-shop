/* @Mungge_bot 웹훅 — 텔레그램이 호출하는 주소
 *   https://mungge-shop.vercel.app/api/usdt-webhook
 *
 * 처리하는 업데이트
 *   - message        /start, /price, /balance, /calc, /usdt, 지갑 주소·금액 입력
 *                    (/통계·/stats 는 사장님 ID 8238353945 에게만 응답 — 다른 회원은 무응답)
 *   - callback_query 인라인 버튼 (시세·잔액·계산기·지갑 관리·통계 새로고침)
 *   - inline_query   다른 사람과의 대화에서 @Mungge_bot 만 치거나 금액을 붙여 칠 때
 *                    (시세·계산 결과만 — 개인 지갑 정보는 넣지 않습니다)
 *
 * 이용 통계는 api/_usdt.js 의 recordUse / recordInlineUse 가 Redis(usdt:uv:*, usdt:iq:*)에
 * 사람 수와 횟수만 쌓고, /통계 화면은 전체 등록 지갑 수만 보여 줍니다(주소·잔액 미노출).
 *
 * 보안: setWebhook 의 secret_token 과 같은 값이 헤더에 있어야 처리합니다.
 * 상태 확인: GET + ?secret=<USDT_POLL_SECRET> (회원·지갑 수), &probe=1 (Redis 점검)
 */
const {
  handleUpdate,
  WEBHOOK_SECRET,
  POLL_SECRET,
  BOT_TOKEN,
  kvReady,
  secretOk,
  stats,
  kvProbe,
  quoteProbe,
  forgetUser,
  kvLastError
} = require('./_usdt');

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    const base = {
      ok: true,
      bot: '@Mungge_bot',
      webhook: true,
      token: Boolean(BOT_TOKEN),
      db: kvReady(),
      secret: Boolean(WEBHOOK_SECRET)
    };
    const provided = (req.query && (req.query.secret || req.query.s)) || req.headers['x-poll-secret'] || '';
    if (secretOk(provided, POLL_SECRET)) {
      try {
        Object.assign(base, await stats());
        if (req.query && req.query.probe) base.kv = await kvProbe();
        if (req.query && req.query.quote) base.quote = await quoteProbe();
        if (req.query && req.query.forget) base.forgotten = await forgetUser(req.query.forget);
      } catch (e) {
        base.stats_error = String((e && e.message) || e).slice(0, 160);
      }
    }
    return res.status(200).json(base);
  }

  const header = req.headers['x-telegram-bot-api-secret-token'];
  if (WEBHOOK_SECRET && header !== WEBHOOK_SECRET) {
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  }

  let update = req.body;
  if (typeof update === 'string') {
    try {
      update = JSON.parse(update || '{}');
    } catch (e) {
      update = null;
    }
  }
  if (!update || typeof update !== 'object') {
    return res.status(200).json({ ok: true, skipped: 'no_update' });
  }

  try {
    const out = await handleUpdate(update);
    const kvErr = kvLastError();
    return res.status(200).json({ ok: true, ...out, ...(kvErr ? { kv_error: kvErr } : {}) });
  } catch (e) {
    /* 텔레그램이 같은 업데이트를 무한 재시도하지 않도록 200 으로 답합니다. */
    return res.status(200).json({ ok: false, error: String((e && e.message) || e).slice(0, 200) });
  }
};
