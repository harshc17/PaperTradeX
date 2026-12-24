/**
 * Shared market-data service. NSE reads keep their existing backoff; active
 * instruments share a one-second batched quote read and WebSocket broadcast.
 * Provider timestamps remain authoritative, including delayed free feeds.
 * Closed-market snapshots and quote freshness checks remain unchanged.
 */

const NSEClient = require('./NSEClient');
const HistoricalClient = require('./HistoricalClient');
const TradeEngine = require('./TradeEngine');
const { quoteKey, quoteTime, isFreshQuote, nseQuoteTime } = require('./QuoteIdentity');
const OfficialIndexSnapshot = require('./OfficialIndexSnapshot');
const IndexIntraday = require('./IndexIntraday');
const PublicReadCache = require('./PublicReadCache');
const { isMarketIndex } = require('./MarketIndex');
const closingQuote = require('./ClosingQuote');
const OfficialCashClose = require('./OfficialCashClose');
const returnSessionDate = require('./ReturnSession');
const quoteStore = require('./MarketQuoteStore');

function lastCompletedSession(now = new Date()) {
    const ist = new Date(+now + 330 * 60000);
    const minutes = ist.getUTCHours() * 60 + ist.getUTCMinutes();
    const day = ist.toISOString().slice(0, 10);
    const sessionEnd = new Date(`${day}T18:00:00+05:30`);
    return returnSessionDate(new Date(+sessionEnd - (minutes < 930 ? 86400000 : 0)), NSEClient.constructor.HOLIDAYS);
}

// We use NSEClient.constructor.isMarketHours() instead.

const NSE_POLL_OPEN   = 3000;  // 3s during market hours
const NSE_POLL_CLOSED = 60000; // 60s when market is closed
const BROADCAST_OPEN  = 1000;  // 1s broadcast when live
const BROADCAST_CLOSED = 5000; // 5s broadcast when closed
const NSE_ALL_INDICES_TIMEOUT = 2500;

// Stocks to always track beyond Nifty 50
const EXTRA_STOCKS = [
    'ETERNAL', 'PAYTM', 'NYKAA', 'POLICYBZR',
    'IRFC', 'HAL', 'BEL', 'IRCTC', 'TATAPOWER',
    'TRENT', 'SHRIRAMFIN', 'JIOFIN', 'SUZLON', 'RVNL',
];

// Index names for the header ticker
// yahooSymbol: override if Yahoo Finance uses a different ticker than `key`
const TRACKED_INDICES = [
    { key: '^NSEI',       name: 'NIFTY 50',    yahooSymbol: '^NSEI'       },
    { key: '^BSESN',      name: 'SENSEX',       yahooSymbol: '^BSESN'      },
    { key: '^NSEBANK',    name: 'BANK NIFTY',   yahooSymbol: '^NSEBANK'    },
    // Those Yahoo symbols identify different indices; use exact NSE names only.
    { key: '^MIDCPNIFTY', name: 'MIDCPNIFTY',  yahooSymbol: null          },
    { key: '^FINNIFTY',   name: 'FINNIFTY',    yahooSymbol: null          },
    { key: '^BANKEX',     name: 'BANKEX',      yahooSymbol: 'BSE-BANK.BO' },
];

// Map from NSE index API name → our key
// NSE's allIndices lists SENSEX under several possible names depending on the day:
const NSE_INDEX_MAP = {
    'NIFTY 50':           '^NSEI',
    'NIFTY BANK':         '^NSEBANK',
    'NIFTY MIDCAP SELECT': '^MIDCPNIFTY',
    'NIFTY FINANCIAL SERVICES': '^FINNIFTY',
    // SENSEX variants (BSE index, NSE sometimes lists it under these names)
    'S&P BSE SENSEX':     '^BSESN',
    'S&P BSE Sensex':     '^BSESN',
    'BSE SENSEX':         '^BSESN',
    'SENSEX':             '^BSESN',
};

