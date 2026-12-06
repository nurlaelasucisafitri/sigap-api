const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('./db');
const { ok, fail, normalizePhone, fmtId } = require('./helpers');

const router = express.Router();
const OTP_TTL_SECONDS = 60;
const MAX_OTP_ATTEMPTS = 5;
const DEV = () => process.env.OTP_DEV_MODE === 'true';

function issueOtp(userId, channel) {
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  db.prepare(
    `INSERT INTO otps (user_id, code, expires_at, attempts) VALUES (?, ?, ?, 0)
     ON CONFLICT(user_id) DO UPDATE SET code = excluded.code, expires_at = excluded.expires_at, attempts = 0`
  ).run(userId, code, Date.now() + OTP_TTL_SECONDS * 1000);
  // BELUM ADA gateway SMS/WhatsApp/email: kode hanya dicetak di log server (mode dev).
  console.log(`[OTP] user ${userId} via ${channel}: ${code}`);
  return code;
}

// Akun Google tidak punya nomor HP; kolom phone diisi penanda 'google:<sub>' dan tidak ditampilkan.
const realPhone = (u) => (String(u.phone).startsWith('google:') ? null : u.phone);
const publicUser = (u) => ({ id: fmtId('usr', u.id), full_name: u.full_name, phone_number: realPhone(u) });
const signToken = (u) =>
  jwt.sign({ sub: u.id, admin: !!u.is_admin }, process.env.JWT_SECRET, { expiresIn: '7d' });

