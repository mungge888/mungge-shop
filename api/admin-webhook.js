const BOT_TOKEN = process.env.ADMIN_BOT_TOKEN;
const ADMIN_ID = process.env.ADMIN_ID || '8238353945';
const KV_URL = process.env.KV_REST_API_URL;
const KV_TOKEN = process.env.KV_REST_API_TOKEN;
const API_BASE = 'https://mungge-shop.vercel.app';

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

const CAT_MAP = [
    ['outer', ['패딩', '아우터', '자켓', '재킷', '코트', '점퍼', '바람막이', '패딩·아우터', 'outer']],
    ['top', ['상의', '니트', '티셔츠', '반팔', '긴팔', '맨투맨', '후드', '셔츠', '가디건', '상의·니트', 'top']],
    ['bottom', ['하의', '데님', '바지', '청바지', '팬츠', '슬랙스', '반바지', '트레이닝', '하의·데님', 'bottom']],
    ['shoes', ['신발', '운동화', '스니커즈', '구두', '로퍼', '부츠', '슬리퍼', '샌들', 'shoes']],
    ['bag', ['가방', '백', '지갑', '클러치', '백팩', '토트', '크로스백', '숄더백', 'bag']],
    ['watch', ['시계', 'watch']],
    ['acc', ['악세사리', '악세서리', '액세서리', '악세', '반지', '목걸이', '팔찌', '귀걸이', '모자', '벨트', '선글라스', '주얼리', 'acc']]
];

const CAT_LABEL = {
    outer: '패딩·아우터',
    top: '상의·니트',
    bottom: '하의·데님',
    shoes: '신발',
    bag: '가방',
    watch: '시계',
    acc: '악세사리'
};

function parseCat(raw) {
    const s = (raw || '').trim().toLowerCase();
    for (const [key, words] of CAT_MAP) {
        if (words.some(w => s === w || s.includes(w))) return key;
    }
    return null;
}

function parsePrice(raw) {
    if (!raw) return 0;
    const s = raw.replace(/[,원\s]/g, '');
    if (/문의|미정|협의/.test(s)) return 0;
    const man = s.match(/^(\d+(?:\.\d+)?)만$/);
    if (man) return Math.round(parseFloat(man[1]) * 10000);
    const num = s.match(/(\d+)/);
    return num ? parseInt(num[1], 10) : 0;
}

function parseCaption(caption) {
    const raw = (caption || '').trim();
    if (!raw) return null;
    const parts = raw.includes('/')
        ? raw.split('/').map(x => x.trim()).filter(Boolean)
        : raw.includes('|')
            ? raw.split('|').map(x => x.trim()).filter(Boolean)
            : raw.split(/\n+/).map(x => x.trim()).filter(Boolean);

    if (parts.length < 2) return null;

    let cat = parseCat(parts[0]);
    let brand = '';
    let title = '';
    let price = 0;
    let desc = '';

    if (cat) {
        brand = parts[1] || '';
        title = parts[2] || parts[1] || '';
        price = parsePrice(parts[3] || '');
        desc = parts.slice(4).join(' · ');
        if (parts.length === 2) {
            brand = '';
            title = parts[1];
        } else if (parts.length === 3) {
            const pMaybe = parsePrice(parts[2]);
            if (pMaybe > 0 || /문의/.test(parts[2])) {
                brand = '';
                title = parts[1];
                price = pMaybe;
            }
        }
    } else {
        cat = 'outer';
        brand = parts[0] || '';
        title = parts[1] || '';
        price = parsePrice(parts[2] || '');
        desc = parts.slice(3).join(' · ');
    }

    return { cat, brand, title, price, desc };
}