class MarketDataService {
    constructor(io) {
        this.io = io;
        this.subscribers = new Set();
        this.prioritySymbols = new Set(); // actively viewed — fetched every cycle
        this.symbolViewers = new Map();
        this.restLeases = new Map();
        this.cache = {};
        this.quoteRequests = new Map();
        this.lastFallbackAttempt = new Map();
        this.indexReads = new PublicReadCache(1);
        this.intradayReads = new PublicReadCache(2);
        this._broadcastInterval = null;
        this._lastAllIndicesErrorLogTs = 0;
        this._allIndicesCooldownUntil = 0;

        // Pre-subscribe to common stocks
        const defaults = [
            'RELIANCE', 'TCS', 'HDFCBANK', 'INFY', 'ICICIBANK', 'SBIN',
            'TMPV', 'ITC', 'ETERNAL', 'AXISBANK', 'WIPRO', 'BAJFINANCE',
        ];
        defaults.forEach(s => this.subscribers.add(s));
        this.defaultSymbols = new Set(defaults);
    }

    async restoreSnapshots() {
        for (const q of await quoteStore.restore()) {
            const key = quoteKey(q.symbol), at = quoteTime(q.timestamp);
            if (!(q.price > 0) || !Number.isFinite(at) || at > Date.now() + 5000 ||
                (this.cache[key] && quoteTime(this.cache[key].timestamp) >= at)) continue;
            const restored = { symbol: key, shortname: q.shortname || key, price: q.price,
                prevPrice: q.price, change: q.change, prevClose: q.prevClose, dayChange: q.dayChange,
                timestamp: new Date(at), source: `last-known:${q.source || 'unknown'}` };
            this.cache[key] = restored;
            if (!key.startsWith('^') && !key.endsWith('.BO')) this.cache[key + '.NS'] = restored;
        }
    }

    /** Subscribe to live updates for a symbol (bare NSE symbol, no .NS suffix) */
    subscribe(symbol, viewerId = null) {
        if (typeof symbol !== 'string' || !symbol.trim()) return null;
        const bare = quoteKey(symbol);
        if (viewerId) {
            if (!this.symbolViewers.has(bare)) this.symbolViewers.set(bare, new Set());
            this.symbolViewers.get(bare).add(viewerId);
        } else this.restLeases.set(bare, Date.now() + 30000);
        this.subscribers.add(bare);
        this.prioritySymbols.add(bare);
        return this.cache[bare] || null;
    }

    /** Unmark a symbol from priority when user navigates away */
    deprioritize(symbol, viewerId = null) {
        if (typeof symbol !== 'string' || !symbol.trim()) return;
        const bare = quoteKey(symbol);
        if (viewerId) {
            this.symbolViewers.get(bare)?.delete(viewerId);
            if (!this.symbolViewers.get(bare)?.size) this.symbolViewers.delete(bare);
        } else this.restLeases.delete(bare);
        this.pruneSubscriptions();
    }

    pruneSubscriptions(now = Date.now()) {
        for (const [symbol, expires] of this.restLeases) if (expires <= now) this.restLeases.delete(symbol);
        for (const symbol of this.prioritySymbols) {
            if (this.symbolViewers.get(symbol)?.size || this.restLeases.has(symbol)) continue;
            this.prioritySymbols.delete(symbol);
            if (!this.defaultSymbols.has(symbol)) this.subscribers.delete(symbol);
        }
    }

