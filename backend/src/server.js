require('dotenv').config();
const crypto = require('crypto');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const validator = require('validator');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const { OAuth2Client } = require('google-auth-library');
const MarketDataService = require('./services/MarketData');
const TradeEngine = require('./services/TradeEngine');
const { assertTradable, isMarketIndex } = require('./services/MarketIndex');
const { connectDB, User, PendingSignup, Portfolio, Order, TransactionHistory, WeeklyChallenge, WeeklyChallengeTrade, RagDocument, seedAdmin, RagVector, McpConnection } = require('./models');
const NSEClient = require('./services/NSEClient');
const HistoricalClient = require('./services/HistoricalClient');
const closingQuote = require('./services/ClosingQuote');
const { quoteKey, quoteTime, isFreshQuote } = require('./services/QuoteIdentity');
const AIService = require('./services/AIService');
const AIAvailability = require('./services/AIAvailability');
const Mailer = require('./services/Mailer');
const { buildPnlReport } = require('./services/PnlReport');
const { buildPnlWorkbook } = require('./services/PnlWorkbook');
const OfficialCashClose = require('./services/OfficialCashClose');

// ── Security config (from env) ───────────────────────────────────────────────
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
    console.error('[FATAL] JWT_SECRET is not set. Refusing to start. Add it to backend/.env');
    process.exit(1);
}
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '24h';
const BCRYPT_ROUNDS = 12;
const FRONTEND_URL = (process.env.FRONTEND_URL || 'http://localhost:3000').replace(/\/$/, '');
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const googleClient = GOOGLE_CLIENT_ID ? new OAuth2Client(GOOGLE_CLIENT_ID) : null;

// Allowlisted CORS origins (comma-separated in CORS_ORIGIN, defaults to the local frontend).
const ALLOWED_ORIGINS = (process.env.CORS_ORIGIN || FRONTEND_URL)
    .split(',')
    .map(o => o.trim().replace(/\/$/, ''))
    .filter(Boolean);

const isAllowedOrigin = (origin) => {
    if (!origin) return true;
    if (ALLOWED_ORIGINS.includes('*')) return true;
    const cleanOrigin = origin.replace(/\/$/, '');
    if (ALLOWED_ORIGINS.includes(cleanOrigin)) return true;
    return false;
};

const app = express();
app.set('trust proxy', 1);

const server = http.createServer(app);
const io = new Server(server, { 
    cors: { 
        origin: (origin, callback) => callback(null, isAllowedOrigin(origin)),
        methods: ['GET', 'POST', 'OPTIONS'],
        credentials: true
    } 
});

app.use(helmet({ crossOriginResourcePolicy: false }));
app.use(cors({
    origin: (origin, callback) => callback(null, isAllowedOrigin(origin)),
    credentials: true,
    methods: ['GET', 'POST', 'DELETE', 'PUT', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'Idempotency-Key', 'MCP-Protocol-Version', 'MCP-Session-Id']
}));
app.use(express.json({ limit: '1mb' }));

const AUTH_RATE_LIMIT_MAX = parseInt(process.env.AUTH_RATE_LIMIT_MAX || '20', 10);
const API_RATE_LIMIT_MAX = parseInt(process.env.API_RATE_LIMIT_MAX || '5000', 10);

// ── Rate limiters ─────────────────────────────────────────────────────────────
// Strict limiter for authentication endpoints (brute-force / abuse protection).
const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: AUTH_RATE_LIMIT_MAX,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many attempts. Please try again later.' },
});
// Looser global limiter for the rest of the API.
const apiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: API_RATE_LIMIT_MAX,
    standardHeaders: true,
    legacyHeaders: false,
});
app.use('/api', apiLimiter);

// ── Password policy ───────────────────────────────────────────────────────────
function validatePassword(password) {
    if (typeof password !== 'string' || password.length < 8) {
        return 'Password must be at least 8 characters';
    }
    if (!/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) {
        return 'Password must contain at least one letter and one number';
    }
    return null;
}

const marketDataService = new MarketDataService(io);

const PORT = process.env.PORT || 3001;

app.get('/', (req, res) => res.send('PaperTradeX Backend Running'));
app.get('/health', (req, res) => {
    const ready = require('mongoose').connection.readyState === 1;
    res.status(ready ? 200 : 503).json({ status: ready ? 'ok' : 'unavailable' });
});

// --- AUTH ROUTES ---

const signupVerification = require('./services/SignupVerification')({ PendingSignup, User, mailer: Mailer, secret: JWT_SECRET });
app.post('/api/register', authLimiter, async (req, res) => {
    const { name, phone, email, password } = req.body;
    try {
        if (!email || !password || !name) return res.status(400).json({ error: 'Missing fields' });
        if (!validator.isEmail(String(email))) return res.status(400).json({ error: 'Invalid email address' });

        const pwdError = validatePassword(password);
        if (pwdError) return res.status(400).json({ error: pwdError });

        const normalizedEmail = String(email).toLowerCase().trim();
        const exists = await User.findOne({ email: normalizedEmail });
        if (exists) return res.status(409).json({ error: 'Email already registered' });

        if (Buffer.byteLength(password, 'utf8') > 72) return res.status(400).json({ error: 'Password is too long (maximum 72 bytes)' });
        if (!String(name).trim() || String(name).length > 100 || String(phone || '').length > 30) return res.status(400).json({ error: 'Enter a valid name and phone number' });
        if (!Mailer.isConfigured()) return res.status(503).json({ error: 'Email delivery is unavailable. Please try again later.' });
        const password_hash = await bcrypt.hash(password, BCRYPT_ROUNDS);
        await signupVerification.request({ name: String(name).trim(), phone: String(phone || '').trim(), email: normalizedEmail, password_hash });
        res.status(202).json({ success: true, verificationRequired: true, retryAfter: 60 });
    } catch (e) {
        const cooldown = e.message.startsWith('Please wait');
        res.status(cooldown ? 429 : 503).json({ error: cooldown ? e.message : 'Email delivery is unavailable. Please try again later.' });
    }
});

