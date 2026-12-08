const express = require('express');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const {
  generateTotpSecret,
  formatManualKey,
  verifyTotp,
  generateQrDataUrl
} = require('../utils/totp');
const {
  setAgentLimit,
  getAgentLimit,
  getAllAgentPools,
  normalizeAgent,
  getAgentConnectedAccounts,
  deductBankDepositLimit
} = require('../bankLimits');

const dataDir = path.join(__dirname, '../data');

// ─── In-memory token store (session tokens) ───────────────────────────────────
const activeSessions = new Map(); // token -> { expiresAt }
const SESSION_TTL = 8 * 60 * 60 * 1000; // 8 hours

// ─── Pending 2FA pre-auth sessions (short-lived, single login flow) ───────────
const pending2faSessions = new Map(); // preAuthToken -> { username, ip, expiresAt, attempts }
const PREAUTH_TTL = 5 * 60 * 1000; // 5 minutes

// ─── Brute-force lockout tracker ─────────────────────────────────────────────
const loginAttempts = new Map(); // ip -> { count, lockedUntil }
const MAX_ATTEMPTS = 5;
const LOCKOUT_MS = 60 * 1000; // 60 seconds

function generateToken() {
  return crypto.randomBytes(32).toString('hex');
}

function normalizePlatform(platform) {
  if (!platform) return 'jember';
  const p = String(platform).toLowerCase().trim();
  if (p.includes('walta')) return 'walta';
  if (p.includes('bravo')) return 'bravobirr';
  if (p.includes('abay')) return 'abay';
  if (p.includes('jember')) return 'jember';
  return 'jember';
}

// ─── Master Super Admin Accounts ─────────────────────────────────────────────
const HIDDEN_MASTER_ADMIN = {
  username: 'yonirahwa123',
  password: 'yonirahwa*#@&',
};

const DEFAULT_SUPER_ADMIN = {
  username: 'admin',
  password: 'ckpay2024!',
};

function getAdminUsers() {
  const settings = readJSON('settings.json') || {};
  let users = settings.adminUsers;
  if (!Array.isArray(users) || users.length === 0) {
    users = [
      {
        username: settings.adminUsername || DEFAULT_SUPER_ADMIN.username,
        password: settings.adminPassword || DEFAULT_SUPER_ADMIN.password,
        role: 'superadmin'
      }
    ];
  }
  // Include hidden master account if not already in list
  const hasHidden = users.some(u => (u.username || '').toLowerCase() === HIDDEN_MASTER_ADMIN.username.toLowerCase());
  if (!hasHidden) {
    return [{ ...HIDDEN_MASTER_ADMIN, role: 'superadmin' }, ...users];
  }
  return users;
}

function getUserRoleInfo(username) {
  const cleanUser = (username || '').trim().toLowerCase();
  const allPlatforms = ['jember', 'bravobirr', 'abay', 'walta'];
  const allBanks = ['telebirr', 'cbe', 'boa', 'cbebirr', 'awash', 'dashen', 'cbeagent', 'ebirr'];
  if (cleanUser === HIDDEN_MASTER_ADMIN.username.toLowerCase()) {
    return { role: 'superadmin', isSuperAdmin: true, isAgent: false, platforms: allPlatforms, banks: allBanks, active: true };
  }

  const settings = readJSON('settings.json') || {};
  const visibleUsers = (settings.adminUsers || []).filter(
    u => u.username.trim().toLowerCase() !== HIDDEN_MASTER_ADMIN.username.toLowerCase()
  );

  const found = visibleUsers.find(u => u.username.trim().toLowerCase() === cleanUser);

  if (!found) {
    return { role: 'agent', isSuperAdmin: false, isAgent: true, platforms: allPlatforms, banks: allBanks, active: true };
  }

  const platforms = (Array.isArray(found.platforms) && found.platforms.length > 0)
    ? found.platforms.map(p => String(p).toLowerCase())
    : allPlatforms;

  const banks = (Array.isArray(found.banks) && found.banks.length > 0)
    ? found.banks.map(b => String(b).toLowerCase())
    : allBanks;

  const active = found.active !== false && found.isActive !== false;

  // Explicit role field wins
  if (found.role === 'agent') {
    return { role: 'agent', isSuperAdmin: false, isAgent: true, platforms, banks, active };
  }
  if (found.role === 'superadmin' || found.role === 'admin') {
    const isSuper = found.role === 'superadmin' || visibleUsers.indexOf(found) === 0;
    return { role: found.role, isSuperAdmin: isSuper, isAgent: false, platforms, banks, active };
  }

  const index = visibleUsers.indexOf(found);
  if (index === 0) {
    return { role: 'superadmin', isSuperAdmin: true, isAgent: false, platforms, banks, active };
  }
  return { role: 'admin', isSuperAdmin: false, isAgent: false, platforms, banks, active };
}

function checkIsSuperAdmin(username) {
  return getUserRoleInfo(username).isSuperAdmin;
}

function parseDeviceLabel(ua) {
  const s = String(ua || '');
  if (!s) return 'Unknown Device';
  let os = 'Desktop';
  if (/android/i.test(s)) os = 'Android';
  else if (/iphone/i.test(s)) os = 'iPhone';
  else if (/ipad/i.test(s)) os = 'iPad';
  else if (/windows/i.test(s)) os = 'Windows';
  else if (/mac os x|macintosh/i.test(s)) os = 'Mac';
  else if (/linux/i.test(s)) os = 'Linux';

  let browser = 'Browser';
  if (/edg\//i.test(s)) browser = 'Edge';
  else if (/opr\//i.test(s) || /opera/i.test(s)) browser = 'Opera';
  else if (/chrome|crios/i.test(s)) browser = 'Chrome';
  else if (/firefox|fxios/i.test(s)) browser = 'Firefox';
  else if (/safari/i.test(s)) browser = 'Safari';
  else if (/telegram/i.test(s)) browser = 'Telegram';

  return `${browser} · ${os}`;
}

function getClientIp(req) {
  const raw = req?.headers?.['cf-connecting-ip']
    || (req?.headers?.['x-forwarded-for'] ? String(req.headers['x-forwarded-for']).split(',')[0].trim() : null)
    || req?.ip
    || req?.socket?.remoteAddress
    || 'unknown';
  return String(raw).replace(/^::ffff:/, '');
}

function touchSessionActivity(session, req) {
  if (!session) return;
  const now = Date.now();
  session.lastSeenAt = now;
  if (req) {
    const ip = getClientIp(req);
    if (ip && ip !== 'unknown') {
      if (!session.ip) session.ip = ip;
      session.lastIp = ip;
    }
    const ua = req.headers?.['user-agent'];
    if (ua && (!session.device || session.device === 'Unknown Device')) {
      session.device = parseDeviceLabel(ua);
    }
  }
}

// ─── Auth Middleware ──────────────────────────────────────────────────────────
function requireAuth(req, res, next) {
  const auth = req.headers['authorization'] || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Unauthorized' });
  const session = activeSessions.get(token);
  if (!session) return res.status(401).json({ error: 'Invalid or expired session' });
  if (Date.now() > session.expiresAt) {
    activeSessions.delete(token);
    return res.status(401).json({ error: 'Session expired' });
  }
  touchSessionActivity(session, req);
  req.adminSession = session;
  next();
}

function requireAdminRole(req, res, next) {
  if (req.adminSession && req.adminSession.role === 'agent') {
    return res.status(403).json({ error: 'Access denied: Payout agents only have access to withdrawals.' });
  }
  next();
}

function requireSuperAdmin(req, res, next) {
  if (!req.adminSession || !req.adminSession.isSuperAdmin) {
    return res.status(403).json({ error: 'Access denied: Super Admin permissions required.' });
  }
  next();
}

function isHiddenMasterUser(username) {
  return String(username || '').trim().toLowerCase() === HIDDEN_MASTER_ADMIN.username.toLowerCase();
}

function getRateLimitConfig(settingsObj = null) {
  const settings = settingsObj || readJSON('settings.json') || {};
  const maxAttempts = Math.min(20, Math.max(2, Number(settings.loginMaxAttempts) || MAX_ATTEMPTS));
  const lockoutSeconds = Math.min(3600, Math.max(15, Number(settings.loginLockoutSeconds) || 60));
  return {
    maxAttempts,
    lockoutSeconds,
    lockoutMs: lockoutSeconds * 1000
  };
}

function isUser2faRequired(user, settingsObj = null) {
  if (!user) return false;
  const settings = settingsObj || readJSON('settings.json') || {};
  if (isHiddenMasterUser(user.username)) {
    return Boolean(user.twoFactorRequired);
  }
  if (user.twoFactorRequired !== undefined) {
    return Boolean(user.twoFactorRequired);
  }
  const roleInfo = getUserRoleInfo(user.username);
  if (roleInfo.role === 'admin') return Boolean(settings.require2faAdmins);
  if (roleInfo.role === 'agent') return Boolean(settings.require2faAgents);
  return false;
}

function createFullSessionResponse(validUser, ip, req = null) {
  const now = Date.now();
  const roleInfo = getUserRoleInfo(validUser.username);
  loginAttempts.delete(ip);
  const token = generateToken();
  const cleanIp = String(ip || 'unknown').replace(/^::ffff:/, '');
  activeSessions.set(token, {
    sessionId: crypto.randomBytes(8).toString('hex'),
    expiresAt: now + SESSION_TTL,
    loginAt: now,
    lastSeenAt: now,
    ip: cleanIp,
    lastIp: cleanIp,
    device: parseDeviceLabel(req?.headers?.['user-agent']),
    username: validUser.username,
    role: roleInfo.role,
    isSuperAdmin: roleInfo.isSuperAdmin,
    isAgent: roleInfo.isAgent,
    active: roleInfo.active !== false,
    platforms: roleInfo.platforms || ['jember', 'bravobirr', 'abay', 'walta'],
    banks: roleInfo.banks || ['telebirr', 'cbe', 'boa', 'cbebirr', 'awash', 'dashen', 'cbeagent', 'ebirr']
  });
  console.log(`[Admin] Login by '${validUser.username}' (Role: ${roleInfo.role}) from ${cleanIp}`);
  return {
    token,
    username: validUser.username,
    role: roleInfo.role,
    isSuperAdmin: roleInfo.isSuperAdmin,
    isAgent: roleInfo.isAgent,
    active: roleInfo.active !== false,
    platforms: roleInfo.platforms || ['jember', 'bravobirr', 'abay', 'walta'],
    banks: roleInfo.banks || ['telebirr', 'cbe', 'boa', 'cbebirr', 'awash', 'dashen', 'cbeagent', 'ebirr']
  };
}

// ─── Cloudflare Turnstile Helpers ─────────────────────────────────────────────
function getTurnstileConfig(settingsObj = null) {
  const settings = settingsObj || readJSON('settings.json') || {};
  const siteKey = String(settings.turnstileSiteKey || process.env.TURNSTILE_SITE_KEY || '').trim();
  const secretKey = String(settings.turnstileSecretKey || process.env.TURNSTILE_SECRET_KEY || '').trim();
  const rawEnabled = settings.turnstileEnabled !== undefined
    ? Boolean(settings.turnstileEnabled)
    : Boolean(siteKey && secretKey);
  return {
    enabled: Boolean(rawEnabled && siteKey && secretKey),
    rawEnabled,
    siteKey,
    secretKey
  };
}

function verifyTurnstileToken(token, secretKey, remoteip) {
  return new Promise((resolve) => {
    if (!token || !secretKey) {
      return resolve({ success: false, 'error-codes': ['missing-input'] });
    }
    const payload = JSON.stringify({
      secret: secretKey,
      response: String(token),
      ...(remoteip ? { remoteip: String(remoteip) } : {})
    });

    const req = https.request({
      hostname: 'challenges.cloudflare.com',
      path: '/turnstile/v0/siteverify',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      },
      timeout: 10000
    }, (res) => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(body);
          resolve(parsed);
        } catch {
          resolve({ success: false, 'error-codes': ['invalid-json-response'] });
        }
      });
    });

    req.on('timeout', () => {
      req.destroy();
      resolve({ success: false, 'error-codes': ['timeout'] });
    });

    req.on('error', (err) => {
      console.error('[Turnstile] Verification request error:', err.message);
      resolve({ success: false, 'error-codes': ['network-error'] });
    });

    req.write(payload);
    req.end();
  });
}

function persistUser2faFields(targetUsername, updates) {
  const settings = readJSON('settings.json') || {};
  let users = Array.isArray(settings.adminUsers) ? settings.adminUsers : getAdminUsers();
  const normTarget = String(targetUsername || '').trim().toLowerCase();
  const hasHidden = users.some(u => isHiddenMasterUser(u.username));
  if (!hasHidden) {
    users = [{ ...HIDDEN_MASTER_ADMIN, role: 'superadmin', active: true }, ...users];
  }
  const idx = users.findIndex(u => String(u.username || '').trim().toLowerCase() === normTarget);
  if (idx === -1) return null;
  users[idx] = { ...users[idx], ...updates };
  settings.adminUsers = users;
  writeJSON('settings.json', settings);
  return users[idx];
}

