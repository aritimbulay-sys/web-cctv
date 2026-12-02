'use strict';

const express = require('express');
const dns = require('dns').promises;
const fs = require('fs');
const os = require('os');
const path = require('path');
const Dahua = require('./lib/dahua');
const { StreamManager, ffmpegPath } = require('./lib/streamManager');
const db = require('./lib/database');
const auth = require('./lib/auth');
const devices = require('./lib/devices');

const PORT = Number(process.env.PORT || 3100);
const DATA_DIR = process.env.DATA_DIR || __dirname;
fs.mkdirSync(DATA_DIR, { recursive: true });
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const STREAM_DIR = process.env.STREAM_DIR || path.join(os.tmpdir(), 'web-cctv-hls');
const AUTH_COOKIE = 'visionwall_token';
fs.mkdirSync(STREAM_DIR, { recursive: true });

const DEFAULTS = {
  host: '192.168.110.5',
  httpPort: 80,
  rtspPort: 554,
  username: 'admin',
  password: '',
  channels: 16,
  subtype: 1,
  snapshotInterval: 2000,
};

let config = { ...DEFAULTS };
try {
  if (fs.existsSync(CONFIG_FILE)) {
    config = { ...config, ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) };
  }
} catch (error) {
  console.warn('[config] gagal membaca config.json:', error.message);
}

function publicConfig() {
  return { ...config, password: undefined, hasPassword: Boolean(config.password) };
}

function parseChannel(value) {
  const channel = Number(value);
  return Number.isInteger(channel) && channel >= 1 && channel <= 64 ? channel : null;
}

function parseChannelsKey(value) {
  if (typeof value !== 'string' || !/^\d+(-\d+)*$/.test(value)) return null;
  const parts = value.split('-').map(Number);
  if (parts.length < 2 || parts.length > 9) return null;
  const seen = new Set();
  for (const ch of parts) {
    if (!Number.isInteger(ch) || ch < 1 || ch > 64 || seen.has(ch)) return null;
    seen.add(ch);
  }
  return parts;
}

function parseId(value) {
  const id = Number(value);
  return Number.isInteger(id) && id >= 1 ? id : null;
}

function isValidHost(host) {
  if (typeof host !== 'string') return false;
  const trimmed = host.trim();
  return trimmed.length > 0 && trimmed.length <= 253 && /^[a-zA-Z0-9._:-]+$/.test(trimmed);
}

function deviceToDahuaConfig(device) {
  return {
    host: device.host,
    httpPort: device.http_port || 80,
    rtspPort: device.rtsp_port || 554,
    username: device.username,
    password: device.password,
    channels: device.channels || 16,
    subtype: device.subtype ?? 1,
  };
}

function normalizeConfig(input) {
  const next = { ...config };
  for (const key of ['host', 'username', 'password']) {
    if (typeof input[key] === 'string') next[key] = input[key].trim();
  }
  for (const key of ['httpPort', 'rtspPort', 'channels', 'subtype', 'snapshotInterval']) {
    if (input[key] !== undefined && input[key] !== '') {
      const value = Number(input[key]);
      if (Number.isFinite(value)) next[key] = value;
    }
  }
  next.httpPort = Math.min(65535, Math.max(1, Number(next.httpPort) || 80));
  next.rtspPort = Math.min(65535, Math.max(1, Number(next.rtspPort) || 554));
  next.channels = Math.min(64, Math.max(1, Number(next.channels) || 16));
  next.subtype = [0, 1, 2, 3].includes(Number(next.subtype)) ? Number(next.subtype) : 1;
  next.snapshotInterval = Math.min(10000, Math.max(500, Number(next.snapshotInterval) || 2000));
  return next;
}

function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try { cookies[key] = decodeURIComponent(val); } catch (_) { cookies[key] = val; }
  }
  return cookies;
}

