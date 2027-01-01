/* 종료된 미니앱 API — 410 Gone */
module.exports = async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(410).end();
};