    _updateCache(bare, price, change, dayChange, shortname, timestamp = null, source = 'nse') {
        bare = quoteKey(bare);
        const prev = this.cache[bare];
        const at = quoteTime(timestamp);
        if (!(price > 0) || !Number.isFinite(at)) return prev || null;
        if (prev && quoteTime(prev.timestamp) > at) return prev;
        const sameTick = prev && prev.price === price && quoteTime(prev.timestamp) === at;
        const normalizedChange = parseFloat((change || 0).toFixed(2));
        const normalizedDayChange = parseFloat((dayChange || 0).toFixed(2));
        if (sameTick && prev.change === normalizedChange && prev.dayChange === normalizedDayChange && prev.source === source) return prev;
        const data = {
            symbol:    bare,
            shortname: shortname || bare,
            price:     price,
            prevPrice: prev?.price ?? price,
            change:    normalizedChange,
            prevClose: Math.round((price - normalizedChange) * 100) / 100,
            dayChange: normalizedDayChange,
            timestamp: new Date(at),
            receivedAt: new Date(),
            source,
        };
        this.cache[bare] = data;
        quoteStore.record(data);
        if (!sameTick && source !== 'official-nse-cash-close' && !isMarketIndex(bare) && isFreshQuote(data)) TradeEngine.processMarketTick(bare, price).catch(() => {});
        if (!bare.startsWith('^') && !bare.endsWith('.BO')) this.cache[bare + '.NS'] = data;

        // Emit lightweight price_tick for priority symbols
        if (this.prioritySymbols.has(bare)) {
            this.io.emit('price_tick', {
                symbol:    bare,
                price:     price,
                prevPrice: prev?.price ?? price,
                change:    data.change,
                dayChange: data.dayChange,
                timestamp: data.timestamp,
                source: data.source,
            });
        }
        return data;
    }

    /** Fetch all Nifty 50 constituents in one NSE call */
    async _fetchNifty50() {
        const data = await NSEClient.indexConstituents('NIFTY 50');
        const stocks = data?.data || [];
        const updates = {};
        for (const s of stocks) {
            if (!s.symbol || !s.lastPrice) continue;
            const d = this._updateCache(
                s.symbol,
                s.lastPrice,
                s.change      ?? 0,
                s.pChange     ?? 0,
                s.companyName || s.symbol,
                nseQuoteTime(data.timestamp),
            );
            if (!d) continue;
            updates[s.symbol]          = d;
            updates[s.symbol + '.NS']  = d;
        }
        return updates;
    }

    /** Fetch all major indices in one call (NSE) + SENSEX fallback via Yahoo */
    async _fetchIndices() {
        return this.indexReads.load('indices', NSEClient.constructor.isMarketHours() ? 3000 : 60000, () => this._loadIndices());
    }

