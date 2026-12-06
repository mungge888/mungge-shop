const BOT_TOKEN = process.env.ADMIN_BOT_TOKEN;

module.exports = async (req, res) => {
    const id = (req.query && req.query.id) || '';
    if (!BOT_TOKEN || !id) return res.status(400).end();

    try {
        const r1 = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/getFile?file_id=${encodeURIComponent(id)}`);
        const j1 = await r1.json();
        if (!j1.ok || !j1.result || !j1.result.file_path) return res.status(404).end();

        const fileUrl = `https://api.telegram.org/file/bot${BOT_TOKEN}/${j1.result.file_path}`;
        const r2 = await fetch(fileUrl);
        if (!r2.ok) return res.status(502).end();

        const buf = Buffer.from(await r2.arrayBuffer());
        const ct = r2.headers.get('content-type') || 'image/jpeg';
        res.setHeader('Content-Type', ct);
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        res.setHeader('Access-Control-Allow-Origin', '*');
        return res.status(200).send(buf);
    } catch (e) {
        return res.status(500).end();
    }
};
