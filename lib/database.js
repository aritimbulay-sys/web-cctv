'use strict';

const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..');
const DB_PATH = path.join(DATA_DIR, 'users.db');

let db = null;

function getDb() {
  if (!db) {
    db = new sqlite3.Database(DB_PATH, (err) => {
      if (err) console.error('[db] Error opening database:', err.message);
      else console.log('[db] Connected to SQLite');
    });
    db.configure('busyTimeout', 5000);
    db.run('PRAGMA foreign_keys = ON');
  }
  return db;
}

function runAsync(sql, params = []) {
  return new Promise((resolve, reject) => {
    getDb().run(sql, params, function (err) {
      if (err) reject(err);
      else resolve({ lastID: this.lastID, changes: this.changes });
    });
  });
}

function getAsync(sql, params = []) {
  return new Promise((resolve, reject) => {
    getDb().get(sql, params, (err, row) => {
      if (err) reject(err);
      else resolve(row);
    });
  });
}

function allAsync(sql, params = []) {
  return new Promise((resolve, reject) => {
    getDb().all(sql, params, (err, rows) => {
      if (err) reject(err);
      else resolve(rows || []);
    });
  });
}

async function initDb() {
  const schema = `
    -- Users table
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('superadmin', 'admin', 'user')),
      created_by INTEGER,
      created_at INTEGER NOT NULL,
      expires_at INTEGER,
      enabled BOOLEAN DEFAULT 1,
      FOREIGN KEY (created_by) REFERENCES users(id)
    );

    -- XVR/NVR/DVR devices table
    CREATE TABLE IF NOT EXISTS devices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      host TEXT NOT NULL,
      http_port INTEGER DEFAULT 80,
      rtsp_port INTEGER DEFAULT 554,
      username TEXT NOT NULL,
      password TEXT NOT NULL,
      channels INTEGER DEFAULT 16,
      subtype INTEGER DEFAULT 1,
      created_by INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      enabled BOOLEAN DEFAULT 1,
      FOREIGN KEY (created_by) REFERENCES users(id)
    );

    -- User device mapping
    CREATE TABLE IF NOT EXISTS user_devices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      device_id INTEGER NOT NULL,
      assigned_at INTEGER NOT NULL,
      UNIQUE(user_id, device_id),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
    );

    -- Activity log
    CREATE TABLE IF NOT EXISTS activity_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      action TEXT NOT NULL,
      resource TEXT,
      details TEXT,
      ip_address TEXT,
      timestamp INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    -- Create indices
    CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);
    CREATE INDEX IF NOT EXISTS idx_users_role ON users(role);
    CREATE INDEX IF NOT EXISTS idx_devices_host ON devices(host);
    CREATE INDEX IF NOT EXISTS idx_activity_user ON activity_log(user_id);
    CREATE INDEX IF NOT EXISTS idx_activity_timestamp ON activity_log(timestamp);
  `;

  for (const stmt of schema.split(';')) {
    const trimmed = stmt.trim();
    if (trimmed) {
      await runAsync(trimmed);
    }
  }

  // Migration: make activity_log.user_id nullable (for failed-login logging)
  try {
    const info = await allAsync("PRAGMA table_info(activity_log)");
    const col = info.find(c => c.name === 'user_id');
    if (col && col.notnull === 1) {
      await runAsync('ALTER TABLE activity_log RENAME TO activity_log_old');
      await runAsync(`CREATE TABLE activity_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER,
        action TEXT NOT NULL,
        resource TEXT,
        details TEXT,
        ip_address TEXT,
        timestamp INTEGER NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id)
      )`);
      await runAsync('INSERT INTO activity_log (id, user_id, action, resource, details, ip_address, timestamp) SELECT id, user_id, action, resource, details, ip_address, timestamp FROM activity_log_old');
      await runAsync('DROP TABLE activity_log_old');
      await runAsync('CREATE INDEX IF NOT EXISTS idx_activity_user ON activity_log(user_id)');
      await runAsync('CREATE INDEX IF NOT EXISTS idx_activity_timestamp ON activity_log(timestamp)');
      console.log('[db] Migrated activity_log.user_id to nullable');
    }
  } catch (e) {
    console.error('[db] Migration error:', e.message);
  }

  // Migration: hapus UNIQUE constraint lama pada devices.host agar device terhapus (enabled=0)
  // atau host yang sama dengan port berbeda tetap bisa ditambahkan.
  try {
    const tbl = await getAsync("SELECT sql FROM sqlite_master WHERE type='table' AND name='devices'");
    if (tbl && /host\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i.test(tbl.sql)) {
      await runAsync('PRAGMA foreign_keys = OFF');
      await runAsync('ALTER TABLE devices RENAME TO devices_old');
      await runAsync(`CREATE TABLE devices (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        host TEXT NOT NULL,
        http_port INTEGER DEFAULT 80,
        rtsp_port INTEGER DEFAULT 554,
        username TEXT NOT NULL,
        password TEXT NOT NULL,
        channels INTEGER DEFAULT 16,
        subtype INTEGER DEFAULT 1,
        created_by INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        enabled BOOLEAN DEFAULT 1,
        FOREIGN KEY (created_by) REFERENCES users(id)
      )`);
      await runAsync(`INSERT INTO devices (id, name, host, http_port, rtsp_port, username, password, channels, subtype, created_by, created_at, enabled)
        SELECT id, name, host, http_port, rtsp_port, username, password, channels, subtype, created_by, created_at, enabled FROM devices_old`);
      await runAsync('DROP TABLE devices_old');
      await runAsync('CREATE INDEX IF NOT EXISTS idx_devices_host ON devices(host)');
      await runAsync('PRAGMA foreign_keys = ON');
      console.log('[db] Migrated devices table: removed global UNIQUE on host');
    }
    await runAsync('DROP INDEX IF EXISTS idx_devices_active_host_port');
  } catch (e) {
    await runAsync('PRAGMA foreign_keys = ON').catch(() => {});
    console.error('[db] Devices migration error:', e.message);
  }

  // Migration: perbaiki FK user_devices jika sempat menunjuk ke devices_old akibat ALTER TABLE RENAME
  try {
    const udTbl = await getAsync("SELECT sql FROM sqlite_master WHERE type='table' AND name='user_devices'");
    if (udTbl && /devices_old/i.test(udTbl.sql)) {
      await runAsync('PRAGMA foreign_keys = OFF');
      await runAsync('ALTER TABLE user_devices RENAME TO user_devices_old');
      await runAsync(`CREATE TABLE user_devices (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        device_id INTEGER NOT NULL,
        assigned_at INTEGER NOT NULL,
        UNIQUE(user_id, device_id),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
        FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
      )`);
      await runAsync(`INSERT INTO user_devices (id, user_id, device_id, assigned_at)
        SELECT id, user_id, device_id, assigned_at FROM user_devices_old
        WHERE device_id IN (SELECT id FROM devices) AND user_id IN (SELECT id FROM users)`);
      await runAsync('DROP TABLE user_devices_old');
      await runAsync('PRAGMA foreign_keys = ON');
      console.log('[db] Migrated user_devices FK back to devices(id)');
    }
  } catch (e) {
    await runAsync('PRAGMA foreign_keys = ON').catch(() => {});
    console.error('[db] user_devices migration error:', e.message);
  }

  console.log('[db] Schema initialized');
}

async function close() {
  if (db) {
    return new Promise((resolve, reject) => {
      db.close((err) => {
        if (err) reject(err);
        else {
          db = null;
          resolve();
        }
      });
    });
  }
}

module.exports = {
  initDb,
  runAsync,
  getAsync,
  allAsync,
  close,
};