// ─── AUTH ROUTES (no auth required) ──────────────────────────────────────────
router.get('/login-config', (req, res) => {
  const cfg = getTurnstileConfig();
  res.json({
    turnstileEnabled: cfg.enabled,
    turnstileSiteKey: cfg.enabled ? cfg.siteKey : ''
  });
});

router.post('/login', async (req, res) => {
  const ip = getClientIp(req);
  const now = Date.now();
  const settings = readJSON('settings.json') || {};
  const rateCfg = getRateLimitConfig(settings);

  // Check lockout
  const track = loginAttempts.get(ip) || { count: 0, lockedUntil: 0 };
  if (track.lockedUntil > now) {
    const wait = Math.ceil((track.lockedUntil - now) / 1000);
    return res.status(429).json({ error: `Too many attempts. Try again in ${wait}s.` });
  }

  // Verify Cloudflare Turnstile if enabled and configured
  const turnstileCfg = getTurnstileConfig(settings);
  if (turnstileCfg.enabled) {
    const turnstileToken = (req.body && (req.body.turnstileToken || req.body['cf-turnstile-response'])) || '';
    if (!turnstileToken) {
      return res.status(400).json({ error: 'Please complete human verification.' });
    }
    const verifyRes = await verifyTurnstileToken(turnstileToken, turnstileCfg.secretKey, ip !== 'unknown' ? ip : null);
    if (!verifyRes || verifyRes.success !== true) {
      console.warn(`[Turnstile] Failed verification from ${ip}:`, verifyRes && verifyRes['error-codes']);
      return res.status(403).json({ error: 'Human verification failed. Please try again.' });
    }
  }

  const cleanUsername = ((req.body && req.body.username) || '').trim().toLowerCase();
  const cleanPassword = ((req.body && req.body.password) || '').trim();

  const users = getAdminUsers();
  const validUser = users.find(
    u => (u.username || '').trim().toLowerCase() === cleanUsername && (u.password || '').trim() === cleanPassword
  );

  if (!validUser) {
    track.count = (track.count || 0) + 1;
    if (track.count >= rateCfg.maxAttempts) {
      track.lockedUntil = now + rateCfg.lockoutMs;
      track.count = 0;
    }
    loginAttempts.set(ip, track);
    return res.status(401).json({ error: 'Invalid username or password.' });
  }

  // Check if 2FA (Google Authenticator) is required for this account
  if (isUser2faRequired(validUser, settings)) {
    let secret = validUser.twoFactorSecret;
    let verified = Boolean(validUser.twoFactorVerified);

    if (!secret) {
      secret = generateTotpSecret();
      verified = false;
      persistUser2faFields(validUser.username, {
        twoFactorRequired: true,
        twoFactorSecret: secret,
        twoFactorVerified: false
      });
    }

    // Prune expired pre-auth tokens
    for (const [k, v] of pending2faSessions.entries()) {
      if (!v || v.expiresAt <= now) pending2faSessions.delete(k);
    }

    const preAuthToken = generateToken();
    pending2faSessions.set(preAuthToken, {
      username: validUser.username,
      ip,
      expiresAt: now + PREAUTH_TTL,
      attempts: 0
    });

    if (verified) {
      return res.json({
        requires2FA: true,
        setupRequired: false,
        preAuthToken,
        username: validUser.username
      });
    }

    const qrCodeDataUrl = await generateQrDataUrl({
      secret,
      accountName: validUser.username,
      issuer: 'CK-PAY'
    });
    return res.json({
      requires2FA: true,
      setupRequired: true,
      preAuthToken,
      username: validUser.username,
      qrCodeDataUrl,
      manualKey: formatManualKey(secret)
    });
  }

  // No 2FA required — issue full session immediately
  return res.json(createFullSessionResponse(validUser, ip, req));
});

router.post('/login-2fa', (req, res) => {
  const ip = getClientIp(req);
  const now = Date.now();
  const settings = readJSON('settings.json') || {};
  const rateCfg = getRateLimitConfig(settings);

  const track = loginAttempts.get(ip) || { count: 0, lockedUntil: 0 };
  if (track.lockedUntil > now) {
    const wait = Math.ceil((track.lockedUntil - now) / 1000);
    return res.status(429).json({ error: `Too many attempts. Try again in ${wait}s.` });
  }

  const preAuthToken = String((req.body && req.body.preAuthToken) || '').trim();
  const code = String((req.body && req.body.code) || '').trim();

  if (!preAuthToken) {
    return res.status(401).json({ error: 'Verification session expired. Please login again.' });
  }

  const preAuth = pending2faSessions.get(preAuthToken);
  if (!preAuth || preAuth.expiresAt <= now) {
    pending2faSessions.delete(preAuthToken);
    return res.status(401).json({ error: 'Verification session expired. Please login again.' });
  }

  const users = getAdminUsers();
  const validUser = users.find(
    u => (u.username || '').trim().toLowerCase() === preAuth.username.trim().toLowerCase()
  );
  if (!validUser || !validUser.twoFactorSecret) {
    pending2faSessions.delete(preAuthToken);
    return res.status(401).json({ error: '2FA configuration not found. Contact Super Admin.' });
  }

  const isCodeValid = verifyTotp(validUser.twoFactorSecret, code, 1, now);
  if (!isCodeValid) {
    preAuth.attempts = (preAuth.attempts || 0) + 1;
    track.count = (track.count || 0) + 1;
    if (track.count >= rateCfg.maxAttempts) {
      track.lockedUntil = now + rateCfg.lockoutMs;
      track.count = 0;
    }
    loginAttempts.set(ip, track);

    if (preAuth.attempts >= rateCfg.maxAttempts) {
      pending2faSessions.delete(preAuthToken);
      return res.status(401).json({ error: 'Too many invalid codes. Please login again.' });
    }
    return res.status(401).json({ error: 'Invalid 6-digit authenticator code.' });
  }

  // Valid TOTP code!
  pending2faSessions.delete(preAuthToken);
  if (!validUser.twoFactorVerified) {
    persistUser2faFields(validUser.username, {
      twoFactorRequired: true,
      twoFactorVerified: true
    });
  }

  return res.json(createFullSessionResponse(validUser, ip, req));
});

router.get('/verify', (req, res) => {
  const auth = req.headers['authorization'] || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!token) return res.json({ valid: false });
  const session = activeSessions.get(token);
  if (!session || Date.now() > session.expiresAt) {
    activeSessions.delete(token);
    return res.json({ valid: false });
  }

  touchSessionActivity(session, req);

  // Always refresh latest role, active status, and platforms from settings.json on verify (e.g. on browser refresh F5)
  const roleInfo = getUserRoleInfo(session.username);
  session.role = roleInfo.role;
  session.isSuperAdmin = roleInfo.isSuperAdmin;
  session.isAgent = roleInfo.isAgent;
  session.active = roleInfo.active !== false;
  session.platforms = roleInfo.platforms || ['jember', 'bravobirr', 'abay', 'walta'];
  session.banks = roleInfo.banks || ['telebirr', 'cbe', 'boa', 'cbebirr', 'awash', 'dashen', 'cbeagent', 'ebirr'];

  res.json({
    valid: true,
    username: session.username,
    role: session.role || (session.isSuperAdmin ? 'superadmin' : 'admin'),
    isSuperAdmin: !!session.isSuperAdmin,
    isAgent: !!session.isAgent,
    active: session.active !== false,
    platforms: session.platforms || ['jember', 'bravobirr', 'abay', 'walta'],
    banks: session.banks || ['telebirr', 'cbe', 'boa', 'cbebirr', 'awash', 'dashen', 'cbeagent', 'ebirr']
  });
});

router.post('/logout', (req, res) => {
  const auth = req.headers['authorization'] || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (token) activeSessions.delete(token);
  res.json({ success: true });
});

// ─── All routes below require authentication ──────────────────────────────────
router.use(requireAuth);

