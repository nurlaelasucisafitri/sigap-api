// Pemakaian: npm run set-coord -- "RSUD Kardinah" <latitude> <longitude>
require('dotenv').config();
const db = require('../src/db');
const [name, lat, lng] = process.argv.slice(2);
const la = parseFloat(lat), lo = parseFloat(lng);
if (!name || !Number.isFinite(la) || !Number.isFinite(lo)) {
  console.error('Pemakaian: npm run set-coord -- "Nama Layanan" <latitude> <longitude>');
  process.exit(1);
}
const r = db.prepare('UPDATE services SET latitude = ?, longitude = ? WHERE name = ?').run(la, lo, name);
console.log(r.changes ? `Koordinat "${name}" diperbarui.` : `Layanan "${name}" tidak ditemukan.`);