router.post('/register', (req, res) => {
  const { full_name, phone_number, email, password, emergency_contact: ec } = req.body || {};
  const phone = normalizePhone(phone_number);
  if (!full_name || !phone || !password || String(password).length < 8)
    return fail(res, 400, 'Nama, nomor HP (+62) dan password minimal 8 karakter wajib diisi.');
  // Kontak darurat boleh diisi nanti (layar setelah OTP), lewat POST /me/emergency-contacts.
  const ecPhone = ec && normalizePhone(ec.phone_number);
  if (ec && (!ec.name || !ecPhone)) return fail(res, 400, 'Kontak darurat tidak valid (nama dan nomor HP).');
  const mail = email ? String(email).trim().toLowerCase() : null;

  const old = db.prepare('SELECT id, is_verified FROM users WHERE phone = ?').get(phone);
  if (old && old.is_verified) return fail(res, 409, 'Nomor HP sudah terdaftar.');
  if (mail) {
    const dup = db.prepare('SELECT id FROM users WHERE email = ? AND phone != ?').get(mail, phone);
    if (dup) return fail(res, 409, 'Email sudah terdaftar.');
  }

  const hash = bcrypt.hashSync(String(password), 10);
  const userId = db.transaction(() => {
    if (old) db.prepare('DELETE FROM users WHERE id = ?').run(old.id); // daftar ulang akun yang belum verifikasi
    const r = db
      .prepare('INSERT INTO users (full_name, phone, email, password_hash, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(String(full_name).trim(), phone, mail, hash, new Date().toISOString());
    if (ec)
      db.prepare('INSERT INTO emergency_contacts (user_id, name, phone, relation) VALUES (?, ?, ?, ?)').run(
        r.lastInsertRowid, String(ec.name).trim(), ecPhone, ec.relation || null
      );
    return r.lastInsertRowid;
  })();

  const code = issueOtp(userId, 'sms');
  ok(res, {
    message: 'Registrasi berhasil, kode OTP telah dikirim.',
    data: { user_id: fmtId('usr', userId), otp_expires_in_seconds: OTP_TTL_SECONDS, ...(DEV() && { dev_otp: code }) },
  }, 201);
});

router.post('/verify-otp', (req, res) => {
  const phone = normalizePhone(req.body?.phone_number);
  const code = String(req.body?.otp_code || '');
  const user = phone && db.prepare('SELECT * FROM users WHERE phone = ?').get(phone);
  if (!user) return fail(res, 404, 'Pengguna tidak ditemukan.');
  const otp = db.prepare('SELECT * FROM otps WHERE user_id = ?').get(user.id);
  if (!otp) return fail(res, 400, 'Kode OTP tidak ada. Silakan kirim ulang.');
  if (otp.attempts >= MAX_OTP_ATTEMPTS) return fail(res, 429, 'Terlalu banyak percobaan. Kirim ulang kode OTP.');
  if (Date.now() > otp.expires_at) return fail(res, 400, 'Kode OTP kedaluwarsa. Silakan kirim ulang.');
  if (otp.code !== code) {
    db.prepare('UPDATE otps SET attempts = attempts + 1 WHERE user_id = ?').run(user.id);
    return fail(res, 400, 'Kode OTP salah.');
  }
  db.prepare('UPDATE users SET is_verified = 1 WHERE id = ?').run(user.id);
  db.prepare('DELETE FROM otps WHERE user_id = ?').run(user.id);
  ok(res, { token: signToken(user), user: publicUser(user) });
});

router.post('/resend-otp', (req, res) => {
  const phone = normalizePhone(req.body?.phone_number);
  const channel = ['whatsapp', 'email'].includes(req.body?.channel) ? req.body.channel : 'sms';
  const user = phone && db.prepare('SELECT * FROM users WHERE phone = ?').get(phone);
  if (!user || user.is_verified) return fail(res, 404, 'Akun tidak ditemukan atau sudah terverifikasi.');
  const code = issueOtp(user.id, channel);
  ok(res, { message: 'Kode OTP telah dikirim ulang.', data: { otp_expires_in_seconds: OTP_TTL_SECONDS, ...(DEV() && { dev_otp: code }) } });
});

router.post('/login', (req, res) => {
  const { identifier, password } = req.body || {};
  if (!identifier || !password) return fail(res, 400, 'Nomor HP/email dan password wajib diisi.');
  const phone = normalizePhone(identifier);
  const user = phone
    ? db.prepare('SELECT * FROM users WHERE phone = ?').get(phone)
    : db.prepare('SELECT * FROM users WHERE email = ?').get(String(identifier).trim().toLowerCase());
  if (!user || !bcrypt.compareSync(String(password), user.password_hash))
    return fail(res, 401, 'Nomor HP/email atau password salah.');
  if (!user.is_verified) return fail(res, 403, 'Akun belum diverifikasi. Selesaikan verifikasi OTP.');
  ok(res, { token: signToken(user), user: publicUser(user) });
});

// ---------- Login / daftar dengan Google ----------
const TOKENINFO_URL = () => process.env.GOOGLE_TOKENINFO_URL || 'https://oauth2.googleapis.com/tokeninfo';
const googleClientIds = () =>
  String(process.env.GOOGLE_CLIENT_IDS || '').split(',').map((x) => x.trim()).filter(Boolean);
const httpError = (status, message) => Object.assign(new Error(message), { status });

// Token diperiksa ke Google (tokeninfo), lalu dicocokkan dengan Client ID milik aplikasi kita.
async function verifyGoogle({ id_token, access_token }) {
  const ids = googleClientIds();
  if (!ids.length) throw httpError(503, 'Login Google belum dikonfigurasi di server (GOOGLE_CLIENT_IDS).');
  const qs = id_token ? `id_token=${encodeURIComponent(id_token)}` : `access_token=${encodeURIComponent(access_token)}`;
  let r;
  try {
    r = await fetch(`${TOKENINFO_URL()}?${qs}`, { signal: AbortSignal.timeout(8000) });
  } catch {
    throw httpError(502, 'Server tidak dapat menghubungi Google. Coba lagi.');
  }
  if (!r.ok) throw httpError(401, 'Token Google tidak valid atau kedaluwarsa.');
  const p = await r.json();
  if (!ids.includes(p.aud) && !ids.includes(p.azp)) throw httpError(401, 'Token Google bukan untuk aplikasi ini.');
  if (!p.sub || !p.email) throw httpError(401, 'Token Google tidak memuat email.');
  if (String(p.email_verified) !== 'true') throw httpError(401, 'Email Google belum terverifikasi.');
  return { sub: String(p.sub), email: String(p.email).toLowerCase(), name: p.name || null };
}

router.post('/google', async (req, res) => {
  const { id_token, access_token, display_name, link_password } = req.body || {};
  if (!id_token && !access_token) return fail(res, 400, 'Token Google wajib dikirim.');
  let g;
  try {
    g = await verifyGoogle({ id_token, access_token });
  } catch (e) {
    return fail(res, e.status || 500, e.message);
  }

  let user = db.prepare('SELECT * FROM users WHERE google_sub = ?').get(g.sub);
  let isNew = false;
  if (!user) {
    const existing = db.prepare('SELECT * FROM users WHERE email = ?').get(g.email);
    if (existing) {
      // Email sudah dipakai akun password. Digabung hanya jika pemiliknya membuktikan dengan
      // password akun SIGAP-nya (mencegah orang lain mengambil alih akun lewat email yang sama).
      if (existing.google_sub) return fail(res, 409, 'Email ini sudah terhubung dengan akun Google lain.');
      if (!link_password)
        return res.status(409).json({
          success: false,
          code: 'LINK_REQUIRES_PASSWORD',
          message: 'Email ini sudah terdaftar di SIGAP. Masukkan password akun SIGAP untuk menghubungkan Google.',
        });
      if (!bcrypt.compareSync(String(link_password), existing.password_hash))
        return fail(res, 401, 'Password akun SIGAP salah.');
      db.prepare('UPDATE users SET google_sub = ?, is_verified = 1 WHERE id = ?').run(g.sub, existing.id);
      user = db.prepare('SELECT * FROM users WHERE id = ?').get(existing.id);
    }
  }
  if (!user) {
    const name = String(g.name || display_name || g.email.split('@')[0]).trim();
    const unusable = bcrypt.hashSync(crypto.randomBytes(32).toString('hex'), 10); // akun Google tidak punya password
    const r = db
      .prepare('INSERT INTO users (full_name, phone, email, password_hash, is_verified, google_sub, created_at) VALUES (?,?,?,?,1,?,?)')
      .run(name, `google:${g.sub}`, g.email, unusable, g.sub, new Date().toISOString());
    user = db.prepare('SELECT * FROM users WHERE id = ?').get(r.lastInsertRowid);
    isNew = true;
  }
  const hasContact = !!db.prepare('SELECT 1 FROM emergency_contacts WHERE user_id = ?').get(user.id);
  ok(res, { token: signToken(user), user: publicUser(user), is_new_user: isNew, has_emergency_contact: hasContact });
});

function auth(req, res, next) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return fail(res, 401, 'Token tidak ada. Silakan login.');
  try {
    const p = jwt.verify(h.slice(7), process.env.JWT_SECRET);
    req.user = { id: p.sub, admin: !!p.admin };
    next();
  } catch {
    fail(res, 401, 'Token tidak valid atau kedaluwarsa.');
  }
}
const requireAdmin = (req, res, next) =>
  req.user?.admin ? next() : fail(res, 403, 'Hanya admin yang boleh mengakses ini.');

module.exports = { router, auth, requireAdmin };