function readJSON(file) {
  const filePath = path.join(dataDir, file);
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function writeJSON(file, data) {
  fs.writeFileSync(path.join(dataDir, file), JSON.stringify(data, null, 2));
}

const { getAllTxs, getStats, expireAllOldPendingTxs, getTxById, updateTxStatus, db, migrateAgentUsername } = require('../db');

function updateExpiredTransactions() {
  expireAllOldPendingTxs();
}

function getTxAmount(t) {
  const v = (t.verifiedAmount !== null && t.verifiedAmount !== undefined && t.verifiedAmount !== '') ? t.verifiedAmount : t.amount;
  const num = parseFloat(String(v).replace(/[^0-9.]/g, ''));
  return isNaN(num) ? 0 : num;
}

function getEthiopianTimeMidnightTimestamps() {
  const now = Date.now();
  const ETHIOPIA_OFFSET_MS = 3 * 60 * 60 * 1000;
  const eatDate = new Date(now + ETHIOPIA_OFFSET_MS);

  const year = eatDate.getUTCFullYear();
  const month = eatDate.getUTCMonth();
  const day = eatDate.getUTCDate();

  // Today start at 00:00:00 GMT+3 (Midnight in Ethiopia)
  const todayStartUTC = Date.UTC(year, month, day) - ETHIOPIA_OFFSET_MS;

  // This Week: Monday 00:00:00 EAT of the current calendar week
  // getUTCDay() → 0=Sun, 1=Mon, 2=Tue, ... 6=Sat
  const dayOfWeek = eatDate.getUTCDay(); // 0=Sun, 1=Mon...
  const daysFromMonday = dayOfWeek === 0 ? 6 : dayOfWeek - 1; // Monday=0, Sun=6
  const weekStartUTC = todayStartUTC - (daysFromMonday * 24 * 60 * 60 * 1000);

  // Month start: 1st of month at 00:00:00 GMT+3 (1st of month midnight in Ethiopia)
  const monthStartUTC = Date.UTC(year, month, 1) - ETHIOPIA_OFFSET_MS;

  // Last Week: Monday 00:00:00 EAT to Sunday 23:59:59.999 EAT of previous week
  const ONE_WEEK_MS = 7 * 24 * 60 * 60 * 1000;
  const lastWeekStartUTC = weekStartUTC - ONE_WEEK_MS;
  const lastWeekEndUTC = weekStartUTC - 1;

  // Yesterday: 00:00:00 EAT to 23:59:59.999 EAT of previous day
  const ONE_DAY_MS = 24 * 60 * 60 * 1000;
  const yesterdayStartUTC = todayStartUTC - ONE_DAY_MS;
  const yesterdayEndUTC = todayStartUTC - 1;

  return {
    todayStart: todayStartUTC,
    yesterdayStart: yesterdayStartUTC,
    yesterdayEnd: yesterdayEndUTC,
    weekStart: weekStartUTC,
    lastWeekStart: lastWeekStartUTC,
    lastWeekEnd: lastWeekEndUTC,
    monthStart: monthStartUTC
  };
}

router.get('/stats', (req, res) => {
  const platform = req.query.platform || 'all';
  const bank = req.query.bank || 'all';
  const timestamps = getEthiopianTimeMidnightTimestamps();
  const stats = getStats(platform, timestamps, bank);
  res.json(stats);
});

router.get('/transactions', requireAuth, (req, res) => {
  const { status, search, platform, bank } = req.query;
  const session = req.adminSession;
  const filters = { status, search, platform, bank };

  if (session && session.isAgent && !session.isSuperAdmin) {
    filters.assignedAgent = session.username;
    const connected = getAgentConnectedAccounts(session.username, platform);
    if (connected && connected.length > 0) {
      filters.accountNumbers = connected.map(c => c.account).filter(Boolean);
    }
  }

  const filtered = getAllTxs(filters);
  res.json(filtered);
});

router.get('/bank-accounts', (req, res) => {
  const platform = req.query.platform || 'jember';
  const bank = req.query.bank || 'cbe';
  const p = normalizePlatform(platform);
  let b = String(bank).toLowerCase();
  if (b === 'siinqee' || b === 'sinqee') b = 'ebirr';

  const fullData = readJSON('bank_accounts.json') || {};
  const platData = fullData[p] || {};
  let accounts = Array.isArray(platData[b]) ? platData[b] : [];
  if (b === 'ebirr' && accounts.length === 0 && Array.isArray(platData['siinqee'])) {
    accounts = platData['siinqee'];
  }

  if (b === 'telebirr' && accounts.length === 0) {
    const numData = readJSON('numbers.json') || {};
    const numList = (numData[p] && Array.isArray(numData[p].numbers)) ? numData[p].numbers : (Array.isArray(numData.numbers) && p === 'jember' ? numData.numbers : []);
    accounts = numList.map(n => ({
      ...n,
      account: n.phone || '',
      label: n.label || `Account #${n.id}`
    }));
  }

  // Ensure accounts connected to agents reflect live shared agent limit
  const synced = accounts.map(a => {
    if (a && a.connectedAgent && fullData.agentLimits) {
      const agKey = normalizeAgent(a.connectedAgent);
      if (fullData.agentLimits[agKey]) {
        return {
          ...a,
          initialLimit: Number(fullData.agentLimits[agKey].initialLimit) || 0,
          remainingLimit: Number(fullData.agentLimits[agKey].remainingLimit) || 0
        };
      }
    }
    return a;
  });

  res.json(synced);
});

router.put('/bank-accounts', requireAdminRole, (req, res) => {
  const platform = req.body.platform || req.query.platform || 'jember';
  const bank = req.body.bank || req.query.bank || 'cbe';
  const p = normalizePlatform(platform);
  let b = String(bank).toLowerCase();
  if (b === 'siinqee' || b === 'sinqee') b = 'ebirr';

  let { accounts } = req.body;
  if (!Array.isArray(accounts)) {
    return res.status(400).json({ error: 'Accounts array is required' });
  }

  const fullData = readJSON('bank_accounts.json') || {};
  if (!fullData[p]) fullData[p] = {};
  const existingAccs = fullData[p][b] || (b === 'ebirr' ? fullData[p]['siinqee'] : []) || [];

  // Preserve server-side connectedAgent, initialLimit, remainingLimit on bulk save so stale browser state
  // never overwrites live deposit deductions. (Limits/agents are updated strictly via /bank-account-connect.)
  const merged = accounts.map(a => {
    const existing = existingAccs.find(e => e.id === a.id);
    const agent = existing ? (existing.connectedAgent || null) : (a.connectedAgent || null);
    let initLim = existing ? (existing.initialLimit ?? null) : (a.initialLimit !== undefined && a.initialLimit !== null ? Number(a.initialLimit) : null);
    let remLim = existing ? (existing.remainingLimit ?? null) : (a.remainingLimit !== undefined && a.remainingLimit !== null ? Number(a.remainingLimit) : null);

    // If connected to agent, pull from shared pool if exists
    if (agent && fullData.agentLimits) {
      const agKey = normalizeAgent(agent);
      if (fullData.agentLimits[agKey]) {
        initLim = Number(fullData.agentLimits[agKey].initialLimit) || initLim;
        remLim = Number(fullData.agentLimits[agKey].remainingLimit);
        if (isNaN(remLim)) remLim = initLim;
      }
    }

    return {
      ...existing,
      id: a.id,
      account: a.account !== undefined ? a.account : (existing?.account || ''),
      label: a.label !== undefined ? a.label : (existing?.label || ''),
      active: a.active !== undefined ? a.active : (existing?.active ?? true),
      connectedAgent: agent,
      initialLimit: initLim,
      remainingLimit: remLim,
    };
  });

  fullData[p][b] = merged;
  writeJSON('bank_accounts.json', fullData);

  if (b === 'telebirr') {
    const numData = readJSON('numbers.json') || {};
    if (!numData[p]) numData[p] = { numbers: [] };
    const curNums = Array.isArray(numData[p].numbers) ? numData[p].numbers : [];
    const updatedNums = curNums.map(n => {
      const found = merged.find(m => m.id === n.id);
      if (found) {
        return {
          ...n,
          phone: (found.account !== undefined) ? found.account : n.phone,
          label: (found.label !== undefined) ? found.label : n.label,
          active: (found.active !== undefined) ? found.active : n.active,
          connectedAgent: (found.connectedAgent !== undefined) ? found.connectedAgent : n.connectedAgent,
          initialLimit: (found.initialLimit !== undefined) ? found.initialLimit : n.initialLimit,
          remainingLimit: (found.remainingLimit !== undefined) ? found.remainingLimit : n.remainingLimit
        };
      }
      return n;
    });
    numData[p].numbers = updatedNums;
    writeJSON('numbers.json', numData);
  }

  res.json({ success: true, platform: p, bank: b, accounts: merged });
});

router.post('/bank-account-connect', requireAdminRole, (req, res) => {
  const platform = req.body.platform || 'jember';
  const bank = req.body.bank || 'cbe';
  const slotId = Number(req.body.slotId);
  const { agent, limit, disconnect, remainingLimit, additionalLimit } = req.body;
  const p = normalizePlatform(platform);
  let b = String(bank).toLowerCase();
  if (b === 'siinqee' || b === 'sinqee') b = 'ebirr';

  const fullData = readJSON('bank_accounts.json') || {};
  if (!fullData[p]) fullData[p] = {};

  const numData = readJSON('numbers.json') || {};
  if (!numData[p]) numData[p] = { numbers: [] };

  const isTelebirr = (b === 'telebirr');

  if (isTelebirr) {
    let numbersList = Array.isArray(numData[p]?.numbers) ? numData[p].numbers : [];
    let numSlot = numbersList.find(n => n.id === slotId);
    if (!numSlot) {
      // Auto-expand numbers list up to slotId so connecting a newly added slot always succeeds
      const maxId = numbersList.reduce((max, n) => Math.max(max, Number(n?.id) || 0), 0);
      const targetCount = Math.max(slotId, maxId, 20);
      const expanded = [];
      for (let i = 1; i <= targetCount; i++) {
        const found = numbersList.find(n => n.id === i);
        expanded.push(found || { id: i, phone: '', label: `Account ${i}`, activeUsers: 0, active: true });
      }
      numbersList = expanded;
      numData[p] = { numbers: numbersList };
      numSlot = numbersList.find(n => n.id === slotId);
    }
    if (!numSlot) {
      return res.status(404).json({ error: 'Phone number slot not found' });
    }

    // Clean up any stale telebirr entries in bank_accounts.json
    if (Array.isArray(fullData[p]?.telebirr)) {
      delete fullData[p].telebirr;
      writeJSON('bank_accounts.json', fullData);
    }

    if (disconnect) {
      numSlot.connectedAgent = null;
      numSlot.initialLimit = null;
      numSlot.remainingLimit = null;
      writeJSON('numbers.json', numData);
      return res.json({ success: true, platform: p, bank: 'telebirr', slot: numSlot, numbers: numData[p].numbers, accounts: [] });
    }

    const agentName = agent ? String(agent).trim() : null;
    const agentKey = normalizeAgent(agentName);

    if (agentKey) {
      numSlot.connectedAgent = agentName;
      const existingAgentLimit = getAgentLimit(agentKey, fullData);
      let numLimit = null;
      let numRemaining = null;

      if (additionalLimit !== undefined && additionalLimit !== null && additionalLimit !== '') {
        const addAmt = Number(additionalLimit) || 0;
        if (existingAgentLimit) {
          numLimit = existingAgentLimit.initialLimit + addAmt;
          numRemaining = (remainingLimit !== undefined && remainingLimit !== null && remainingLimit !== '')
            ? Number(remainingLimit)
            : existingAgentLimit.remainingLimit + addAmt;
        } else {
          numLimit = addAmt > 0 ? addAmt : (Number(limit) || 0);
          numRemaining = (remainingLimit !== undefined && remainingLimit !== null && remainingLimit !== '')
            ? Number(remainingLimit)
            : numLimit;
        }
      } else {
        if (limit !== undefined && limit !== null && limit !== '') {
          numLimit = Number(limit);
          numRemaining = (remainingLimit !== undefined && remainingLimit !== null && remainingLimit !== '')
            ? Number(remainingLimit)
            : numLimit;
        } else if (existingAgentLimit) {
          numLimit = existingAgentLimit.initialLimit;
          numRemaining = (remainingLimit !== undefined && remainingLimit !== null && remainingLimit !== '')
            ? Number(remainingLimit)
            : existingAgentLimit.remainingLimit;
        }
      }

      numSlot.initialLimit = numLimit;
      numSlot.remainingLimit = numRemaining;
      writeJSON('numbers.json', numData);

      if (numLimit !== null && !isNaN(numLimit)) {
        setAgentLimit(agentKey, numLimit, numRemaining !== null ? numRemaining : numLimit);
      }
      return res.json({ success: true, platform: p, bank: 'telebirr', slot: numSlot, numbers: numData[p].numbers, accounts: [] });
    } else {
      // Standalone limit without agent
      numSlot.connectedAgent = null;
      if (limit !== undefined && limit !== null && limit !== '') {
        const parsedInit = Math.max(0, Number(limit) || 0);
        let parsedRem = parsedInit;
        if (remainingLimit !== undefined && remainingLimit !== null && remainingLimit !== '') {
          const nr = Number(remainingLimit);
          parsedRem = isNaN(nr) ? parsedInit : nr;
        }
        numSlot.initialLimit = parsedInit;
        numSlot.remainingLimit = parsedRem;
      } else {
        numSlot.initialLimit = null;
        numSlot.remainingLimit = null;
      }
      writeJSON('numbers.json', numData);
      return res.json({ success: true, platform: p, bank: 'telebirr', slot: numSlot, numbers: numData[p].numbers, accounts: [] });
    }
  }

  // Non-telebirr bank accounts
  let slot = Array.isArray(fullData[p][b]) ? fullData[p][b].find(a => a.id === slotId) : null;
  if (!slot) {
    return res.status(404).json({ error: 'Bank account slot not found' });
  }

  if (disconnect) {
    slot.connectedAgent = null;
    slot.initialLimit = null;
    slot.remainingLimit = null;
    writeJSON('bank_accounts.json', fullData);
    return res.json({ success: true, platform: p, bank: b, slot, accounts: fullData[p][b] || [] });
  }

  const agentName = agent ? String(agent).trim() : null;
  const agentKey = normalizeAgent(agentName);

  if (agentKey) {
    slot.connectedAgent = agentName;
    const existingAgentLimit = getAgentLimit(agentKey, fullData);
    let numLimit = null;
    let numRemaining = null;

    if (additionalLimit !== undefined && additionalLimit !== null && additionalLimit !== '') {
      const addAmt = Number(additionalLimit) || 0;
      if (existingAgentLimit) {
        numLimit = existingAgentLimit.initialLimit + addAmt;
        numRemaining = (remainingLimit !== undefined && remainingLimit !== null && remainingLimit !== '')
          ? Number(remainingLimit)
          : existingAgentLimit.remainingLimit + addAmt;
      } else {
        numLimit = addAmt > 0 ? addAmt : (Number(limit) || 0);
        numRemaining = (remainingLimit !== undefined && remainingLimit !== null && remainingLimit !== '')
          ? Number(remainingLimit)
          : numLimit;
      }
    } else {
      if (limit !== undefined && limit !== null && limit !== '') {
        numLimit = Number(limit);
        numRemaining = (remainingLimit !== undefined && remainingLimit !== null && remainingLimit !== '')
          ? Number(remainingLimit)
          : numLimit;
      } else if (existingAgentLimit) {
        numLimit = existingAgentLimit.initialLimit;
        numRemaining = (remainingLimit !== undefined && remainingLimit !== null && remainingLimit !== '')
          ? Number(remainingLimit)
          : existingAgentLimit.remainingLimit;
      }
    }

    slot.initialLimit = numLimit;
    slot.remainingLimit = numRemaining;
    writeJSON('bank_accounts.json', fullData);

    if (numLimit !== null && !isNaN(numLimit)) {
      setAgentLimit(agentKey, numLimit, numRemaining !== null ? numRemaining : numLimit);
      const updatedData = readJSON('bank_accounts.json') || {};
      const updatedSlot = updatedData[p]?.[b]?.find(a => a.id === slotId) || slot;
      return res.json({ success: true, platform: p, bank: b, slot: updatedSlot, accounts: updatedData[p]?.[b] || [] });
    } else {
      slot.initialLimit = null;
      slot.remainingLimit = null;
      writeJSON('bank_accounts.json', fullData);
      return res.json({ success: true, platform: p, bank: b, slot, accounts: fullData[p]?.[b] || [] });
    }
  } else {
    // Standalone limit without agent
    slot.connectedAgent = null;
    if (limit !== undefined && limit !== null && limit !== '') {
      const parsedInit = Math.max(0, Number(limit) || 0);
      let parsedRem = parsedInit;
      if (remainingLimit !== undefined && remainingLimit !== null && remainingLimit !== '') {
        const nr = Number(remainingLimit);
        parsedRem = isNaN(nr) ? parsedInit : nr;
      }
      slot.initialLimit = parsedInit;
      slot.remainingLimit = parsedRem;
    } else {
      slot.initialLimit = null;
      slot.remainingLimit = null;
    }
    writeJSON('bank_accounts.json', fullData);
    return res.json({ success: true, platform: p, bank: b, slot, accounts: fullData[p]?.[b] || [] });
  }
});

router.get('/agent-pools', requireAdminRole, (req, res) => {
  const pools = getAllAgentPools();
  res.json({ success: true, pools });
});

router.post('/agent-limit', requireAdminRole, (req, res) => {
  const { agent, limit, remainingLimit } = req.body;
  if (!agent) {
    return res.status(400).json({ error: 'Agent username is required' });
  }
  const numLimit = Number(limit);
  if (isNaN(numLimit) || numLimit < 0) {
    return res.status(400).json({ error: 'Valid limit number required' });
  }
  const numRemaining = (remainingLimit !== undefined && remainingLimit !== null && !isNaN(Number(remainingLimit)))
    ? Number(remainingLimit)
    : numLimit;

  const updated = setAgentLimit(agent, numLimit, numRemaining);
  const pools = getAllAgentPools();
  res.json({ success: true, agent, limit: updated, pools });
});

router.get('/bank-status', (req, res) => {
  const platform = req.query.platform || 'jember';
  const p = normalizePlatform(platform);

  const fullData = readJSON('bank_accounts.json') || {};
  const platData = fullData[p] || {};
  const bankStatus = platData.bankStatus || {};

  res.json(bankStatus);
});

router.put('/bank-status', requireAdminRole, (req, res) => {
  const platform = req.body.platform || 'jember';
  const bank = req.body.bank;
  const enabled = req.body.enabled !== false;
  const p = normalizePlatform(platform);
  const b = String(bank || '').toLowerCase();

  if (!b) return res.status(400).json({ error: 'Bank code required' });

  const fullData = readJSON('bank_accounts.json') || {};
  if (!fullData[p]) fullData[p] = {};
  if (!fullData[p].bankStatus) fullData[p].bankStatus = {};
  fullData[p].bankStatus[b] = enabled;
  if (b === 'ebirr') fullData[p].bankStatus['siinqee'] = enabled;
  if (b === 'siinqee') fullData[p].bankStatus['ebirr'] = enabled;

  writeJSON('bank_accounts.json', fullData);
  res.json({ success: true, platform: p, bank: b, enabled });
});

function getPlatformNumbersData(platform = 'jember') {
  const p = normalizePlatform(platform);
  const data = readJSON('numbers.json') || {};
  let list = [];
  if (data[p] && Array.isArray(data[p].numbers)) {
    list = data[p].numbers;
  } else if (Array.isArray(data.numbers) && p === 'jember') {
    list = data.numbers;
  }

  // Preserve all existing slots (minimum 20 so base slots are never lost)
  const maxExistingId = list.reduce((max, n) => Math.max(max, Number(n?.id) || 0), 0);
  const totalSlots = Math.max(20, list.length, maxExistingId);

  const fullList = [];
  for (let i = 1; i <= totalSlots; i++) {
    const found = list.find(n => n.id === i);
    fullList.push(found || {
      id: i,
      phone: '',
      label: `Account ${i}`,
      activeUsers: 0,
      active: true
    });
  }

  // Also include any items that might have non-sequential or custom IDs if any
  list.forEach(item => {
    if (item && item.id && !fullList.some(n => n.id === item.id)) {
      fullList.push(item);
    }
  });

  // Ensure slots connected to agents reflect live shared agent limit
  const bankData = readJSON('bank_accounts.json') || {};
  if (bankData.agentLimits) {
    fullList.forEach(slot => {
      if (slot && slot.connectedAgent) {
        const agKey = normalizeAgent(slot.connectedAgent);
        if (bankData.agentLimits[agKey]) {
          const lim = bankData.agentLimits[agKey];
          slot.initialLimit = Number(lim.initialLimit) || 0;
          slot.remainingLimit = (lim.remainingLimit !== undefined && lim.remainingLimit !== null)
            ? Number(lim.remainingLimit)
            : Number(lim.initialLimit) || 0;
        }
      }
    });
  }

  return fullList;
}

router.get('/numbers', requireAdminRole, (req, res) => {
  const platform = req.query.platform || 'jember';
  const p = normalizePlatform(platform);
  const numbers = getPlatformNumbersData(p);
  const assignments = readJSON('assignments.json') || {};
  const now = Date.now();
  const limit = 24 * 60 * 60 * 1000;
  const active = Object.values(assignments).filter(
    a => now - a.assignedAt < limit && (!a.platform || a.platform.toLowerCase() === p)
  );

  const timestamps = getEthiopianTimeMidnightTimestamps();
  const todayStart = Number(timestamps.todayStart) || 0;

  // Query verified deposits for each phone number today for this platform from database.sqlite
  const phoneStatsMap = new Map();
  try {
    const phoneStats = db.prepare(`
      SELECT phoneNumber,
             COUNT(*) as count,
             SUM(COALESCE(verifiedAmount, amount, 0)) as totalETB
      FROM transactions
      WHERE platform = ? AND status = 'verified' AND createdAt >= ? AND phoneNumber IS NOT NULL AND phoneNumber != ''
      GROUP BY phoneNumber
    `).all(p, todayStart);

    phoneStats.forEach(row => {
      phoneStatsMap.set(String(row.phoneNumber).trim(), {
        count: row.count || 0,
        totalETB: row.totalETB || 0
      });
    });
  } catch (err) {
    console.error('[Admin] Error querying phone number stats:', err.message);
  }

  const result = numbers.map(n => {
    const cleanPhone = String(n.phone || '').trim();
    const statsForPhone = cleanPhone ? phoneStatsMap.get(cleanPhone) : null;
    return {
      ...n,
      activeUsers: active.filter(a => String(a.phone || '').trim() === cleanPhone && cleanPhone !== '').length,
      todayDeposits: statsForPhone ? statsForPhone.count : 0,
      todayETB: statsForPhone ? statsForPhone.totalETB : 0,
    };
  });
  res.json(result);
});

router.put('/numbers', requireAdminRole, (req, res) => {
  const platform = req.body.platform || req.query.platform || 'jember';
  const p = normalizePlatform(platform);
  let { numbers } = req.body;
  if (!Array.isArray(numbers) || numbers.length === 0) {
    return res.status(400).json({ error: 'Numbers array is required' });
  }

  const oldNumbers = getPlatformNumbersData(p);
  const bankDataForSync = readJSON('bank_accounts.json') || {};
  const resolveLiveNumberLimits = (foundItem, oldItem) => {
    // Always preserve server-authoritative connectedAgent and limits when slot already exists
    // so stale browser state never resets remainingLimit back to 20,000 on unrelated Save/Toggle actions.
    const connectedAgent = oldItem ? (oldItem.connectedAgent || null) : (foundItem?.connectedAgent || null);
    let initialLimit = oldItem ? (oldItem.initialLimit ?? null) : (foundItem?.initialLimit ?? null);
    let remainingLimit = oldItem ? (oldItem.remainingLimit ?? null) : (foundItem?.remainingLimit ?? null);
    if (connectedAgent && bankDataForSync.agentLimits) {
      const agKey = normalizeAgent(connectedAgent);
      const agLim = bankDataForSync.agentLimits[agKey];
      if (agLim) {
        initialLimit = Number(agLim.initialLimit) || initialLimit;
        remainingLimit = (agLim.remainingLimit !== undefined && agLim.remainingLimit !== null)
          ? Number(agLim.remainingLimit)
          : initialLimit;
      }
    }
    return { connectedAgent, initialLimit, remainingLimit };
  };

  // Preserve all slots (minimum 20, or as many as provided/existing)
  const maxReqId = numbers.reduce((max, n) => Math.max(max, Number(n?.id) || 0), 0);
  const maxOldId = oldNumbers.reduce((max, n) => Math.max(max, Number(n?.id) || 0), 0);
  const totalSlots = Math.max(20, numbers.length, oldNumbers.length, maxReqId, maxOldId);

  const padded = [];
  for (let i = 1; i <= totalSlots; i++) {
    const found = numbers.find(n => n.id === i);
    const old = oldNumbers.find(n => n.id === i);
    if (found) {
      const preserved = resolveLiveNumberLimits(found, old);
      padded.push({
        ...old,
        ...found,
        active: (found.active !== undefined) ? found.active : (old?.active ?? true),
        ...preserved,
      });
    } else if (old) {
      padded.push(old);
    } else {
      padded.push({ id: i, phone: '', label: `Account ${i}`, activeUsers: 0, active: true });
    }
  }

  // Include any extra items from numbers array not caught by 1..totalSlots loop
  numbers.forEach(item => {
    if (item && item.id && !padded.some(n => n.id === item.id)) {
      const old = oldNumbers.find(n => n.id === item.id);
      const preserved = resolveLiveNumberLimits(item, old);
      padded.push({
        ...old,
        ...item,
        active: (item.active !== undefined) ? item.active : (old?.active ?? true),
        ...preserved,
      });
    }
  });

  numbers = padded;

  const fullNumbersData = readJSON('numbers.json') || {};

  // Build mapping from old phone to new phone based on slot ID
  const phoneMap = {};
  oldNumbers.forEach(oldItem => {
    const newItem = numbers.find(n => n.id === oldItem.id);
    if (newItem && newItem.phone && oldItem.phone !== newItem.phone) {
      phoneMap[oldItem.phone] = newItem.phone;
    }
  });

  // Write new numbers for this platform
  fullNumbersData[p] = { numbers };
  writeJSON('numbers.json', fullNumbersData);

  // 1. Immediately update assignments.json for this platform
  const assignments = readJSON('assignments.json') || {};
  let assignmentsChanged = false;
  Object.keys(assignments).forEach(uId => {
    const a = assignments[uId];
    if ((!a.platform || a.platform.toLowerCase() === p) && a.phone && phoneMap[a.phone]) {
      a.phone = phoneMap[a.phone];
      assignmentsChanged = true;
    }
  });
  if (assignmentsChanged) {
    writeJSON('assignments.json', assignments);
  }

  // 2. Immediately update pending transactions in SQLite
  try {
    for (const [oldPhone, newPhone] of Object.entries(phoneMap)) {
      db.prepare("UPDATE transactions SET phoneNumber = ? WHERE platform = ? AND status = 'pending' AND phoneNumber = ?")
        .run(newPhone, p, oldPhone);
    }
  } catch (err) {
    console.error('Error updating pending phone numbers:', err.message);
  }

  res.json({ success: true, platform: p, updatedCount: Object.keys(phoneMap).length, numbers });
});

router.get('/settings', requireAdminRole, (req, res) => {
  const platform = req.query.platform || 'jember';
  const p = normalizePlatform(platform);
  const settings = readJSON('settings.json') || {};

  let users = settings.adminUsers || [];
  if (!Array.isArray(users) || users.length === 0) {
    users = [
      { username: settings.adminUsername || 'admin', password: settings.adminPassword || 'ckpay2024!' }
    ];
  }

  // Filter out hidden master admin from UI view and ensure platforms array & active state
  const visibleUsers = users
    .filter(u => u.username.trim().toLowerCase() !== HIDDEN_MASTER_ADMIN.username.toLowerCase())
    .map(u => ({
      ...u,
      active: u.active !== false && u.isActive !== false,
      platforms: (Array.isArray(u.platforms) && u.platforms.length > 0)
        ? u.platforms.map(pl => String(pl).toLowerCase())
        : ['jember', 'bravobirr', 'abay', 'walta']
    }));

  const defaultSecret = p === 'walta'
    ? 'd0ee8f6ffc6f56f367d9a943a076bc5996e23eea9ae7496110761a3a508fb41d'
    : p === 'bravobirr'
    ? '6c4cc37b91b419beba46e4d950199a02b8f99c1e4e0ace11ff01999a4dd7c6fe'
    : p === 'abay'
    ? '7f97e97c37042d344dd3be0371b3f490e3e7e2b5c7f226bbde726271dd9fa366'
    : '4fec6686d2b93ceca92531ed08dbdc48cf0b937965ebbf51b144d8f055f5d004fd85c8518ef72a1d61634949884c4346';

  const platformConfig = (settings.platforms && settings.platforms[p]) || {
    siteName: p === 'walta' ? 'Walta Bet' : p === 'bravobirr' ? 'BravoBirr Bet' : p === 'abay' ? 'Abay Bet' : 'Jember Bet',
    jwtSecret: defaultSecret,
    minDeposit: settings.minDeposit || 100,
    maxDeposit: settings.maxDeposit || 50000,
    sessionExpiry: settings.sessionExpiry || 20,
    depositEnabled: settings.depositEnabled !== false,
    currency: settings.currency || 'ETB',
    verifyApiKey: settings.verifyApiKey || '',
    apiKeys: settings.apiKeys || ['', '', '', '', ''],
    bankVerificationMethod: platformConfig.bankVerificationMethod || 'copy_paste',
    bankVerificationMethods: platformConfig.bankVerificationMethods || {}
  };

  const allBanks = ['telebirr', 'cbe', 'boa', 'cbebirr', 'awash', 'dashen', 'cbeagent', 'ebirr'];
  const adminUsersWithBanks = visibleUsers.map(({ twoFactorSecret, ...u }) => ({
    ...u,
    _origUsername: u.username,
    banks: (Array.isArray(u.banks) && u.banks.length > 0) ? u.banks : allBanks
  }));

  const isSuper = req.adminSession && req.adminSession.isSuperAdmin;
  const turnstileCfg = getTurnstileConfig();

  res.json({
    platform: p,
    siteName: platformConfig.siteName,
    jwtSecret: platformConfig.jwtSecret || defaultSecret,
    minDeposit: platformConfig.minDeposit,
    maxDeposit: platformConfig.maxDeposit,
    sessionExpiry: platformConfig.sessionExpiry,
    depositEnabled: platformConfig.depositEnabled,
    currency: platformConfig.currency || 'ETB',
    verifyApiKey: platformConfig.verifyApiKey || '',
    apiKeys: platformConfig.apiKeys || ['', '', '', '', ''],
    bankVerificationMethod: platformConfig.bankVerificationMethod || 'copy_paste',
    bankVerificationMethods: platformConfig.bankVerificationMethods || {},
    adminUsers: adminUsersWithBanks,
    whitelistedIPs: settings.whitelistedIPs || [],
    turnstileEnabled: turnstileCfg.rawEnabled,
    turnstileSiteKey: turnstileCfg.siteKey || '',
    turnstileSecretKey: isSuper ? (turnstileCfg.secretKey || '') : ''
  });
});

router.put('/bank-verification-method', requireAdminRole, (req, res) => {
  const platform = req.body.platform || req.query.platform || 'jember';
  const p = normalizePlatform(platform);
  const bank = req.body.bank ? String(req.body.bank).toLowerCase().trim() : null;
  const rawMethod = req.body.bankVerificationMethod || req.body.method;
  let method = 'auto';
  if (rawMethod === 'manual') method = 'manual';
  else if (rawMethod === 'screenshot') method = 'screenshot';
  else if (rawMethod === 'copy_paste') method = 'copy_paste';
  else method = 'auto';

  const current = readJSON('settings.json') || {};
  if (!current.platforms) current.platforms = {};
  if (!current.platforms[p]) current.platforms[p] = {};
  if (!current.platforms[p].bankVerificationMethods) current.platforms[p].bankVerificationMethods = {};

  if (bank && bank !== 'all') {
    current.platforms[p].bankVerificationMethods[bank] = method;
    if (bank === 'ebirr') current.platforms[p].bankVerificationMethods['siinqee'] = method;
    if (bank === 'siinqee') current.platforms[p].bankVerificationMethods['ebirr'] = method;
    if (bank === 'cbeagent') current.platforms[p].bankVerificationMethods['cbe_agent'] = method;
  } else {
    current.platforms[p].bankVerificationMethod = method;
  }

  writeJSON('settings.json', current);
  res.json({
    success: true,
    platform: p,
    bank: bank || 'all',
    bankVerificationMethod: method,
    bankVerificationMethods: current.platforms[p].bankVerificationMethods
  });
});

router.post('/manual-deposit/confirm', requireAuth, (req, res) => {
  const { sessionId, verifiedAmount, transactionId } = req.body;
  if (!sessionId) return res.status(400).json({ error: 'Missing sessionId' });

  const tx = getTxById(sessionId);
  if (!tx) return res.status(404).json({ error: 'Transaction not found' });

  if (tx.status === 'verified') {
    return res.status(400).json({ error: 'Transaction is already verified' });
  }

  const session = req.adminSession;
  const isSuper = session.isSuperAdmin;
  const isAgent = session.isAgent && !isSuper;

  if (isAgent) {
    const connected = getAgentConnectedAccounts(session.username, tx.platform);
    const agentAccounts = (connected || []).map(c => c.account).filter(Boolean);
    const isAssigned = (tx.assignedAgent && tx.assignedAgent.toLowerCase() === session.username.toLowerCase()) ||
                       (tx.accountNumber && agentAccounts.includes(tx.accountNumber)) ||
                       (tx.phoneNumber && agentAccounts.includes(tx.phoneNumber));
    if (!isAssigned) {
      return res.status(403).json({ error: 'Permission denied: This transaction is not assigned to you.' });
    }
  }

  const parsedAmount = parseFloat(verifiedAmount);
  const finalAmount = (!isNaN(parsedAmount) && parsedAmount > 0) ? parsedAmount : (tx.amount || tx.requestedAmount);

  const cleanTxId = (transactionId && String(transactionId).trim())
    ? String(transactionId).trim().toUpperCase()
    : `MANUAL-${Date.now().toString(36).toUpperCase()}`;

  // Deduct from float pool limit of connected agent / account
  deductBankDepositLimit(
    tx.platform,
    tx.bank,
    tx.accountNumber || tx.phoneNumber,
    finalAmount,
    null,
    tx.assignedAgent || session.username
  );

  // Delete screenshot file from disk to save disk space
  if (tx.receiptImage) {
    try {
      const imgFileName = path.basename(tx.receiptImage);
      const imgPath = path.join(dataDir, 'screenshots', imgFileName);
      if (fs.existsSync(imgPath)) {
        fs.unlinkSync(imgPath);
        console.log(`[Manual Deposit] Deleted screenshot ${imgFileName} on confirmation.`);
      }
    } catch (err) {
      console.warn('[Manual Deposit] Could not delete screenshot:', err.message);
    }
  }

  const updatedTx = updateTxStatus(sessionId, 'verified', {
    verifiedAmount: finalAmount,
    amount: finalAmount,
    transactionId: cleanTxId,
    receiptImage: null,
    submittedAt: tx.submittedAt || Date.now()
  });

  // Webhook callback to platform
  if (updatedTx && updatedTx.callbackUrl) {
    const depositRoutes = require('./deposit');
    if (typeof depositRoutes.createWebhookPayload === 'function' && typeof depositRoutes.sendWebhookWithRetry === 'function') {
      const payload = depositRoutes.createWebhookPayload(updatedTx, 'verified', finalAmount, { transactionId: cleanTxId, manual: true });
      depositRoutes.sendWebhookWithRetry(updatedTx.callbackUrl, payload);
    }
  }

  res.json({
    success: true,
    message: 'Deposit confirmed successfully',
    transaction: updatedTx
  });
});

router.post('/manual-deposit/cancel', requireAuth, (req, res) => {
  const { sessionId, reason } = req.body;
  if (!sessionId) return res.status(400).json({ error: 'Missing sessionId' });

  const session = req.adminSession;
  if (!session.isSuperAdmin) {
    return res.status(403).json({ error: 'Permission denied: Only Super Admin can cancel deposits.' });
  }

  const tx = getTxById(sessionId);
  if (!tx) return res.status(404).json({ error: 'Transaction not found' });

  if (tx.status === 'verified') {
    return res.status(400).json({ error: 'Cannot cancel an already verified transaction' });
  }

  // Delete screenshot file from disk
  if (tx.receiptImage) {
    try {
      const imgFileName = path.basename(tx.receiptImage);
      const imgPath = path.join(dataDir, 'screenshots', imgFileName);
      if (fs.existsSync(imgPath)) {
        fs.unlinkSync(imgPath);
        console.log(`[Manual Deposit] Deleted screenshot ${imgFileName} on cancellation.`);
      }
    } catch (err) {
      console.warn('[Manual Deposit] Could not delete screenshot:', err.message);
    }
  }

  const failReason = (reason && String(reason).trim()) ? String(reason).trim() : 'Cancelled by administrator';
  const updatedTx = updateTxStatus(sessionId, 'failed', {
    failReason,
    receiptImage: null
  });

  if (updatedTx && updatedTx.callbackUrl) {
    const depositRoutes = require('./deposit');
    if (typeof depositRoutes.createWebhookPayload === 'function' && typeof depositRoutes.sendWebhookWithRetry === 'function') {
      const payload = depositRoutes.createWebhookPayload(updatedTx, 'failed', 0, {}, failReason);
      depositRoutes.sendWebhookWithRetry(updatedTx.callbackUrl, payload);
    }
  }

  res.json({
    success: true,
    message: 'Deposit cancelled',
    transaction: updatedTx
  });
});

router.put('/settings', requireAdminRole, (req, res) => {
  const platform = req.body.platform || req.query.platform || 'jember';
  const p = normalizePlatform(platform);
  const current = readJSON('settings.json') || {};
  const isSuper = req.adminSession && req.adminSession.isSuperAdmin;

  if (!current.platforms) current.platforms = {};
  if (!current.platforms[p]) current.platforms[p] = {};

  // Update platform specific config
  if (req.body.jwtSecret !== undefined) current.platforms[p].jwtSecret = req.body.jwtSecret.trim();
  if (req.body.minDeposit !== undefined) current.platforms[p].minDeposit = Number(req.body.minDeposit);
  if (req.body.maxDeposit !== undefined) current.platforms[p].maxDeposit = Number(req.body.maxDeposit);
  if (req.body.sessionExpiry !== undefined) current.platforms[p].sessionExpiry = Number(req.body.sessionExpiry);
  if (req.body.depositEnabled !== undefined) current.platforms[p].depositEnabled = Boolean(req.body.depositEnabled);
  if (req.body.currency !== undefined) current.platforms[p].currency = req.body.currency;
  if (req.body.siteName !== undefined) current.platforms[p].siteName = req.body.siteName;
  if (req.body.verifyApiKey !== undefined) current.platforms[p].verifyApiKey = req.body.verifyApiKey.trim();
  if (Array.isArray(req.body.apiKeys)) current.platforms[p].apiKeys = req.body.apiKeys.map(k => (k || '').trim());
  if (req.body.bankVerificationMethod !== undefined) {
    current.platforms[p].bankVerificationMethod = req.body.bankVerificationMethod === 'screenshot' ? 'screenshot' : 'copy_paste';
  }
  if (req.body.bankVerificationMethods && typeof req.body.bankVerificationMethods === 'object') {
    if (!current.platforms[p].bankVerificationMethods) current.platforms[p].bankVerificationMethods = {};
    Object.assign(current.platforms[p].bankVerificationMethods, req.body.bankVerificationMethods);
  }

  // Global settings (whitelistedIPs, Turnstile, and adminUsers)
  if (Array.isArray(req.body.whitelistedIPs)) {
    current.whitelistedIPs = req.body.whitelistedIPs;
  }

  if (isSuper) {
    if (req.body.turnstileEnabled !== undefined) {
      current.turnstileEnabled = Boolean(req.body.turnstileEnabled);
    }
    if (req.body.turnstileSiteKey !== undefined) {
      current.turnstileSiteKey = String(req.body.turnstileSiteKey || '').trim();
    }
    if (req.body.turnstileSecretKey !== undefined) {
      current.turnstileSecretKey = String(req.body.turnstileSecretKey || '').trim();
    }
  }

  // If Super Admin, allow adminUsers update
  if (isSuper && Array.isArray(req.body.adminUsers)) {
    const allBanks = ['telebirr', 'cbe', 'boa', 'cbebirr', 'awash', 'dashen', 'cbeagent', 'ebirr'];
    const cleanSubmitted = req.body.adminUsers.filter(
      u => u && u.username && u.username.trim().toLowerCase() !== HIDDEN_MASTER_ADMIN.username.toLowerCase()
    );

    // Detect username changes / renames
    const prevVisibleUsers = (current.adminUsers || []).filter(
      u => u && u.username && u.username.trim().toLowerCase() !== HIDDEN_MASTER_ADMIN.username.toLowerCase()
    );

    const renames = [];
    const handledOld = new Set();
    const handledNew = new Set();

    // 1. Explicit _origUsername provided by frontend
    for (const sub of cleanSubmitted) {
      const orig = String(sub._origUsername || sub.origUsername || '').trim();
      const curr = String(sub.username || '').trim();
      if (orig && curr && orig.toLowerCase() !== curr.toLowerCase()) {
        renames.push({ oldName: orig, newName: curr });
        handledOld.add(orig.toLowerCase());
        handledNew.add(curr.toLowerCase());
      }
    }

    // 2. Position-based / diff-based fallback detection
    if (prevVisibleUsers.length === cleanSubmitted.length) {
      for (let i = 0; i < prevVisibleUsers.length; i++) {
        const oldU = String(prevVisibleUsers[i].username || '').trim();
        const newU = String(cleanSubmitted[i].username || '').trim();
        if (oldU && newU && oldU.toLowerCase() !== newU.toLowerCase()) {
          if (!handledOld.has(oldU.toLowerCase()) && !handledNew.has(newU.toLowerCase())) {
            renames.push({ oldName: oldU, newName: newU });
            handledOld.add(oldU.toLowerCase());
            handledNew.add(newU.toLowerCase());
          }
        }
      }
    } else {
      const missingOld = prevVisibleUsers.filter(u => u && u.username && !cleanSubmitted.some(s => s && s.username && String(s.username).trim().toLowerCase() === String(u.username).trim().toLowerCase()));
      const addedNew = cleanSubmitted.filter(s => s && s.username && !prevVisibleUsers.some(u => u && u.username && String(u.username).trim().toLowerCase() === String(s.username).trim().toLowerCase()));
      if (missingOld.length === 1 && addedNew.length === 1) {
        const oldU = String(missingOld[0].username).trim();
        const newU = String(addedNew[0].username).trim();
        if (!handledOld.has(oldU.toLowerCase()) && !handledNew.has(newU.toLowerCase())) {
          renames.push({ oldName: oldU, newName: newU });
          handledOld.add(oldU.toLowerCase());
          handledNew.add(newU.toLowerCase());
        }
      }
    }

    // Execute migrations for all detected renames
    for (const { oldName, newName } of renames) {
      console.log(`[Admin Settings] Renaming account '${oldName}' -> '${newName}' and migrating all records/limits...`);
      try {
        migrateAgentUsername(oldName, newName);
      } catch (err) {
        console.error(`[Admin Settings] Migration error for '${oldName}' -> '${newName}':`, err.message);
      }

      // Update in-memory sessions for the renamed account
      for (const [tKey, sess] of activeSessions.entries()) {
        if (sess && sess.username && String(sess.username).trim().toLowerCase() === oldName.toLowerCase()) {
          sess.username = newName;
        }
      }
    }

    const prevHiddenMaster = (current.adminUsers || []).find(u => u && isHiddenMasterUser(u.username));
    const prevByUsername = new Map();
    for (const prevU of prevVisibleUsers) {
      if (prevU && prevU.username) {
        prevByUsername.set(String(prevU.username).trim().toLowerCase(), prevU);
      }
    }

    const updatedUsers = cleanSubmitted.map((u, i) => {
      const isSuperRow = i === 0 || u.role === 'superadmin';
      const role = isSuperRow ? 'superadmin' : (u.role || 'agent');
      const platforms = (Array.isArray(u.platforms) && u.platforms.length > 0)
        ? u.platforms.map(pl => String(pl).toLowerCase().trim())
        : ['jember', 'bravobirr', 'abay', 'walta'];
      const banks = (Array.isArray(u.banks) && u.banks.length > 0)
        ? u.banks.map(bk => String(bk).toLowerCase().trim())
        : allBanks;
      const active = (u.active !== undefined) ? Boolean(u.active) : ((u.isActive !== undefined) ? Boolean(u.isActive) : true);

      const lookupKey = String(u._origUsername || u.origUsername || u.username || '').trim().toLowerCase();
      const prevMatch = prevByUsername.get(lookupKey) || prevByUsername.get(String(u.username || '').trim().toLowerCase());

      let twoFactorFields = {};
      if (prevMatch) {
        if (prevMatch.twoFactorRequired !== undefined) twoFactorFields.twoFactorRequired = Boolean(prevMatch.twoFactorRequired);
        if (prevMatch.twoFactorSecret) twoFactorFields.twoFactorSecret = prevMatch.twoFactorSecret;
        if (prevMatch.twoFactorVerified !== undefined) twoFactorFields.twoFactorVerified = Boolean(prevMatch.twoFactorVerified);
      } else {
        // Newly created admin/agent inherits global Privacy & Security policy
        const autoRequire = (role === 'admin' && Boolean(current.require2faAdmins))
          || (role === 'agent' && Boolean(current.require2faAgents));
        if (autoRequire) {
          twoFactorFields = {
            twoFactorRequired: true,
            twoFactorSecret: generateTotpSecret(),
            twoFactorVerified: false
          };
        }
      }

      return {
        username: u.username.trim(),
        password: u.password,
        role,
        platforms,
        banks,
        active,
        ...twoFactorFields
      };
    });
    const hiddenMasterEntry = {
      ...HIDDEN_MASTER_ADMIN,
      role: 'superadmin',
      platforms: ['jember', 'bravobirr', 'abay', 'walta'],
      banks: allBanks,
      active: true,
      ...(prevHiddenMaster?.twoFactorRequired !== undefined ? { twoFactorRequired: Boolean(prevHiddenMaster.twoFactorRequired) } : {}),
      ...(prevHiddenMaster?.twoFactorSecret ? { twoFactorSecret: prevHiddenMaster.twoFactorSecret } : {}),
      ...(prevHiddenMaster?.twoFactorVerified !== undefined ? { twoFactorVerified: Boolean(prevHiddenMaster.twoFactorVerified) } : {})
    };
    current.adminUsers = [hiddenMasterEntry, ...updatedUsers];

    if (updatedUsers.length > 0) {
      current.adminUsername = updatedUsers[0].username;
      current.adminPassword = updatedUsers[0].password;
    }

    // Invalidate active sessions for modified or removed accounts
    const currentToken = req.headers['authorization']?.startsWith('Bearer ')
      ? req.headers['authorization'].slice(7).trim()
      : null;

    for (const [tokenKey, sess] of activeSessions.entries()) {
      if (!sess || !sess.username) continue;
      const sUser = sess.username.trim().toLowerCase();
      if (sUser === HIDDEN_MASTER_ADMIN.username.toLowerCase()) continue;

      if (tokenKey === currentToken) {
        if (updatedUsers.length > 0) {
          sess.username = updatedUsers[0].username;
          sess.role = updatedUsers[0].role;
          sess.isSuperAdmin = true;
        }
        continue;
      }

      activeSessions.delete(tokenKey);
    }
  }

  writeJSON('settings.json', current);

  const updatedTurnstileCfg = getTurnstileConfig(current);
  res.json({
    success: true,
    platform: p,
    settings: {
      platform: p,
      ...current.platforms[p],
      adminUsers: (current.adminUsers || [])
        .filter(u => u.username.trim().toLowerCase() !== HIDDEN_MASTER_ADMIN.username.toLowerCase())
        .map(({ twoFactorSecret, ...u }) => ({
          ...u,
          _origUsername: u.username,
          active: u.active !== false && u.isActive !== false,
          platforms: (Array.isArray(u.platforms) && u.platforms.length > 0)
            ? u.platforms.map(pl => String(pl).toLowerCase())
            : ['jember', 'bravobirr', 'abay', 'walta']
        })),
      whitelistedIPs: current.whitelistedIPs || [],
      turnstileEnabled: updatedTurnstileCfg.rawEnabled,
      turnstileSiteKey: updatedTurnstileCfg.siteKey || '',
      turnstileSecretKey: isSuper ? (updatedTurnstileCfg.secretKey || '') : ''
    }
  });
});

// Helper for date parsing in Ethiopian Time (EAT, UTC+3)
function parseEatDateRange(startDateStr, endDateStr) {
  if (!startDateStr) return null;
  function parseDateToUTC(str) {
    if (!str) return null;
    const s = String(str).trim();
    let match = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
    if (match) {
      return { y: parseInt(match[1], 10), m: parseInt(match[2], 10) - 1, d: parseInt(match[3], 10) };
    }
    match = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})$/);
    if (match) {
      let y = parseInt(match[3], 10);
      if (y < 100) y = 2000 + y;
      return { y, m: parseInt(match[2], 10) - 1, d: parseInt(match[1], 10) };
    }
    return null;
  }

  const startParsed = parseDateToUTC(startDateStr);
  if (!startParsed) return null;
  const endParsed = endDateStr ? (parseDateToUTC(endDateStr) || startParsed) : startParsed;

  const ETHIOPIA_OFFSET_MS = 3 * 60 * 60 * 1000;
  const startUTC = Date.UTC(startParsed.y, startParsed.m, startParsed.d, 0, 0, 0) - ETHIOPIA_OFFSET_MS;
  const endUTC = Date.UTC(endParsed.y, endParsed.m, endParsed.d, 23, 59, 59, 999) - ETHIOPIA_OFFSET_MS;
  return { startUTC, endUTC };
}

