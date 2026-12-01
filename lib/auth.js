'use strict';

const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const db = require('./database');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..');
const SECRET_FILE = path.join(DATA_DIR, '.jwt_secret');

function loadOrCreateJwtSecret() {
  if (process.env.JWT_SECRET && process.env.JWT_SECRET.trim().length >= 16) {
    return process.env.JWT_SECRET.trim();
  }
  try {
    if (fs.existsSync(SECRET_FILE)) {
      const existing = fs.readFileSync(SECRET_FILE, 'utf8').trim();
      if (existing.length >= 32) return existing;
    }
  } catch (err) {
    console.warn('[auth] gagal membaca .jwt_secret:', err.message);
  }
  const generated = crypto.randomBytes(32).toString('hex');
  try {
    fs.writeFileSync(SECRET_FILE, generated, { mode: 0o600 });
    console.log('[auth] Generated persistent JWT secret di .jwt_secret');
  } catch (err) {
    console.warn('[auth] gagal menulis .jwt_secret, menggunakan secret sementara di memori:', err.message);
  }
  return generated;
}

const JWT_SECRET = loadOrCreateJwtSecret();

async function hashPassword(password) {
  return bcrypt.hash(password, 10);
}

async function verifyPassword(password, hash) {
  return bcrypt.compare(password, hash);
}

function generateToken(user, expiresIn = '7d') {
  return jwt.sign(
    {
      id: user.id,
      username: user.username,
      role: user.role,
      createdBy: user.created_by,
    },
    JWT_SECRET,
    { expiresIn }
  );
}

function verifyToken(token) {
  try {
    return jwt.verify(token, JWT_SECRET);
  } catch (error) {
    return null;
  }
}

async function createUser(username, password, role, createdBy = null, expiresAt = null) {
  if (!['superadmin', 'admin', 'user'].includes(role)) {
    throw new Error('Invalid role');
  }

  if (role === 'superadmin' && createdBy !== null) {
    // Hanya creator = null yang diizinkan (superadmin pertama/bootstrap)
    throw new Error('Superadmin hanya bisa dibuat tanpa creator');
  }

  const hashedPassword = await hashPassword(password);
  const now = Date.now();

  // Jika user dibuat oleh admin (bukan superadmin), masa berlaku user = masa berlaku admin pembuat
  if (createdBy && role === 'user' && expiresAt == null) {
    const creator = await db.getAsync('SELECT role, expires_at FROM users WHERE id = ?', [createdBy]);
    if (creator && creator.role === 'admin') {
      expiresAt = creator.expires_at;
    }
  }

  const result = await db.runAsync(
    `INSERT INTO users (username, password, role, created_by, created_at, expires_at, enabled)
     VALUES (?, ?, ?, ?, ?, ?, 1)`,
    [username, hashedPassword, role, createdBy || null, now, expiresAt]
  );

  return result.lastID;
}

async function authenticateUser(username, password) {
  const user = await db.getAsync('SELECT * FROM users WHERE username = ? AND enabled = 1', [username]);
  if (!user) return null;

  // Cek masa berlaku
  if (user.expires_at && user.expires_at < Date.now()) {
    return null;
  }

  const passwordMatch = await verifyPassword(password, user.password);
  if (!passwordMatch) return null;

  return user;
}

async function getUser(userId) {
  return db.getAsync(
    'SELECT id, username, role, created_by, created_at, expires_at, enabled FROM users WHERE id = ?',
    [userId]
  );
}

async function getUserWithPassword(userId) {
  return db.getAsync('SELECT * FROM users WHERE id = ?', [userId]);
}

async function getAllUsers(filters = {}) {
  let sql = 'SELECT id, username, role, created_by, created_at, expires_at, enabled FROM users WHERE 1=1';
  const params = [];

  if (filters.role) {
    sql += ' AND role = ?';
    params.push(filters.role);
  }

  if (filters.createdBy !== undefined) {
    sql += ' AND created_by = ?';
    params.push(filters.createdBy);
  }

  if (filters.enabled !== undefined) {
    sql += ' AND enabled = ?';
    params.push(filters.enabled ? 1 : 0);
  }

  sql += ' ORDER BY created_at DESC';
  return db.allAsync(sql, params);
}

async function updateUser(userId, updates) {
  const allowed = ['enabled', 'expires_at'];
  const fields = [];
  const values = [];

  for (const [key, value] of Object.entries(updates)) {
    if (!allowed.includes(key)) continue;
    fields.push(`${key} = ?`);
    values.push(value);
  }

  if (fields.length === 0) return false;

  values.push(userId);
  const sql = `UPDATE users SET ${fields.join(', ')} WHERE id = ?`;
  const result = await db.runAsync(sql, values);
  return result.changes > 0;
}

async function logActivity(userId, action, resource = null, details = null, ipAddress = null) {
  const timestamp = Date.now();
  await db.runAsync(
    `INSERT INTO activity_log (user_id, action, resource, details, ip_address, timestamp)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [userId, action, resource, details ? JSON.stringify(details) : null, ipAddress, timestamp]
  );
}

async function getActivityLog(filters = {}) {
  let sql = 'SELECT * FROM activity_log WHERE 1=1';
  const params = [];

  if (filters.userId) {
    sql += ' AND user_id = ?';
    params.push(filters.userId);
  }

  if (filters.action) {
    sql += ' AND action LIKE ?';
    params.push('%' + filters.action + '%');
  }

  if (filters.fromTime) {
    sql += ' AND timestamp >= ?';
    params.push(filters.fromTime);
  }

  if (filters.toTime) {
    sql += ' AND timestamp <= ?';
    params.push(filters.toTime);
  }

  sql += ' ORDER BY timestamp DESC LIMIT 500';
  return db.allAsync(sql, params);
}

module.exports = {
  hashPassword,
  verifyPassword,
  generateToken,
  verifyToken,
  createUser,
  authenticateUser,
  getUser,
  getUserWithPassword,
  getAllUsers,
  updateUser,
  logActivity,
  getActivityLog,
};