app.post('/api/verify-signup-otp', authLimiter, async (req, res) => {
    try {
        const user = await signupVerification.verify(req.body.email, req.body.code);
        const token = jwt.sign({ id: user._id.toString(), role: user.role, tokenVersion: user.tokenVersion || 0 }, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
        res.set('Cache-Control', 'no-store').json({ success: true, token, user: { id: user._id, name: user.name, email: user.email, role: user.role, balance: user.balance } });
    } catch {
        res.status(400).json({ error: 'Invalid or expired code. Request a new code after five failed attempts. If already verified, sign in.' });
    }
});

app.post('/api/login', authLimiter, async (req, res) => {
    const { email, password } = req.body;
    try {
        if (typeof email !== 'string' || typeof password !== 'string') {
            return res.status(401).json({ error: 'Invalid email or password' });
        }
        const user = await User.findOne({ email: email?.toLowerCase().trim() });
        // Generic message for both cases to avoid user enumeration.
        if (!user || !user.password_hash) {
            return res.status(401).json({ error: 'Invalid email or password' });
        }

        const match = await bcrypt.compare(password || '', user.password_hash);
        if (!match) return res.status(401).json({ error: 'Invalid email or password' });

        const token = jwt.sign({ id: user._id.toString(), role: user.role, tokenVersion: user.tokenVersion || 0 }, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
        res.json({ success: true, token, user: { id: user._id, name: user.name, email: user.email, role: user.role, balance: user.balance } });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// --- Google Sign-In ---
const googleSignIn = require('./services/GoogleSignIn')({ User, clientId: GOOGLE_CLIENT_ID, secret: JWT_SECRET,
    verifyToken: async credential => (await googleClient.verifyIdToken({ idToken: credential, audience: GOOGLE_CLIENT_ID })).getPayload() });
app.get('/api/auth/google/config', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(googleSignIn.config());
});
app.post('/api/auth/google', authLimiter, async (req, res) => {
    try {
        if (req.get('origin') && !isAllowedOrigin(req.get('origin'))) return res.status(403).json({ error: 'Sign in from the PaperTradeX website.' });
        const user = await googleSignIn.signIn(req.body.credential, req.body.challenge);
        const token = jwt.sign({ id: user._id.toString(), role: user.role, tokenVersion: user.tokenVersion || 0 }, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
        res.json({ success: true, token, user: { id: user._id, name: user.name, email: user.email, role: user.role, balance: user.balance } });
    } catch (e) {
        res.status(e.status || 503).json({ error: e.status ? e.message : 'Google sign-in is temporarily unavailable. Please try again.' });
    }
});

// --- Email OTP password recovery ---
const passwordReset = require('./services/PasswordReset')({ User, mailer: Mailer, secret: JWT_SECRET, hashPassword: password => bcrypt.hash(password, BCRYPT_ROUNDS) });
app.post('/api/forgot-password', authLimiter, async (req, res) => {
    const { email } = req.body;
    if (typeof email !== 'string' || !validator.isEmail(email.trim())) return res.status(400).json({ error: 'Enter a valid email address' });
    try {
        await passwordReset.request(email);
        res.json({ success: true, message: 'If this email has a password account, a code has been sent.', retryAfter: 60 });
    } catch { res.status(503).json({ error: 'Email delivery is unavailable. Please try again later.' }); }
});
app.post('/api/verify-reset-otp', authLimiter, async (req, res) => {
    try {
        const token = await passwordReset.verify(req.body.email, req.body.code);
        res.set('Cache-Control', 'no-store').json({ success: true, token });
    } catch { res.status(400).json({ error: 'Invalid or expired code. Request a new code after five failed attempts.' }); }
});
app.post('/api/reset-password', authLimiter, async (req, res) => {
    const { email, token, password } = req.body;
    const error = validatePassword(password);
    if (error) return res.status(400).json({ error });
    if (Buffer.byteLength(password, 'utf8') > 72) return res.status(400).json({ error: 'Password is too long (maximum 72 bytes)' });
    try {
        await passwordReset.reset(email, token, password);
        res.json({ success: true, message: 'Password changed. Please sign in again.' });
    } catch { res.status(400).json({ error: 'Invalid or expired reset session. Please request a new code.' }); }
});

// --- PROTECTED TRADING ROUTES ---

// Middleware
const authenticateToken = (req, res, next) => {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : null;

    if (!token) return res.status(401).json({ error: 'Unauthorized' });

    jwt.verify(token, JWT_SECRET, async (err, user) => {
        if (err) {
            return res.status(403).json({ error: 'Session expired. Please login again.' });
        }
        try {
            const account = await User.findById(user.id);
            if (!account || (account.tokenVersion || 0) !== (user.tokenVersion || 0)) return res.status(403).json({ error: 'Session expired. Please login again.' });
            req.user = { ...user, role: account.role };
            return next();
        } catch { return res.status(503).json({ error: 'Account service temporarily unavailable. Please retry.' }); }
    });
}

app.post('/api/change-password', authLimiter, authenticateToken, async (req, res) => {
    const { currentPassword, newPassword, confirmPassword } = req.body || {};
    if (typeof currentPassword !== 'string' || !currentPassword || typeof newPassword !== 'string' || typeof confirmPassword !== 'string') {
        return res.status(400).json({ error: 'Enter your current password and both new password fields.' });
    }
    const passwordError = validatePassword(newPassword);
    if (passwordError) return res.status(400).json({ error: passwordError });
    if (Buffer.byteLength(currentPassword, 'utf8') > 72 || Buffer.byteLength(newPassword, 'utf8') > 72) {
        return res.status(400).json({ error: 'Password is too long (maximum 72 bytes).' });
    }
    if (newPassword !== confirmPassword) return res.status(400).json({ error: 'The new passwords do not match.' });
    if (currentPassword === newPassword) return res.status(400).json({ error: 'Choose a new password different from your current password.' });

    try {
        const account = await User.findById(req.user.id);
        if (!account) return res.status(404).json({ error: 'Account not found.' });
        if (!account.password_hash) return res.status(400).json({ error: 'This account uses Google sign-in and has no password to change.' });
        if (!(await bcrypt.compare(currentPassword, account.password_hash))) {
            return res.status(400).json({ error: 'Current password is incorrect.' });
        }

        const password_hash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
        const updated = await User.findOneAndUpdate(
            { _id: account._id, password_hash: account.password_hash },
            { $set: { password_hash }, $inc: { tokenVersion: 1 } },
            { new: true },
        );
        if (!updated) return res.status(409).json({ error: 'Password changed in another session. Sign in again and retry.' });

        const token = jwt.sign(
            { id: updated._id.toString(), role: updated.role, tokenVersion: updated.tokenVersion || 0 },
            JWT_SECRET,
            { expiresIn: JWT_EXPIRES_IN },
        );
        res.set('Cache-Control', 'no-store').json({
            success: true,
            token,
            user: { id: updated._id, name: updated.name, email: updated.email, role: updated.role, balance: updated.balance },
        });
    } catch {
        res.status(503).json({ error: 'Unable to change your password right now. Please try again.' });
    }
});

async function deleteAccountRecords(accountId, session) {
    await Portfolio.deleteMany({ user: accountId }, { session });
    await Order.deleteMany({ user: accountId }, { session });
    await TransactionHistory.deleteMany({ user: accountId }, { session });
    await WeeklyChallengeTrade.deleteMany({ user: accountId }, { session });
    await WeeklyChallenge.deleteMany({ user: accountId }, { session });
    await McpConnection.deleteMany({ user: accountId }, { session });
    await RagDocument.deleteMany({ owner: accountId }, { session });
}

async function verifyAccountAction(account, currentPassword) {
    if (!account.password_hash) return true;
    if (typeof currentPassword !== 'string' || !currentPassword) return false;
    return bcrypt.compare(currentPassword, account.password_hash);
}

app.post('/api/account/reset', authLimiter, authenticateToken, async (req, res) => {
    const { confirmation, currentPassword } = req.body || {};
    if (String(confirmation || '').trim().toUpperCase() !== 'RESET') {
        return res.status(400).json({ error: 'Type RESET to confirm this account reset.' });
    }

    let session;
    try {
        const account = await User.findById(req.user.id);
        if (!account) return res.status(404).json({ error: 'Account not found.' });
        if (!(await verifyAccountAction(account, currentPassword))) {
            return res.status(400).json({ error: account.password_hash ? 'Current password is incorrect.' : 'Confirm the account reset to continue.' });
        }

        session = await User.startSession();
        let resetUser;
        await session.withTransaction(async () => {
            const current = await User.findOne({
                _id: account._id,
                tokenVersion: account.tokenVersion || 0,
                password_hash: account.password_hash,
            }).session(session);
            if (!current) throw Object.assign(new Error('Your session changed. Sign in again before resetting the account.'), { status: 409 });

            await deleteAccountRecords(current._id, session);
            resetUser = await User.findOneAndUpdate(
                { _id: current._id, tokenVersion: current.tokenVersion || 0 },
                { $set: { balance: 100000 }, $inc: { tokenVersion: 1 } },
                { new: true, session },
            );
            if (!resetUser) throw Object.assign(new Error('Your session changed. Sign in again before resetting the account.'), { status: 409 });
        });

        const token = jwt.sign(
            { id: resetUser._id.toString(), role: resetUser.role, tokenVersion: resetUser.tokenVersion || 0 },
            JWT_SECRET,
            { expiresIn: JWT_EXPIRES_IN },
        );
        res.set('Cache-Control', 'no-store').json({
            success: true,
            token,
            user: { id: resetUser._id, name: resetUser.name, email: resetUser.email, role: resetUser.role, balance: resetUser.balance },
        });
    } catch (error) {
        res.status(error.status || 503).json({ error: error.status ? error.message : 'Unable to reset your account right now. Please try again.' });
    } finally {
        if (session) await session.endSession();
    }
});

app.delete('/api/account', authLimiter, authenticateToken, async (req, res) => {
    const { confirmation, currentPassword } = req.body || {};
    if (String(confirmation || '').trim().toUpperCase() !== 'DELETE') {
        return res.status(400).json({ error: 'Type DELETE to confirm account deletion.' });
    }

    let session;
    try {
        const account = await User.findById(req.user.id);
        if (!account) return res.status(404).json({ error: 'Account not found.' });
        if (!(await verifyAccountAction(account, currentPassword))) {
            return res.status(400).json({ error: account.password_hash ? 'Current password is incorrect.' : 'Confirm account deletion to continue.' });
        }

        session = await User.startSession();
        await session.withTransaction(async () => {
            const current = await User.findOne({
                _id: account._id,
                tokenVersion: account.tokenVersion || 0,
                password_hash: account.password_hash,
            }).session(session);
            if (!current) throw Object.assign(new Error('Your session changed. Sign in again before deleting the account.'), { status: 409 });

            await deleteAccountRecords(current._id, session);
            const deleted = await User.deleteOne({ _id: current._id, tokenVersion: current.tokenVersion || 0 }, { session });
            if (deleted.deletedCount !== 1) throw Object.assign(new Error('Your session changed. Sign in again before deleting the account.'), { status: 409 });
        });
        res.set('Cache-Control', 'no-store').json({ success: true });
    } catch (error) {
        res.status(error.status || 503).json({ error: error.status ? error.message : 'Unable to delete your account right now. Please try again.' });
    } finally {
        if (session) await session.endSession();
    }
});

// Comprehensive local search index with full Yahoo-compatible symbols
const LOCAL_STOCK_INDEX = [
    // ── Nifty 50 Blue Chips (Current Constituents) ──
    { symbol: 'RELIANCE.NS', shortname: 'Reliance Industries', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'TCS.NS', shortname: 'Tata Consultancy Services', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'HDFCBANK.NS', shortname: 'HDFC Bank', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'INFY.NS', shortname: 'Infosys', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'ICICIBANK.NS', shortname: 'ICICI Bank', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'SBIN.NS', shortname: 'State Bank of India', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'BHARTIARTL.NS', shortname: 'Bharti Airtel', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'ITC.NS', shortname: 'ITC Limited', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'LT.NS', shortname: 'Larsen & Toubro', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'BAJFINANCE.NS', shortname: 'Bajaj Finance', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'HINDUNILVR.NS', shortname: 'Hindustan Unilever', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'MARUTI.NS', shortname: 'Maruti Suzuki', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'SUNPHARMA.NS', shortname: 'Sun Pharmaceutical', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'AXISBANK.NS', shortname: 'Axis Bank', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'KOTAKBANK.NS', shortname: 'Kotak Mahindra Bank', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'TITAN.NS', shortname: 'Titan Company', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'ULTRACEMCO.NS', shortname: 'UltraTech Cement', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'TMPV.NS', shortname: 'Tata Motors Passenger Vehicles', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'NTPC.NS', shortname: 'NTPC Limited', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'POWERGRID.NS', shortname: 'Power Grid Corporation', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'M&M.NS', shortname: 'Mahindra & Mahindra', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'ONGC.NS', shortname: 'Oil and Natural Gas Corporation', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'TRENT.NS', shortname: 'Trent Limited', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'BEL.NS', shortname: 'Bharat Electronics', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'SHRIRAMFIN.NS', shortname: 'Shriram Finance', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'COALINDIA.NS', shortname: 'Coal India', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'TATASTEEL.NS', shortname: 'Tata Steel', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'ADANIENT.NS', shortname: 'Adani Enterprises', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'ADANIPORTS.NS', shortname: 'Adani Ports & SEZ', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'JSWSTEEL.NS', shortname: 'JSW Steel', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'HCLTECH.NS', shortname: 'HCL Technologies', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'BAJAJ-AUTO.NS', shortname: 'Bajaj Auto', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'BAJAJFINSV.NS', shortname: 'Bajaj Finserv', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'GRASIM.NS', shortname: 'Grasim Industries', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'TECHM.NS', shortname: 'Tech Mahindra', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'ASIANPAINT.NS', shortname: 'Asian Paints', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'NESTLEIND.NS', shortname: 'Nestle India', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'CIPLA.NS', shortname: 'Cipla', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'DRREDDY.NS', shortname: "Dr. Reddy's Laboratories", quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'EICHERMOT.NS', shortname: 'Eicher Motors', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'WIPRO.NS', shortname: 'Wipro', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'APOLLOHOSP.NS', shortname: 'Apollo Hospitals', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'TATACONSUM.NS', shortname: 'Tata Consumer Products', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'BRITANNIA.NS', shortname: 'Britannia Industries', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'SBILIFE.NS', shortname: 'SBI Life Insurance', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'HDFCLIFE.NS', shortname: 'HDFC Life Insurance', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'HINDALCO.NS', shortname: 'Hindalco Industries', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'BPCL.NS', shortname: 'Bharat Petroleum', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'DIVISLAB.NS', shortname: "Divi's Laboratories", quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'INDUSINDBK.NS', shortname: 'IndusInd Bank', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'LTM.NS', shortname: 'LTM Limited', quoteType: 'EQUITY', exchange: 'NSE' },

    // ── High-Volume Mid Caps, Large Caps & New-Age Leaders ──
    { symbol: 'JIOFIN.NS', shortname: 'Jio Financial Services', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'ETERNAL.NS', shortname: 'Eternal (Zomato)', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'HAL.NS', shortname: 'Hindustan Aeronautics', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'VEDL.NS', shortname: 'Vedanta', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'IRFC.NS', shortname: 'Indian Railway Finance Corporation', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'IRCTC.NS', shortname: 'Indian Railway Catering & Tourism', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'TATAPOWER.NS', shortname: 'Tata Power', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'BHEL.NS', shortname: 'Bharat Heavy Electricals', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'RECLTD.NS', shortname: 'REC Limited', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'PFC.NS', shortname: 'Power Finance Corporation', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'BANKBARODA.NS', shortname: 'Bank of Baroda', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'PNB.NS', shortname: 'Punjab National Bank', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'CANBK.NS', shortname: 'Canara Bank', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'IOC.NS', shortname: 'Indian Oil Corporation', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'GAIL.NS', shortname: 'GAIL India', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'DLF.NS', shortname: 'DLF Limited', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'PIDILITIND.NS', shortname: 'Pidilite Industries', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'HAVELLS.NS', shortname: 'Havells India', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'VOLTAS.NS', shortname: 'Voltas', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'SIEMENS.NS', shortname: 'Siemens India', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'ABB.NS', shortname: 'ABB India', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'POLYCAB.NS', shortname: 'Polycab India', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'DIXON.NS', shortname: 'Dixon Technologies', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'PERSISTENT.NS', shortname: 'Persistent Systems', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'COFORGE.NS', shortname: 'Coforge', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'TATAELXSI.NS', shortname: 'Tata Elxsi', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'PAYTM.NS', shortname: 'One 97 Communications (Paytm)', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'NYKAA.NS', shortname: 'FSN E-Commerce Ventures (Nykaa)', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'POLICYBZR.NS', shortname: 'PB Fintech (PolicyBazaar)', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'SWIGGY.NS', shortname: 'Swiggy', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'MAXHEALTH.NS', shortname: 'Max Healthcare', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'FORTIS.NS', shortname: 'Fortis Healthcare', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'LUPIN.NS', shortname: 'Lupin', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'AUROPHARMA.NS', shortname: 'Aurobindo Pharma', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'ADANIPOWER.NS', shortname: 'Adani Power', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'ADANIGREEN.NS', shortname: 'Adani Green Energy', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'SUZLON.NS', shortname: 'Suzlon Energy', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'RVNL.NS', shortname: 'Rail Vikas Nigam Limited', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'MAZDOCK.NS', shortname: 'Mazagon Dock Shipbuilders', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'COCHINSHIP.NS', shortname: 'Cochin Shipyard', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'BDL.NS', shortname: 'Bharat Dynamics', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'DMART.NS', shortname: 'Avenue Supermarts (DMart)', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'MRF.NS', shortname: 'MRF', quoteType: 'EQUITY', exchange: 'NSE' },

    // ── ETFs (All Major Categories) ──
    { symbol: 'NIFTYBEES.NS', shortname: 'Nippon India Nifty BeES ETF', quoteType: 'ETF', exchange: 'NSE' },
    { symbol: 'JUNIORBEES.NS', shortname: 'Nippon India Junior BeES ETF', quoteType: 'ETF', exchange: 'NSE' },
    { symbol: 'BANKBEES.NS', shortname: 'Nippon India Bank BeES ETF', quoteType: 'ETF', exchange: 'NSE' },
    { symbol: 'PSUBNKBEES.NS', shortname: 'Nippon India PSU Bank BeES ETF', quoteType: 'ETF', exchange: 'NSE' },
    { symbol: 'ITBEES.NS', shortname: 'Nippon India IT BeES ETF', quoteType: 'ETF', exchange: 'NSE' },
    { symbol: 'AUTOBEES.NS', shortname: 'Nippon India Auto BeES ETF', quoteType: 'ETF', exchange: 'NSE' },
    { symbol: 'PHARMABEES.NS', shortname: 'Nippon India Pharma BeES ETF', quoteType: 'ETF', exchange: 'NSE' },
    { symbol: 'CONSUMBEES.NS', shortname: 'Nippon India Consumption BeES ETF', quoteType: 'ETF', exchange: 'NSE' },
    { symbol: 'INFRABEES.NS', shortname: 'Nippon India Infra BeES ETF', quoteType: 'ETF', exchange: 'NSE' },
    { symbol: 'GOLDBEES.NS', shortname: 'Nippon India Gold BeES ETF', quoteType: 'ETF', exchange: 'NSE' },
    { symbol: 'SILVERBEES.NS', shortname: 'Nippon India Silver BeES ETF', quoteType: 'ETF', exchange: 'NSE' },
    { symbol: 'CPSEETF.NS', shortname: 'CPSE ETF', quoteType: 'ETF', exchange: 'NSE' },
    { symbol: 'ICICIB22.NS', shortname: 'ICICI Prudential Bharat 22 ETF', quoteType: 'ETF', exchange: 'NSE' },
    { symbol: 'SBINIFTY50.NS', shortname: 'SBI Nifty 50 ETF', quoteType: 'ETF', exchange: 'NSE' },
    { symbol: 'SBINEXT50.NS', shortname: 'SBI Nifty Next 50 ETF', quoteType: 'ETF', exchange: 'NSE' },
    { symbol: 'SBIBANKNIF.NS', shortname: 'SBI Nifty Bank ETF', quoteType: 'ETF', exchange: 'NSE' },
    { symbol: 'SBIGOLD.NS', shortname: 'SBI Gold ETF', quoteType: 'ETF', exchange: 'NSE' },
    { symbol: 'NIFTYIETF.NS', shortname: 'ICICI Prudential Nifty 50 ETF', quoteType: 'ETF', exchange: 'NSE' },
    { symbol: 'PVTBANIETF.NS', shortname: 'ICICI Prudential Nifty Private Bank ETF', quoteType: 'ETF', exchange: 'NSE' },
    { symbol: 'ITIETF.NS', shortname: 'ICICI Prudential Technology ETF', quoteType: 'ETF', exchange: 'NSE' },
    { symbol: 'HDFCNIFTY.NS', shortname: 'HDFC Nifty 50 ETF', quoteType: 'ETF', exchange: 'NSE' },
    { symbol: 'HDFCNIFBAN.NS', shortname: 'HDFC Nifty Bank ETF', quoteType: 'ETF', exchange: 'NSE' },
    { symbol: 'HDFCGOLD.NS', shortname: 'HDFC Gold ETF', quoteType: 'ETF', exchange: 'NSE' },
    { symbol: 'BANKNIFTY1.NS', shortname: 'Kotak Banking ETF', quoteType: 'ETF', exchange: 'NSE' },
    { symbol: 'NIFTY1.NS', shortname: 'Kotak Nifty 50 ETF', quoteType: 'ETF', exchange: 'NSE' },
    { symbol: 'MID150BEES.NS', shortname: 'Nippon India Nifty Midcap 150 ETF', quoteType: 'ETF', exchange: 'NSE' },
    { symbol: 'HDFCSML250.NS', shortname: 'HDFC Nifty Smallcap 250 ETF', quoteType: 'ETF', exchange: 'NSE' },
    { symbol: 'MON100.NS', shortname: 'Motilal Oswal Nasdaq 100 ETF', quoteType: 'ETF', exchange: 'NSE' },
    { symbol: 'MAFANG.NS', shortname: 'Mirae Asset NYSE FANG+ ETF', quoteType: 'ETF', exchange: 'NSE' },
    { symbol: 'MASPTOP50.NS', shortname: 'Mirae Asset S&P 500 Top 50 ETF', quoteType: 'ETF', exchange: 'NSE' },
    { symbol: 'HNGSNGBEES.NS', shortname: 'Nippon India Hang Seng BeES ETF', quoteType: 'ETF', exchange: 'NSE' },
    { symbol: 'LIQUIDBEES.NS', shortname: 'Nippon India Liquid BeES ETF', quoteType: 'ETF', exchange: 'NSE' },
    { symbol: 'LIQUIDCASE.NS', shortname: 'Zerodha Nifty 1D Rate Liquid ETF', quoteType: 'ETF', exchange: 'NSE' },

    // ── Indices ──
    { symbol: '^NSEI', shortname: 'NIFTY 50', quoteType: 'INDEX', exchange: 'NSE' },
    { symbol: '^BSESN', shortname: 'SENSEX', quoteType: 'INDEX', exchange: 'BSE' },
    { symbol: '^NSEBANK', shortname: 'BANK NIFTY', quoteType: 'INDEX', exchange: 'NSE' },
    { symbol: '^NSMIDCP100', shortname: 'NIFTY MIDCAP 100', quoteType: 'INDEX', exchange: 'NSE' },
    { symbol: '^CNXIT', shortname: 'NIFTY IT', quoteType: 'INDEX', exchange: 'NSE' },
    { symbol: '^FINNIFTY', shortname: 'FINNIFTY', quoteType: 'INDEX', exchange: 'NSE' },
    { symbol: '^MIDCPNIFTY', shortname: 'MIDCPNIFTY', quoteType: 'INDEX', exchange: 'NSE' },

    // ── BSE Listed Stocks ──
    { symbol: 'NSE.BO', shortname: 'National Stock Exchange of India', quoteType: 'EQUITY', exchange: 'BSE' },
    { symbol: 'BSE.NS', shortname: 'BSE Limited', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'CDSL.NS', shortname: 'Central Depository Services', quoteType: 'EQUITY', exchange: 'NSE' },
    { symbol: 'MCX.BO', shortname: 'Multi Commodity Exchange', quoteType: 'EQUITY', exchange: 'BSE' },
];

const STOCK_META = new Map(
    LOCAL_STOCK_INDEX.map(item => [item.symbol.replace(/\.(NS|BO)$/i, '').toUpperCase(), item])
);

function getSymbolMeta(symbol) {
    return STOCK_META.get(symbol.replace(/\.(NS|BO)$/i, '').toUpperCase()) || null;
}

function shouldPreferYahoo(symbol) {
    const bare = quoteKey(symbol);
    const meta = getSymbolMeta(bare);
    // NSE also publishes ETF prices. Sending an NSE ETF to Yahoo while the
    // live market service uses NSE produces two valid but different quotes.
    // Keep NSE-listed stocks and ETFs on the same source throughout the app.
    return bare.startsWith('^') || symbol.toUpperCase().endsWith('.BO') || meta?.exchange === 'BSE';
}

app.get('/api/market-status', (req, res) => {
    const now = new Date();
    res.json({ ...NSEClient.getMarketStatus(now),
        returnSessionDate: require('./services/ReturnSession')(now, NSEClient.constructor.HOLIDAYS) });
});

const SEARCH_CACHE = {};
const SEARCH_CACHE_TTL = 60 * 1000 * 5; // 5 minutes

app.get('/api/search', async (req, res) => {
    const q = (req.query.q || '').toLowerCase().trim();
    if (!q) return res.json({ quotes: [] });

    if (SEARCH_CACHE[q] && Date.now() - SEARCH_CACHE[q].timestamp < SEARCH_CACHE_TTL) {
        return res.json({ quotes: SEARCH_CACHE[q].data });
    }

    // 1. Always search local index first (instant, no API call)
    const localResults = LOCAL_STOCK_INDEX.filter(item =>
        item.symbol.toLowerCase().replace(/\.(ns|bo)$/i, '').includes(q) ||
        item.shortname.toLowerCase().includes(q)
    );

    // 2. If we need more results, ask Yahoo Finance (covers all Indian stocks/ETFs)
    if (localResults.length < 5) {
        try {
            // Wrap with 800ms timeout so slow Yahoo never blocks the API response
            const yhResults = await Promise.race([
                HistoricalClient.search(q),
                new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 800)),
            ]);
            yhResults.forEach(y => {
                // Prioritize Indian exchanges
                const isIndian = y.exchange === 'NSI' || y.exchange === 'BSE' || (y.symbol && (y.symbol.endsWith('.NS') || y.symbol.endsWith('.BO')));
                if (isIndian && !localResults.find(l => l.symbol === y.symbol)) {
                    localResults.push({
                        symbol: y.symbol,
                        shortname: y.shortname || y.longname || y.symbol,
                        quoteType: y.quoteType || 'EQUITY',
                        exchange: y.exchange === 'NSI' ? 'NSE' : (y.exchange === 'BSE' ? 'BSE' : y.exchange)
                    });
                }
            });
        } catch (e) {
            if (e.message !== 'timeout') console.error('[Search] Yahoo fallback failed:', e.message);
        }
    }

    const finalResults = localResults.slice(0, 10);
    SEARCH_CACHE[q] = { timestamp: Date.now(), data: finalResults };
    res.json({ quotes: finalResults });
});

const STOCK_CACHE = {};
// Company details are separate from prices: sendStockDetail always overlays
// the current shared quote, so metadata does not need a new provider read per visit.
const STOCK_CACHE_TTL = 60 * 1000;
const NSE_FAIL_CACHE = {};
const NSE_FAIL_TTL = 5 * 60 * 1000;
const CLOSED_PRICE_CACHE = {};

function markNseFailure(symbol) {
    NSE_FAIL_CACHE[symbol] = Date.now();
}

function recentlyFailedNse(symbol) {
    return NSE_FAIL_CACHE[symbol] && (Date.now() - NSE_FAIL_CACHE[symbol] < NSE_FAIL_TTL);
}

function getIstDateKey(date = new Date()) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).formatToParts(date);

    const get = (type) => parts.find(part => part.type === type)?.value;
    return `${get('year')}-${get('month')}-${get('day')}`;
}

function formatUtcDateKey(dateObj) {
    const y = dateObj.getUTCFullYear();
    const m = String(dateObj.getUTCMonth() + 1).padStart(2, '0');
    const d = String(dateObj.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

function getPreviousBusinessDayKeyFromIstDate(istDateKey) {
    const [y, m, d] = istDateKey.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));

    do {
        dt.setUTCDate(dt.getUTCDate() - 1);
    } while (dt.getUTCDay() === 0 || dt.getUTCDay() === 6);

    return formatUtcDateKey(dt);
}

function getClosedMarketSessionKey(date = new Date()) {
    return require('./services/ReturnSession')(date, NSEClient.constructor.HOLIDAYS);
}

async function getClosedMarketPrice(symbol, fallbackPrice = null) {
    const bare = quoteKey(symbol);
    if (isMarketIndex(bare)) {
        await marketDataService._fetchIndices();
        return marketDataService.cache[bare] || null;
    }
    const dateKey = getClosedMarketSessionKey();
    const frozen = CLOSED_PRICE_CACHE[bare];

    if (frozen?.dateKey === dateKey && typeof frozen.price === 'number' && Date.now() - frozen.checkedAt < 60000) {
        return frozen;
    }

    let cached = marketDataService.cache[bare];
    let timestamp = cached?.timestamp || null;
    let price = null;
    let change = cached?.change ?? 0;
    let dayChange = cached?.dayChange ?? 0;
    let prevClose = cached?.prevClose ?? null;
    let source = 'cache';

    try {
        const quote = await OfficialCashClose.quote(bare, dateKey);
        if (quote) ({ price, change, dayChange, prevClose, timestamp, source } = quote);
    } catch { /* retain exact-exchange fallback if the official report is unavailable */ }

    if (!(price > 0)) try {
        // Completed daily bars bind both price and previous close to actual
        // consecutive sessions; quote metadata may still be a session behind.
        const quote = await closingQuote(bare, dateKey, (symbol, period) => HistoricalClient.historical(symbol, period));
        if (quote) ({ price, change, dayChange, prevClose, timestamp, source } = quote);
    } catch {
        // Use the last known in-memory price if chart data is unavailable.
    }

    if (!(price > 0)) {
        try {
            const yData = await HistoricalClient.quoteDetail(bare);
            const quote = closingQuote.fromProvider(yData, dateKey);
            if (quote) ({ price, change, dayChange, prevClose, timestamp, source } = quote);
        } catch { /* an unavailable close remains unavailable; never use a different session */ }
    }

    const cachedDay = Number.isFinite(quoteTime(cached?.timestamp))
        ? new Date(quoteTime(cached.timestamp) + 330 * 60000).toISOString().slice(0, 10) : null;
    if (!(price > 0) && cachedDay === dateKey && typeof fallbackPrice === 'number' && fallbackPrice > 0) {
        price = fallbackPrice;
        source = 'fallback';
    }

    if (!(price > 0) && cachedDay === dateKey && typeof cached?.price === 'number' && cached.price > 0) {
        price = cached.price;
        source = cached.source?.startsWith('last-known:') ? cached.source : 'last-known:cache';
        change = cached.change ?? change;
        dayChange = cached.dayChange ?? dayChange;
        prevClose = cached.prevClose ?? prevClose;
    }

    if (!(price > 0)) return null;

    if (!prevClose && price) {
        prevClose = price - change;
    }

    const entry = {
        dateKey,
        checkedAt: Date.now(),
        price,
        change,
        dayChange,
        prevClose,
        source,
        timestamp: Number.isFinite(quoteTime(timestamp)) ? new Date(quoteTime(timestamp)) : null,
    };
    CLOSED_PRICE_CACHE[bare] = entry;

    const cacheEntry = {
        symbol: bare,
        shortname: cached?.shortname || bare,
        price,
        prevPrice: prevClose,
        prevClose,
        change,
        dayChange,
        timestamp: entry.timestamp,
        isClosedMarketPrice: true,
        source,
    };
    marketDataService.cache[bare] = cacheEntry;
    if (!bare.endsWith('.BO')) marketDataService.cache[bare + '.NS'] = cacheEntry;

    return entry;
}

async function resolveStockPrice(symbol) {
    const quote = await marketDataService.tradeQuote(symbol);
    if (isFreshQuote(quote)) return quote;
    throw new Error('A fresh exchange quote is unavailable. Please retry when market data recovers.');
}
const resolveChallengePrice = resolveStockPrice;

async function loadCurrentChallenge(userId) {
    const challenge = await WeeklyChallenge.findOne({
        user: userId,
        status: { $in: ['ACTIVE', 'COMPLETED'] },
    }).sort({ createdAt: -1 });
    if (!challenge) return null;

    if (challenge.endAt.getTime() < Date.now() && challenge.status === 'ACTIVE') {
        challenge.status = 'EXPIRED';
        await challenge.save();
        return null;
    }

    if (challenge.endAt.getTime() < Date.now() && challenge.status === 'COMPLETED') {
        return null;
    }

    return challenge;
}

async function computeChallengeSnapshot(challengeDoc) {
    const challenge = challengeDoc.toObject ? challengeDoc.toObject() : challengeDoc;
    const positions = challenge.positions || [];

    const positionDetails = await Promise.all(
        positions.map(async (p) => {
            const q = await resolveChallengePrice(p.symbol);
            const currentValue = p.quantity * q.price;
            const invested = p.quantity * p.averagePrice;
            const pnl = currentValue - invested;
            return {
                symbol: p.symbol,
                quantity: p.quantity,
                averagePrice: p.averagePrice,
                ltp: q.price,
                currentValue: parseFloat(currentValue.toFixed(2)),
                pnl: parseFloat(pnl.toFixed(2)),
            };
        })
    );

    const positionsValue = positionDetails.reduce((acc, p) => acc + p.currentValue, 0);
    const equity = parseFloat((challenge.cashBalance + positionsValue).toFixed(2));
    const targetProfit = Math.max(1, challenge.targetBalance - challenge.initialBalance);
    const currentProfit = Math.max(0, equity - challenge.initialBalance);
    const progressPercent = parseFloat(Math.min((currentProfit / targetProfit) * 100, 100).toFixed(2));
    const targetRemaining = parseFloat(Math.max(challenge.targetBalance - equity, 0).toFixed(2));

    return {
        id: challenge._id,
        status: challenge.status,
        startAt: challenge.startAt,
        endAt: challenge.endAt,
        initialBalance: challenge.initialBalance,
        targetBalance: challenge.targetBalance,
        cashBalance: parseFloat(challenge.cashBalance.toFixed(2)),
        equity,
        pnl: parseFloat((equity - challenge.initialBalance).toFixed(2)),
        progressPercent,
        targetRemaining,
        positions: positionDetails,
    };
}

// ─── Stock Detail (NSE primary → Yahoo Finance fallback) ────────────────────
app.get('/api/stock/:symbol', async (req, res) => {
    const { symbol } = req.params;
    try {
        if (['^MIDCPNIFTY', '^FINNIFTY'].includes(symbol.toUpperCase())) {
            await marketDataService._fetchIndices();
            const quote = marketDataService.cache[symbol.toUpperCase()];
            return await sendStockDetail(res, symbol.toUpperCase(), {
                shortName: quote?.shortname || symbol.slice(1), quoteType: 'INDEX', exchange: 'NSE',
            });
        }
        // Preserve full exchange suffix (e.g. NSE.BO must NOT be forced to NSE.NS)
        const rawUpper = symbol.toUpperCase();
        const bare = rawUpper.replace(/\.(NS|BO)$/i, '');
        const isBo = rawUpper.endsWith('.BO');
        const yahooPreferred = shouldPreferYahoo(bare);

        // Cache key includes exchange suffix to avoid NSE.NS vs NSE.BO collision
        const cacheKey = rawUpper;
        if (STOCK_CACHE[cacheKey] && Date.now() - STOCK_CACHE[cacheKey].timestamp < STOCK_CACHE_TTL) {
            return await sendStockDetail(res, rawUpper, STOCK_CACHE[cacheKey].data);
        }

        // ── 1. Try NSE (preferred — rich data when market is open, .NS only) ──
        if (NSEClient.constructor.isMarketHours() && !NSEClient._inBackoff && !yahooPreferred && !isBo && !recentlyFailedNse(bare)) {
            try {
                let detailTimer;
                const nsData = await Promise.race([
                    NSEClient.equityQuote(bare),
                    new Promise(resolve => { detailTimer = setTimeout(() => resolve(null), 1500); }),
                ]).finally(() => clearTimeout(detailTimer));
                if (nsData?.priceInfo?.lastPrice) {
                const pi      = nsData?.priceInfo    || {};
                const info    = nsData?.info         || {};
                const meta    = nsData?.metadata     || {};
                const whl     = pi?.weekHighLow      || {};
                const ihLow   = pi?.intraDayHighLow  || {};
                const indInfo = nsData?.industryInfo || {};
                const secInfo = nsData?.securityInfo || {};

                const issuedShares = parseFloat(String(secInfo.issuedSize || '0').replace(/,/g, ''));
                const marketCapCr  = issuedShares > 0 && pi.lastPrice
                    ? parseFloat(((pi.lastPrice * issuedShares) / 1e7).toFixed(2))
                    : null;

                let currentPrice = pi.lastPrice ?? 0;
                
                // If market is closed, the user requested that the chart's final data point 
                // is the absolute source of truth to avoid visual discrepancies.
                if (!NSEClient.constructor.isMarketHours()) {
                    const closedPrice = await getClosedMarketPrice(bare, currentPrice);
                    if (closedPrice) currentPrice = closedPrice.price;
                }

                const data = {
                    symbol:                     bare + '.NS',
                    shortName:                  info.companyName || meta.companyName || bare,
                    regularMarketPrice:         currentPrice,
                    regularMarketChange:        pi.change         ?? 0,
                    regularMarketChangePercent: pi.pChange        ?? 0,
                    regularMarketPreviousClose: pi.previousClose  ?? 0,
                    regularMarketOpen:          pi.open           ?? 0,
                    regularMarketDayHigh:       ihLow.max         ?? 0,
                    regularMarketDayLow:        ihLow.min         ?? 0,
                    regularMarketVolume:        nsData?.marketDeptOrderBook?.tradeInfo?.totalTradedVolume ?? 0,
                    vwap:                       pi.vwap           ?? null,
                    marketCap:                  marketCapCr,
                    marketCapUnit:              'Cr',
                    fiftyTwoWeekHigh:           whl.max           ?? null,
                    fiftyTwoWeekLow:            whl.min           ?? null,
                    fiftyTwoWeekHighDate:       whl.maxDate       ?? null,
                    fiftyTwoWeekLowDate:        whl.minDate       ?? null,
                    pe:                         meta.pdSymbolPe   ? parseFloat(meta.pdSymbolPe) : null,
                    sectorPe:                   meta.pdSectorPe   ? parseFloat(meta.pdSectorPe) : null,
                    industry:                   meta.industry     || indInfo.basicIndustry || null,
                    sector:                     indInfo.sector    || indInfo.macro || null,
                    indices:                    (meta.pdSectorIndAll || []).slice(0, 5),
                    currency:                   'INR',
                    exchange:                   'NSE',
                    quoteType:                  'EQUITY',
                    profile:                    null,
                    dataSource:                 'nse',
                };
                STOCK_CACHE[cacheKey] = { timestamp: Date.now(), data };
                return await sendStockDetail(res, rawUpper, data);
            }
            } catch {
                markNseFailure(bare);
            }
        }

        // ── 2. Yahoo Finance fallback (always used for .BO stocks) ──
        if (!yahooPreferred && !isBo && !recentlyFailedNse(bare)) {
            console.log(`[Stock] NSE unavailable for ${bare}, using Yahoo Finance fallback`);
        }
        if (!isBo) markNseFailure(bare);
        // Pass rawUpper so .BO symbols stay .BO (not forced to .NS by HistoricalClient)
        const yData = await HistoricalClient.quoteDetail(rawUpper);

        if (!yData) {
            return res.status(404).json({ error: 'Stock not found' });
        }

        // Also try to get 52-week range from chart summary
        let w52High = yData.fiftyTwoWeekHigh ?? null;
        let w52Low  = yData.fiftyTwoWeekLow  ?? null;
        
        let currentPrice = yData.regularMarketPrice ?? 0;
        if (!NSEClient.constructor.isMarketHours()) {
            const closedPrice = await getClosedMarketPrice(rawUpper, currentPrice);
            if (closedPrice) currentPrice = closedPrice.price;
        }

        // Resolve exchange: .BO = BSE, otherwise NSE
        const resolvedExchange = isBo ? 'BSE' : (yData.exchange === 'BSE' ? 'BSE' : 'NSE');

        const data = {
            symbol:                     yData.symbol || rawUpper,
            shortName:                  yData.shortName || yData.longName || bare,
            regularMarketPrice:         currentPrice,
            regularMarketChange:        yData.regularMarketChange        ?? 0,
            regularMarketChangePercent: yData.regularMarketChangePercent ?? 0,
            regularMarketPreviousClose: yData.regularMarketPreviousClose ?? 0,
            regularMarketOpen:          yData.regularMarketOpen          ?? 0,
            regularMarketDayHigh:       yData.regularMarketDayHigh       ?? 0,
            regularMarketDayLow:        yData.regularMarketDayLow        ?? 0,
            regularMarketVolume:        yData.regularMarketVolume        ?? 0,
            vwap:                       null,
            marketCap:                  yData.marketCap ? yData.marketCap / 1e7 : null, // convert to Cr
            marketCapUnit:              'Cr',
            fiftyTwoWeekHigh:           w52High,
            fiftyTwoWeekLow:            w52Low,
            fiftyTwoWeekHighDate:       null,
            fiftyTwoWeekLowDate:        null,
            pe:                         yData.trailingPE ?? null,
            sectorPe:                   null,
            industry:                   yData.industry   ?? null,
            sector:                     yData.sector     ?? null,
            indices:                    [],
            currency:                   yData.currency   ?? 'INR',
            exchange:                   resolvedExchange,
            quoteType:                  yData.quoteType  ?? 'EQUITY',
            profile:                    null,
            dataSource:                 'yahoo',
        };
        STOCK_CACHE[cacheKey] = { timestamp: Date.now(), data };
        return await sendStockDetail(res, rawUpper, data);
    } catch (error) {
        console.error('[Stock] Detail error:', error.message);
        res.status(500).json({ error: error.message });
    }
});

// ─── AI Generated News — per-symbol daily cache ────────────────────────────
// Each symbol's AI news is generated once per calendar day (IST) and cached.
const _stockNewsCache = new Map(); // key: "SYMBOL:DATE", value: newsObject

app.get('/api/stock/:symbol/news', AIAvailability.requireAvailable, async (req, res) => {
    const { symbol } = req.params;
    try {
        const bare = quoteKey(symbol);
        const today = _todayIST ? _todayIST() : new Date().toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' });
        const cacheKey = `${bare}:${today}`;

        // Return cached result if available
        if (_stockNewsCache.has(cacheKey)) {
            return res.json({ ..._stockNewsCache.get(cacheKey), cached: true });
        }

        const meta = getSymbolMeta(bare);
        const companyName = meta?.shortname || bare;

        console.log(`[AI Stock News] Generating for ${bare} (${companyName})`);
        const news = await AIService.generateNews(bare, companyName);
        const result = { ...news, generatedAt: new Date().toISOString() };
        _stockNewsCache.set(cacheKey, result);

        // Prune old cache entries (keep only today's data)
        for (const [k] of _stockNewsCache) {
            if (!k.endsWith(today)) _stockNewsCache.delete(k);
        }

        res.json({ ...result, cached: false });
    } catch (error) {
        console.error('[AI News] Error:', error.message);
        res.status(500).json({ error: error.message });
    }
});


const performanceRouter = require('./routes/tradingCoach')({ TransactionHistory, AIService, authenticateToken,
    aiEnabled: () => AIAvailability.enabled });
app.use('/api/trade-performance', performanceRouter);
const groundedTools = require('./services/GroundedTools')({ User, TransactionHistory, getPortfolioAccount: loadPortfolioAccount,
    getQuote: displayQuote, catalogue: LOCAL_STOCK_INDEX,
    getFundamentals: symbol => HistoricalClient.quoteDetail(symbol),
    getEarnings: require('./services/StockValuation').fetchEarnings,
    getExchangePE: require('./services/StockValuation').fetchExchangePE,
    searchInstruments: query => HistoricalClient.search(query),
    getMarketContext: () => ({ marketOpen: NSEClient.constructor.isMarketHours(), sessionDate: require('./services/ReturnSession')(new Date(), NSEClient.constructor.HOLIDAYS) }),
    getDisclosures: require('./services/ExchangeDisclosures')(NSEClient) });
app.use('/api/assistant', require('./routes/assistantConnections')({ authenticateToken, User, McpConnection, tools: groundedTools,
    secret: JWT_SECRET, publicUrl: process.env.MCP_PUBLIC_URL || 'https://papertradex-roib.onrender.com/api/assistant/mcp' }));
app.get('/api/watchlist', authenticateToken, async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try { const user = await User.findById(req.user.id).select('watchlistSymbols').lean(); if (!user) return res.status(401).json({ error: 'Sign in again.' }); res.json({ initialized: Array.isArray(user.watchlistSymbols), symbols: user.watchlistSymbols || [] }); }
    catch { res.status(503).json({ error: 'Watchlist is temporarily unavailable.' }); }
});
app.put('/api/watchlist', authenticateToken, async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const symbols = req.body?.symbols;
    if (!Array.isArray(symbols) || symbols.length > 100 || symbols.some(s => typeof s !== 'string' || !/^[A-Z0-9^.&-]{1,30}$/.test(s))) return res.status(400).json({ error: 'Provide up to 100 valid watchlist symbols.' });
    try { await User.updateOne({ _id: req.user.id }, { $set: { watchlistSymbols: [...new Set(symbols)] } }); res.json({ saved: true }); }
    catch { res.status(503).json({ error: 'Unable to sync the watchlist.' }); }
});
app.use('/api/rag', require('./routes/rag')({ authenticateToken, RagVector, TransactionHistory,
    grounding: groundedTools,
    getPortfolioAccount: loadPortfolioAccount, getQuote: displayQuote,
    getMarketContext: () => ({ marketOpen: NSEClient.constructor.isMarketHours(),
        sessionDate: require('./services/ReturnSession')(new Date(), NSEClient.constructor.HOLIDAYS) }) }));