    async _loadIndices() {
        const updates = {};

        const now = Date.now();
        // Read the completed-session report in parallel so a slow live provider
        // cannot hold the index display empty during an outage.
        const closeRead = OfficialIndexSnapshot.latest().catch(() => ({}));
        void closeRead.then(closes => {
            for (const [key, quote] of Object.entries(closes)) {
                if (this.cache[key] && quoteTime(this.cache[key].timestamp) >= quoteTime(quote.timestamp)) continue;
                this.cache[key] = quote;
                quoteStore.record(quote);
            }
        });

        // ── 1. NSE allIndices (covers Nifty 50, Bank Nifty, sometimes SENSEX) ──
        if (now >= this._allIndicesCooldownUntil) {
            try {
                const data = await Promise.race([
                    NSEClient.allIndices(),
                    new Promise(resolve => setTimeout(() => resolve(null), NSE_ALL_INDICES_TIMEOUT)),
                ]);

                if (!data) {
                    throw new Error(`allIndices timed out after ${NSE_ALL_INDICES_TIMEOUT}ms`);
                }

                const indices = data?.data || [];
                for (const idx of indices) {
                    const key = NSE_INDEX_MAP[idx.index];
                    if (!key) continue;
                    const at = nseQuoteTime(data.timestamp || idx.lastUpdateTime);
                    if (!Number.isFinite(at)) continue;
                    const d = this._updateCache(key, idx.last, idx.variation, idx.percentChange, idx.index, at);
                    if (d) updates[key] = d;
                }
            } catch (e) {
                this._allIndicesCooldownUntil = Date.now() + 5 * 60 * 1000;
                if (now - this._lastAllIndicesErrorLogTs > 60000) {
                    console.warn('[MarketData] allIndices unavailable, cooling down for 5m:', e.message);
                    this._lastAllIndicesErrorLogTs = now;
                }
            }
        }

        // ── 2. Yahoo fallback for all tracked indices ─────────────────────────
        // Keeps index points live even when NSE omits an index or blocks requests.
        await Promise.allSettled(
            TRACKED_INDICES.map(async ({ key, name, yahooSymbol }) => {
                if (updates[key] || !yahooSymbol) return;
                try {
                    let q = await HistoricalClient.indexQuote(yahooSymbol || key);
                    if (!q && !NSEClient.constructor.isMarketHours()) {
                        q = await closingQuote(key, returnSessionDate(new Date(), NSEClient.constructor.HOLIDAYS),
                            (symbol, period) => HistoricalClient.historical(symbol, period));
                    }
                    if (!q) return;
                    const d = this._updateCache(key, q.price, q.change, q.dayChange, name, q.timestamp, q.source);
                    if (d) updates[key] = d;
                } catch {
                    // silent fallback failure
                }
            })
        );

        // Continue collecting late candles after close; a delayed 15:00 point
        // must not become the permanent closing quote for the whole evening.
        {
            await Promise.allSettled(['^MIDCPNIFTY', '^FINNIFTY'].filter(key => !updates[key]).map(async key => {
                const series = await this.intradayReads.load(key, 15000,
                    () => IndexIntraday.historical(key).catch(() => null), () => true);
                if (!series) return;
                const point = series.data.at(-1);
                if (!point || !(series.prevClose > 0)) return;
                const change = point.close - series.prevClose;
                const quote = this._updateCache(key, point.close, change, change / series.prevClose * 100,
                    key.slice(1), point.date, 'groww-delayed');
                if (quote) updates[key] = quote;
            }));
        }

        if (!updates['^MIDCPNIFTY'] || !updates['^FINNIFTY'] || !NSEClient.constructor.isMarketHours()) {
            const closes = await closeRead;
            for (const [key, quote] of Object.entries(closes)) {
                if (NSEClient.constructor.isMarketHours() && updates[key]) continue;
                if (this.cache[key] && quoteTime(this.cache[key].timestamp) > quoteTime(quote.timestamp)) continue;
                this.cache[key] = quote;
                quoteStore.record(quote);
                updates[key] = quote;
            }
        }

        return updates;
    }

    /** Fetch individual quotes for extras + priority symbols */
    async tradeQuote(symbol) {
        const key = quoteKey(symbol);
        if (isFreshQuote(this.cache[key])) return this.cache[key];
        return this.refreshSymbol(key, NSEClient._inBackoff);
    }

    // Provide a dated close while the live providers recover. The original
    // timestamp and source keep this quote ineligible for live trade execution.
    async lastKnownClose(symbol) {
        const key = quoteKey(symbol);
        try {
            const close = await OfficialCashClose.quote(key, lastCompletedSession());
            if (!(close?.price > 0)) return null;
            return this._updateCache(key, close.price, close.change, close.dayChange,
                this.cache[key]?.shortname || key, close.timestamp, close.source);
        } catch { return null; }
    }

