// Middleware: blur wajah & plat pada foto SEBELUM diproses route.
// Pasang tepat setelah multer:  upload.single('photo'), anonymize, handler
// Butuh Node 18+ (fetch, FormData, Blob bawaan).
const fs = require('fs/promises');
const path = require('path');

const AI_URL = process.env.AI_URL || 'http://127.0.0.1:8000';

const allFiles = (req) =>
  [req.file, ...(Array.isArray(req.files) ? req.files : Object.values(req.files || {}).flat())].filter(Boolean);

async function blurFile(file) {
  const original = file.buffer || (await fs.readFile(file.path));
  const form = new FormData();
  form.append('file', new Blob([original]), 'foto.jpg');

  const res = await fetch(`${AI_URL}/anonymize`, { method: 'POST', body: form, signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw Object.assign(new Error(`Layanan blur: ${res.status}`), { status: res.status });
  const result = Buffer.from(await res.arrayBuffer());

  // Hasil selalu JPEG, jadi nama dan tipe berkas disesuaikan.
  if (file.path) {
    const { dir, name } = path.parse(file.path);
    const newPath = path.join(dir, `${name}.jpg`);
    await fs.writeFile(newPath, result);
    if (newPath !== file.path) await fs.unlink(file.path);
    file.path = newPath;
    file.filename = `${name}.jpg`;
  } else {
    file.buffer = result;
  }
  file.mimetype = 'image/jpeg';
  file.size = result.length;
}

async function anonymize(req, res, next) {
  const files = allFiles(req);
  try {
    for (const file of files) await blurFile(file);
    next();
  } catch (err) {
    console.error('[anonymize]', err.message);
    // Gagal blur = foto TIDAK boleh tersimpan.
    await Promise.all(files.filter((f) => f.path).map((f) => fs.unlink(f.path).catch(() => {})));
    const bad = err.status === 400;
    const message = bad ? 'Berkas bukan foto yang dapat dibaca.' : 'Foto belum bisa diproses, coba lagi sebentar.';
    res.status(bad ? 400 : 503).json({ success: false, message, error: message });
  }
}

module.exports = anonymize;