app.use('/api/ai/coach', performanceRouter);

app.get('/api/reports/pnl', authenticateToken, async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
        const trades = await TransactionHistory.find({ user: req.user.id })
            .select('type symbol quantity price totalAmount createdAt').sort({ createdAt: 1, _id: 1 }).limit(20001).lean();
        if (trades.length > 20000) return res.status(422).json({ error: 'This account exceeds the report limit of 20,000 trades. No partial report was downloaded.' });
        const report = await buildPnlReport(trades, { getQuote: displayQuote, marketOpen: NSEClient.constructor.isMarketHours() });
        const workbook = await buildPnlWorkbook(report);
        res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.set('Content-Disposition', `attachment; filename="PaperTradeX-PnL-all-time-${new Date().toISOString().slice(0, 10)}.xlsx"`);
        res.send(Buffer.from(workbook));
    } catch (error) {
        res.status(422).json({ error: 'Unable to produce a complete P&L report. Please refresh your trades and try again.' });
    }
});

app.post('/api/ai/portfolio', authenticateToken, AIAvailability.requireAvailable, async (req, res) => {
    try {
        const userId = req.user.id;
        const user = await User.findById(userId);
        const { holdings } = req.body;
        
        if (!holdings || !Array.isArray(holdings)) {
            return res.status(400).json({ error: "Holdings data is required" });
        }
        
        const analysis = await AIService.analyzePortfolio(holdings, user.balance);
        res.json(analysis);
    } catch (error) {
        console.error('[AI Portfolio] Error:', error.message);
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/ai/chat', authenticateToken, AIAvailability.requireAvailable, async (req, res) => {
    try {
        const { question, history } = req.body;
        if (!question || typeof question !== 'string') {
            return res.status(400).json({ error: "Valid question string is required." });
        }
        
        const answer = await AIService.askQuestion(question, history || []);
        res.json({ answer });
    } catch (error) {
        console.error('[AI Chat] Error:', error.message);
        res.status(500).json({ error: error.message });
    }
});

// ─── Daily-cached AI Market News ─────────────────────────────────────────────
// News is generated ONCE per day via AI and cached in-memory.
// At midnight IST, the cache expires and new news is generated on next request.
let _newsCache = null;
let _newsCacheDate = '';

function _todayIST() {
    return new Date().toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' });
}

app.get('/api/ai/market-news', AIAvailability.requireAvailable, async (req, res) => {
    try {
        const today = _todayIST();
        // Serve cached news if it was generated today
        if (_newsCache && _newsCacheDate === today) {
            return res.json({ ..._newsCache, cached: true });
        }
        // Generate fresh news
        console.log('[AI Market News] Generating fresh news for', today);
        const news = await AIService.generateMarketNews();
        _newsCache = { ...news, generatedAt: new Date().toISOString() };
        _newsCacheDate = today;
        res.json({ ..._newsCache, cached: false });
    } catch (error) {
        console.error('[AI Market News] Error:', error.message);
        // Return stale cache if available rather than erroring
        if (_newsCache) return res.json({ ..._newsCache, cached: true });
        res.status(500).json({ error: error.message });
    }
});

// Force-refresh endpoint (admin/debug use)
app.post('/api/ai/market-news/refresh', authenticateToken, async (req, res) => {
    if (req.user.role !== 'ADMIN') return res.status(403).json({ error: 'Forbidden' });
    if (!AIAvailability.enabled) return AIAvailability.requireAvailable(req, res);
    try {
        console.log('[AI Market News] Force refreshing news...');
        _newsCache = null;
        _newsCacheDate = '';
        const news = await AIService.generateMarketNews();
        _newsCache = { ...news, generatedAt: new Date().toISOString() };
        _newsCacheDate = _todayIST();
        res.json({ ..._newsCache, cached: false });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});


app.get('/api/indices', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const keys = ['^NSEI', '^BSESN', '^NSEBANK', '^MIDCPNIFTY', '^FINNIFTY', '^BANKEX'];
    const refresh = marketDataService._fetchIndices().catch(() => {});
    if (!keys.every(key => marketDataService.cache[key])) {
        await Promise.race([refresh, new Promise(resolve => setTimeout(resolve, 2500))]);
    }
    res.json(Object.fromEntries(keys.filter(key => marketDataService.cache[key]).map(key => [key, marketDataService.cache[key]])));
});



// ─── Realtime Price (cache → NSE → Yahoo Finance fallback) ──────────────────
async function displayQuote(symbol) {
    const key = quoteKey(symbol);
    if (isMarketIndex(key)) {
        const refresh = marketDataService._fetchIndices().catch(() => {});
        if (!marketDataService.cache[key]) await Promise.race([refresh, new Promise(resolve => setTimeout(resolve, 2500))]);
        return marketDataService.cache[key] || null;
    }
    if (!NSEClient.constructor.isMarketHours()) {
        const close = await getClosedMarketPrice(key);
        if (close) return close;
        const cached = marketDataService.cache[key];
        return cached?.price > 0 && Number.isFinite(quoteTime(cached.timestamp))
            ? { ...cached, source: `last-known:${cached.source || 'unknown'}`, stale: true }
            : null;
    }
    if (key.startsWith('^')) return marketDataService.cache[key] || null;
    marketDataService.subscribe(key);
    const cached = marketDataService.cache[key];
    if (cached?.price > 0) {
        void marketDataService.refreshSymbol(key, NSEClient._inBackoff).catch(() => {});
        return cached;
    }
    // Let a completed-session close populate the display while live reads
    // recover. A later live quote replaces it using its actual timestamp.
    const available = promise => promise.then(quote => {
        if (!(quote?.price > 0)) throw new Error('Quote unavailable');
        return quote;
    });
    try {
        return await Promise.any([
            available(marketDataService.refreshSymbol(key, NSEClient._inBackoff)),
            available(marketDataService.lastKnownClose(key)),
        ]);
    } catch { return null; }
}

async function sendStockDetail(res, symbol, details) {
    const quote = await displayQuote(symbol);
    return res.json({ ...details,
        symbol: quoteKey(symbol).endsWith('.BO') ? quoteKey(symbol) : (symbol.startsWith('^') ? symbol : quoteKey(symbol) + '.NS'),
        exchange: quoteKey(symbol).endsWith('.BO') || ['^BSESN', '^BANKEX'].includes(quoteKey(symbol)) ? 'BSE' : 'NSE',
        regularMarketPrice: quote?.price ?? null,
        regularMarketChange: quote?.change ?? null,
        regularMarketChangePercent: quote?.dayChange ?? null,
        regularMarketPreviousClose: quote?.prevClose ?? (quote ? quote.price - quote.change : null),
        quoteTimestamp: quote?.timestamp ?? null,
        dataSource: quote?.source || 'unavailable',
        stale: !!quote?.stale || !!quote?.source?.startsWith('last-known:') || (NSEClient.constructor.isMarketHours() && !isFreshQuote(quote)),
    });
}

app.get('/api/stock/:symbol/realtime', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const key = quoteKey(req.params.symbol);
        const quote = await displayQuote(key);
        if (!quote) return res.status(503).json({ error: 'Exchange quote unavailable', symbol: key });
        return res.json({ ...quote, symbol: key,
            marketOpen: NSEClient.constructor.isMarketHours(),
            stale: !!quote.stale || !!quote.source?.startsWith('last-known:') || (NSEClient.constructor.isMarketHours() && !isFreshQuote(quote)) });
    } catch {
        return res.status(503).json({ error: 'Exchange quote temporarily unavailable' });
    }
});

