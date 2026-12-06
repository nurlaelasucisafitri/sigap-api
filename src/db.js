const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const file = process.env.DB_FILE || path.join(__dirname, '..', 'data', 'sigap.db');
fs.mkdirSync(path.dirname(file), { recursive: true });

const db = new Database(file);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  full_name TEXT NOT NULL,
  phone TEXT NOT NULL UNIQUE,
  email TEXT UNIQUE,
  password_hash TEXT NOT NULL,
  is_verified INTEGER NOT NULL DEFAULT 0,
  is_admin INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS emergency_contacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  phone TEXT NOT NULL,
  relation TEXT
);
CREATE TABLE IF NOT EXISTS otps (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  code TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS services (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ext_id TEXT,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '',
  phone_verified INTEGER NOT NULL DEFAULT 0,
  address TEXT,
  city TEXT,
  district TEXT,
  latitude REAL,
  longitude REAL,
  coord_quality TEXT,
  is_24h INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL,
  verified_at TEXT,
  status_verifikasi TEXT NOT NULL DEFAULT 'web_resmi',
  note TEXT,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  category TEXT NOT NULL,
  description TEXT NOT NULL,
  latitude REAL NOT NULL,
  longitude REAL NOT NULL,
  address TEXT,
  accuracy REAL,
  is_anonymous INTEGER NOT NULL DEFAULT 0,
  photo TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_verification',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS votes (
  report_id INTEGER NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  value TEXT NOT NULL CHECK (value IN ('up','down')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (report_id, user_id)
);
CREATE TABLE IF NOT EXISTS post_reports (
  report_id INTEGER NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (report_id, user_id)
);
CREATE TABLE IF NOT EXISTS comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  report_id INTEGER NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  text TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`);

// Migrasi tabel services dari skema lama (kategori dibatasi CHECK, tanpa kolom ext_id dll).
// Data lama disalin; nomor lama dianggap belum terverifikasi kecuali berstatus sudah_ditelepon.
const svcCols = db.prepare('PRAGMA table_info(services)').all().map((c) => c.name);
if (!svcCols.includes('ext_id')) {
  db.exec(`
    BEGIN;
    ALTER TABLE services RENAME TO services_lama;
    CREATE TABLE services (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ext_id TEXT,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      phone TEXT NOT NULL DEFAULT '',
      phone_verified INTEGER NOT NULL DEFAULT 0,
      address TEXT,
      city TEXT,
      district TEXT,
      latitude REAL,
      longitude REAL,
      coord_quality TEXT,
      is_24h INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL,
      verified_at TEXT,
      status_verifikasi TEXT NOT NULL DEFAULT 'web_resmi',
      note TEXT,
      active INTEGER NOT NULL DEFAULT 1
    );
    INSERT INTO services (id, name, category, phone, phone_verified, address, city, latitude, longitude, source, verified_at, status_verifikasi, note, active)
      SELECT id, name, category, phone, CASE WHEN status_verifikasi = 'sudah_ditelepon' THEN 1 ELSE 0 END,
             address, city, latitude, longitude, source, verified_at, status_verifikasi, note, active
      FROM services_lama;
    DROP TABLE services_lama;
    COMMIT;`);
}
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_services_ext_id ON services(ext_id)');

// Migrasi: kolom untuk akun Google (aman dijalankan berulang kali).
const userCols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
if (!userCols.includes('google_sub')) db.exec('ALTER TABLE users ADD COLUMN google_sub TEXT');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub ON users(google_sub)');

module.exports = db;