module.exports = async (req, res) => {
    if (req.method !== 'POST') return res.status(200).json({ ok: true });
    if (!BOT_TOKEN) return res.status(500).json({ ok: false, error: 'missing_admin_bot_token' });

    try {
        const u = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
        const msg = u.message;
        if (!msg) return res.status(200).json({ ok: true });

        const uid = msg.from && msg.from.id ? String(msg.from.id) : '';
        const chatId = msg.chat && msg.chat.id;
        if (uid !== ADMIN_ID) {
            if (chatId) await tg('sendMessage', { chat_id: chatId, text: '⛔ 관리자 전용 봇입니다.' });
            return res.status(200).json({ ok: true });
        }

        const txt = (msg.text || '').trim();

        if (msg.update_id) {
            const raw = await kv(['HGET', 'shop_products', String(msg.update_id)]);
            if (!raw) return res.status(200).json({ ok: false, error: 'not_found' });
            const p = JSON.parse(raw);
            if (Array.isArray(msg.images) && msg.images.length) {
                p.images = msg.images.map(v => (typeof v === 'string' && v.startsWith('http')) ? v : `https://mungge-shop.vercel.app/api/img?id=${encodeURIComponent(v)}`);
            }
            if (Array.isArray(msg.sizes)) p.sizes = msg.sizes;
            if (msg.imgUrl) p.imgUrl = msg.imgUrl;
            if (msg.price !== undefined) p.price = Number(msg.price) || 0;
            if (msg.title) p.title = msg.title;
            if (msg.cat) p.cat = msg.cat;
            await kv(['HSET', 'shop_products', String(msg.update_id), JSON.stringify(p)]);
            return res.status(200).json({ ok: true, product: p });
        }

        if (msg.photo && msg.photo.length > 0) {
            const parsed = parseCaption(msg.caption);
            if (!parsed || !parsed.title) {
                await tg('sendMessage', {
                    chat_id: chatId,
                    text: '⚠️ 사진 설명 형식을 확인해 주세요!\n\n예시:\n`시계 / 롤렉스 / 데이토나 헐크 / 850000`\n(또는 줄바꿈으로 입력)',
                    parse_mode: 'Markdown'
                });
                return res.status(200).json({ ok: true });
            }

            const fileId = msg.photo[msg.photo.length - 1].file_id;
            const seq = await kv(['INCR', 'shop_seq']);
            if (!seq) {
                await tg('sendMessage', { chat_id: chatId, text: '❌ DB 연결 오류로 저장하지 못했습니다.' });
                return res.status(200).json({ ok: true });
            }

            const id = String(seq);
            const product = {
                id: 'p_' + id,
                seq: Number(seq),
                cat: parsed.cat,
                line: parsed.brand || CAT_LABEL[parsed.cat],
                title: parsed.brand ? `${parsed.brand} ${parsed.title}` : parsed.title,
                price: parsed.price,
                colors: [],
                sizes: [],
                desc: parsed.desc || '1대1 QC 검수 후 배송 · 상세 문의 @mungge888',
                imgUrl: `${API_BASE}/api/img?id=${encodeURIComponent(fileId)}`,
                stock: true,
                createdAt: Date.now()
            };

            await kv(['HSET', 'shop_products', id, JSON.stringify(product)]);
            const priceTxt = product.price ? `₩${product.price.toLocaleString('ko-KR')}` : '가격 문의';
            await tg('sendMessage', {
                chat_id: chatId,
                text: `✅ 미니앱 등록 완료! (#${id})\n• 카테고리: ${CAT_LABEL[product.cat]}\n• 상품명: ${product.title}\n• 가격: ${priceTxt}\n\n전달용 카드 만들기: /공유 ${id}`
            });
            return res.status(200).json({ ok: true });
        }

        if (txt === '/start' || txt === '/help' || txt === '/도움말') {
            const guide = await tg('sendMessage', {
                chat_id: chatId,
                text: '📌 *[멍게샵 상품 등록 방법]*\n\n사진 올릴 때 아래 순서대로 적어서 보내세요!\n`카테고리 / 브랜드 / 상품명 / 가격`\n\n예시:\n`시계 / 롤렉스 / 데이토나 헐크 / 850000`\n`패딩 / 몽클레어 / 마야 패딩 / 320000`\n\n• **카테고리**: `패딩` `상의` `하의` `신발` `가방` `시계`\n• `/목록` — 등록된 상품 보기\n• `/공유 번호` — 그룹방 전달용 상품 카드 (예: `/공유 14`)\n• `/품절 번호` — 품절 전환 (예: `/품절 1`)\n• `/삭제 번호` — 상품 삭제 (예: `/삭제 1`)',
                parse_mode: 'Markdown'
            });
            if (guide && guide.ok && guide.result && guide.result.message_id) {
                await tg('pinChatMessage', {
                    chat_id: chatId,
                    message_id: guide.result.message_id,
                    disable_notification: true
                });
            }
        } else if (txt === '/목록' || txt === '/list') {
            const raw = await kv(['HGETALL', 'shop_products']);
            const items = [];
            if (Array.isArray(raw)) {
                for (let i = 0; i < raw.length; i += 2) {
                    try { items.push(JSON.parse(raw[i + 1])); } catch (e) {}
                }
            }
            items.sort((a, b) => (b.seq || 0) - (a.seq || 0));
            if (!items.length) {
                await tg('sendMessage', { chat_id: chatId, text: '📭 현재 등록된 상품이 없습니다.' });
            } else {
                const lines = items.slice(0, 40).map(p => {
                    const pr = p.price ? `₩${p.price.toLocaleString('ko-KR')}` : '문의';
                    const st = p.stock ? '판매중' : '품절';
                    return `#${p.seq} [${CAT_LABEL[p.cat] || p.cat}] ${p.title} · ${pr} (${st})`;
                });
                await tg('sendMessage', { chat_id: chatId, text: `🛍️ 등록 상품 (${items.length}개)\n\n${lines.join('\n')}` });
            }
        } else if (txt.startsWith('/삭제 ')) {
            const num = txt.replace('/삭제 ', '').replace('#', '').trim();
            const del = await kv(['HDEL', 'shop_products', num]);
            await tg('sendMessage', {
                chat_id: chatId,
                text: del ? `🗑️ #${num} 상품을 삭제했습니다.` : `⚠️ #${num} 상품을 찾지 못했습니다.`
            });
        } else if (txt.startsWith('/공유 ') || txt.startsWith('/share ')) {
            const num = txt.replace(/^\/(공유|share)\s+/, '').replace('#', '').trim();
            const raw = await kv(['HGET', 'shop_products', num]);
            if (!raw) {
                await tg('sendMessage', { chat_id: chatId, text: `⚠️ #${num} 상품을 찾지 못했습니다.` });
            } else {
                const p = JSON.parse(raw);
                const rawImg = (Array.isArray(p.images) && p.images[0]) || p.imgUrl || '';
                const m = String(rawImg).match(/[?&]id=([^&]+)/);
                const photoRef = m ? decodeURIComponent(m[1]) : rawImg;
                const priceTxt = p.price ? `₩${p.price.toLocaleString('ko-KR')}` : '가격 문의';
                const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
                const caption = `<b>[+888 멍게샵] ${esc(p.title)}</b>\n💰 <b>${esc(priceTxt)}</b>\n\n• 1대1 QC 검수 후 배송\n• 해외 7일 · 국내 2일\n\n👇 아래 버튼 눌러서 바로 주문하세요!`;
                const btnPrimary = {
                    inline_keyboard: [[{
                        text: '멍게샵 쇼핑몰 바로가기',
                        url: 'https://t.me/MUNGGE888_BOT?start=shop',
                        style: 'primary',
                        icon_custom_emoji_id: '6098396777663178526'
                    }]]
                };
                let sent = await tg('sendPhoto', {
                    chat_id: chatId,
                    photo: photoRef,
                    caption,
                    parse_mode: 'HTML',
                    reply_markup: btnPrimary
                });
                if (!sent || !sent.ok) {
                    sent = await tg('sendPhoto', {
                        chat_id: chatId,
                        photo: photoRef,
                        caption,
                        parse_mode: 'HTML',
                        reply_markup: {
                            inline_keyboard: [[{
                                text: '🛍️ 멍게샵 쇼핑몰 바로가기',
                                url: 'https://t.me/MUNGGE888_BOT?start=shop',
                                style: 'primary'
                            }]]
                        }
                    });
                }
            }
        } else if (txt.startsWith('/품절 ')) {
            const num = txt.replace('/품절 ', '').replace('#', '').trim();
            const raw = await kv(['HGET', 'shop_products', num]);
            if (!raw) {
                await tg('sendMessage', { chat_id: chatId, text: `⚠️ #${num} 상품을 찾지 못했습니다.` });
            } else {
                const p = JSON.parse(raw);
                p.stock = !p.stock;
                await kv(['HSET', 'shop_products', num, JSON.stringify(p)]);
                await tg('sendMessage', {
                    chat_id: chatId,
                    text: `🔄 #${num} ${p.title} → ${p.stock ? '판매중' : '품절(SOLD OUT)'} 변경 완료`
                });
            }
        } else {
            await tg('sendMessage', {
                chat_id: chatId,
                text: '📸 상품 **사진**과 함께 `카테고리 / 브랜드 / 상품명 / 가격`을 보내시면 바로 올라갑니다!\n명령어 보기: /도움말',
                parse_mode: 'Markdown'
            });
        }

        return res.status(200).json({ ok: true });
    } catch (err) {
        return res.status(200).json({ ok: true });
    }
};