// ─── Chart History (NSE intraday for 1D + Yahoo Finance for all other periods) ──
app.get('/api/stock/:symbol/history', async (req, res) => {
    const { period = '1mo' } = req.query;
    if (!['1d', '1w', '1mo', '3mo', '6mo', '1y', '3y', '5y', 'max'].includes(period)) {
        return res.status(400).json({ error: 'Unsupported chart period' });
    }
    try {
        // Historical candles use one source; avoid blocking the chart on a
        // failing NSE session probe before requesting those same candles.
        const result = await HistoricalClient.historical(req.params.symbol, period);
        res.set('Cache-Control', 'no-store');
        return res.json({ data: result.data || [], prevClose: result.prevClose, source: result.source, resolution: result.resolution, note: result.note, delayed: result.delayed, session: result.session, asOf: result.asOf });
    } catch {
        return res.status(503).json({ error: 'Chart data temporarily unavailable' });
    }
});

async function loadPortfolioAccount(userId) {
    const [portfolio, user] = await Promise.all([TradeEngine.getPortfolio(userId), User.findById(userId)]);
    if (!user) throw Error('User not found');
    portfolio.forEach(position => marketDataService.subscribe(position.symbol));
    return { balance: user.balance, holdings: portfolio };
}

app.get('/api/portfolio', authenticateToken, async (req, res) => {
    try {
        // Keep every held symbol in the server-side live feed. This makes
        // portfolio valuation independent of a browser reconnect completing
        // before the next market-data cycle.
        res.json(await loadPortfolioAccount(req.user.id));
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/challenge/accept', authenticateToken, async (req, res) => {
    try {
        const userId = req.user.id;
        const existing = await loadCurrentChallenge(userId);
        if (existing) {
            const snapshot = await computeChallengeSnapshot(existing);
            return res.json({ success: true, challenge: snapshot, reused: true });
        }

        const startAt = new Date();
        const endAt = new Date(startAt.getTime() + (7 * 24 * 60 * 60 * 1000));

        const challenge = await WeeklyChallenge.create({
            user: userId,
            status: 'ACTIVE',
            initialBalance: 10000,
            targetBalance: 15000,
            cashBalance: 10000,
            positions: [],
            startAt,
            endAt,
        });

        const snapshot = await computeChallengeSnapshot(challenge);
        res.json({ success: true, challenge: snapshot, reused: false });
    } catch (e) {
        res.status(400).json({ error: e.message });
    }
});

app.get('/api/challenge/state', authenticateToken, async (req, res) => {
    try {
        const userId = req.user.id;
        const challenge = await loadCurrentChallenge(userId);
        if (!challenge) {
            return res.json({ challenge: null });
        }

        const snapshot = await computeChallengeSnapshot(challenge);

        if (snapshot.equity >= snapshot.targetBalance && challenge.status === 'ACTIVE') {
            challenge.status = 'COMPLETED';
            challenge.completedAt = new Date();
            await challenge.save();
            snapshot.status = 'COMPLETED';
        }

        res.json({ challenge: snapshot });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/challenge/trade', authenticateToken, async (req, res) => {
    try {
        const userId = req.user.id;
        const { symbol, type, quantity } = req.body;
        assertTradable(symbol);

        if (!NSEClient.constructor.isMarketHours()) {
            return res.status(409).json({ error: 'Market is closed. Buying and selling are disabled.' });
        }

        const challenge = await loadCurrentChallenge(userId);
        if (!challenge) {
            return res.status(400).json({ error: 'No active challenge. Accept the weekly challenge first.' });
        }
        if (challenge.status !== 'ACTIVE') {
            return res.status(400).json({ error: 'Challenge is already completed for this week.' });
        }

        const side = String(type || '').toUpperCase();
        if (!['BUY', 'SELL'].includes(side)) {
            return res.status(400).json({ error: 'Trade type must be BUY or SELL' });
        }

        const qty = Number(quantity);
        if (!Number.isSafeInteger(qty) || qty <= 0 || !['number', 'string'].includes(typeof quantity)) {
            return res.status(400).json({ error: 'Quantity must be a positive whole number' });
        }

        if (!symbol || typeof symbol !== 'string') {
            return res.status(400).json({ error: 'Symbol is required' });
        }

        const quote = await resolveChallengePrice(symbol);
        const bare = quote.symbol;
        const price = quote.price;
        const totalAmount = parseFloat((qty * price).toFixed(2));

        const positions = challenge.positions || [];
        const idx = positions.findIndex(p => p.symbol === bare);

        if (side === 'BUY') {
            if (challenge.cashBalance < totalAmount) {
                return res.status(400).json({
                    error: `Insufficient challenge cash. Required: ₹${totalAmount.toFixed(2)}, Available: ₹${challenge.cashBalance.toFixed(2)}`,
                });
            }

            challenge.cashBalance = parseFloat((challenge.cashBalance - totalAmount).toFixed(2));

            if (idx >= 0) {
                const p = positions[idx];
                const newQty = p.quantity + qty;
                const newAvg = ((p.quantity * p.averagePrice) + totalAmount) / newQty;
                p.quantity = newQty;
                p.averagePrice = parseFloat(newAvg.toFixed(4));
            } else {
                positions.push({ symbol: bare, quantity: qty, averagePrice: price });
            }
        } else {
            if (idx < 0 || positions[idx].quantity < qty) {
                return res.status(400).json({ error: `Insufficient challenge holdings for ${bare}` });
            }

            const p = positions[idx];
            p.quantity -= qty;
            challenge.cashBalance = parseFloat((challenge.cashBalance + totalAmount).toFixed(2));

            if (p.quantity === 0) {
                positions.splice(idx, 1);
            }
        }

        challenge.positions = positions;
        await challenge.save();

        await WeeklyChallengeTrade.create({
            challenge: challenge._id,
            user: userId,
            type: side,
            symbol: bare,
            quantity: qty,
            price,
            totalAmount,
        });

        const snapshot = await computeChallengeSnapshot(challenge);

        if (snapshot.equity >= snapshot.targetBalance && challenge.status === 'ACTIVE') {
            challenge.status = 'COMPLETED';
            challenge.completedAt = new Date();
            await challenge.save();
            snapshot.status = 'COMPLETED';
        }

        res.json({ success: true, filledPrice: price, challenge: snapshot });
    } catch (e) {
        res.status(400).json({ error: e.message });
    }
});

app.get('/api/challenge/trades', authenticateToken, async (req, res) => {
    try {
        const userId = req.user.id;
        const challenge = await loadCurrentChallenge(userId);
        if (!challenge) return res.json({ trades: [] });

        const trades = await WeeklyChallengeTrade.find({ challenge: challenge._id })
            .sort({ createdAt: -1 })
            .limit(50)
            .lean();

        res.json({ trades });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/trade', authenticateToken, async (req, res) => {
    const { symbol, type, quantity, orderType = 'MARKET', limitPrice } = req.body;
    const userId = req.user.id;
    try {
        assertTradable(symbol);
        if (typeof symbol !== 'string' || !/^[A-Z0-9&-]{1,30}(\.(NS|BO))?$/i.test(symbol)) {
            return res.status(400).json({ error: 'Invalid stock symbol' });
        }
        const requestKey = req.get('Idempotency-Key') || null;
        if (requestKey && !/^[a-zA-Z0-9-]{16,80}$/.test(requestKey)) {
            return res.status(400).json({ error: 'Invalid order request ID' });
        }
        const replay = await TradeEngine.findTradeReplay(userId, requestKey, type, symbol, quantity, orderType, limitPrice);
        if (replay) return res.json(replay);
        TradeEngine.assertMarketOpen();
        const resolved = await resolveStockPrice(symbol);
        const effectivePrice = resolved?.price;

        if (!Number.isFinite(effectivePrice) || effectivePrice <= 0) {
            return res.status(400).json({ error: `Price not available for ${symbol}` });
        }

        const result = await TradeEngine.executeTrade(userId, type, symbol, quantity, effectivePrice, orderType, limitPrice, requestKey);
        res.json(result);
    } catch (e) {
        // Database/commit failures can be ambiguous: retain the client's request ID for recovery.
        const businessError = e.name === 'Error' && !e.errorLabels?.length;
        res.status(businessError ? 400 : 503).json({ error: businessError ? e.message
            : 'Trading service temporarily unavailable. Check order history before retrying.' });
    }
});

app.get('/api/orders', authenticateToken, async (req, res) => {
    try {
        const userId = req.user.id;
        // All orders (MARKET + LIMIT, all statuses) sorted newest first
        const orders = await Order.find({ user: userId }).sort({ createdAt: -1 });
        const mapped = orders.map(o => ({
            id:          o.orderId || (o._id ? o._id.toString() : ''),
            symbol:      o.symbol,
            side:        o.side,
            quantity:    o.quantity,
            orderType:   o.orderType,
            limitPrice:  o.limitPrice ?? null,
            price:       o.price ?? o.limitPrice ?? null,
            totalAmount: o.totalAmount ?? null,
            status:      o.status,
            createdAt:   o.createdAt,
        }));
        res.json({ orders: mapped });
    } catch (e) { res.status(500).json({ error: e.message }); }
});


app.delete('/api/orders/:id', authenticateToken, async (req, res) => {
    try {
        const result = await TradeEngine.cancelOrder(req.params.id, req.user.id);
        res.json(result);
    } catch (e) {
        res.status(400).json({ error: e.message });
    }
});

app.get('/api/transactions', authenticateToken, async (req, res) => {
    try {
        const userId = req.user.id;
        const txns = await TransactionHistory.find({ user: userId }).sort({ createdAt: -1 });
        const mapped = txns.map(t => ({
            id:          t._id ? t._id.toString() : '',
            symbol:      t.symbol,
            type:        t.type,
            quantity:    t.quantity,
            price:       t.price,
            totalAmount: t.totalAmount,
            createdAt:   t.createdAt,
        }));
        res.json({ transactions: mapped });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});


io.on('connection', (socket) => {
    const subscribedSymbols = new Set();
    // Subscribe: mark symbol as priority + send cached value immediately
    socket.on('subscribe', (symbol) => {
        if (typeof symbol !== 'string' || !symbol.trim()) return;
        subscribedSymbols.add(quoteKey(symbol));
        const data = marketDataService.subscribe(symbol, socket.id);
        if (data) socket.emit('market_update', { [symbol]: data });
    });

    // Deprioritize: user navigated away from stock detail page
    socket.on('deprioritize', (symbol) => {
        if (typeof symbol !== 'string') return;
        subscribedSymbols.delete(quoteKey(symbol));
        marketDataService.deprioritize(symbol, socket.id);
    });

    socket.on('disconnect', () => {
        subscribedSymbols.forEach(symbol => marketDataService.deprioritize(symbol, socket.id));
    });
});

async function start() {
    try {
        if (process.env.NODE_ENV === 'production' && !process.env.MONGODB_URI) {
            throw new Error('MONGODB_URI is required in production');
        }
        await connectDB();
        await marketDataService.restoreSnapshots();
        await seedAdmin();
        await require('./services/RagSetup').buildConfiguredIndex(RagVector);
        server.listen(PORT, '0.0.0.0', () => {
            console.log(`Server listening on port ${PORT}`);
            // A recovery instance stays idle until promoted to avoid duplicate feed traffic.
            if (process.env.MARKET_POLLING_ENABLED !== 'false') {
                const primary = process.env.STANDBY_PRIMARY_URL;
                let primaryHealthy = true;
                let checkingPrimary = false;
                const checkPrimary = async () => {
                    if (!primary || checkingPrimary) return;
                    checkingPrimary = true;
                    try {
                        const response = await fetch(`${primary.replace(/\/$/, '')}/health`, {
                            signal: AbortSignal.timeout(3500),
                        });
                        primaryHealthy = response.ok && (await response.json()).status === 'ok';
                    } catch { primaryHealthy = false; }
                    finally { checkingPrimary = false; }
                };
                if (primary) { void checkPrimary(); setInterval(checkPrimary, 10000).unref(); }
                // The standby fetches feeds when serving users or the primary is down.
                marketDataService.startPolling(() => !primary || !primaryHealthy || io.engine.clientsCount > 0);
            }
        });
    } catch (error) {
        console.error('[Startup] Database initialization failed:', error.message);
        process.exit(1);
    }
}

start();