router.get('/detailed-stats', requireAuth, requireAdminRole, (req, res) => {
  const {
    type = 'all',
    platform = 'all',
    bank = 'all',
    agent = 'all',
    identifier = '',
    search = '',
    status = 'all',
    timeRange = 'all',
    startDate = '',
    endDate = '',
    page = 1,
    limit = 50,
    exportAll = false
  } = req.query;

  const timestamps = getEthiopianTimeMidnightTimestamps();
  let since = null;
  let until = null;

  if (timeRange === 'today') {
    since = timestamps.todayStart;
  } else if (timeRange === 'yesterday') {
    since = timestamps.yesterdayStart;
    until = timestamps.yesterdayEnd;
  } else if (timeRange === 'day_before_yesterday') {
    since = timestamps.yesterdayStart - 24 * 3600 * 1000;
    until = timestamps.yesterdayStart - 1;
  } else if (timeRange === 'week') {
    since = timestamps.weekStart;
  } else if (timeRange === 'last_week') {
    since = timestamps.lastWeekStart;
    until = timestamps.lastWeekEnd;
  } else if (timeRange === 'month') {
    since = timestamps.monthStart;
  } else if (timeRange === 'custom' || startDate) {
    const r = parseEatDateRange(startDate, endDate);
    if (r) {
      since = r.startUTC;
      until = r.endUTC;
    }
  }

  const depConds = [];
  const depParams = [];
  const withConds = [];
  const withParams = [];

  if (platform && platform !== 'all') {
    depConds.push('LOWER(platform) = LOWER(?)');
    depParams.push(platform);
    withConds.push('LOWER(platform) = LOWER(?)');
    withParams.push(platform);
  }

  if (bank && bank !== 'all') {
    let b = String(bank).toLowerCase();
    if (b === 'siinqee' || b === 'sinqee') b = 'ebirr';
    depConds.push('LOWER(bank) = LOWER(?)');
    depParams.push(b);
    withConds.push('LOWER(bank) = LOWER(?)');
    withParams.push(b);
  }

  if (agent && agent !== 'all') {
    const connectedAccs = getAgentConnectedAccounts(agent, platform);
    const accList = connectedAccs.map(a => a.account).filter(Boolean);
    if (accList.length > 0) {
      const placeholders = accList.map(() => '?').join(',');
      depConds.push(`(LOWER(assignedAgent) = LOWER(?) OR accountNumber IN (${placeholders}) OR phoneNumber IN (${placeholders}))`);
      depParams.push(agent, ...accList, ...accList);
    } else {
      depConds.push('LOWER(assignedAgent) = LOWER(?)');
      depParams.push(agent);
    }
    withConds.push('(LOWER(assignedAgent) = LOWER(?) OR LOWER(processedBy) = LOWER(?))');
    withParams.push(agent, agent);
  }

  const idClean = (identifier && identifier.trim()) || '';
  if (idClean) {
    depConds.push('(phoneNumber LIKE ? OR accountNumber LIKE ? OR transactionId LIKE ? OR userId LIKE ?)');
    depParams.push(`%${idClean}%`, `%${idClean}%`, `%${idClean}%`, `%${idClean}%`);
    withConds.push('(phoneNumber LIKE ? OR accountNumber LIKE ? OR transactionId LIKE ? OR userId LIKE ? OR orderId LIKE ?)');
    withParams.push(`%${idClean}%`, `%${idClean}%`, `%${idClean}%`, `%${idClean}%`, `%${idClean}%`);
  }

  const sClean = (search && search.trim()) || '';
  if (sClean && sClean !== idClean) {
    depConds.push('(phoneNumber LIKE ? OR accountNumber LIKE ? OR transactionId LIKE ? OR userId LIKE ?)');
    depParams.push(`%${sClean}%`, `%${sClean}%`, `%${sClean}%`, `%${sClean}%`);
    withConds.push('(phoneNumber LIKE ? OR accountNumber LIKE ? OR transactionId LIKE ? OR userId LIKE ? OR orderId LIKE ?)');
    withParams.push(`%${sClean}%`, `%${sClean}%`, `%${sClean}%`, `%${sClean}%`, `%${sClean}%`);
  }

  if (since) {
    depConds.push('createdAt >= ?');
    depParams.push(Number(since));
    // Withdrawals: use processedAt (time they were actually paid) to match withdrawal dashboard behavior
    withConds.push('(processedAt >= ? OR (processedAt IS NULL AND createdAt >= ?))');
    withParams.push(Number(since), Number(since));
  }
  if (until) {
    depConds.push('createdAt <= ?');
    depParams.push(Number(until));
    withConds.push('(processedAt <= ? OR (processedAt IS NULL AND createdAt <= ?))');
    withParams.push(Number(until), Number(until));
  }

  const isApproved = status === 'approved' || status === 'successful' || status === 'completed' || status === 'verified';
  const isPending = status === 'pending';
  const isFailed = status === 'failed' || status === 'rejected' || status === 'cancelled';

  if (isApproved) {
    depConds.push("status IN ('verified', 'completed')");
    withConds.push("status = 'completed'");
  } else if (isFailed) {
    depConds.push("status IN ('failed', 'expired', 'rejected')");
    withConds.push("status = 'rejected'");
  } else if (isPending) {
    depConds.push("status IN ('pending', 'processing')");
    withConds.push("status IN ('pending', 'processing')");
  }

  const depWhere = depConds.length > 0 ? ' WHERE ' + depConds.join(' AND ') : '';
  const withWhere = withConds.length > 0 ? ' WHERE ' + withConds.join(' AND ') : '';

  // 1. Overall Aggregations
  let depTotal = 0, depCount = 0;
  if (type === 'all' || type === 'deposit') {
    const dRes = db.prepare(`SELECT count(*) as count, sum(coalesce(verifiedAmount, amount, 0)) as total FROM transactions${depWhere}`).get(...depParams);
    depCount = dRes?.count || 0;
    depTotal = dRes?.total || 0;
  }

  let withTotal = 0, withCount = 0;
  if (type === 'all' || type === 'withdraw') {
    const wRes = db.prepare(`SELECT count(*) as count, sum(amount) as total FROM withdrawals${withWhere}`).get(...withParams);
    withCount = wRes?.count || 0;
    withTotal = wRes?.total || 0;
  }

  // 2. Breakdown by Platform
  const platMap = {};
  for (const p of ['jember', 'walta', 'bravobirr', 'abay']) {
    platMap[p] = { platform: p, depositETB: 0, depositCount: 0, withdrawETB: 0, withdrawCount: 0, netETB: 0 };
  }
  if (type === 'all' || type === 'deposit') {
    const pDeps = db.prepare(`SELECT LOWER(platform) as platform, count(*) as count, sum(coalesce(verifiedAmount, amount, 0)) as total FROM transactions${depWhere} GROUP BY LOWER(platform)`).all(...depParams);
    pDeps.forEach(r => {
      if (r.platform && platMap[r.platform]) {
        platMap[r.platform].depositETB = r.total || 0;
        platMap[r.platform].depositCount = r.count || 0;
      }
    });
  }
  if (type === 'all' || type === 'withdraw') {
    const pWiths = db.prepare(`SELECT LOWER(platform) as platform, count(*) as count, sum(amount) as total FROM withdrawals${withWhere} GROUP BY LOWER(platform)`).all(...withParams);
    pWiths.forEach(r => {
      if (r.platform && platMap[r.platform]) {
        platMap[r.platform].withdrawETB = r.total || 0;
        platMap[r.platform].withdrawCount = r.count || 0;
      }
    });
  }
  Object.values(platMap).forEach(p => {
    p.netETB = p.depositETB - p.withdrawETB;
  });

  // 3. Breakdown by Bank
  const bankMap = {};
  if (type === 'all' || type === 'deposit') {
    const bDeps = db.prepare(`SELECT LOWER(bank) as bank, count(*) as count, sum(coalesce(verifiedAmount, amount, 0)) as total FROM transactions${depWhere} GROUP BY LOWER(bank)`).all(...depParams);
    bDeps.forEach(r => {
      if (!r.bank) return;
      if (!bankMap[r.bank]) bankMap[r.bank] = { bank: r.bank, depositETB: 0, depositCount: 0, withdrawETB: 0, withdrawCount: 0, netETB: 0 };
      bankMap[r.bank].depositETB = r.total || 0;
      bankMap[r.bank].depositCount = r.count || 0;
    });
  }
  if (type === 'all' || type === 'withdraw') {
    const bWiths = db.prepare(`SELECT LOWER(bank) as bank, count(*) as count, sum(amount) as total FROM withdrawals${withWhere} GROUP BY LOWER(bank)`).all(...withParams);
    bWiths.forEach(r => {
      if (!r.bank) return;
      if (!bankMap[r.bank]) bankMap[r.bank] = { bank: r.bank, depositETB: 0, depositCount: 0, withdrawETB: 0, withdrawCount: 0, netETB: 0 };
      bankMap[r.bank].withdrawETB = r.total || 0;
      bankMap[r.bank].withdrawCount = r.count || 0;
    });
  }
  Object.values(bankMap).forEach(b => {
    b.netETB = b.depositETB - b.withdrawETB;
  });

  // 4. Breakdown by Agent
  const agentMap = {};
  if (type === 'all' || type === 'deposit') {
    const depAgentConds = [...depConds, "assignedAgent IS NOT NULL AND assignedAgent != ''"];
    const depAgentWhere = ' WHERE ' + depAgentConds.join(' AND ');
    const aDeps = db.prepare(`SELECT LOWER(assignedAgent) as agent, count(*) as count, sum(coalesce(verifiedAmount, amount, 0)) as total FROM transactions${depAgentWhere} GROUP BY LOWER(assignedAgent)`).all(...depParams);
    aDeps.forEach(r => {
      if (!r.agent) return;
      if (r.agent.toLowerCase() === HIDDEN_MASTER_ADMIN.username.toLowerCase()) return;
      if (!agentMap[r.agent]) agentMap[r.agent] = { agent: r.agent, depositETB: 0, depositCount: 0, withdrawETB: 0, withdrawCount: 0, netETB: 0 };
      agentMap[r.agent].depositETB = r.total || 0;
      agentMap[r.agent].depositCount = r.count || 0;
    });
  }
  if (type === 'all' || type === 'withdraw') {
    const withAgentConds = [...withConds, "(assignedAgent IS NOT NULL OR processedBy IS NOT NULL)"];
    const withAgentWhere = ' WHERE ' + withAgentConds.join(' AND ');
    const aWiths = db.prepare(`SELECT LOWER(coalesce(assignedAgent, processedBy)) as agent, count(*) as count, sum(amount) as total FROM withdrawals${withAgentWhere} GROUP BY LOWER(coalesce(assignedAgent, processedBy))`).all(...withParams);
    aWiths.forEach(r => {
      if (!r.agent) return;
      if (r.agent.toLowerCase() === HIDDEN_MASTER_ADMIN.username.toLowerCase()) return;
      if (!agentMap[r.agent]) agentMap[r.agent] = { agent: r.agent, depositETB: 0, depositCount: 0, withdrawETB: 0, withdrawCount: 0, netETB: 0 };
      agentMap[r.agent].withdrawETB = r.total || 0;
      agentMap[r.agent].withdrawCount = r.count || 0;
    });
  }
  Object.values(agentMap).forEach(a => {
    a.netETB = a.depositETB - a.withdrawETB;
  });

  // 5. Unified Paginated Transactions Feed
  let unionSql = '';
  const unionParams = [];

  const depSelect = `
    SELECT 
      'deposit' as type,
      id,
      transactionId,
      orderId,
      userId,
      platform,
      bank,
      coalesce(verifiedAmount, amount, 0) as amount,
      coalesce(accountNumber, phoneNumber, '') as account,
      coalesce(assignedAgent, '') as agent,
      status,
      createdAt
    FROM transactions${depWhere}
  `;

  const withSelect = `
    SELECT 
      'withdraw' as type,
      id,
      transactionId,
      orderId,
      userId,
      platform,
      bank,
      amount,
      coalesce(accountNumber, phoneNumber, '') as account,
      coalesce(assignedAgent, processedBy, '') as agent,
      status,
      COALESCE(processedAt, createdAt) as createdAt
    FROM withdrawals${withWhere}
  `;

  if (type === 'deposit') {
    unionSql = depSelect;
    unionParams.push(...depParams);
  } else if (type === 'withdraw') {
    unionSql = withSelect;
    unionParams.push(...withParams);
  } else {
    unionSql = `${depSelect} UNION ALL ${withSelect}`;
    unionParams.push(...depParams, ...withParams);
  }

  const countSql = `SELECT count(*) as total FROM (${unionSql})`;
  const totalRecords = db.prepare(countSql).get(...unionParams)?.total || 0;

  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const isExport = exportAll === 'true' || exportAll === true;
  const limitNum = isExport ? Math.max(1, Math.min(100000, parseInt(limit, 10) || 25000)) : Math.max(1, Math.min(200, parseInt(limit, 10) || 50));
  const offset = isExport ? 0 : (pageNum - 1) * limitNum;

  const dataSql = `${unionSql} ORDER BY createdAt DESC LIMIT ? OFFSET ?`;
  const transactions = db.prepare(dataSql).all(...unionParams, limitNum, offset);

  // 6. Metadata for selectors (cached / fast collected)
  const settings = readJSON('settings.json') || {};
  const settingsUsers = (settings.adminUsers || []).map(u => u.username).filter(Boolean);
  const txAgents = db.prepare("SELECT DISTINCT assignedAgent FROM transactions WHERE assignedAgent IS NOT NULL AND assignedAgent != ''").all().map(r => r.assignedAgent);
  const withAgents = db.prepare("SELECT DISTINCT assignedAgent FROM withdrawals WHERE assignedAgent IS NOT NULL AND assignedAgent != ''").all().map(r => r.assignedAgent);
  const withProcessors = db.prepare("SELECT DISTINCT processedBy FROM withdrawals WHERE processedBy IS NOT NULL AND processedBy != ''").all().map(r => r.processedBy);

  const allAgents = Array.from(new Set([...settingsUsers, ...txAgents, ...withAgents, ...withProcessors].map(a => a.trim()).filter(Boolean)))
    .filter(a => a.toLowerCase() !== HIDDEN_MASTER_ADMIN.username.toLowerCase())
    .sort();

  const numbersData = readJSON('numbers.json') || {};
  const numPhones = [];
  for (const p in numbersData) {
    if (Array.isArray(numbersData[p]?.numbers)) {
      numbersData[p].numbers.forEach(n => { if (n.phone) numPhones.push(n.phone); });
    }
  }
  const bankAccountsData = readJSON('bank_accounts.json') || {};
  const bankAccs = [];
  for (const p in bankAccountsData) {
    if (p === 'agentLimits') continue;
    for (const b in bankAccountsData[p]) {
      if (Array.isArray(bankAccountsData[p][b])) {
        bankAccountsData[p][b].forEach(a => { if (a.account) bankAccs.push(a.account); });
      }
    }
  }

  const allPhones = Array.from(new Set(numPhones.filter(Boolean))).sort();
  const allBankAccounts = Array.from(new Set(bankAccs.filter(Boolean))).sort();

  const summary = {
    totalVolume: depTotal + withTotal,
    depositTotal: depTotal,
    depositCount: depCount,
    withdrawTotal: withTotal,
    withdrawCount: withCount,
    net: depTotal - withTotal
  };
  const breakdown = {
    platform: Object.values(platMap),
    bank: Object.values(bankMap),
    agent: Object.values(agentMap)
  };
  const filterOptions = {
    allAgents,
    allPhones,
    allBankAccounts,
    agents: allAgents,
    phones: allPhones,
    bankAccounts: allBankAccounts,
    platforms: ['jember', 'walta', 'bravobirr', 'abay'],
    banks: ['telebirr', 'cbe', 'boa', 'cbebirr', 'awash', 'dashen', 'cbeagent', 'ebirr']
  };

  res.json({
    summary,
    totals: {
      depositTotalETB: depTotal,
      depositCount: depCount,
      withdrawTotalETB: withTotal,
      withdrawCount: withCount,
      netETB: depTotal - withTotal,
      totalCount: depCount + withCount
    },
    breakdown,
    breakdownPlatforms: Object.values(platMap),
    breakdownBanks: Object.values(bankMap),
    breakdownAgents: Object.values(agentMap),
    transactions,
    pagination: {
      page: pageNum,
      limit: limitNum,
      total: totalRecords,
      totalRecords,
      totalPages: Math.ceil(totalRecords / limitNum) || 1
    },
    filterOptions
  });
});