    async refreshSymbol(bare, skipNse = false) {
        bare = quoteKey(bare);
        if (this.quoteRequests.has(bare)) return this.quoteRequests.get(bare);
        const request = (async () => {
            const cached = this.cache[bare];
            if (cached && !cached.source?.startsWith('last-known:') &&
                Date.now() - new Date(cached.timestamp).getTime() < 3000) return cached;
            if (!skipNse && !bare.endsWith('.BO')) {
                try {
                    // A blocked NSE session must not hold up the quote fallback
                    // for the full HTTP timeout on every newly opened stock.
                    let timer;
                    const ns = await Promise.race([
                        NSEClient.equityQuote(bare),
                        new Promise(resolve => { timer = setTimeout(() => resolve(null), 1500); }),
                    ]).finally(() => clearTimeout(timer));
                    if (ns?.priceInfo?.lastPrice > 0) {
                        const pi = ns.priceInfo;
                        const rawTime = ns.metadata?.lastUpdateTime;
                        const at = nseQuoteTime(rawTime);
                        if (Number.isFinite(at)) return this._updateCache(bare, pi.lastPrice, pi.change, pi.pChange, ns.info?.companyName, at);
                    }
                } catch { /* use the shared fallback below */ }
            }
            const fallbackWait = this.prioritySymbols.has(bare) ? 5000 : 15000;
            if (Date.now() - (this.lastFallbackAttempt.get(bare) || 0) < fallbackWait) return cached;
            this.lastFallbackAttempt.set(bare, Date.now());
            try {
                const q = await HistoricalClient.quoteDetail(bare);
                if (q?.regularMarketPrice > 0) {
                    const data = this._updateCache(bare, q.regularMarketPrice, q.regularMarketChange,
                        q.regularMarketChangePercent, q.shortName, q.regularMarketTime, 'yahoo-fallback');
                    const closeTime = Date.parse(`${lastCompletedSession()}T15:30:00+05:30`);
                    if (quoteTime(data?.timestamp) >= closeTime) return data;
                }
            } catch { /* preserve last known quote without inventing a price */ }
            // When live providers are unavailable, show the last completed
            // official NSE close with its original timestamp. It remains stale
            // during the next session and cannot trigger market orders.
            try {
                const close = await OfficialCashClose.quote(bare, lastCompletedSession());
                if (close?.price > 0) {
                    return this._updateCache(bare, close.price, close.change, close.dayChange,
                        cached?.shortname || bare, close.timestamp, close.source);
                }
            } catch { /* retain the last known quote if the archive is unavailable */ }
            return cached;
        })();
        this.quoteRequests.set(bare, request);
        try { return await request; } finally { this.quoteRequests.delete(bare); }
    }

    async _fetchExtras(skipNse = false) {
        this.pruneSubscriptions();
        const updates = {};
        const toFetch = [...new Set([
            ...Array.from(this.prioritySymbols),
            ...EXTRA_STOCKS,
            ...Array.from(this.subscribers),
        ])].filter(s => !s.startsWith('^'));

        await Promise.allSettled(
            toFetch.map(async (bare) => {
                // Skip if we have a very fresh price (< 1s old from Nifty50 fetch)
                const cached = this.cache[bare];
                if (cached && (Date.now() - new Date(cached.timestamp).getTime()) < 1000) return;

                try {
                    const d = await this.refreshSymbol(bare, skipNse);
                    if (!d) return;
                    updates[bare]         = d;
                    if (!bare.endsWith('.BO')) updates[bare + '.NS'] = d;
                } catch {
                    // silent — stock might not exist or NSE unavailable
                }
            })
        );
        return updates;
    }

    async _fetchFastQuotes() {
        this.pruneSubscriptions();
        const symbols = [...new Set([...this.prioritySymbols, ...TRACKED_INDICES.filter(index => index.yahooSymbol).map(index => index.key)])];
        const quotes = await HistoricalClient.quoteBatch(symbols);
        if (!Object.keys(quotes).length) throw new Error('No batch quotes');
        for (const [key, quote] of Object.entries(quotes)) {
            this._updateCache(key, quote.regularMarketPrice, quote.regularMarketChange,
                quote.regularMarketChangePercent, quote.shortName, quote.regularMarketTime, 'yahoo-fallback');
        }
    }

