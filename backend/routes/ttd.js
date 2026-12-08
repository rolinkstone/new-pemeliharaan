// backend/routes/ttd.js
// =====================================================================
// Data TTD penandatangan (diambil dari aplikasi Talawang - READ ONLY)
// Mount: /api/ttd
// =====================================================================

const express = require('express');
const router = express.Router();
const { keycloakAuth } = require('../middleware/keycloakAuth');
const { hasRole, pesanGalatAman } = require('../utils/routeHelpers');
const { cariTtd, infoTalawang } = require('../utils/talawangTtd');

// Peran yang boleh membaca tanda tangan pejabat: dokumen SPB/SBBK diterbitkan
// oleh unit tata usaha dan disetujui pejabat, sehingga hanya peran ini yang
// memerlukan akses. Sebelumnya seluruh pengguna terautentikasi dapat menarik
// URL tanda tangan pejabat mana pun (PT-04).
const ADMIN_ROLES = ['admin', 'superadmin', 'admin_pemeliharaan'];
const TTD_ROLES = [...ADMIN_ROLES, 'kabag_tu', 'katim', 'ppk', 'pic_gudang', 'mt'];

// =====================================================================
// POST /api/ttd/penandatangan
// Body: { keys: ["<uuid|nip|username|nama>", ...] }
// -> { success, data: [{ kunci, ketemu, nama, jabatan, nip, ttd_url }] }
// =====================================================================
router.post('/penandatangan', keycloakAuth, async (req, res) => {
  if (!hasRole(req, TTD_ROLES)) {
    return res.status(403).json({ success: false, message: 'Akses ditolak. Peran Anda tidak berhak membaca data tanda tangan.' });
  }
  try {
    const keys = Array.isArray(req.body?.keys)
      ? req.body.keys
      : typeof req.body?.keys === 'string'
        ? req.body.keys.split(',')
        : [];

    if (keys.length === 0) {
      return res.json({ success: true, data: [], message: 'Tidak ada kunci yang dikirim' });
    }

    const hasil = await cariTtd(keys, {
      refresh: req.body?.refresh === true || req.query?.refresh === '1',
    });
    res.json({
      success: true,
      data: hasil,
      message: `Ditemukan ${hasil.filter((h) => h.ketemu).length} TTD dari ${hasil.length} kunci`,
    });
  } catch (error) {
    console.error('❌ Error ambil TTD penandatangan:', error);
    res.status(500).json({
      success: false,
      message: 'Gagal mengambil data TTD penandatangan',
      error: pesanGalatAman(req, error),
      data: [],
    });
  }
});

// =====================================================================
// GET /api/ttd/info -> konfigurasi integrasi (tanpa kredensial)
// Hanya admin: sebelumnya endpoint ini terbuka untuk semua pengguna
// terautentikasi dan membocorkan nama basis data, moda koneksi, URL publik,
// serta pesan galat terakhir dari integrasi (PT-05).
// =====================================================================
router.get('/info', keycloakAuth, (req, res) => {
  if (!hasRole(req, ADMIN_ROLES)) {
    return res.status(403).json({ success: false, message: 'Akses ditolak. Hanya admin.' });
  }
  res.json({ success: true, data: infoTalawang() });
});

module.exports = router;