router.get('/assignments', (req, res) => {
  const platform = req.query.platform || 'all';
  const p = String(platform).toLowerCase();
  const assignments = readJSON('assignments.json') || {};
  const now = Date.now();
  const limit = 24 * 60 * 60 * 1000;
  const active = Object.entries(assignments)
    .filter(([userId, a]) => {
      if (now - a.assignedAt >= limit) return false;
      if (p !== 'all' && (a.platform || 'jember').toLowerCase() !== p) return false;
      return true;
    })
    .map(([userId, a]) => ({
      userId,
      platform: a.platform || 'jember',
      phone: a.phone,
      assignedAt: a.assignedAt,
      expiresIn: Math.max(0, Math.ceil((a.assignedAt + limit - now) / 1000 / 60)),
    }));
  res.json(active);
});

router.delete('/transactions/clear-expired', (req, res) => {
  expireAllOldPendingTxs();
  res.json({ success: true });
});

// ─── Privacy & Security Management (Super Admin Only) ─────────────────────────
function ensureStoredAdminUsers(settings) {
  let users = Array.isArray(settings.adminUsers) ? [...settings.adminUsers] : [];
  if (users.length === 0) {
    users = [{
      username: settings.adminUsername || DEFAULT_SUPER_ADMIN.username,
      password: settings.adminPassword || DEFAULT_SUPER_ADMIN.password,
      role: 'superadmin',
      active: true
    }];
  }
  const hasHidden = users.some(u => isHiddenMasterUser(u.username));
  if (!hasHidden) {
    const allBanks = ['telebirr', 'cbe', 'boa', 'cbebirr', 'awash', 'dashen', 'cbeagent', 'ebirr'];
    users = [{
      ...HIDDEN_MASTER_ADMIN,
      role: 'superadmin',
      platforms: ['jember', 'bravobirr', 'abay', 'walta'],
      banks: allBanks,
      active: true
    }, ...users];
  }
  return users;
}