    startPolling(allowed = () => true) {
        const isOpen = NSEClient.constructor.isMarketHours();

        console.log(
            `[MarketData] Starting — NSE India API\n` +
            `  Market: ${isOpen ? '🟢 OPEN' : '🔴 CLOSED'}\n` +
            `  Poll: ${isOpen ? NSE_POLL_OPEN / 1000 : NSE_POLL_CLOSED / 1000}s | Broadcast: ${isOpen ? BROADCAST_OPEN / 1000 : BROADCAST_CLOSED / 1000}s`
        );

        let consecutiveErrors = 0;

        const fetchLoop = async () => {
            if (!allowed()) { setTimeout(fetchLoop, 1000); return; }
            const marketOpen = NSEClient.constructor.isMarketHours();
            const pollMs = marketOpen ? NSE_POLL_OPEN : NSE_POLL_CLOSED;

            if (!marketOpen) {
                setTimeout(fetchLoop, pollMs);
                return;
            }

            // If NSE client is in backoff, skip this cycle entirely
            if (NSEClient._inBackoff) {
                // Keep indices alive through Yahoo fallback while NSE is rate-limited/blocked.
                try {
                    const [indexUpdates, stockUpdates] = await Promise.all([
                        this._fetchIndices(), this._fetchExtras(true),
                    ]);
                    if (Object.keys(indexUpdates).length > 0) {
                        this.io.emit('market_update', { ...stockUpdates, ...indexUpdates });
                    } else if (Object.keys(stockUpdates).length > 0) {
                        this.io.emit('market_update', stockUpdates);
                    }
                } catch {
                    // silent
                }
                setTimeout(fetchLoop, Math.min(pollMs, 5000));
                return;
            }

            // FREEZE PRICES: If market is closed, do not fetch new ticks.
            // The REST realtime route serves a per-day closing snapshot for newly viewed symbols.
            if (!marketOpen) {
                setTimeout(fetchLoop, pollMs);
                return;
            }

            try {
                const [niftyRes, indexRes, extraRes] = await Promise.allSettled([
                    this._fetchNifty50(),
                    this._fetchIndices(),
                    this._fetchExtras(),
                ]);

                const allUpdates = {
                    ...(niftyRes.value || {}),
                    ...(indexRes.value || {}),
                    ...(extraRes.value || {}),
                };
                // The cache contains the newest accepted quote, regardless of
                // which concurrent provider request finished first.
                for (const key of Object.keys(allUpdates)) allUpdates[key] = this.cache[key] || allUpdates[key];

                if (Object.keys(allUpdates).length > 0) {
                    this.io.emit('market_update', allUpdates);
                    consecutiveErrors = 0;
                } else if (!marketOpen) {
                    // Market closed — normal to get empty updates
                    consecutiveErrors = 0;
                }
            } catch (e) {
                consecutiveErrors++;
                if (consecutiveErrors <= 3) {
                    console.error('[MarketData] Poll error:', e.message);
                }
            }

            setTimeout(fetchLoop, pollMs);
        };

        // First fetch shortly after startup
        setTimeout(fetchLoop, 1000);

        // One shared batched read avoids one provider request per viewer or symbol.
        let fastErrors = 0;
        const fastLoop = async () => {
            const started = Date.now();
            if (allowed() && NSEClient.constructor.isMarketHours()) {
                try {
                    await this._fetchFastQuotes();
                    fastErrors = 0;
                } catch { fastErrors = Math.min(fastErrors + 1, 5); }
            }
            const cadence = NSEClient.constructor.isMarketHours() ? Math.min(30000, 1000 * 2 ** fastErrors) : 5000;
            setTimeout(fastLoop, Math.max(0, cadence - (Date.now() - started)));
        };
        setTimeout(fastLoop, 1000);

        // Broadcast loop — adapts to market hours
        const startBroadcast = () => {
            if (this._broadcastInterval) clearInterval(this._broadcastInterval);
            const marketOpen = NSEClient.constructor.isMarketHours();
            const intervalMs = marketOpen ? BROADCAST_OPEN : BROADCAST_CLOSED;

            this._broadcastInterval = setInterval(() => {
                const cached = { ...this.cache };
                if (Object.keys(cached).length > 0) {
                    this.io.emit('market_update', cached);
                }
            }, intervalMs);
        };

        startBroadcast();

        // Re-evaluate broadcast interval every 5 minutes in case market opens/closes
        setInterval(startBroadcast, 5 * 60 * 1000);
    }
}

module.exports = MarketDataService;