function setAuthCookie(res, token, req) {
  const parts = [
    `${AUTH_COOKIE}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${7 * 86400}`,
  ];
  if (req && req.secure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearAuthCookie(res, req) {
  const parts = [
    `${AUTH_COOKIE}=`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    'Max-Age=0',
  ];
  if (req && req.secure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

// Simple in-memory rate limiter for login attempts per IP
const loginAttempts = new Map();
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 15;

function checkLoginRateLimit(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || now > entry.resetAt) {
    return { allowed: true };
  }
  if (entry.count >= LOGIN_MAX_ATTEMPTS) {
    return { allowed: false, retryAfterSec: Math.ceil((entry.resetAt - now) / 1000) };
  }
  return { allowed: true };
}

function recordFailedLogin(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || now > entry.resetAt) {
    loginAttempts.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

function clearFailedLogin(ip) {
  loginAttempts.delete(ip);
}

const app = express();
const streams = new StreamManager(STREAM_DIR);

app.use(express.json({ limit: '64kb' }));
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  next();
});
app.disable('x-powered-by');

// ===================== MIDDLEWARE AUTH =====================

// Extract & verify JWT from Authorization header or HttpOnly cookie,
// and confirm the user is still enabled and not expired in SQLite.
async function extractToken(req, res, next) {
  const authHeader = req.headers.authorization;
  let token = null;
  let fromHeader = false;

  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7).trim();
    fromHeader = true;
  } else {
    const cookies = parseCookies(req.headers.cookie);
    if (cookies[AUTH_COOKIE]) token = cookies[AUTH_COOKIE];
  }

  if (token) {
    const decoded = auth.verifyToken(token);
    if (decoded && decoded.id) {
      try {
        const user = await auth.getUser(decoded.id);
        const notExpired = !user?.expires_at || user.expires_at >= Date.now();
        if (user && user.enabled && notExpired) {
          req.user = {
            id: user.id,
            username: user.username,
            role: user.role,
            createdBy: user.created_by,
            expiresAt: user.expires_at,
          };
          req.authToken = token;
          req.authFromHeader = fromHeader;
        }
      } catch (err) {
        console.error('[auth] gagal memeriksa status user:', err.message);
      }
    }
  }
  next();
}

app.use(extractToken);

function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  next();
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    next();
  };
}

async function resolveAuthorizedDevice(req, res) {
  const deviceId = parseId(req.params.deviceId);
  if (!deviceId) {
    res.status(400).json({ error: 'deviceId tidak valid' });
    return null;
  }
  const device = await devices.getDevice(deviceId);
  if (!device) {
    res.status(404).json({ error: 'Device tidak ditemukan' });
    return null;
  }
  const allowed = await devices.canUserAccessDevice(req.user, device);
  if (!allowed) {
    res.status(403).json({ error: 'Anda tidak memiliki akses ke device ini' });
    return null;
  }
  return device;
}

// ===================== AUTH ENDPOINTS =====================

app.post('/api/auth/login', async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ error: 'Username dan password diperlukan' });
  }

  const rate = checkLoginRateLimit(req.ip);
  if (!rate.allowed) {
    res.set('Retry-After', String(rate.retryAfterSec));
    return res.status(429).json({ error: `Terlalu banyak percobaan login. Coba lagi dalam ${rate.retryAfterSec} detik.` });
  }

  try {
    const user = await auth.authenticateUser(username, password);
    if (!user) {
      recordFailedLogin(req.ip);
      await auth.logActivity(null, 'LOGIN_FAILED', 'auth', { username }, req.ip);
      return res.status(401).json({ error: 'Kredensial salah atau akun kadaluarsa' });
    }

    clearFailedLogin(req.ip);
    const token = auth.generateToken(user);
    setAuthCookie(res, token, req);
    await auth.logActivity(user.id, 'LOGIN', 'auth', null, req.ip);

    res.json({
      ok: true,
      token,
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
        expiresAt: user.expires_at,
      },
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/auth/logout', (req, res) => {
  clearAuthCookie(res, req);
  res.json({ ok: true });
});