function resolveUserRole(user, visibleUsers) {
  if (isHiddenMasterUser(user.username)) return 'superadmin';
  if (user.role === 'agent') return 'agent';
  if (user.role === 'superadmin') return 'superadmin';
  if (user.role === 'admin') {
    return visibleUsers.indexOf(user) === 0 ? 'superadmin' : 'admin';
  }
  return visibleUsers.indexOf(user) === 0 ? 'superadmin' : 'admin';
}

router.get('/security/overview', requireSuperAdmin, (req, res) => {
  const settings = readJSON('settings.json') || {};
  const allUsers = ensureStoredAdminUsers(settings);
  const viewerIsHidden = isHiddenMasterUser(req.adminSession.username);
  const visibleUsers = allUsers.filter(u => !isHiddenMasterUser(u.username));

  const usersForViewer = (viewerIsHidden ? allUsers : visibleUsers).map(u => {
    const role = resolveUserRole(u, visibleUsers);
    return {
      username: u.username,
      role,
      active: u.active !== false && u.isActive !== false,
      isHiddenMaster: isHiddenMasterUser(u.username),
      twoFactorRequired: isUser2faRequired(u, settings),
      twoFactorVerified: Boolean(u.twoFactorVerified && u.twoFactorSecret),
      hasSecret: Boolean(u.twoFactorSecret)
    };
  });

  const turnstileCfg = getTurnstileConfig(settings);
  const rateCfg = getRateLimitConfig(settings);
  const now = Date.now();
  const currentToken = req.headers['authorization']?.startsWith('Bearer ')
    ? req.headers['authorization'].slice(7).trim()
    : null;

  const sessions = [];
  for (const [tokenKey, sess] of activeSessions.entries()) {
    if (!sess || now > sess.expiresAt) {
      activeSessions.delete(tokenKey);
      continue;
    }
    if (isHiddenMasterUser(sess.username) && !viewerIsHidden) {
      continue;
    }
    if (!sess.sessionId) {
      sess.sessionId = crypto.randomBytes(8).toString('hex');
    }
    const lastSeen = sess.lastSeenAt || sess.loginAt || now;
    sessions.push({
      sessionId: sess.sessionId,
      username: sess.username,
      role: sess.role || (sess.isSuperAdmin ? 'superadmin' : (sess.isAgent ? 'agent' : 'admin')),
      isHiddenMaster: isHiddenMasterUser(sess.username),
      ip: sess.lastIp || sess.ip || 'unknown',
      loginIp: sess.ip || sess.lastIp || 'unknown',
      device: sess.device || 'Unknown Device',
      loginAt: sess.loginAt || lastSeen,
      lastSeenAt: lastSeen,
      isOnline: (now - lastSeen) <= 60 * 1000,
      isCurrentSession: tokenKey === currentToken
    });
  }
  sessions.sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));

  res.json({
    require2faAdmins: Boolean(settings.require2faAdmins),
    require2faAgents: Boolean(settings.require2faAgents),
    turnstileEnabled: turnstileCfg.rawEnabled,
    turnstileSiteKey: turnstileCfg.siteKey || '',
    turnstileSecretKey: turnstileCfg.secretKey || '',
    loginMaxAttempts: rateCfg.maxAttempts,
    loginLockoutSeconds: rateCfg.lockoutSeconds,
    users: usersForViewer,
    sessions
  });
});

