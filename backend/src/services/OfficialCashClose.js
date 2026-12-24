const PublicReadCache = require('./PublicReadCache');
const { providerSymbol } = require('./InstrumentAliases');
const NseCashArchive = require('./NseCashArchive');
const cache = new PublicReadCache(4);

function csvRow(line) {
    return (line.match(/("(?:[^"]|"")*"|[^,]*)(,|$)/g) || [])
        .map(field => field.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"').trim());
}

function parseSnapshot(text, session, sourceUrl) {
    const lines = text.trim().split(/\r?\n/);
    const headers = csvRow((lines.shift() || '').replace(/^\uFEFF/, ''));
    const result = {};
    for (const line of lines) {
        const fields = csvRow(line);
        const row = Object.fromEntries(headers.map((name, i) => [name, fields[i]]));
        const modern = !!row.TckrSymb;
        const symbol = modern ? row.TckrSymb : row.SYMBOL;
        const series = modern ? row.SctySrs : row.SERIES;
        if (series !== 'EQ' || !symbol) continue;
        const date = modern ? Date.parse(`${row.TradDt}T15:30:00+05:30`) : Date.parse(`${row.DATE1} 15:30:00 GMT+0530`);
        if (!Number.isFinite(date) || new Date(date + 330 * 60000).toISOString().slice(0, 10) !== session) continue;
        const price = Number(modern ? row.ClsPric : row.CLOSE_PRICE), prevClose = Number(modern ? row.PrvsClsgPric : row.PREV_CLOSE);
        if (!(price > 0) || !(prevClose > 0)) continue;
        const change = Math.round((price - prevClose) * 100) / 100;
        result[symbol] = { price, prevClose, change, dayChange: change / prevClose * 100,
            timestamp: new Date(date), source: 'official-nse-cash-close', asOf: session, sourceUrl };
    }
    return result;
}
async function quote(symbol, session) {
    const key = providerSymbol(symbol).replace(/\.NS$/i, '');
    if (key.startsWith('^') || key.endsWith('.BO')) return null;
    const snapshot = await cache.load(session, 60000, async () => {
        try {
            const archive = await NseCashArchive.download(session);
            return archive ? parseSnapshot(archive.csv, session, archive.url) : {};
        } catch { return {}; }
    });
    return snapshot[key] || null;
}
module.exports = { quote, parseSnapshot };