// Get current user (tanpa password hash; juga menyinkronkan HttpOnly cookie untuk <img>/<video>)
app.get('/api/auth/me', requireAuth, async (req, res) => {
  try {
    const cookies = parseCookies(req.headers.cookie);
    if (req.authFromHeader && req.authToken && cookies[AUTH_COOKIE] !== req.authToken) {
      setAuthCookie(res, req.authToken, req);
    }
    const user = await auth.getUser(req.user.id);
    res.json({ user });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Change password
app.post('/api/auth/change-password', requireAuth, async (req, res) => {
  const { oldPassword, newPassword } = req.body || {};

  if (!oldPassword || !newPassword) {
    return res.status(400).json({ error: 'Password lama dan baru diperlukan' });
  }

  if (typeof newPassword !== 'string' || newPassword.length < 6) {
    return res.status(400).json({ error: 'Password minimal 6 karakter' });
  }

  try {
    const user = await auth.getUserWithPassword(req.user.id);
    if (!user) return res.status(404).json({ error: 'User tidak ditemukan' });

    const passwordMatch = await auth.verifyPassword(oldPassword, user.password || '');
    if (!passwordMatch) {
      await auth.logActivity(req.user.id, 'CHANGE_PASSWORD_FAILED', 'auth', null, req.ip);
      return res.status(401).json({ error: 'Password lama salah' });
    }

    const hashedPassword = await auth.hashPassword(newPassword);
    await db.runAsync('UPDATE users SET password = ? WHERE id = ?', [hashedPassword, req.user.id]);

    await auth.logActivity(req.user.id, 'CHANGE_PASSWORD', 'auth', null, req.ip);
    res.json({ ok: true, message: 'Password berhasil diganti' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Reset password by superadmin
app.post('/api/auth/users/:userId/reset-password', requireAuth, requireRole('superadmin'), async (req, res) => {
  const userId = parseId(req.params.userId);
  if (!userId) return res.status(400).json({ error: 'userId tidak valid' });
  const { newPassword } = req.body || {};

  if (typeof newPassword !== 'string' || newPassword.length < 6) {
    return res.status(400).json({ error: 'Password minimal 6 karakter' });
  }

  try {
    const hashedPassword = await auth.hashPassword(newPassword);
    const result = await db.runAsync('UPDATE users SET password = ? WHERE id = ?', [hashedPassword, userId]);
    if (result.changes === 0) return res.status(404).json({ error: 'User tidak ditemukan' });

    await auth.logActivity(req.user.id, 'RESET_PASSWORD', 'users', { userId }, req.ip);
    res.json({ ok: true, message: 'Password berhasil direset' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Create user (admin/superadmin only)
app.post('/api/auth/users', requireAuth, requireRole('admin', 'superadmin'), async (req, res) => {
  const { username, password, role, expiresAt: rawExpiresAt, expiresInDays } = req.body || {};

  if (!username || !password || !role) {
    return res.status(400).json({ error: 'Username, password, dan role diperlukan' });
  }

  if (typeof password !== 'string' || password.length < 6) {
    return res.status(400).json({ error: 'Password minimal 6 karakter' });
  }

  if (!['admin', 'user'].includes(role)) {
    return res.status(400).json({ error: 'Role harus admin atau user' });
  }

  if (req.user.role !== 'superadmin' && role !== 'user') {
    return res.status(403).json({ error: 'Admin hanya bisa membuat user, bukan admin lain' });
  }

  try {
    let expiresAt = null;
    if (req.user.role === 'superadmin') {
      if (rawExpiresAt !== undefined && rawExpiresAt !== null && rawExpiresAt !== '') {
        const parsed = typeof rawExpiresAt === 'number' ? rawExpiresAt : Number(rawExpiresAt) || Date.parse(rawExpiresAt);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          return res.status(400).json({ error: 'Tanggal masa berlaku tidak valid' });
        }
        expiresAt = parsed;
      } else if (expiresInDays && Number(expiresInDays) > 0) {
        expiresAt = Date.now() + Number(expiresInDays) * 86400000;
      }
    }
    const userId = await auth.createUser(username.trim(), password, role, req.user.id, expiresAt);
    await auth.logActivity(req.user.id, 'CREATE_USER', 'users', { userId, username: username.trim(), role }, req.ip);

    res.json({ ok: true, userId });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// Get users (superadmin: semua user; admin: hanya user yang dibuatnya)
app.get('/api/auth/users', requireAuth, requireRole('admin', 'superadmin'), async (req, res) => {
  try {
    const filters = req.user.role === 'superadmin' ? {} : { createdBy: req.user.id };
    const users = await auth.getAllUsers(filters);
    res.json({ users });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Update user (superadmin only)
app.patch('/api/auth/users/:userId', requireAuth, requireRole('superadmin'), async (req, res) => {
  const userId = parseId(req.params.userId);
  if (!userId) return res.status(400).json({ error: 'userId tidak valid' });
  const updates = req.body || {};

  try {
    const success = await auth.updateUser(userId, updates);
    if (!success) return res.status(404).json({ error: 'User tidak ditemukan' });

    await auth.logActivity(req.user.id, 'UPDATE_USER', 'users', { userId, updates }, req.ip);
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Delete user (superadmin; admin hanya bisa hapus user buatannya)
app.delete('/api/auth/users/:userId', requireAuth, requireRole('admin', 'superadmin'), async (req, res) => {
  const userId = parseId(req.params.userId);
  if (!userId) return res.status(400).json({ error: 'userId tidak valid' });
  if (userId === req.user.id) {
    return res.status(400).json({ error: 'Tidak bisa menghapus akun sendiri' });
  }

  try {
    const target = await auth.getUser(userId);
    if (!target) return res.status(404).json({ error: 'User tidak ditemukan' });
    if (target.role === 'superadmin') {
      return res.status(403).json({ error: 'Superadmin tidak dapat dihapus' });
    }
    if (req.user.role === 'admin' && (target.role !== 'user' || target.created_by !== req.user.id)) {
      return res.status(403).json({ error: 'Admin hanya bisa menghapus user buatannya sendiri' });
    }

    await db.runAsync('UPDATE activity_log SET user_id = NULL WHERE user_id = ?', [userId]);
    await db.runAsync('UPDATE users SET created_by = NULL WHERE created_by = ?', [userId]);
    await db.runAsync('UPDATE devices SET created_by = ? WHERE created_by = ?', [req.user.id, userId]);
    await db.runAsync('DELETE FROM users WHERE id = ?', [userId]);

    await auth.logActivity(req.user.id, 'DELETE_USER', 'users', { userId, username: target.username }, req.ip);
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ===================== DEVICE ENDPOINTS =====================

// Create device (admin/superadmin only)
app.post('/api/devices', requireAuth, requireRole('admin', 'superadmin'), async (req, res) => {
  const { name, host, httpPort, rtspPort, username, password, channels, subtype } = req.body || {};

  if (!name || !host || !username || !password) {
    return res.status(400).json({ error: 'Nama, host, username, password diperlukan' });
  }
  if (!isValidHost(host)) {
    return res.status(400).json({ error: 'Format host/IP tidak valid' });
  }

  try {
    const deviceId = await devices.createDevice(
      name.trim(),
      host.trim(),
      { httpPort, rtspPort, username: username.trim(), password, channels, subtype },
      req.user.id
    );

    await auth.logActivity(req.user.id, 'CREATE_DEVICE', 'devices', { deviceId, name: name.trim(), host: host.trim() }, req.ip);
    res.json({ ok: true, deviceId });
  } catch (error) {
    if (error.message && error.message.includes('UNIQUE constraint failed')) {
      return res.status(409).json({ error: `Device dengan host ${host.trim()} dan port tersebut sudah terdaftar` });
    }
    res.status(400).json({ error: error.message });
  }
});

// Get user's devices (password disembunyikan + daftar user tertaut)
app.get('/api/devices', requireAuth, async (req, res) => {
  try {
    let userDevices;
    if (req.user.role === 'superadmin') {
      userDevices = await devices.getAllDevices();
    } else if (req.user.role === 'admin') {
      userDevices = await devices.getAllDevices({ createdBy: req.user.id });
    } else {
      userDevices = await devices.getUserDevices(req.user.id);
    }

    const assignMap = (req.user.role === 'superadmin' || req.user.role === 'admin')
      ? await devices.getDeviceAssignmentsMap()
      : null;

    const list = userDevices.map((d) => {
      const safe = devices.sanitizeDevice(d);
      if (assignMap) safe.assignedUsers = assignMap.get(d.id) || [];
      return safe;
    });

    res.json({ devices: list });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Update device (admin/superadmin only)
app.put('/api/devices/:deviceId', requireAuth, requireRole('admin', 'superadmin'), async (req, res) => {
  const deviceId = parseId(req.params.deviceId);
  if (!deviceId) return res.status(400).json({ error: 'deviceId tidak valid' });

  try {
    const device = await devices.getDevice(deviceId);
    if (!device) return res.status(404).json({ error: 'Device tidak ditemukan' });
    if (req.user.role === 'admin' && device.created_by !== req.user.id) {
      return res.status(403).json({ error: 'Anda tidak memiliki akses ke device ini' });
    }

    const { name, host, httpPort, rtspPort, username, password, channels, subtype } = req.body || {};
    const updates = {};
    if (name) updates.name = name.trim();
    if (host) {
      if (!isValidHost(host)) return res.status(400).json({ error: 'Format host/IP tidak valid' });
      updates.host = host.trim();
    }
    if (httpPort !== undefined) updates.http_port = Math.min(65535, Math.max(1, Number(httpPort) || 80));
    if (rtspPort !== undefined) updates.rtsp_port = Math.min(65535, Math.max(1, Number(rtspPort) || 554));
    if (username) updates.username = username.trim();
    if (password) updates.password = password;
    if (channels !== undefined) updates.channels = Math.min(64, Math.max(1, Number(channels) || 16));
    if (subtype !== undefined) updates.subtype = [0, 1, 2, 3].includes(Number(subtype)) ? Number(subtype) : 1;

    const success = await devices.updateDevice(deviceId, updates);
    streams.stopDevice(deviceId);
    Dahua.clearEncodeCache();

    const safeLogUpdates = { ...updates };
    if (safeLogUpdates.password) safeLogUpdates.password = '[REDACTED]';
    await auth.logActivity(req.user.id, 'UPDATE_DEVICE', 'devices', { deviceId, ...safeLogUpdates }, req.ip);
    res.json({ ok: true, updated: success });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Delete device (admin/superadmin only)
app.delete('/api/devices/:deviceId', requireAuth, requireRole('admin', 'superadmin'), async (req, res) => {
  const deviceId = parseId(req.params.deviceId);
  if (!deviceId) return res.status(400).json({ error: 'deviceId tidak valid' });

  try {
    const device = await devices.getDevice(deviceId);
    if (!device) return res.status(404).json({ error: 'Device tidak ditemukan' });

    if (req.user.role === 'admin' && device.created_by !== req.user.id) {
      return res.status(403).json({ error: 'Anda tidak memiliki akses ke device ini' });
    }

    await devices.updateDevice(deviceId, { enabled: 0 });
    streams.stopDevice(deviceId);
    await auth.logActivity(req.user.id, 'DELETE_DEVICE', 'devices', { deviceId }, req.ip);
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get devices assigned to a user (superadmin: bebas; admin: hanya user buatannya & device miliknya)
app.get('/api/users/:userId/devices', requireAuth, requireRole('admin', 'superadmin'), async (req, res) => {
  const userId = parseId(req.params.userId);
  if (!userId) return res.status(400).json({ error: 'userId tidak valid' });

  try {
    if (req.user.role === 'admin') {
      const target = await auth.getUser(userId);
      if (!target || target.created_by !== req.user.id) {
        return res.status(403).json({ error: 'Anda tidak memiliki akses ke user ini' });
      }
    }
    let assigned = await devices.getUserDevices(userId);
    if (req.user.role === 'admin') {
      assigned = assigned.filter((d) => d.created_by === req.user.id);
    }
    res.json({ devices: assigned.map(devices.sanitizeDevice) });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Unassign device from user (admin/superadmin only)
app.delete('/api/devices/:deviceId/assign/:userId', requireAuth, requireRole('admin', 'superadmin'), async (req, res) => {
  const deviceId = parseId(req.params.deviceId);
  const userId = parseId(req.params.userId);
  if (!deviceId || !userId) return res.status(400).json({ error: 'Parameter tidak valid' });

  try {
    const device = await devices.getDevice(deviceId);
    if (!device) return res.status(404).json({ error: 'Device tidak ditemukan' });
    if (req.user.role === 'admin' && device.created_by !== req.user.id) {
      return res.status(403).json({ error: 'Anda tidak memiliki akses ke device ini' });
    }
    const success = await devices.removeDeviceFromUser(userId, deviceId);
    await auth.logActivity(req.user.id, 'UNASSIGN_DEVICE', 'devices', { userId, deviceId }, req.ip);
    res.json({ ok: true, removed: success });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Assign device to user (admin/superadmin only)
app.post('/api/devices/:deviceId/assign', requireAuth, requireRole('admin', 'superadmin'), async (req, res) => {
  const deviceId = parseId(req.params.deviceId);
  const userId = parseId(req.body?.userId);
  if (!deviceId || !userId) return res.status(400).json({ error: 'deviceId dan userId valid diperlukan' });

  try {
    const device = await devices.getDevice(deviceId);
    if (!device) return res.status(404).json({ error: 'Device tidak ditemukan' });

    if (req.user.role === 'admin') {
      if (device.created_by !== req.user.id) {
        return res.status(403).json({ error: 'Anda tidak memiliki akses ke device ini' });
      }
      const target = await auth.getUser(userId);
      if (!target || target.created_by !== req.user.id) {
        return res.status(403).json({ error: 'Anda tidak memiliki akses ke user ini' });
      }
    }

    const success = await devices.assignDeviceToUser(userId, deviceId);
    await auth.logActivity(req.user.id, 'ASSIGN_DEVICE', 'devices', { userId, deviceId }, req.ip);

    res.json({ ok: true, assigned: success });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ===================== ACTIVITY LOG =====================

app.get('/api/logs/activity', requireAuth, requireRole('superadmin'), async (req, res) => {
  try {
    const logs = await auth.getActivityLog({
      action: req.query.action,
      fromTime: req.query.fromTime ? Number(req.query.fromTime) : undefined,
      toTime: req.query.toTime ? Number(req.query.toTime) : undefined,
    });

    res.json({ logs });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ===================== PER-DEVICE STREAM & CAMERA ENDPOINTS =====================

// Validasi pemilihan device oleh client (tidak mengubah state global user lain)
app.post('/api/device/activate/:deviceId', requireAuth, async (req, res) => {
  try {
    const device = await resolveAuthorizedDevice(req, res);
    if (!device) return;
    await auth.logActivity(req.user.id, 'SELECT_DEVICE', 'devices', { deviceId: device.id, name: device.name }, req.ip);
    res.json({ ok: true, device: devices.sanitizeDevice(device) });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/devices/:deviceId/cameras', requireAuth, async (req, res) => {
  try {
    const device = await resolveAuthorizedDevice(req, res);
    if (!device) return;
    const cfg = deviceToDahuaConfig(device);
    const [info, channels] = await Promise.all([
      Dahua.deviceInfo(cfg),
      Dahua.channelTitles(cfg, cfg.channels),
    ]);
    res.json({
      device: info,
      deviceName: device.name || (info && info.name),
      deviceId: device.id,
      cameras: channels.cameras,
      count: channels.cameras.length,
      detectedCount: channels.detectedCount,
    });
  } catch (error) {
    res.status(502).json({ ok: false, error: error.message });
  }
});

app.get('/api/devices/:deviceId/snapshot/:channel', requireAuth, async (req, res) => {
  const channel = parseChannel(req.params.channel);
  if (!channel) return res.status(400).json({ error: 'Channel tidak valid' });
  try {
    const device = await resolveAuthorizedDevice(req, res);
    if (!device) return;
    const result = await Dahua.snapshot(deviceToDahuaConfig(device), channel);
    const isJpeg = result.status === 200 && result.body[0] === 0xff && result.body[1] === 0xd8;
    if (!isJpeg) {
      return res.status(result.status === 401 ? 401 : 502).json({
        error: result.status === 401 ? 'Kredensial XVR ditolak' : `Snapshot gagal (HTTP ${result.status})`,
      });
    }
    res.set('Content-Type', 'image/jpeg');
    res.set('Cache-Control', 'no-store');
    res.send(result.body);
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

app.post('/api/devices/:deviceId/streams/:channel/stop', requireAuth, async (req, res) => {
  const channel = parseChannel(req.params.channel);
  if (!channel) return res.status(400).json({ error: 'Channel tidak valid' });
  try {
    const device = await resolveAuthorizedDevice(req, res);
    if (!device) return;
    res.json({ ok: streams.stop(device.id, channel) });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/devices/:deviceId/mosaic/:channelsKey/stop', requireAuth, async (req, res) => {
  const channels = parseChannelsKey(req.params.channelsKey);
  if (!channels) return res.status(400).json({ error: 'Daftar channel mosaic tidak valid' });
  try {
    const device = await resolveAuthorizedDevice(req, res);
    if (!device) return;
    res.json({ ok: streams.stopMosaic(device.id, channels.join('-')) });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/streams/status', requireAuth, async (req, res) => {
  try {
    if (req.user.role === 'superadmin') {
      return res.json({ streams: streams.list() });
    }
    const allowedDevices = req.user.role === 'admin'
      ? await devices.getAllDevices({ createdBy: req.user.id })
      : await devices.getUserDevices(req.user.id);
    const allowedIds = new Set(allowedDevices.map((d) => d.id));
    res.json({ streams: streams.list().filter((s) => allowedIds.has(s.deviceId)) });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ===================== HEALTH, CONFIG & TEST =====================

app.get('/api/health', (req, res) => {
  if (req.user && (req.user.role === 'superadmin' || req.user.role === 'admin')) {
    return res.json({ ok: true, ffmpeg: ffmpegPath, streamDir: STREAM_DIR, activeStreams: streams.list() });
  }
  res.json({ ok: true });
});

app.get('/api/config', requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(publicConfig());
});

app.post('/api/config', requireAuth, requireRole('admin', 'superadmin'), (req, res) => {
  const body = req.body || {};
  if (body.host !== undefined && !isValidHost(body.host)) {
    return res.status(400).json({ ok: false, error: 'Format host/IP tidak valid' });
  }
  config = normalizeConfig(body);
  streams.clearOverrides();
  Dahua.clearEncodeCache();
  if (body.persist) {
    try {
      fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), { mode: 0o600 });
    } catch (error) {
      return res.status(500).json({ ok: false, error: `Gagal menyimpan config: ${error.message}` });
    }
  }
  res.json({ ok: true, config: publicConfig() });
});

app.post('/api/test', requireAuth, requireRole('admin', 'superadmin'), async (req, res) => {
  let testConfig = config;
  const body = req.body || {};

  if (body.deviceId) {
    const deviceId = parseId(body.deviceId);
    const device = deviceId ? await devices.getDevice(deviceId) : null;
    if (!device) return res.status(404).json({ ok: false, error: 'Device tidak ditemukan' });
    const allowed = await devices.canUserAccessDevice(req.user, device);
    if (!allowed) return res.status(403).json({ ok: false, error: 'Forbidden' });
    testConfig = deviceToDahuaConfig(device);
  } else if (body.host !== undefined || body.username !== undefined) {
    if (body.host && !isValidHost(body.host)) {
      return res.status(400).json({ ok: false, error: 'Format host/IP tidak valid' });
    }
    testConfig = normalizeConfig(body);
  }

  try {
    const info = await Dahua.deviceInfo({ ...testConfig, timeout: 6000 });
    res.json({
      ok: info.authenticated,
      ...info,
      message: info.authenticated
        ? 'Koneksi & kredensial berhasil'
        : info.reachable
          ? 'XVR merespons tetapi kredensial salah'
          : 'XVR tidak dapat dijangkau',
    });
  } catch (error) {
    res.status(502).json({ ok: false, error: error.message });
  }
});

// ===================== PROTECTED HLS STREAMING =====================

// Authorization + touch untuk semua file HLS mosaic di /streams/mosaic/:deviceId/:channelsKey/*
// (harus didefinisikan sebelum /streams/:deviceId/:channel)
app.use('/streams/mosaic/:deviceId/:channelsKey', requireAuth, async (req, res, next) => {
  const channels = parseChannelsKey(req.params.channelsKey);
  if (!channels) return res.status(400).json({ error: 'Daftar channel mosaic tidak valid' });
  try {
    const device = await resolveAuthorizedDevice(req, res);
    if (!device) return;
    req.targetDevice = device;
    req.targetChannels = channels;
    req.targetChannelsKey = channels.join('-');
    streams.touchMosaic(device.id, req.targetChannelsKey);
    next();
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/streams/mosaic/:deviceId/:channelsKey/index.m3u8', async (req, res, next) => {
  const device = req.targetDevice;
  const channels = req.targetChannels;
  const channelsKey = req.targetChannelsKey;
  const cfg = deviceToDahuaConfig(device);

  try {
    const resolved = await dns.lookup(cfg.host, { family: 4 });
    if (resolved && resolved.address) cfg.host = resolved.address;
  } catch (_) { /* fallback ke host asli */ }

  let fps = null;
  try {
    fps = await Dahua.fpsForChannel(cfg, channels[0], cfg.subtype);
  } catch (error) {
    console.warn(`[mosaic d${device.id} ${channelsKey}] gagal membaca FPS XVR: ${error.message}`);
  }

  const entry = streams.ensureMosaic(device.id, channels, cfg, fps);

  const playlist = path.join(streams.mosaicDir(device.id, channelsKey), 'index.m3u8');
  const deadline = Date.now() + 20000;
  while (!fs.existsSync(playlist) && Date.now() < deadline) {
    if (entry && entry.proc.exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  res.set('Cache-Control', 'no-store');
  next();
});

// Authorization + touch untuk semua file HLS di /streams/:deviceId/:channel/*
app.use('/streams/:deviceId/:channel', requireAuth, async (req, res, next) => {
  const channel = parseChannel(req.params.channel);
  if (!channel) return res.status(400).json({ error: 'Channel tidak valid' });
  try {
    const device = await resolveAuthorizedDevice(req, res);
    if (!device) return;
    req.targetDevice = device;
    req.targetChannel = channel;
    streams.touch(device.id, channel);
    next();
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/streams/:deviceId/:channel/index.m3u8', async (req, res, next) => {
  const device = req.targetDevice;
  const channel = req.targetChannel;
  const cfg = deviceToDahuaConfig(device);

  try {
    const resolved = await dns.lookup(cfg.host, { family: 4 });
    if (resolved && resolved.address) cfg.host = resolved.address;
  } catch (_) { /* fallback ke host asli */ }

  let fps = null;
  try {
    fps = await Dahua.fpsForChannel(cfg, channel, cfg.subtype);
  } catch (error) {
    console.warn(`[stream d${device.id} ch${channel}] gagal membaca FPS XVR: ${error.message}`);
  }

  const entry = streams.ensure(device.id, channel, cfg, fps);

  const playlist = path.join(streams.channelDir(device.id, channel), 'index.m3u8');
  const deadline = Date.now() + 15000;
  while (!fs.existsSync(playlist) && Date.now() < deadline) {
    if (entry && entry.proc.exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  res.set('Cache-Control', 'no-store');
  next();
});

app.use('/streams', requireAuth, (req, res, next) => {
  if (!req.targetDevice) return res.status(404).json({ error: 'Not found' });
  next();
}, express.static(STREAM_DIR, {
  fallthrough: true,
  setHeaders(res, filePath) {
    if (filePath.endsWith('.m3u8')) res.setHeader('Cache-Control', 'no-store');
  },
}));

app.use('/vendor/hls.js', express.static(path.join(__dirname, 'node_modules/hls.js/dist')));
app.use(express.static(path.join(__dirname, 'public'), {
  etag: false,
  lastModified: false,
  setHeaders: (res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  },
}));

app.use((req, res) => res.status(404).json({ error: 'Not found' }));

app.use((error, req, res, next) => {
  console.error(error);
  if (!res.headersSent) res.status(500).json({ error: error.message });
});

async function start() {
  try {
    await db.initDb();
    console.log('[server] Database initialized');

    // Create superadmin default jika belum ada
    const superadmins = await auth.getAllUsers({ role: 'superadmin' });
    if (superadmins.length === 0) {
      const defaultPwd = process.env.DEFAULT_SUPERADMIN_PASSWORD || 'changeme123';
      await auth.createUser('superadmin', defaultPwd, 'superadmin');
      console.log('[server] Default superadmin created: username=superadmin (segera ganti password setelah login)');
    }

    // Seed device dari config.json jika belum ada device
    const existingDevices = await devices.getAllDevices();
    if (existingDevices.length === 0 && config.host) {
      const deviceId = await devices.createDevice(
        'XVR Utama',
        config.host,
        {
          httpPort: config.httpPort || 80,
          rtspPort: config.rtspPort || 554,
          username: config.username,
          password: config.password,
          channels: config.channels || 16,
          subtype: config.subtype || 1,
        },
        superadmins.length > 0 ? superadmins[0].id : 1
      );
      console.log('[server] Seeded default device dari config.json (id=' + deviceId + ')');
    }
  } catch (error) {
    console.error('[server] Database init error:', error.message);
    process.exit(1);
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`\n  Web CCTV XVR siap: http://localhost:${PORT}`);
    console.log(`  FFmpeg           : ${ffmpegPath}\n`);
  });

  function shutdown() {
    streams.close();
    db.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

start();
