// Memasukkan data layanan dari data/emergency_services.seed.json ke database.
// Aman dijalankan berulang kali: data dicocokkan lewat "id" di file seed, lalu diperbarui.
// CATATAN: nomor, alamat, dan koordinat di database mengikuti isi file seed (file seed yang menang).
require('dotenv').config();
const db = require('../src/db');
const seed = require('../data/emergency_services.seed.json');

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const sameName = (a, b) => {
  const x = norm(a), y = norm(b);
  return !!x && !!y && (x === y || (Math.min(x.length, y.length) >= 6 && (x.includes(y) || y.includes(x))));
};

const byExt = db.prepare('SELECT id FROM services WHERE ext_id = ?');
const legacy = db.prepare('SELECT id, name, category FROM services WHERE ext_id IS NULL');
const insert = db.prepare(
  `INSERT INTO services (ext_id, name, category, phone, phone_verified, address, city, district, latitude, longitude, coord_quality, is_24h, source, verified_at, status_verifikasi, note)
   VALUES (@ext_id, @name, @category, @phone, @phone_verified, @address, @city, @district, @latitude, @longitude, @coord_quality, @is_24h, @source, @verified_at, @status_verifikasi, @note)`
);
const update = db.prepare(
  `UPDATE services SET ext_id=@ext_id, name=@name, category=@category, phone=@phone, phone_verified=@phone_verified, address=@address,
     city=@city, district=@district, latitude=@latitude, longitude=@longitude, coord_quality=@coord_quality, is_24h=@is_24h,
     source=@source, verified_at=@verified_at, status_verifikasi=@status_verifikasi, note=@note, active=1
   WHERE id=@id`
);

const prepared = seed._meta?.prepared || null;
let added = 0, updated = 0, adopted = 0;
db.transaction(() => {
  for (const s of seed.services) {
    const row = {
      ext_id: s.id, name: s.name, category: s.category,
      phone: s.phone_number || '', phone_verified: s.phone_verified ? 1 : 0,
      address: s.address || null, city: s.regency || null, district: s.district || null,
      latitude: s.latitude ?? null, longitude: s.longitude ?? null, coord_quality: s.coord_quality || null,
      is_24h: s.is_24h ? 1 : 0, source: s.source_ref || s.source || 'seed', verified_at: prepared,
      status_verifikasi: s.phone_verified ? 'terverifikasi' : 'belum_verifikasi', note: null,
    };
    let found = byExt.get(s.id);
    if (!found) {
      // Data lama (dari versi sebelumnya) dengan nama sama diambil alih, supaya tidak dobel.
      const old = legacy.all().find((r) => r.category === s.category && sameName(r.name, s.name));
      if (old) { found = old; adopted++; }
    }
    if (found) { update.run({ ...row, id: found.id }); updated++; }
    else { insert.run(row); added++; }
  }
})();
console.log(`Seed selesai: ${added} baru, ${updated} diperbarui (${adopted} mengambil alih data lama), total di file: ${seed.services.length}.`);