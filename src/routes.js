const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const db = require('./db');
const { auth, requireAdmin } = require('./auth');
const { ok, fail, normalizePhone, haversine, fmtId, parseId, timeAgo, fmtKm } = require('./helpers');
// pcd
const anonymize = require('./anonymize.cjs');

const router = express.Router();
const UPLOAD_DIR = path.resolve(process.env.UPLOAD_DIR || path.join(__dirname, '..', 'uploads'));
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// ASUMSI (belum diputuskan tim): aturan "Diduga hoax" mengikuti kode Flutter, yaitu
// downvote >= 10 ATAU ada laporan >= 1. Untuk demo, turunkan lewat .env (mis. HOAX_THRESHOLD=2).
const HOAX_THRESHOLD = parseInt(process.env.HOAX_THRESHOLD || '10', 10);
const REPORT_THRESHOLD = parseInt(process.env.REPORT_THRESHOLD || '1', 10);
const CATEGORIES = ['Kecelakaan', 'Kebakaran', 'Bencana Alam', 'Medis Darurat', 'Kriminalitas', 'Lainnya'];
const SVC_CATS = ['police', 'fire', 'hospital', 'ambulance', 'disaster', 'sar']; // PMI = 'ambulance', BPBD = 'disaster'

// Nomor darurat nasional diambil dari file seed (national_hotlines).
const SEED = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'emergency_services.seed.json'), 'utf8'));
const NATIONAL = (SEED.national_hotlines || []).map((h) => ({
  name: h.name, phone_number: h.number, category: h.category, description: h.description,
}));
// Aturan dari data seed: nomor yang belum terverifikasi TIDAK ditampilkan ke pengguna.
// Untuk uji coba saja, tampilkan semua nomor dengan SHOW_UNVERIFIED_PHONES=true di .env.
const SHOW_UNVERIFIED = process.env.SHOW_UNVERIFIED_PHONES === 'true';

const baseUrl = (req) => process.env.BASE_URL || `${req.protocol}://${req.get('host')}`;
const photoUrl = (req, f) => `${baseUrl(req)}/uploads/${f}`;

