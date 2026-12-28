const PublicReadCache = require('./PublicReadCache');
const NSEClient = require('./NSEClient');
const returnSessionDate = require('./ReturnSession');
const cache = new PublicReadCache(8);
const INDEX_NAMES = {
    'NIFTY 50': { symbol: '^NSEI', shortname: 'NIFTY 50' },
    'NIFTY BANK': { symbol: '^NSEBANK', shortname: 'BANKNIFTY' },
    'NIFTY MIDCAP SELECT': { symbol: '^MIDCPNIFTY', shortname: 'MIDCPNIFTY' },
    'NIFTY FINANCIAL SERVICES': { symbol: '^FINNIFTY', shortname: 'FINNIFTY' },
};

function csvRow(line) {
    return (line.match(/("(?:[^"]|"")*"|[^,]*)(,|$)/g) || [])
        .map(field => field.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"').trim());
}

function sessionKey(value) {
    const text = String(value || '').trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
    const match = /^(\d{2})-(\d{2})-(\d{4})$/.exec(text);
    return match ? `${match[3]}-${match[2]}-${match[1]}` : null;
}

function numeric(value) {
    if (value == null || !String(value).trim() || String(value).trim() === '-') return NaN;
    return Number(String(value).replace(/,/g, '').trim());
}

function parseSnapshot(text, session, sourceUrl) {
    const lines = text.trim().split(/\r?\n/);
    const headers = csvRow((lines.shift() || '').replace(/^\uFEFF/, ''));
    const result = {};
    for (const line of lines) {
        const fields = csvRow(line);
        const row = Object.fromEntries(headers.map((key, i) => [key, fields[i]]));
        const index = INDEX_NAMES[row['Index Name']?.trim().toUpperCase()];
        if (!index || sessionKey(row['Index Date']) !== session) continue;
        const price = numeric(row['Closing Index Value'] ?? row.Closing ?? row.Close);
        const change = numeric(row['Points Change']);
        const dayChange = numeric(row['Change(%)']);
        if (!(price > 0) || !Number.isFinite(change) || !Number.isFinite(dayChange) || price - change <= 0) continue;
        result[index.symbol] = { ...index, price, change, dayChange, prevClose: price - change,
            timestamp: new Date(`${session}T15:30:00+05:30`),
            source: 'official-nse-close', asOf: session, sourceUrl };
    }
    return result;
}

async function readSession(session) {
    return cache.load(session, 60000, async () => {
        const path = `/content/indices/ind_close_all_${session.split('-').reverse().join('')}.csv`;
        let sourceUrl = `https://nsearchives.nseindia.com${path}`;
        try {
            let response = await fetch(sourceUrl, { signal: AbortSignal.timeout(8000) });
            if (response.status === 404) {
                sourceUrl = `https://archives.nseindia.com${path}`;
                response = await fetch(sourceUrl, { signal: AbortSignal.timeout(8000) });
            }
            return response.ok ? parseSnapshot(await response.text(), session, sourceUrl) : {};
        } catch { return {}; }
    });
}

async function latest(now = new Date()) {
    const ist = new Date(+now + 330 * 60000);
    // The closing report can be published after the trading session ends.
    const beforeClose = ist.getUTCHours() * 60 + ist.getUTCMinutes() < 930;
    const sessionEnd = new Date(`${ist.toISOString().slice(0, 10)}T18:00:00+05:30`);
    const session = returnSessionDate(beforeClose ? new Date(+sessionEnd - 86400000) : sessionEnd, NSEClient.constructor.HOLIDAYS);
    const current = await readSession(session);
    if (Object.values(INDEX_NAMES).every(index => current[index.symbol])) return current;
    const priorSession = returnSessionDate(new Date(`${session}T00:00:00+05:30`), NSEClient.constructor.HOLIDAYS);
    const prior = await readSession(priorSession);
    // Each quote retains its actual session and timestamp when a report is late.
    return { ...prior, ...current };
}

module.exports = { latest, parseSnapshot };