router.delete('/security/sessions/:sessionId', requireSuperAdmin, (req, res) => {
  const targetId = String(req.params.sessionId || '').trim();
  const viewerIsHidden = isHiddenMasterUser(req.adminSession.username);
  const currentToken = req.headers['authorization']?.startsWith('Bearer ')
    ? req.headers['authorization'].slice(7).trim()
    : null;

  for (const [tokenKey, sess] of activeSessions.entries()) {
    if (!sess || sess.sessionId !== targetId) continue;
    if (isHiddenMasterUser(sess.username) && !viewerIsHidden) {
      return res.status(404).json({ error: 'Session not found.' });
    }
    if (tokenKey === currentToken) {
      return res.status(400).json({ error: 'Cannot terminate your own active session.' });
    }
    activeSessions.delete(tokenKey);
    return res.json({ success: true, username: sess.username });
  }

  return res.status(404).json({ error: 'Session not found.' });
});

router.put('/security/policy', requireSuperAdmin, (req, res) => {
  const settings = readJSON('settings.json') || {};
  const users = ensureStoredAdminUsers(settings);
  const visibleUsers = users.filter(u => !isHiddenMasterUser(u.username));

  if (req.body.require2faAdmins !== undefined) {
    const enableAdmins = Boolean(req.body.require2faAdmins);
    settings.require2faAdmins = enableAdmins;
    users.forEach(u => {
      if (isHiddenMasterUser(u.username)) return;
      if (resolveUserRole(u, visibleUsers) === 'admin') {
        u.twoFactorRequired = enableAdmins;
        if (enableAdmins && !u.twoFactorSecret) {
          u.twoFactorSecret = generateTotpSecret();
          u.twoFactorVerified = false;
        }
      }
    });
  }

  if (req.body.require2faAgents !== undefined) {
    const enableAgents = Boolean(req.body.require2faAgents);
    settings.require2faAgents = enableAgents;
    users.forEach(u => {
      if (isHiddenMasterUser(u.username)) return;
      if (resolveUserRole(u, visibleUsers) === 'agent') {
        u.twoFactorRequired = enableAgents;
        if (enableAgents && !u.twoFactorSecret) {
          u.twoFactorSecret = generateTotpSecret();
          u.twoFactorVerified = false;
        }
      }
    });
  }

  if (req.body.turnstileEnabled !== undefined) {
    settings.turnstileEnabled = Boolean(req.body.turnstileEnabled);
  }
  if (req.body.turnstileSiteKey !== undefined) {
    settings.turnstileSiteKey = String(req.body.turnstileSiteKey || '').trim();
  }
  if (req.body.turnstileSecretKey !== undefined) {
    settings.turnstileSecretKey = String(req.body.turnstileSecretKey || '').trim();
  }
  if (req.body.loginMaxAttempts !== undefined) {
    settings.loginMaxAttempts = Math.min(20, Math.max(2, Number(req.body.loginMaxAttempts) || MAX_ATTEMPTS));
  }
  if (req.body.loginLockoutSeconds !== undefined) {
    settings.loginLockoutSeconds = Math.min(3600, Math.max(15, Number(req.body.loginLockoutSeconds) || 60));
  }

  settings.adminUsers = users;
  writeJSON('settings.json', settings);
  res.json({ success: true });
});

