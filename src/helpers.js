function haversine(lat1, lng1, lat2, lng2) {
  const t = (x) => (x * Math.PI) / 180;
  const a =
    Math.sin(t(lat2 - lat1) / 2) ** 2 +
    Math.cos(t(lat1)) * Math.cos(t(lat2)) * Math.sin(t(lng2 - lng1) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(a)));
}

function normalizePhone(p) {
  let s = String(p || '').replace(/[\s\-()]/g, '');
  if (s.startsWith('62')) s = '+' + s;
  else if (s.startsWith('0')) s = '+62' + s.slice(1);
  return /^\+62\d{8,13}$/.test(s) ? s : null;
}

function timeAgo(iso) {
  const sec = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (sec < 60) return 'baru saja';
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m} menit yang lalu`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} jam yang lalu`;
  return `${Math.floor(h / 24)} hari yang lalu`;
}

const fmtKm = (km) => (km == null ? null : `${km.toFixed(1).replace('.', ',')} km`);
const fmtId = (prefix, id) => `${prefix}_${id}`;
const parseId = (s, prefix) => {
  const m = new RegExp(`^${prefix}_(\\d+)$`).exec(String(s));
  return m ? Number(m[1]) : null;
};
const ok = (res, data = {}, status = 200) => res.status(status).json({ success: true, ...data });
const fail = (res, status, message) => res.status(status).json({ success: false, message });

module.exports = { haversine, normalizePhone, timeAgo, fmtKm, fmtId, parseId, ok, fail };