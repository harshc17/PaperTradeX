// Short-lived cache of observations already received by the market-data service.
// Restored entries are display-only and retain their original observation time.
const mongoose = require('mongoose');

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_PENDING = 2000;
const pending = new Map();
let flushing = false;

function collection() {
    return mongoose.connection.readyState === 1 ? mongoose.connection.collection('market_quote_cache') : null;
}

function record(quote) {
    const at = +new Date(quote?.timestamp);
    if (!quote?.symbol || !(quote.price > 0) || !Number.isFinite(at) ||
        at > Date.now() + 5000 || Date.now() - at > RETENTION_MS || quote.source?.startsWith('last-known:')) return;
    const previous = pending.get(quote.symbol);
    if (previous && +new Date(previous.timestamp) > at) return;
    pending.delete(quote.symbol);
    pending.set(quote.symbol, {
        symbol: quote.symbol, shortname: quote.shortname || quote.symbol, price: quote.price,
        change: quote.change, prevClose: quote.prevClose, dayChange: quote.dayChange,
        timestamp: new Date(at), source: quote.source || 'unknown', expiresAt: new Date(at + RETENTION_MS),
    });
    if (pending.size > MAX_PENDING) pending.delete(pending.keys().next().value);
}

async function flush() {
    const db = collection();
    if (!db || flushing || !pending.size) return;
    flushing = true;
    const batch = [...pending.values()];
    pending.clear();
    try {
        // Preserve newer observations if two instances overlap during a deploy.
        await db.bulkWrite(batch.map(q => ({ updateOne: {
            filter: { _id: q.symbol }, upsert: true,
            update: [{ $replaceWith: { $cond: [
                { $gt: ['$timestamp', q.timestamp] }, '$$ROOT', { $literal: { _id: q.symbol, ...q } },
            ] } }],
        } })), { ordered: false });
    } catch {
        for (const q of batch) if (!pending.has(q.symbol)) record(q);
    } finally { flushing = false; }
}

async function restore() {
    const db = collection();
    if (!db) return [];
    try {
        // Expiration is also enforced in the query if TTL cleanup is unavailable.
        void db.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }).catch(() => {});
        return await db.find({ expiresAt: { $gt: new Date() } }).sort({ timestamp: -1 })
            .limit(MAX_PENDING).maxTimeMS(1500).toArray();
    } catch { return []; }
}

const timer = setInterval(() => { void flush(); }, 60000);
timer.unref();
module.exports = { record, flush, restore };
