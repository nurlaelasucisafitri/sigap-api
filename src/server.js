require('dotenv').config();
if (!process.env.JWT_SECRET) {
  console.error('JWT_SECRET belum diisi. Buat file .env lalu isi.');
  process.exit(1);
}
const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const db = require('./db');
const routes = require('./routes');
const authRouter = require('./auth').router;
const { fail, normalizePhone } = require('./helpers');

const app = express();
app.use(cors());
app.use(express.json());
app.use('/uploads', express.static(routes.UPLOAD_DIR));
app.get('/health', (req, res) => res.json({ success: true, status: 'ok' }));
app.use('/api/v1/auth', authRouter);
app.use('/api/v1', routes);
app.use((req, res) => fail(res, 404, 'Endpoint tidak ditemukan.'));
app.use((err, req, res, next) => {
  if (err.message === 'FORMAT_FOTO') return fail(res, 400, 'Format foto harus JPEG atau PNG.');
  if (err.code === 'LIMIT_FILE_SIZE') return fail(res, 400, 'Ukuran foto maksimal 5 MB.');
  if (err.type === 'entity.parse.failed') return fail(res, 400, 'JSON tidak valid.');
  console.error(err);
  fail(res, 500, 'Terjadi kesalahan pada server.');
});

// Akun admin awal (opsional), dibuat dari .env
const ap = normalizePhone(process.env.ADMIN_PHONE);
if (ap && process.env.ADMIN_PASSWORD && !db.prepare('SELECT 1 FROM users WHERE phone = ?').get(ap)) {
  db.prepare('INSERT INTO users (full_name, phone, password_hash, is_verified, is_admin, created_at) VALUES (?,?,?,1,1,?)')
    .run('Admin SIGAP', ap, bcrypt.hashSync(process.env.ADMIN_PASSWORD, 10), new Date().toISOString());
  console.log('Akun admin awal dibuat:', ap);
}

const port = process.env.PORT || 3000;
app.listen(port, '0.0.0.0', () => console.log(`SIGAP backend jalan di port ${port}`));