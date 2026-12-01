'use strict';

const db = require('./database');

async function createDevice(name, host, config, createdBy) {
  const now = Date.now();
  const result = await db.runAsync(
    `INSERT INTO devices (name, host, http_port, rtsp_port, username, password, channels, subtype, created_by, created_at, enabled)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    [
      name,
      host,
      config.httpPort || 80,
      config.rtspPort || 554,
      config.username,
      config.password,
      config.channels || 16,
      config.subtype || 1,
      createdBy,
      now,
    ]
  );
  return result.lastID;
}

async function getDevice(deviceId) {
  return db.getAsync('SELECT * FROM devices WHERE id = ? AND enabled = 1', [deviceId]);
}

async function getDeviceByHost(host) {
  return db.getAsync('SELECT * FROM devices WHERE host = ? AND enabled = 1', [host]);
}

async function getAllDevices(filters = {}) {
  let sql = 'SELECT * FROM devices WHERE enabled = 1';
  const params = [];

  if (filters.createdBy) {
    sql += ' AND created_by = ?';
    params.push(filters.createdBy);
  }

  sql += ' ORDER BY created_at DESC';
  return db.allAsync(sql, params);
}

async function getUserDevices(userId) {
  return db.allAsync(
    `SELECT d.* FROM devices d
     JOIN user_devices ud ON d.id = ud.device_id
     WHERE ud.user_id = ? AND d.enabled = 1
     ORDER BY d.created_at DESC`,
    [userId]
  );
}

async function assignDeviceToUser(userId, deviceId) {
  const device = await getDevice(deviceId);
  if (!device) throw new Error('Device tidak ditemukan');

  const existing = await db.getAsync(
    'SELECT * FROM user_devices WHERE user_id = ? AND device_id = ?',
    [userId, deviceId]
  );

  if (existing) return false;

  await db.runAsync(
    'INSERT INTO user_devices (user_id, device_id, assigned_at) VALUES (?, ?, ?)',
    [userId, deviceId, Date.now()]
  );
  return true;
}

async function removeDeviceFromUser(userId, deviceId) {
  const result = await db.runAsync(
    'DELETE FROM user_devices WHERE user_id = ? AND device_id = ?',
    [userId, deviceId]
  );
  return result.changes > 0;
}

function sanitizeDevice(device) {
  if (!device) return null;
  const { password, ...rest } = device;
  return { ...rest, hasPassword: Boolean(password) };
}

async function canUserAccessDevice(user, device) {
  if (!user || !device) return false;
  if (user.role === 'superadmin') return true;
  if (user.role === 'admin') return device.created_by === user.id;
  const row = await db.getAsync(
    'SELECT 1 AS ok FROM user_devices WHERE user_id = ? AND device_id = ?',
    [user.id, device.id]
  );
  return Boolean(row);
}

async function updateDevice(deviceId, updates) {
  const allowed = ['name', 'host', 'http_port', 'rtsp_port', 'username', 'password', 'channels', 'subtype', 'enabled'];
  const fields = [];
  const values = [];

  for (const [key, value] of Object.entries(updates)) {
    if (!allowed.includes(key)) continue;
    fields.push(`${key} = ?`);
    values.push(value);
  }

  if (fields.length === 0) return false;

  values.push(deviceId);
  const sql = `UPDATE devices SET ${fields.join(', ')} WHERE id = ?`;
  const result = await db.runAsync(sql, values);
  return result.changes > 0;
}

async function getDeviceAssignmentsMap() {
  const rows = await db.allAsync(
    `SELECT ud.device_id, u.id AS user_id, u.username, u.role
     FROM user_devices ud
     JOIN users u ON u.id = ud.user_id
     ORDER BY u.username ASC`
  );
  const map = new Map();
  for (const row of rows) {
    if (!map.has(row.device_id)) map.set(row.device_id, []);
    map.get(row.device_id).push({
      id: row.user_id,
      username: row.username,
      role: row.role,
    });
  }
  return map;
}

module.exports = {
  createDevice,
  getDevice,
  getDeviceByHost,
  getAllDevices,
  getUserDevices,
  assignDeviceToUser,
  removeDeviceFromUser,
  updateDevice,
  sanitizeDevice,
  canUserAccessDevice,
  getDeviceAssignmentsMap,
};