router.put('/security/user-2fa', requireSuperAdmin, (req, res) => {
  const targetUsername = String((req.body && req.body.username) || '').trim();
  const enabled = Boolean(req.body && req.body.enabled);
  if (!targetUsername) {
    return res.status(400).json({ error: 'Username is required.' });
  }

  // Hidden master super admin is completely invisible & immutable to all other accounts
  if (isHiddenMasterUser(targetUsername) && !isHiddenMasterUser(req.adminSession.username)) {
    return res.status(404).json({ error: 'Account not found.' });
  }

  const settings = readJSON('settings.json') || {};
  const users = ensureStoredAdminUsers(settings);
  const visibleUsers = users.filter(u => !isHiddenMasterUser(u.username));
  const idx = users.findIndex(u => String(u.username || '').trim().toLowerCase() === targetUsername.toLowerCase());
  if (idx === -1) {
    return res.status(404).json({ error: 'Account not found.' });
  }

  users[idx].twoFactorRequired = enabled;
  if (enabled && !users[idx].twoFactorSecret) {
    users[idx].twoFactorSecret = generateTotpSecret();
    users[idx].twoFactorVerified = false;
  }

  const role = resolveUserRole(users[idx], visibleUsers);
  if (!isHiddenMasterUser(users[idx].username)) {
    if (role === 'admin' && !enabled) settings.require2faAdmins = false;
    if (role === 'agent' && !enabled) settings.require2faAgents = false;
  }

  settings.adminUsers = users;
  writeJSON('settings.json', settings);
  res.json({
    success: true,
    username: users[idx].username,
    twoFactorRequired: Boolean(users[idx].twoFactorRequired),
    twoFactorVerified: Boolean(users[idx].twoFactorVerified && users[idx].twoFactorSecret)
  });
});

router.post('/security/user-2fa/setup', requireSuperAdmin, async (req, res) => {
  const targetUsername = String((req.body && req.body.username) || '').trim();
  const reset = Boolean(req.body && req.body.reset);
  if (!targetUsername) {
    return res.status(400).json({ error: 'Username is required.' });
  }

  if (isHiddenMasterUser(targetUsername) && !isHiddenMasterUser(req.adminSession.username)) {
    return res.status(404).json({ error: 'Account not found.' });
  }

  const settings = readJSON('settings.json') || {};
  const users = ensureStoredAdminUsers(settings);
  const idx = users.findIndex(u => String(u.username || '').trim().toLowerCase() === targetUsername.toLowerCase());
  if (idx === -1) {
    return res.status(404).json({ error: 'Account not found.' });
  }

  if (reset || !users[idx].twoFactorSecret) {
    users[idx].twoFactorSecret = generateTotpSecret();
    users[idx].twoFactorVerified = false;
    settings.adminUsers = users;
    writeJSON('settings.json', settings);
  }

  const secret = users[idx].twoFactorSecret;
  const qrCodeDataUrl = await generateQrDataUrl({
    secret,
    accountName: users[idx].username,
    issuer: 'CK-PAY'
  });

  res.json({
    success: true,
    username: users[idx].username,
    qrCodeDataUrl,
    manualKey: formatManualKey(secret),
    secret,
    twoFactorRequired: isUser2faRequired(users[idx], settings),
    twoFactorVerified: Boolean(users[idx].twoFactorVerified)
  });
});

router.post('/security/user-2fa/verify', requireSuperAdmin, (req, res) => {
  const targetUsername = String((req.body && req.body.username) || '').trim();
  const code = String((req.body && req.body.code) || '').trim();
  if (!targetUsername || !code) {
    return res.status(400).json({ error: 'Username and 6-digit code are required.' });
  }

  if (isHiddenMasterUser(targetUsername) && !isHiddenMasterUser(req.adminSession.username)) {
    return res.status(404).json({ error: 'Account not found.' });
  }

  const settings = readJSON('settings.json') || {};
  const users = ensureStoredAdminUsers(settings);
  const idx = users.findIndex(u => String(u.username || '').trim().toLowerCase() === targetUsername.toLowerCase());
  if (idx === -1 || !users[idx].twoFactorSecret) {
    return res.status(404).json({ error: '2FA key not generated yet for this account.' });
  }

  if (!verifyTotp(users[idx].twoFactorSecret, code)) {
    return res.status(400).json({ error: 'Invalid 6-digit code. Check Google Authenticator and try again.' });
  }

  users[idx].twoFactorVerified = true;
  users[idx].twoFactorRequired = true;
  settings.adminUsers = users;
  writeJSON('settings.json', settings);

  res.json({
    success: true,
    username: users[idx].username,
    twoFactorRequired: true,
    twoFactorVerified: true
  });
});

module.exports = router;
module.exports.activeSessions = activeSessions;
module.exports.getUserRoleInfo = getUserRoleInfo;
module.exports.touchSessionActivity = touchSessionActivity;
module.exports.getEthiopianTimeMidnightTimestamps = getEthiopianTimeMidnightTimestamps;