const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) =>
      cb(null, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${file.mimetype === 'image/png' ? '.png' : '.jpg'}`),
  }),
  limits: { fileSize: 5 * 1024 * 1024 },
  // Aplikasi Flutter mengirim foto sebagai application/octet-stream, jadi tipe file
  // juga dicek dari ekstensi dan (di handler) dari isi file (magic bytes).
  fileFilter: (req, file, cb) => {
    const okMime = ['image/jpeg', 'image/png'].includes(file.mimetype);
    const okExt = file.mimetype === 'application/octet-stream' && /\.(jpe?g|png)$/i.test(file.originalname);
    cb(okMime || okExt ? null : new Error('FORMAT_FOTO'), okMime || okExt);
  },
});

function sniffImage(file) {
  const fd = fs.openSync(file, 'r');
  const b = Buffer.alloc(4);
  fs.readSync(fd, b, 0, 4, 0);
  fs.closeSync(fd);
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return '.jpg';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return '.png';
  return null;
}

// ---------- Layanan terdekat ----------
// Nomor nasional dipakai jika layanan terdekat belum punya nomor sendiri.
const FALLBACK = { police: '110', fire: '113', hospital: '118', ambulance: '119', disaster: '112', sar: '115' };

const svcOut = (r, extra = {}) => ({
  id: fmtId('svc', r.id), name: r.name, category: r.category,
  phone_number: r.phone && (r.phone_verified || SHOW_UNVERIFIED) ? r.phone : '',
  phone_verified: !!r.phone_verified, fallback_number: FALLBACK[r.category] || '112',
  address: r.address, city: r.city, district: r.district, is_24h: !!r.is_24h,
  latitude: r.latitude, longitude: r.longitude, coord_quality: r.coord_quality,
  status_verifikasi: r.status_verifikasi, ...extra,
});

const withCoords = () =>
  db.prepare('SELECT * FROM services WHERE active = 1 AND latitude IS NOT NULL AND longitude IS NOT NULL').all();

router.get('/emergency-services/nearby', auth, (req, res) => {
  const lat = parseFloat(req.query.lat);
  const lng = parseFloat(req.query.lng);
  const radius = req.query.radius_km ? parseFloat(req.query.radius_km) : 5;
  if (!Number.isFinite(lat) || !Number.isFinite(lng))
    return ok(res, { data: [], message: 'GPS tidak aktif. Menampilkan nomor darurat nasional.', national_numbers: NATIONAL });

  let rows = withCoords();
  if (SVC_CATS.includes(req.query.category)) rows = rows.filter((r) => r.category === req.query.category);
  const data = rows
    .map((r) => ({ r, km: haversine(lat, lng, r.latitude, r.longitude) }))
    .filter((x) => x.km <= radius)
    .sort((a, b) => a.km - b.km)
    .slice(0, 50)
    .map((x) => svcOut(x.r, { distance_km: Math.round(x.km * 10) / 10 }));
  if (!data.length)
    return ok(res, { data: [], message: 'Data layanan terdekat belum tersedia di wilayah ini.', national_numbers: NATIONAL });
  ok(res, { data });
});

// Satu layanan terdekat untuk tiap kategori (dipakai tombol telepon cepat di beranda).
router.get('/emergency-services/nearest', auth, (req, res) => {
  const lat = parseFloat(req.query.lat);
  const lng = parseFloat(req.query.lng);
  const radius = req.query.radius_km ? parseFloat(req.query.radius_km) : 50;
  const data = Object.fromEntries(SVC_CATS.map((c) => [c, null]));
  if (!Number.isFinite(lat) || !Number.isFinite(lng))
    return ok(res, { data, message: 'GPS tidak aktif. Menampilkan nomor darurat nasional.', national_numbers: NATIONAL });
  for (const r of withCoords()) {
    const km = haversine(lat, lng, r.latitude, r.longitude);
    if (km > radius) continue;
    if (!data[r.category] || km < data[r.category].distance_km)
      data[r.category] = svcOut(r, { distance_km: Math.round(km * 10) / 10 });
  }
  ok(res, { data, national_numbers: NATIONAL });
});

// ---------- Laporan ----------
router.post('/reports', auth, upload.single('photo'), anonymize, (req, res) => {
  const b = req.body || {};
  const drop = () => req.file && fs.unlink(req.file.path, () => {});
  const lat = parseFloat(b.latitude);
  const lng = parseFloat(b.longitude);
  const desc = String(b.description || '').trim();
  if (!CATEGORIES.includes(b.category) || !desc || desc.length > 300 ||
      !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    drop();
    return fail(res, 400, 'Data laporan tidak valid (kategori, deskripsi maks. 300 karakter, latitude, longitude).');
  }
  if (!req.file) return fail(res, 400, 'Foto wajib dikirim (JPEG/PNG, maks. 5 MB).');
  const ext = sniffImage(req.file.path);
  if (!ext) {
    drop();
    return fail(res, 400, 'File bukan foto JPEG/PNG yang valid.');
  }
  let fname = req.file.filename;
  if (!fname.endsWith(ext)) {
    const renamed = fname.replace(/\.[^.]+$/, ext);
    fs.renameSync(req.file.path, path.join(UPLOAD_DIR, renamed));
    fname = renamed;
  }
  const createdAt = new Date().toISOString();
  const anon = ['true', '1'].includes(String(b.is_anonymous).toLowerCase()) ? 1 : 0;
  const acc = parseFloat(b.accuracy);
  const r = db
    .prepare('INSERT INTO reports (user_id, category, description, latitude, longitude, address, accuracy, is_anonymous, photo, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(req.user.id, b.category, desc, lat, lng, b.address ? String(b.address).trim() : null,
         Number.isFinite(acc) ? acc : null, anon, fname, createdAt);
  ok(res, {
    message: 'Laporan berhasil dikirim dan menunggu verifikasi.',
    data: { report_id: fmtId('rep', r.lastInsertRowid), status: 'pending_verification', created_at: createdAt },
  }, 201);
});

const REPORT_SQL = `
  SELECT r.*, u.full_name,
    (SELECT COUNT(*) FROM votes v WHERE v.report_id = r.id AND v.value = 'up')   AS upvotes,
    (SELECT COUNT(*) FROM votes v WHERE v.report_id = r.id AND v.value = 'down') AS downvotes,
    (SELECT COUNT(*) FROM post_reports f WHERE f.report_id = r.id) AS flags,
    (SELECT COUNT(*) FROM comments c WHERE c.report_id = r.id) AS comments_count,
    (SELECT value FROM votes v WHERE v.report_id = r.id AND v.user_id = ?) AS my_vote,
    (SELECT COUNT(*) FROM post_reports f WHERE f.report_id = r.id AND f.user_id = ?) AS my_flag
  FROM reports r JOIN users u ON u.id = r.user_id`;

const votesOut = (r) => ({
  upvotes: r.upvotes, downvotes: r.downvotes, reports: r.flags, comments_count: r.comments_count,
  my_vote: r.my_vote || null, is_reported: r.my_flag > 0,
  is_suspected_hoax: r.downvotes >= HOAX_THRESHOLD || r.flags >= REPORT_THRESHOLD,
});
const authorName = (r) => (r.is_anonymous ? 'Anonim' : r.full_name);

router.get('/community/feed', auth, (req, res) => {
  const lat = parseFloat(req.query.lat);
  const lng = parseFloat(req.query.lng);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);
  const rows = db.prepare(`${REPORT_SQL} WHERE r.status != 'rejected' ORDER BY r.created_at DESC LIMIT 200`).all(req.user.id, req.user.id);
  const items = rows.map((r) => {
    const km = Number.isFinite(lat) && Number.isFinite(lng) ? haversine(lat, lng, r.latitude, r.longitude) : null;
    return {
      id: fmtId('post', r.id),
      author_name: authorName(r),
      time_ago: timeAgo(r.created_at),
      distance: fmtKm(km),
      category: r.category,
      title: r.address ? `${r.category} di ${r.address}` : r.category,
      description: r.description,
      image_url: photoUrl(req, r.photo),
      latitude: r.latitude,
      longitude: r.longitude,
      status: r.status,
      created_at: r.created_at,
      ...votesOut(r),
    };
  });
  // Berita "Diduga hoax" turun di feed, tidak dihapus.
  items.sort((a, b) => Number(a.is_suspected_hoax) - Number(b.is_suspected_hoax));
  ok(res, { data: items.slice(0, limit) });
});

const livePost = (req, res) => {
  const id = parseId(req.params.id, 'post');
  if (!id || !db.prepare("SELECT 1 FROM reports WHERE id = ? AND status != 'rejected'").get(id)) {
    fail(res, 404, 'Berita tidak ditemukan.');
    return null;
  }
  return id;
};
const postCounts = (uid, id) => votesOut(db.prepare(`${REPORT_SQL} WHERE r.id = ?`).get(uid, uid, id));

// value: 'up' | 'down' | 'none' (batal). Satu pengguna satu suara per berita.
router.post('/community/posts/:id/vote', auth, (req, res) => {
  const value = req.body?.value;
  if (!['up', 'down', 'none'].includes(value)) return fail(res, 400, "Nilai suara harus 'up', 'down', atau 'none'.");
  const id = livePost(req, res);
  if (!id) return;
  if (value === 'none') db.prepare('DELETE FROM votes WHERE report_id = ? AND user_id = ?').run(id, req.user.id);
  else
    db.prepare(
      `INSERT INTO votes (report_id, user_id, value, created_at) VALUES (?,?,?,?)
       ON CONFLICT(report_id, user_id) DO UPDATE SET value = excluded.value, created_at = excluded.created_at`
    ).run(id, req.user.id, value, new Date().toISOString());
  ok(res, { message: 'Suara tercatat.', data: postCounts(req.user.id, id) });
});

// Laporkan postingan (alasan wajib). Satu pengguna satu laporan per berita.
router.post('/community/posts/:id/report', auth, (req, res) => {
  const reason = String(req.body?.reason || '').trim();
  if (!reason || reason.length > 100) return fail(res, 400, 'Alasan laporan wajib diisi (maks. 100 karakter).');
  const id = livePost(req, res);
  if (!id) return;
  db.prepare('INSERT OR IGNORE INTO post_reports (report_id, user_id, reason, created_at) VALUES (?,?,?,?)')
    .run(id, req.user.id, reason, new Date().toISOString());
  ok(res, { message: 'Laporan terkirim. Postingan ditandai untuk verifikasi.', data: postCounts(req.user.id, id) });
});

const commentOut = (c) => ({ id: fmtId('cmt', c.id), author_name: c.full_name, time_ago: timeAgo(c.created_at), text: c.text });

router.get('/community/posts/:id/comments', auth, (req, res) => {
  const id = livePost(req, res);
  if (!id) return;
  const rows = db.prepare('SELECT c.*, u.full_name FROM comments c JOIN users u ON u.id = c.user_id WHERE c.report_id = ? ORDER BY c.id').all(id);
  ok(res, { data: rows.map(commentOut) });
});

router.post('/community/posts/:id/comments', auth, (req, res) => {
  const text = String(req.body?.text || '').trim();
  if (!text || text.length > 300) return fail(res, 400, 'Komentar wajib diisi (maks. 300 karakter).');
  const id = livePost(req, res);
  if (!id) return;
  const r = db.prepare('INSERT INTO comments (report_id, user_id, text, created_at) VALUES (?,?,?,?)')
    .run(id, req.user.id, text, new Date().toISOString());
  const c = db.prepare('SELECT c.*, u.full_name FROM comments c JOIN users u ON u.id = c.user_id WHERE c.id = ?').get(r.lastInsertRowid);
  ok(res, { data: commentOut(c) }, 201);
});

// ---------- Profil dan kontak darurat ----------
const contactOut = (c) => ({ id: fmtId('ec', c.id), name: c.name, phone_number: c.phone, relation: c.relation });
const profileOut = (uid) => {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(uid);
  const cs = db.prepare('SELECT * FROM emergency_contacts WHERE user_id = ? ORDER BY id').all(uid);
  return { id: fmtId('usr', u.id), full_name: u.full_name, phone_number: String(u.phone).startsWith('google:') ? null : u.phone, email: u.email, emergency_contacts: cs.map(contactOut) };
};

router.get('/me', auth, (req, res) => ok(res, { data: profileOut(req.user.id) }));

router.patch('/me', auth, (req, res) => {
  const name = req.body?.full_name !== undefined ? String(req.body.full_name).trim() : undefined;
  const mail = req.body?.email !== undefined ? String(req.body.email || '').trim().toLowerCase() || null : undefined;
  if (name === '') return fail(res, 400, 'Nama tidak boleh kosong.');
  if (mail && db.prepare('SELECT 1 FROM users WHERE email = ? AND id != ?').get(mail, req.user.id)) return fail(res, 409, 'Email sudah dipakai.');
  if (name !== undefined) db.prepare('UPDATE users SET full_name = ? WHERE id = ?').run(name, req.user.id);
  if (mail !== undefined) db.prepare('UPDATE users SET email = ? WHERE id = ?').run(mail, req.user.id);
  ok(res, { data: profileOut(req.user.id) });
});

router.get('/me/emergency-contacts', auth, (req, res) =>
  ok(res, { data: db.prepare('SELECT * FROM emergency_contacts WHERE user_id = ? ORDER BY id').all(req.user.id).map(contactOut) }));

function readContact(b) {
  const name = String(b?.name || '').trim();
  const phone = normalizePhone(b?.phone_number);
  if (!name || !phone) return null;
  return { name, phone, relation: b.relation ? String(b.relation).trim() : null };
}

router.post('/me/emergency-contacts', auth, (req, res) => {
  const c = readContact(req.body);
  if (!c) return fail(res, 400, 'Nama dan nomor HP (+62) kontak darurat wajib diisi.');
  const r = db.prepare('INSERT INTO emergency_contacts (user_id, name, phone, relation) VALUES (?,?,?,?)').run(req.user.id, c.name, c.phone, c.relation);
  ok(res, { data: contactOut(db.prepare('SELECT * FROM emergency_contacts WHERE id = ?').get(r.lastInsertRowid)) }, 201);
});

router.put('/me/emergency-contacts/:id', auth, (req, res) => {
  const id = parseId(req.params.id, 'ec');
  const c = readContact(req.body);
  if (!id || !c) return fail(res, 400, 'Data kontak darurat tidak valid.');
  const r = db.prepare('UPDATE emergency_contacts SET name = ?, phone = ?, relation = ? WHERE id = ? AND user_id = ?').run(c.name, c.phone, c.relation, id, req.user.id);
  if (!r.changes) return fail(res, 404, 'Kontak darurat tidak ditemukan.');
  ok(res, { data: contactOut(db.prepare('SELECT * FROM emergency_contacts WHERE id = ?').get(id)) });
});

router.delete('/me/emergency-contacts/:id', auth, (req, res) => {
  const id = parseId(req.params.id, 'ec');
  const r = id && db.prepare('DELETE FROM emergency_contacts WHERE id = ? AND user_id = ?').run(id, req.user.id);
  if (!r || !r.changes) return fail(res, 404, 'Kontak darurat tidak ditemukan.');
  ok(res, { message: 'Kontak darurat dihapus.' });
});

// ---------- Riwayat dan statistik ----------
router.get('/me/reports', auth, (req, res) => {
  const rows = db.prepare(`${REPORT_SQL} WHERE r.user_id = ? ORDER BY r.created_at DESC`).all(req.user.id, req.user.id, req.user.id);
  ok(res, {
    data: rows.map((r) => ({
      id: fmtId('rep', r.id), category: r.category, description: r.description, address: r.address,
      image_url: photoUrl(req, r.photo), status: r.status, created_at: r.created_at, ...votesOut(r),
    })),
  });
});

router.get('/stats/monthly', auth, (req, res) => {
  const year = parseInt(req.query.year, 10) || new Date().getUTCFullYear();
  const all = req.query.scope === 'all';
  const params = [String(year)];
  if (!all) params.push(req.user.id);
  const rows = db
    .prepare(
      `SELECT CAST(strftime('%m', created_at) AS INTEGER) AS m, category, COUNT(*) AS n
       FROM reports WHERE strftime('%Y', created_at) = ? AND status != 'rejected' ${all ? '' : 'AND user_id = ?'}
       GROUP BY m, category`
    )
    .all(...params);
  const months = Array.from({ length: 12 }, (_, i) => ({ month: i + 1, total: 0, by_category: {} }));
  rows.forEach((x) => { months[x.m - 1].total += x.n; months[x.m - 1].by_category[x.category] = x.n; });
  ok(res, { year, scope: all ? 'all' : 'me', data: months });
});

// ---------- P3K (aturan kata kunci, BUKAN AI) ----------
// Isi panduan ada di data/first_aid.seed.json, bisa diedit tanpa mengubah kode.
const FIRST_AID = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'first_aid.seed.json'), 'utf8'));

router.post('/first-aid/chat', auth, (req, res) => {
  const msg = String(req.body?.message || '').toLowerCase().trim();
  if (msg.length < 3) return fail(res, 400, 'Tuliskan kondisi korban.');
  const g = FIRST_AID.guides.find((x) => x.keys.some((k) => msg.includes(k)));
  const guide = g || FIRST_AID.default;
  ok(res, {
    guidance: {
      priority: g ? 1 : 2,
      topic: guide.topic,
      steps: guide.steps.map((st, i) => ({ step: i + 1, title: st.title, description: st.description })),
    },
    note: FIRST_AID.note,
  });
});

// ---------- Admin ----------
const admin = express.Router();
admin.use(auth, requireAdmin);
const adminSvc = (r) => ({
  id: fmtId('svc', r.id), ext_id: r.ext_id, name: r.name, category: r.category, phone_number: r.phone,
  phone_verified: !!r.phone_verified, address: r.address, city: r.city, district: r.district,
  latitude: r.latitude, longitude: r.longitude, coord_quality: r.coord_quality, is_24h: !!r.is_24h,
  source: r.source, verified_at: r.verified_at, status_verifikasi: r.status_verifikasi, note: r.note, active: !!r.active,
});

function readSvc(b, partial) {
  const o = {};
  if (!partial || b.name !== undefined) o.name = String(b.name || '').trim();
  if (!partial || b.category !== undefined) o.category = b.category;
  if (!partial || b.phone_number !== undefined) o.phone = String(b.phone_number || '').trim();
  if (!partial || b.source !== undefined) o.source = String(b.source || '').trim();
  for (const k of ['address', 'city', 'district', 'note', 'verified_at', 'status_verifikasi', 'coord_quality']) if (b[k] !== undefined) o[k] = b[k];
  for (const k of ['phone_verified', 'is_24h']) if (b[k] !== undefined) o[k] = b[k] ? 1 : 0;
  for (const k of ['latitude', 'longitude']) if (b[k] !== undefined) o[k] = b[k] === null ? null : Number(b[k]);
  if ((o.name !== undefined && !o.name) || (o.phone !== undefined && !o.phone) || (o.source !== undefined && !o.source)) return null;
  if (o.category !== undefined && !SVC_CATS.includes(o.category)) return null;
  if (o.status_verifikasi && !['web_resmi', 'sudah_ditelepon', 'terverifikasi', 'belum_verifikasi', 'osm'].includes(o.status_verifikasi)) return null;
  for (const k of ['latitude', 'longitude']) if (o[k] !== undefined && o[k] !== null && !Number.isFinite(o[k])) return null;
  return o;
}

admin.get('/services', (req, res) =>
  ok(res, { data: db.prepare('SELECT * FROM services ORDER BY id').all().map(adminSvc) }));

admin.post('/services', (req, res) => {
  const o = readSvc(req.body || {}, false);
  if (!o) return fail(res, 400, 'Data layanan tidak valid (nama, category, phone_number, source wajib).');
  const cols = Object.keys(o);
  const r = db.prepare(`INSERT INTO services (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((c) => o[c]));
  ok(res, { data: adminSvc(db.prepare('SELECT * FROM services WHERE id = ?').get(r.lastInsertRowid)) }, 201);
});

