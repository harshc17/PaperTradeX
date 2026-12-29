import { API_URL, BACKUP_API_URL } from './config';

type Listener = (url: string) => void;
const listeners = new Set<Listener>();
let active = API_URL;
let lastCheck = 0;
let checking: Promise<string> | null = null;
let started = false;
const degradedUntil = new Map<string, number>();
const rawFetch = (...args: Parameters<typeof fetch>) => globalThis.fetch(...args);
let marketRetryAt = 0;
let lastReachableAt = 0;
let indicesRequest: Promise<Response> | null = null;

export function getBackend() { return active; }
export function onBackendChange(listener: Listener) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}
function select(url: string) {
    if (active === url) return;
    active = url;
    listeners.forEach(listener => listener(url));
}
async function healthy(url: string) {
    try {
        const response = await rawFetch(`${url}/health`, {
            cache: 'no-store', signal: AbortSignal.timeout(3500),
        });
        return response.ok && (await response.json()).status === 'ok';
    } catch { return false; }
}

// Coalesce checks across screens; auth and validation failures are not outages.
export function checkBackend(force = false): Promise<string> {
    if (!BACKUP_API_URL || BACKUP_API_URL === API_URL) return Promise.resolve(active);
    if (checking) return checking;
    if (!force && Date.now() - lastCheck < 5000) return Promise.resolve(active);
    checking = (async () => {
        const [primary, backup] = await Promise.all([healthy(API_URL), healthy(BACKUP_API_URL)]);
        lastCheck = Date.now();
        if (primary && Date.now() >= (degradedUntil.get(API_URL) || 0)) select(API_URL);
        else if (backup) select(BACKUP_API_URL);
        else if (primary) select(API_URL);
        // Retain selection and account state when neither server is reachable.
        return active;
    })().finally(() => { checking = null; });
    return checking;
}
function startChecks() {
    if (started || typeof window === 'undefined' || !BACKUP_API_URL) return;
    started = true;
    void checkBackend();
    // Warm the standby while the app is visible. A sleeping free instance can still take time to wake.
    window.setInterval(() => {
        if (document.visibilityState === 'visible') void checkBackend(true);
    }, 60000);
    window.addEventListener('online', () => { void checkBackend(true); });
    window.addEventListener('focus', () => { void checkBackend(true); });
}

export async function apiFetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
    const url = String(input);
    if (!url.startsWith(`${API_URL}/`)) return rawFetch(input, init);
    startChecks();
    const method = (init.method || 'GET').toUpperCase();
    const path = url.slice(API_URL.length);
    const marketRead = method === 'GET' && (path.startsWith('/api/indices') ||
        path.startsWith('/api/market-status') || /^\/api\/stock\/[^/]+\/realtime(?:\?|$)/.test(path));
    // Let the service's requested cooldown apply to background market refreshes.
    if (marketRead && Date.now() < marketRetryAt) {
        return new Response(JSON.stringify({ error: 'Market data is temporarily busy.' }), {
            status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': String(Math.ceil((marketRetryAt - Date.now()) / 1000)) }
        });
    }
    const headers = new Headers(init.headers);
    const trade = method === 'POST' && path === '/api/trade';
    const authSignIn = method === 'POST' && (path === '/api/login' || path === '/api/auth/google');
    if (trade && !headers.has('Idempotency-Key')) headers.set('Idempotency-Key', crypto.randomUUID());
    const safeReplay = method === 'GET' || method === 'HEAD' || trade || authSignIn;
    const recoverableRead = method === 'GET';
    if (method !== 'GET' && method !== 'HEAD') await checkBackend();
    const target = active;
    const send = async (base: string) => {
        const controller = new AbortController();
        const abort = () => controller.abort(init.signal?.reason);
        if (init.signal?.aborted) abort();
        else init.signal?.addEventListener('abort', abort, { once: true });
        // A free Render instance can take about a minute to start after idling.
        const recentlyReachable = Date.now() - lastReachableAt < 120000;
        const timer = setTimeout(() => controller.abort(), recentlyReachable ? (method === 'GET' ? 20000 : 30000) : 90000);
        try {
            const result = await rawFetch(base + path, { ...init, headers, signal: controller.signal });
            if (result.ok) lastReachableAt = Date.now();
            if (marketRead && result.status === 429) {
                const retryAfter = result.headers.get('Retry-After');
                const seconds = retryAfter ? Number(retryAfter) : NaN;
                const date = retryAfter ? Date.parse(retryAfter) : NaN;
                const delay = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000
                    : Number.isFinite(date) ? Math.max(0, date - Date.now()) : 30000;
                marketRetryAt = Math.max(marketRetryAt, Date.now() + Math.max(1000, delay));
            }
            return result;
        }
        finally { clearTimeout(timer); init.signal?.removeEventListener('abort', abort); }
    };
    let response: Response | undefined;
    try {
        // The banner and dashboard request the same public indices together.
        // Share only requests without a caller-owned cancellation signal.
        if (marketRead && path === '/api/indices' && !init.signal) {
            if (!indicesRequest) {
                indicesRequest = send(target).finally(() => { indicesRequest = null; });
            }
            response = (await indicesRequest).clone();
        } else response = await send(target);
        if (response.status === 429 && method !== 'GET' && method !== 'HEAD') {
            throw new Error('PaperTradeX is receiving too many requests. Please wait a minute before trying again.');
        }
        // Database readiness alone cannot detect a host-specific market-provider failure.
        if (recoverableRead && BACKUP_API_URL && BACKUP_API_URL !== API_URL) {
            const indices = path === '/api/indices';
            const original = indices && response.ok ? await response.clone().json() : null;
            const indexKeys = ['^NSEI', '^BSESN', '^NSEBANK', '^MIDCPNIFTY', '^FINNIFTY', '^BANKEX'];
            const count = (data: Record<string, any> | null) => indexKeys.filter(key => data?.[key]?.price > 0).length;
            if ([502, 503, 504].includes(response.status) || (indices && response.ok && count(original) < indexKeys.length)) {
                const alternate = target === API_URL ? BACKUP_API_URL : API_URL;
                try {
                    const recovered = await send(alternate);
                    if (recovered.ok) {
                        const other = indices ? await recovered.clone().json() : null;
                        if (!indices || count(other) > count(original)) {
                            degradedUntil.set(target, Date.now() + 60000);
                            select(alternate);
                            return recovered;
                        }
                    }
                } catch { /* keep the original response when neither provider can serve this request */ }
            }
        }
        if (![502, 503, 504].includes(response.status)) return response;
        // Provider outages can produce a 503 from an otherwise healthy backend.
        if (await healthy(target)) return response;
    } catch (error) {
        if (init.signal?.aborted) throw error;
        if (response?.status === 429) throw error;
        if (marketRead) marketRetryAt = Math.max(marketRetryAt, Date.now() + 30000);
    }
    const next = await checkBackend(true);
    if (safeReplay && next !== target && !init.signal?.aborted) return send(next);
    if (response) return response;
    throw new Error(trade
        ? 'Order confirmation is unavailable. Check order history before placing another order.'
        : authSignIn
            ? 'Unable to reach PaperTradeX right now. Please try again in a minute.'
            : method === 'GET' || method === 'HEAD'
                ? 'PaperTradeX is temporarily unavailable. Please try again in a moment.'
                : 'Connection to PaperTradeX was interrupted. The request may have completed. Please check before trying again.');
}