admin.put('/services/:id', (req, res) => {
  const id = parseId(req.params.id, 'svc');
  const o = readSvc(req.body || {}, true);
  if (!id || !o || !Object.keys(o).length) return fail(res, 400, 'Data tidak valid.');
  if (!db.prepare('SELECT 1 FROM services WHERE id = ?').get(id)) return fail(res, 404, 'Layanan tidak ditemukan.');
  const cols = Object.keys(o);
  db.prepare(`UPDATE services SET ${cols.map((c) => `${c} = ?`).join(',')} WHERE id = ?`).run(...cols.map((c) => o[c]), id);
  ok(res, { data: adminSvc(db.prepare('SELECT * FROM services WHERE id = ?').get(id)) });
});

admin.delete('/services/:id', (req, res) => { // nonaktifkan, bukan hapus
  const id = parseId(req.params.id, 'svc');
  const r = id && db.prepare('UPDATE services SET active = 0 WHERE id = ?').run(id);
  if (!r || !r.changes) return fail(res, 404, 'Layanan tidak ditemukan.');
  ok(res, { message: 'Layanan dinonaktifkan.' });
});

admin.get('/reports', (req, res) => {
  const st = req.query.status;
  const rows = db.prepare(`${REPORT_SQL} ${st ? 'WHERE r.status = ?' : ''} ORDER BY r.created_at DESC`).all(...(st ? [req.user.id, req.user.id, st] : [req.user.id, req.user.id]));
  ok(res, {
    data: rows.map((r) => ({
      id: fmtId('rep', r.id), author_name: r.full_name, is_anonymous: !!r.is_anonymous, category: r.category, description: r.description,
      address: r.address, image_url: photoUrl(req, r.photo), status: r.status, created_at: r.created_at, ...votesOut(r),
    })),
  });
});

admin.patch('/reports/:id/status', (req, res) => {
  const id = parseId(req.params.id, 'rep');
  const status = req.body?.status;
  if (!id || !['pending_verification', 'published', 'rejected'].includes(status))
    return fail(res, 400, "Status harus 'pending_verification', 'published', atau 'rejected'.");
  const r = db.prepare('UPDATE reports SET status = ? WHERE id = ?').run(status, id);
  if (!r.changes) return fail(res, 404, 'Laporan tidak ditemukan.');
  ok(res, { message: 'Status laporan diperbarui.', data: { id: fmtId('rep', id), status } });
});

router.use('/admin', admin);
module.exports = router;
module.exports.UPLOAD_DIR = UPLOAD_DIR;