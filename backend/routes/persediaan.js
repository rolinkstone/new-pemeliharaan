const express = require('express');
const router = express.Router();
const db = require('../db');
const { keycloakAuth } = require('../middleware/keycloakAuth');
const { getUsernameFromToken, hasRole, pesanGalatAman } = require('../utils/routeHelpers');
const { mergeFilesToPdf, safeFileName } = require('../utils/pdfMerge');
const { findUpload } = require('../utils/uploadsDir');
const { normalizeStr, looksLikeNote, readRowsWithAliases } = require('../utils/xlsxImport');
const { buildXlsxSheet, sendWorkbook, todayFileStamp } = require('../utils/xlsxExport');
let XLSX = null;
try { XLSX = require('xlsx-js-style'); } catch (e) {
    try { XLSX = require('xlsx'); } catch (e2) { console.log('⚠️ xlsx not installed, upload disabled'); }
}

// ========== HELPERS ==========
const getUsername = (req) => req.user?.name || req.user?.username || req.user?.preferred_username || req.user?.email || 'system';

// ID user Keycloak (dipakai mencocokkan `katim_id` pada permintaan)
const getUserId = (req) => String(req.user?.user_id || req.user?.id || req.user?.sub || '');

// Katim hanya boleh approve/tolak permintaan yang DITUJUKAN KE DIRINYA.
// Mengembalikan pesan error bila tidak berhak, atau null bila boleh.
//   - admin/superadmin selalu boleh (untuk koreksi data)
//   - group tanpa katim_id (data lama / belum dikirim ke Katim) tetap boleh,
//     supaya data lama tidak ikut terkunci
const cekKatimPemilik = (req, katimId) => {
    if (hasRole(req, ['admin', 'superadmin'])) return null;
    if (!katimId) return null;
    const userId = getUserId(req);
    if (!userId) return null;
    if (String(katimId) === userId) return null;
    return 'Permintaan ini ditujukan ke Katim lain. Anda hanya dapat melihat progresnya.';
};
const createNotif = async (userId, userRole, title, message, link) => {
    try {
        await db.query(
            'INSERT INTO notifications (user_id, user_role, title, message, link) VALUES (?, ?, ?, ?, ?)',
            [userId || '', userRole, title, message, link || '']
        );
    } catch (e) { console.error('Notif error:', e.message); }
};

// ========== KODE BARANG (unik PER JENIS) ==========
// Normalisasi kode: kode angka otomatis dipadkan jadi 4 digit (mis. '7' -> '0007').
// Tanda kutip di depan ("'0001", biasa muncul saat Excel dipaksa jadi teks) ikut dibuang.
const normalizeKode = (v) => {
    const s = normalizeStr(v).replace(/^['\u2019"]+/, '').trim();
    if (!s) return '';
    return /^\d+$/.test(s) ? s.padStart(4, '0') : s;
};

// Cek apakah (jenis, kode) sudah dipakai barang lain.
const findKodeConflict = async (jenis, kode, excludeId = null) => {
    const params = [jenis, kode];
    let q = 'SELECT id, nama_barang FROM barang_persediaan WHERE jenis = ? AND kode_barang = ?';
    if (excludeId) { q += ' AND id != ?'; params.push(excludeId); }
    const [rows] = await db.query(q, params);
    return rows[0] || null;
};

// Kode berikutnya untuk suatu jenis (0001, 0002, ...).
const nextKodeForJenis = async (jenis) => {
    const [rows] = await db.query(
        'SELECT MAX(CAST(kode_barang AS UNSIGNED)) AS maxnum FROM barang_persediaan WHERE jenis = ?',
        [jenis]
    );
    const next = (Number(rows[0]?.maxnum) || 0) + 1;
    return String(next).padStart(4, '0');
};

// ========== BARANG PERSEDIAAN (Master) ==========

// GET all barang persediaan
router.get('/barang', keycloakAuth, async (req, res) => {
    try {
        const { search, jenis, kategori, page = 1, limit = 10 } = req.query;
        const offset = (page - 1) * limit;

        let whereClause = ' WHERE 1=1';
        const params = [];
        if (search) {
            whereClause += ' AND (nama_barang LIKE ? OR kode_barang LIKE ? OR jenis LIKE ? OR kategori LIKE ?)';
            const s = `%${search}%`;
            params.push(s, s, s, s);
        }
        if (jenis) {
            whereClause += ' AND jenis = ?';
            params.push(jenis);
        }
        if (kategori) {
            whereClause += ' AND kategori = ?';
            params.push(kategori);
        }

        // Count total
        const [countResult] = await db.query(`SELECT COUNT(*) as total FROM barang_persediaan${whereClause}`, params);
        const total = countResult[0]?.total || 0;

        // Fetch page
        const [rows] = await db.query(
            `SELECT * FROM barang_persediaan${whereClause} ORDER BY jenis ASC, kode_barang ASC LIMIT ? OFFSET ?`,
            [...params, parseInt(limit), parseInt(offset)]
        );

        res.json({
            success: true,
            data: rows,
            pagination: {
                currentPage: parseInt(page),
                perPage: parseInt(limit),
                total,
                totalPages: Math.ceil(total / limit) || 1
            }
        });
    } catch (error) {
        console.error('Error fetch barang:', error);
        res.status(500).json({ success: false, message: 'Gagal mengambil data barang', error: pesanGalatAman(req, error) });
    }
});

// GET filter options (jenis & kategori distinct)
router.get('/barang/filter-options', keycloakAuth, async (req, res) => {
    try {
        const [jenis] = await db.query('SELECT DISTINCT jenis FROM barang_persediaan WHERE jenis != "" ORDER BY jenis');
        const [kategori] = await db.query('SELECT DISTINCT kategori FROM barang_persediaan WHERE kategori != "" ORDER BY kategori');
        res.json({ success: true, data: { jenis: jenis.map(r => r.jenis), kategori: kategori.map(r => r.kategori) } });
    } catch (error) {
        console.error('Error fetch filter options:', error);
        res.status(500).json({ success: false, message: 'Gagal', error: pesanGalatAman(req, error) });
    }
});

// GET saran kode barang berikutnya untuk suatu jenis (0001, 0002, ...)
router.get('/barang/next-kode', keycloakAuth, async (req, res) => {
    try {
        const jenis = normalizeStr(req.query.jenis);
        if (!jenis) return res.status(400).json({ success: false, message: 'Parameter jenis wajib diisi' });
        const kode_barang = await nextKodeForJenis(jenis);
        res.json({ success: true, data: { jenis, kode_barang } });
    } catch (error) {
        console.error('Error next kode barang:', error);
        res.status(500).json({ success: false, message: 'Gagal mengambil saran kode barang', error: pesanGalatAman(req, error) });
    }
});

// GET download template XLSX (publik, tanpa auth)
// Sheet: 'Template Import' (header saja) + 'Petunjuk' + 'Pilihan' (jenis/kategori yang sudah ada)
router.get('/barang/template-xlsx', async (req, res) => {
    try {
        if (!XLSX) return res.status(500).json({ success: false, message: 'xlsx package tidak tersedia' });

        let jenisRef = [];
        let kategoriRef = [];
        let kodeRef = [];
        try {
            const [j] = await db.query('SELECT DISTINCT jenis FROM barang_persediaan WHERE jenis IS NOT NULL AND jenis != "" ORDER BY jenis');
            const [k] = await db.query('SELECT DISTINCT kategori FROM barang_persediaan WHERE kategori IS NOT NULL AND kategori != "" ORDER BY kategori');
            const [c] = await db.query(`
                SELECT jenis, COUNT(*) AS jumlah,
                       MAX(kode_barang) AS kode_terakhir,
                       LPAD(MAX(CAST(kode_barang AS UNSIGNED)) + 1, 4, '0') AS kode_berikutnya
                FROM barang_persediaan
                GROUP BY jenis
                ORDER BY jenis ASC
            `);
            jenisRef = (j || []).map(r => r.jenis);
            kategoriRef = (k || []).map(r => r.kategori);
            kodeRef = c || [];
        } catch (e) { console.error('Template barang ref error:', e.message); }

        const HEADER = ['kode_barang', 'nama_barang', 'jenis', 'kategori', 'satuan', 'saldo_awal'];
        const COL_WIDTHS = [{ wch: 14 }, { wch: 34 }, { wch: 26 }, { wch: 18 }, { wch: 12 }, { wch: 12 }];
        const wb = XLSX.utils.book_new();

        // Sheet 1: Template Import (header saja)
        const ws = buildXlsxSheet([HEADER], COL_WIDTHS);
        XLSX.utils.book_append_sheet(wb, ws, 'Template Import');

        // Sheet 2: Petunjuk
        const petunjuk = [
            ['PETUNJUK IMPORT DATA BARANG PERSEDIAAN (ATK)'],
            [''],
            ['1. Isi data pada sheet "Template Import" mulai baris ke-2 (jangan ubah baris header).'],
            ['2. Kolom wajib: kode_barang, nama_barang, jenis, dan satuan.'],
            ['3. KODE BARANG unik PER JENIS. Contoh: jenis "ALAT TULIS" memakai 0001, 0002, ...;'],
            ['   jenis lain (mis. "BUKU TULIS") mulai dari 0001 lagi.'],
            ['4. Lihat sheet "Kode per Jenis" untuk kode terakhir & kode berikutnya tiap jenis.'],
            ['5. Kode boleh ditulis tanpa nol di depan (mis. 7) — otomatis menjadi 0007.'],
            ['6. Barang yang jenis+kode-nya sudah ada akan DILEWATI dan dicatat sebagai gagal.'],
            ['7. Kolom saldo_awal opsional berupa angka (default 0) = stok awal saat barang pertama diinput.'],
            [''],
            ['Contoh pengisian:'],
            HEADER,
            ['0001', 'Kertas HVS A4 70gr', 'KERTAS HVS', 'Konsumsi', 'rim', '25'],
            ['0001', 'Buku Tulis 38 lembar', 'BARANG CETAKAN', 'Konsumsi', 'pcs', '100'],
        ];
        const wsPetunjuk = XLSX.utils.aoa_to_sheet(petunjuk);
        wsPetunjuk['!cols'] = COL_WIDTHS;
        XLSX.utils.book_append_sheet(wb, wsPetunjuk, 'Petunjuk');

        // Sheet 3: Pilihan (referensi jenis & kategori dari data yang sudah ada)
        if (jenisRef.length > 0 || kategoriRef.length > 0) {
            const maxLen = Math.max(jenisRef.length, kategoriRef.length, 1);
            const aoa = [['jenis', 'kategori']];
            for (let i = 0; i < maxLen; i++) aoa.push([jenisRef[i] || '', kategoriRef[i] || '']);
            const wsPilih = XLSX.utils.aoa_to_sheet(aoa);
            wsPilih['!cols'] = [{ wch: 26 }, { wch: 22 }];
            XLSX.utils.book_append_sheet(wb, wsPilih, 'Pilihan');
        }

        // Sheet 4: Kode per Jenis (kode terakhir & berikutnya)
        if (kodeRef.length > 0) {
            const aoa = [['jenis', 'jumlah_barang', 'kode_terakhir', 'kode_berikutnya']];
            kodeRef.forEach(r => aoa.push([r.jenis, Number(r.jumlah) || 0, r.kode_terakhir || '', r.kode_berikutnya || '']));
            const wsKode = XLSX.utils.aoa_to_sheet(aoa);
            wsKode['!cols'] = [{ wch: 26 }, { wch: 14 }, { wch: 14 }, { wch: 16 }];
            XLSX.utils.book_append_sheet(wb, wsKode, 'Kode per Jenis');
        }

        const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', 'attachment; filename=template_import_barang_persediaan.xlsx');
        res.send(buf);
    } catch (error) {
        console.error('Error generate template:', error);
        res.status(500).json({ success: false, message: 'Gagal generate template', error: pesanGalatAman(req, error) });
    }
});

// GET export semua barang persediaan (XLSX)
router.get('/barang/export/xlsx', keycloakAuth, async (req, res) => {
    try {
        if (!XLSX) return res.status(500).json({ success: false, message: 'xlsx package tidak tersedia' });

        const [rows] = await db.query(
            'SELECT kode_barang, nama_barang, jenis, kategori, satuan, saldo FROM barang_persediaan ORDER BY jenis ASC, kode_barang ASC'
        );

        const aoa = [['No', 'Kode Barang', 'Nama Barang', 'Jenis', 'Kategori', 'Satuan', 'Stok']];
        (rows || []).forEach((r, i) => {
            aoa.push([
                i + 1,
                normalizeStr(r.kode_barang),
                normalizeStr(r.nama_barang),
                normalizeStr(r.jenis),
                normalizeStr(r.kategori),
                normalizeStr(r.satuan),
                Number(r.saldo) || 0,
            ]);
        });

        const wb = XLSX.utils.book_new();
        const ws = buildXlsxSheet(aoa, [{ wch: 6 }, { wch: 14 }, { wch: 34 }, { wch: 26 }, { wch: 18 }, { wch: 12 }, { wch: 10 }]);
        XLSX.utils.book_append_sheet(wb, ws, 'Barang Persediaan');

        console.log(`📤 Export barang persediaan: ${(rows || []).length} baris`);
        sendWorkbook(res, wb, `data-barang-persediaan-${todayFileStamp()}.xlsx`);
    } catch (error) {
        console.error('Error export barang:', error);
        res.status(500).json({ success: false, message: 'Gagal export data', error: pesanGalatAman(req, error) });
    }
});

// GET export mutasi stok per bulan (format XLSX)
router.get('/opname/export-mutasi', keycloakAuth, async (req, res) => {
    try {
        if (!XLSX) return res.status(500).json({ success: false, message: 'xlsx package tidak tersedia' });
        const { tahun } = req.query;
        const thnDiminta = parseInt(tahun, 10);
        const thn = Number.isInteger(thnDiminta) && thnDiminta >= 2000 ? thnDiminta : new Date().getFullYear();

        // All items
        const [semuaBarang] = await db.query('SELECT * FROM barang_persediaan ORDER BY nama_barang ASC');

        const bulanNama = ['Januari','Februari','Maret','April','Mei','Juni','Juli','Agustus','September','Oktober','November','Desember'];

        // --- Bulk pre-fetch all mutasi data for the year (beberapa query, bukan ~27N) ---
        const thnStart = `${thn}-01-01`;
        const thnEnd = `${thn}-12-31`;

        // Tanggal efektif barang masuk: tanggal pembelian; bila tidak diisi (data lama),
        // pakai tanggal input agar transaksi tetap muncul di laporan.
        const tglMasuk = 'COALESCE(tanggal_pembelian, DATE(created_at))';

        const [semuaMasuk] = await db.query(
            `SELECT barang_id, MONTH(${tglMasuk}) as bulan, COALESCE(SUM(jumlah),0) as total
             FROM barang_masuk WHERE status="disetujui" AND ${tglMasuk} >= ? AND ${tglMasuk} <= ?
             GROUP BY barang_id, MONTH(${tglMasuk})`,
            [thnStart, thnEnd]
        );
        // Semua status yang stoknya sudah berkurang (sama dengan laporan /opname/mutasi),
        // termasuk disetujui_kabag — tanpa ini pengeluaran yang sudah selesai hilang dari export.
        const [semuaKeluar] = await db.query(
            `SELECT barang_id, MONTH(delivered_at) as bulan, COALESCE(SUM(jumlah),0) as total
             FROM permintaan_barang
             WHERE status IN ("diserahkan","diserahkan_sebagian","disetujui_kabag")
               AND DATE(delivered_at) >= ? AND DATE(delivered_at) <= ?
             GROUP BY barang_id, MONTH(delivered_at)`,
            [thnStart, thnEnd]
        );

        // Mutasi SETELAH tahun terpilih — stok saat ini sudah memperhitungkan transaksi
        // tahun berikutnya, jadi harus dikeluarkan agar saldo awal tahun terpilih benar.
        const [masukSetelah] = await db.query(
            `SELECT barang_id, COALESCE(SUM(jumlah),0) as total FROM barang_masuk
             WHERE status="disetujui" AND ${tglMasuk} > ? GROUP BY barang_id`,
            [thnEnd]
        );
        const [keluarSetelah] = await db.query(
            `SELECT barang_id, COALESCE(SUM(jumlah),0) as total FROM permintaan_barang
             WHERE status IN ("diserahkan","diserahkan_sebagian","disetujui_kabag")
               AND DATE(delivered_at) > ? GROUP BY barang_id`,
            [thnEnd]
        );
        const masukSetelahMap = {};
        masukSetelah.forEach(r => { masukSetelahMap[r.barang_id] = Number(r.total); });
        const keluarSetelahMap = {};
        keluarSetelah.forEach(r => { keluarSetelahMap[r.barang_id] = Number(r.total); });

        // Build lookup maps: { barangId: { month: total } }
        const masukMap = {};
        for (const r of semuaMasuk) {
            if (!masukMap[r.barang_id]) masukMap[r.barang_id] = {};
            masukMap[r.barang_id][r.bulan] = Number(r.total);
        }
        const keluarMap = {};
        for (const r of semuaKeluar) {
            if (!keluarMap[r.barang_id]) keluarMap[r.barang_id] = {};
            keluarMap[r.barang_id][r.bulan] = Number(r.total);
        }

        // Penyesuaian stok opname (masuk/keluar) — abaikan bila tabel migrasi belum dibuat
        try {
            const [rows] = await db.query(
                `SELECT barang_id, tipe, MONTH(tanggal) as bulan, SUM(jumlah) as total
                 FROM stok_opname_penyesuaian WHERE tanggal >= ? AND tanggal <= ?
                 GROUP BY barang_id, tipe, MONTH(tanggal)`,
                [thnStart, thnEnd]
            );
            for (const r of rows) {
                const map = r.tipe === 'masuk' ? masukMap : keluarMap;
                if (!map[r.barang_id]) map[r.barang_id] = {};
                map[r.barang_id][r.bulan] = (map[r.barang_id][r.bulan] || 0) + Number(r.total);
            }
            const [rowsSetelah] = await db.query(
                `SELECT barang_id, tipe, SUM(jumlah) as total FROM stok_opname_penyesuaian
                 WHERE tanggal > ? GROUP BY barang_id, tipe`,
                [thnEnd]
            );
            for (const r of rowsSetelah) {
                const map = r.tipe === 'masuk' ? masukSetelahMap : keluarSetelahMap;
                map[r.barang_id] = (map[r.barang_id] || 0) + Number(r.total);
            }
        } catch (e) {
            if (e.code !== 'ER_NO_SUCH_TABLE') throw e;
        }

        // --- Build merged header (2 rows) ---
        // Row 0: bulan names (merged across 3 sub-columns) + 4 static columns
        // Row 1: sub-column headers (Pembelian, Pemakaian, Saldo)
        const headerRow1 = ['Kode Barang', 'Nama Barang', 'Jenis', 'Kategori', 'Satuan'];
        const headerRow2 = ['', '', '', '', ''];
        const merges = [];

        for (let m = 1; m <= 12; m++) {
            const bln = bulanNama[m - 1];
            const idx = headerRow1.length; // current length before push
            headerRow1.push(bln, '', '');   // will be merged
            headerRow2.push('Pembelian', 'Pemakaian', 'Saldo');
            // Merge: row 0, columns idx to idx+2
            merges.push({
                s: { r: 0, c: idx },
                e: { r: 0, c: idx + 2 }
            });
        }

        const wsData = [headerRow1, headerRow2];

        // --- Data rows (using pre-fetched maps) ---
        for (const b of semuaBarang) {
            const row = [b.kode_barang || '', b.nama_barang, b.jenis || '', b.kategori || '', b.satuan];
            const stokSekarang = Number(b.saldo || 0);
            const totalMasukThnIni = Object.values(masukMap[b.id] || {}).reduce((s, v) => s + v, 0);
            const totalKeluarThnIni = Object.values(keluarMap[b.id] || {}).reduce((s, v) => s + v, 0);
            // Saldo awal tahun = stok sekarang - mutasi tahun ini + mutasi setelah tahun ini
            let saldoKumulatif = stokSekarang - totalMasukThnIni + totalKeluarThnIni
                - (masukSetelahMap[b.id] || 0) + (keluarSetelahMap[b.id] || 0);

            for (let m = 1; m <= 12; m++) {
                const pembelian = masukMap[b.id]?.[m] || 0;
                const pemakaian = keluarMap[b.id]?.[m] || 0;
                const saldoAkhir = saldoKumulatif + pembelian - pemakaian;
                row.push(pembelian, pemakaian, Math.max(0, saldoAkhir));
                saldoKumulatif = saldoAkhir;
            }
            wsData.push(row);
        }

        // --- Create sheet & apply styles ---
        const wb = XLSX.utils.book_new();
        const ws = XLSX.utils.aoa_to_sheet(wsData);

        // Style definitions
        const headerStyle = {
            fill: { fgColor: { rgb: 'B4D6E4' } },
            font: { bold: true, sz: 10, color: { rgb: '1F4E79' } },
            alignment: { horizontal: 'center', vertical: 'center', wrapText: true },
            border: {
                top: { style: 'medium', color: { rgb: '1F4E79' } },
                bottom: { style: 'thin', color: { rgb: '1F4E79' } },
                left: { style: 'thin', color: { rgb: '1F4E79' } },
                right: { style: 'thin', color: { rgb: '1F4E79' } },
            }
        };
        const subHeaderStyle = {
            fill: { fgColor: { rgb: 'D6E4F0' } },
            font: { bold: true, sz: 9, color: { rgb: '1F4E79' } },
            alignment: { horizontal: 'center', vertical: 'center' },
            border: {
                top: { style: 'thin', color: { rgb: '1F4E79' } },
                bottom: { style: 'thin', color: { rgb: '1F4E79' } },
                left: { style: 'thin', color: { rgb: '1F4E79' } },
                right: { style: 'thin', color: { rgb: '1F4E79' } },
            }
        };
        const dataCenter = {
            alignment: { horizontal: 'center', vertical: 'center' },
            border: {
                top: { style: 'thin', color: { rgb: 'D0D0D0' } },
                bottom: { style: 'thin', color: { rgb: 'D0D0D0' } },
                left: { style: 'thin', color: { rgb: 'D0D0D0' } },
                right: { style: 'thin', color: { rgb: 'D0D0D0' } },
            }
        };
        const dataLeft = {
            ...dataCenter,
            alignment: { horizontal: 'left', vertical: 'center' }
        };

        // Apply header row 1 styles (r=0)
        for (let c = 0; c < headerRow1.length; c++) {
            const ref = XLSX.utils.encode_cell({ r: 0, c });
            if (!ws[ref]) ws[ref] = { t: 's', v: wsData[0][c] ?? '' };
            ws[ref].s = headerStyle;
        }

        // Apply header row 2 styles (r=1)
        for (let c = 0; c < headerRow2.length; c++) {
            const ref = XLSX.utils.encode_cell({ r: 1, c });
            if (!ws[ref]) ws[ref] = { t: 's', v: wsData[1][c] ?? '' };
            ws[ref].s = subHeaderStyle;
        }

        // Apply data row styles (r >= 2)
        for (let r = 2; r < wsData.length; r++) {
            for (let c = 0; c < wsData[r].length; c++) {
                const ref = XLSX.utils.encode_cell({ r, c });
                if (!ws[ref]) ws[ref] = { t: 's', v: wsData[r][c] ?? '' };
                ws[ref].s = c < 5 ? dataLeft : dataCenter;
            }
        }

        // Merges for month headers
        ws['!merges'] = merges;

        // Row heights
        ws['!rows'] = [
            { hpx: 30 }, // header row 1
            { hpx: 22 }, // header row 2
        ];

        // Column widths
        const colWidths = [{ wch: 14 }, { wch: 32 }, { wch: 14 }, { wch: 14 }, { wch: 10 }];
        for (let m = 0; m < 12; m++) colWidths.push({ wch: 14 }, { wch: 12 }, { wch: 10 });
        ws['!cols'] = colWidths;

        XLSX.utils.book_append_sheet(wb, ws, 'Mutasi Stok');

        const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename=mutasi_stok_${thn}.xlsx`);
        res.send(buf);
    } catch (error) {
        console.error('Error export mutasi:', error);
        res.status(500).json({ success: false, message: 'Gagal export', error: pesanGalatAman(req, error) });
    }
});
router.post('/barang/import-xlsx', keycloakAuth, async (req, res) => {
    if (!hasRole(req, ['pic_gudang', 'admin', 'superadmin'])) {
        return res.status(403).json({ success: false, message: 'Akses ditolak' });
    }
    try {
        if (!XLSX) return res.status(500).json({ success: false, message: 'xlsx package tidak tersedia' });

        const { fileBase64 } = req.body;
        if (!fileBase64) return res.status(400).json({ success: false, message: 'File tidak ditemukan' });

        const buf = Buffer.from(fileBase64, 'base64');
        const wb = XLSX.read(buf, { type: 'buffer', cellDates: true });
        const sheetName = wb.SheetNames.includes('Template Import') ? 'Template Import' : wb.SheetNames[0];
        const ws = wb.Sheets[sheetName];
        if (!ws) return res.status(400).json({ success: false, message: 'File tidak memiliki sheet yang bisa dibaca' });

        // Terima header template (snake_case) ATAU label hasil Export
        const ALIAS = {
            kode_barang: ['kode_barang', 'Kode Barang', 'Kode'],
            nama_barang: ['nama_barang', 'Nama Barang', 'Nama'],
            jenis: ['jenis', 'Jenis'],
            kategori: ['kategori', 'Kategori'],
            satuan: ['satuan', 'Satuan'],
            saldo_awal: ['saldo_awal', 'Saldo Awal', 'Saldo', 'Stok', 'Stok Awal'],
        };
        const { rows, matched } = readRowsWithAliases(ws, ALIAS);

        const REQUIRED = ['kode_barang', 'nama_barang', 'jenis', 'satuan'];
        const missing = REQUIRED.filter(k => !matched.includes(k));
        if (missing.length > 0) {
            return res.status(400).json({
                success: false,
                message: 'Format header tidak dikenali. Gunakan template import atau file hasil Export dari aplikasi.',
                data: { success: 0, failed: 0, errors: [`Kolom wajib tidak ditemukan: ${missing.join(', ')}.`] },
            });
        }
        if (!rows || rows.length === 0) {
            return res.status(400).json({ success: false, message: 'File kosong atau tidak ada baris data' });
        }

        // Deteksi duplikat: kode_barang unik PER JENIS (case-insensitive)
        const keyOf = (jenis, kode) => `${normalizeStr(jenis).toLowerCase()}|${normalizeStr(kode).toLowerCase()}`;
        const [existingRows] = await db.query('SELECT jenis, kode_barang FROM barang_persediaan');
        const existingKeys = new Set((existingRows || []).map(r => keyOf(r.jenis, r.kode_barang)));
        const seenKeys = new Set();

        const username = getUsername(req);
        let success = 0, failed = 0;
        const errors = [];

        for (let i = 0; i < rows.length; i++) {
            const row = rows[i];
            const rowNum = i + 2;

            const kode_barang = normalizeKode(row.kode_barang);
            const nama_barang = normalizeStr(row.nama_barang);
            const jenis = normalizeStr(row.jenis);
            const satuan = normalizeStr(row.satuan);

            // Lewati baris kosong / baris catatan template
            if (!kode_barang && !nama_barang && !jenis) continue;
            if (looksLikeNote(kode_barang) || looksLikeNote(nama_barang)) continue;

            if (!kode_barang) { failed++; errors.push(`Baris ${rowNum}: kode_barang kosong`); continue; }
            if (!nama_barang) { failed++; errors.push(`Baris ${rowNum}: nama_barang kosong`); continue; }
            if (!jenis) { failed++; errors.push(`Baris ${rowNum}: jenis kosong (wajib untuk penomoran kode)`); continue; }
            if (!satuan) { failed++; errors.push(`Baris ${rowNum}: satuan kosong`); continue; }

            const key = keyOf(jenis, kode_barang);
            if (existingKeys.has(key)) {
                failed++;
                errors.push(`Baris ${rowNum}: Kode "${kode_barang}" untuk jenis "${jenis}" sudah ada (dilewati)`);
                continue;
            }
            if (seenKeys.has(key)) {
                failed++;
                errors.push(`Baris ${rowNum}: Kode "${kode_barang}" untuk jenis "${jenis}" duplikat di dalam file (dilewati)`);
                continue;
            }

            const saldoParsed = parseInt(normalizeStr(row.saldo_awal), 10);
            const saldo = Number.isNaN(saldoParsed) ? 0 : saldoParsed;

            try {
                await db.query(
                    'INSERT INTO barang_persediaan (kode_barang, nama_barang, jenis, kategori, satuan, saldo, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
                    [kode_barang, nama_barang, jenis, normalizeStr(row.kategori), satuan, saldo, username]
                );
                seenKeys.add(key);
                success++;
            } catch (e) {
                failed++;
                errors.push(`Baris ${rowNum}: ${e.message}`);
            }
        }

        console.log(`✅ Import barang persediaan by ${username}: ${success} berhasil, ${failed} gagal`);
        res.json({ success: true, message: `${success} berhasil, ${failed} gagal`, data: { success, failed, errors } });
    } catch (error) {
        console.error('Error import xlsx:', error);
        res.status(500).json({ success: false, message: 'Gagal import file', error: pesanGalatAman(req, error) });
    }
});

// POST create barang persediaan
router.post('/barang', keycloakAuth, async (req, res) => {
    if (!hasRole(req, ['pic_gudang', 'admin', 'superadmin', 'kabag_tu'])) {
        return res.status(403).json({ success: false, message: 'Akses ditolak' });
    }
    try {
        const { kode_barang, nama_barang, jenis, kategori, satuan, saldo_awal } = req.body;
        const kode = normalizeKode(kode_barang);
        const jenisFinal = normalizeStr(jenis);
        if (!kode) {
            return res.status(400).json({ success: false, message: 'Kode barang wajib diisi' });
        }
        if (!nama_barang || !satuan) {
            return res.status(400).json({ success: false, message: 'Nama barang dan satuan wajib diisi' });
        }
        if (!jenisFinal) {
            return res.status(400).json({ success: false, message: 'Jenis wajib diisi (kode barang dinomori per jenis)' });
        }
        const konflik = await findKodeConflict(jenisFinal, kode);
        if (konflik) {
            return res.status(400).json({
                success: false,
                message: `Kode "${kode}" sudah dipakai jenis "${jenisFinal}" oleh barang "${konflik.nama_barang}"`,
            });
        }
        const saldo = parseInt(saldo_awal) || 0;
        const username = getUsername(req);
        const [result] = await db.query(
            'INSERT INTO barang_persediaan (kode_barang, nama_barang, jenis, kategori, satuan, saldo, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [kode, nama_barang, jenisFinal, kategori || '', satuan, saldo, username]
        );
        res.json({ success: true, data: { id: result.insertId, kode_barang: kode }, message: 'Barang berhasil ditambahkan' });
    } catch (error) {
        console.error('Error create barang:', error);
        if (error.code === 'ER_DUP_ENTRY') {
            return res.status(400).json({ success: false, message: 'Kode barang sudah dipakai untuk jenis ini' });
        }
        res.status(500).json({ success: false, message: 'Gagal menambah barang', error: pesanGalatAman(req, error) });
    }
});

// PUT update barang persediaan
router.put('/barang/:id', keycloakAuth, async (req, res) => {
    if (!hasRole(req, ['pic_gudang', 'admin', 'superadmin', 'kabag_tu'])) {
        return res.status(403).json({ success: false, message: 'Akses ditolak' });
    }
    try {
        const { id } = req.params;
        const { kode_barang, nama_barang, jenis, kategori, satuan } = req.body;
        const kode = normalizeKode(kode_barang);
        const jenisFinal = normalizeStr(jenis);
        if (!kode) {
            return res.status(400).json({ success: false, message: 'Kode barang wajib diisi' });
        }
        if (!nama_barang || !satuan) {
            return res.status(400).json({ success: false, message: 'Nama barang dan satuan wajib diisi' });
        }
        if (!jenisFinal) {
            return res.status(400).json({ success: false, message: 'Jenis wajib diisi (kode barang dinomori per jenis)' });
        }
        const konflik = await findKodeConflict(jenisFinal, kode, id);
        if (konflik) {
            return res.status(400).json({
                success: false,
                message: `Kode "${kode}" sudah dipakai jenis "${jenisFinal}" oleh barang "${konflik.nama_barang}"`,
            });
        }
        await db.query(
            'UPDATE barang_persediaan SET kode_barang=?, nama_barang=?, jenis=?, kategori=?, satuan=? WHERE id=?',
            [kode, nama_barang, jenisFinal, kategori || '', satuan, id]
        );
        res.json({ success: true, message: 'Barang berhasil diupdate' });
    } catch (error) {
        console.error('Error update barang:', error);
        if (error.code === 'ER_DUP_ENTRY') {
            return res.status(400).json({ success: false, message: 'Kode barang sudah dipakai untuk jenis ini' });
        }
        res.status(500).json({ success: false, message: 'Gagal update barang', error: pesanGalatAman(req, error) });
    }
});

// DELETE barang persediaan
router.delete('/barang/:id', keycloakAuth, async (req, res) => {
    if (!hasRole(req, ['pic_gudang', 'admin', 'superadmin'])) {
        return res.status(403).json({ success: false, message: 'Akses ditolak' });
    }
    try {
        const { id } = req.params;
        await db.query('DELETE FROM barang_persediaan WHERE id=?', [id]);
        res.json({ success: true, message: 'Barang berhasil dihapus' });
    } catch (error) {
        console.error('Error delete barang:', error);
        res.status(500).json({ success: false, message: 'Gagal hapus barang', error: pesanGalatAman(req, error) });
    }
});

// ========== BARANG MASUK (User Gudang upload kuitansi → Kabag TU approve) ==========

// GET all barang masuk
router.get('/barang-masuk', keycloakAuth, async (req, res) => {
    try {
        const { search, status, page = 1, limit = 10 } = req.query;
        const offset = (page - 1) * limit;

        // Filter dinamis: pencarian teks (nama/kode barang, nota, pengaju, catatan) + status
        let whereClause = ' WHERE 1=1';
        const params = [];
        if (search) {
            whereClause += ' AND (bp.nama_barang LIKE ? OR bp.kode_barang LIKE ? OR bm.kuitansi_url LIKE ? OR bm.created_by LIKE ? OR bm.catatan LIKE ?)';
            const s = `%${search}%`;
            params.push(s, s, s, s, s);
        }
        if (status) {
            whereClause += ' AND bm.status = ?';
            params.push(status);
        }

        const [countResult] = await db.query(`
            SELECT COUNT(*) as total
            FROM barang_masuk bm
            LEFT JOIN barang_persediaan bp ON bm.barang_id = bp.id
            ${whereClause}
        `, params);
        const total = countResult[0]?.total || 0;

        const [rows] = await db.query(`
            SELECT bm.*, bp.kode_barang, bp.nama_barang, bp.satuan
            FROM barang_masuk bm
            LEFT JOIN barang_persediaan bp ON bm.barang_id = bp.id
            ${whereClause}
            ORDER BY bm.created_at DESC
            LIMIT ? OFFSET ?
        `, [...params, parseInt(limit), parseInt(offset)]);
        res.json({
            success: true,
            data: rows,
            total,
            pagination: {
                currentPage: parseInt(page),
                perPage: parseInt(limit),
                total,
                totalPages: Math.ceil(total / limit) || 1
            }
        });
    } catch (error) {
        console.error('Error fetch barang masuk:', error);
        res.status(500).json({ success: false, message: 'Gagal mengambil data', error: pesanGalatAman(req, error) });
    }
});

// POST create barang masuk (user gudang) — LANGSUNG TAMBAH STOK
router.post('/barang-masuk', keycloakAuth, async (req, res) => {
    if (!hasRole(req, ['pic_gudang', 'admin', 'superadmin'])) {
        return res.status(403).json({ success: false, message: 'Akses ditolak. Hanya pic_gudang yang dapat menambah barang masuk.' });
    }
    const conn = await db.pool.getConnection();
    try {
        await conn.beginTransaction();
        const { barang_id, jumlah, kuitansi_url, foto_url, catatan, tanggal_pembelian } = req.body;
        if (!barang_id || !jumlah || !kuitansi_url) {
            await conn.rollback(); conn.release();
            return res.status(400).json({ success: false, message: 'Barang, jumlah, dan kuitansi wajib diisi' });
        }
        const username = getUsername(req);
        // Insert record
        await conn.query(
            'INSERT INTO barang_masuk (barang_id, jumlah, kuitansi_url, foto_url, catatan, status, created_by, tanggal_pembelian) VALUES (?, ?, ?, ?, ?, "disetujui", ?, ?)',
            [barang_id, jumlah, kuitansi_url, foto_url || '', catatan || '', username, tanggal_pembelian || null]
        );
        // Langsung tambah stok
        await conn.query('UPDATE barang_persediaan SET saldo = saldo + ? WHERE id=?', [jumlah, barang_id]);
        await conn.commit();
        res.json({ success: true, message: 'Barang masuk berhasil, stok bertambah' });
    } catch (error) {
        await conn.rollback();
        console.error('Error create barang masuk:', error);
        res.status(500).json({ success: false, message: 'Gagal mencatat barang masuk', error: pesanGalatAman(req, error) });
    } finally {
        conn.release();
    }
});

// POST batch barang masuk (satu nota untuk banyak barang) — LANGSUNG TAMBAH STOK
router.post('/barang-masuk/batch', keycloakAuth, async (req, res) => {
    if (!hasRole(req, ['pic_gudang', 'admin', 'superadmin'])) {
        return res.status(403).json({ success: false, message: 'Akses ditolak. Hanya pic_gudang yang dapat menambah barang masuk.' });
    }
    const conn = await db.pool.getConnection();
    try {
        await conn.beginTransaction();
        const { kuitansi_url, foto_url, items, catatan_global, tanggal_pembelian } = req.body;
        if (!kuitansi_url || !items || !Array.isArray(items) || items.length === 0) {
            await conn.rollback(); conn.release();
            return res.status(400).json({ success: false, message: 'Kuitansi dan daftar barang wajib diisi' });
        }
        const username = getUsername(req);
        let inserted = 0;
        for (const item of items) {
            if (!item.barang_id || !item.jumlah) continue;
            await conn.query(
                'INSERT INTO barang_masuk (barang_id, jumlah, kuitansi_url, foto_url, catatan, status, created_by, tanggal_pembelian) VALUES (?, ?, ?, ?, ?, "disetujui", ?, ?)',
                [item.barang_id, item.jumlah, kuitansi_url, foto_url || '', item.catatan || catatan_global || '', username, tanggal_pembelian || null]
            );
            // Langsung tambah stok
            await conn.query('UPDATE barang_persediaan SET saldo = saldo + ? WHERE id=?', [item.jumlah, item.barang_id]);
            inserted++;
        }
        await conn.commit();
        res.json({ success: true, message: `${inserted} barang masuk berhasil, stok bertambah`, data: { inserted } });
    } catch (error) {
        await conn.rollback();
        console.error('Error batch barang masuk:', error);
        res.status(500).json({ success: false, message: 'Gagal', error: pesanGalatAman(req, error) });
    } finally {
        conn.release();
    }
});

// GET download gabungan nota/kuitansi + foto barang masuk -> SATU file PDF
router.get('/barang-masuk/merge', keycloakAuth, async (req, res) => {
    try {
        const { nota, foto } = req.query;
        const urls = [nota, foto].filter(Boolean);
        if (urls.length === 0) {
            return res.status(400).json({ success: false, message: 'Parameter nota/foto wajib diisi' });
        }
        const names = urls.map(u => safeFileName(u)).filter(Boolean);
        const files = names.map(n => findUpload(n)).filter(Boolean);
        if (files.length === 0) {
            return res.status(404).json({
                success: false,
                message: `File lampiran tidak ditemukan di server: ${names.join(', ') || '-'}`
            });
        }
        const pdf = await mergeFilesToPdf(files);
        const today = new Date().toISOString().slice(0, 10);
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="lampiran-barang-masuk-${today}.pdf"`);
        res.send(pdf);
    } catch (error) {
        console.error('Error merge barang masuk:', error);
        res.status(500).json({ success: false, message: 'Gagal menggabungkan lampiran', error: pesanGalatAman(req, error) });
    }
});

// PUT approve semua barang masuk berdasarkan kuitansi_url (batch approve)
router.put('/barang-masuk/approve-batch', keycloakAuth, async (req, res) => {
    if (!hasRole(req, ['kabag_tu', 'admin', 'superadmin'])) {
        return res.status(403).json({ success: false, message: 'Akses ditolak. Hanya kabag_tu yang dapat approve.' });
    }
    const conn = await db.pool.getConnection();
    try {
        await conn.beginTransaction();
        const { kuitansi_url } = req.body;
        if (!kuitansi_url) { await conn.rollback(); conn.release(); return res.status(400).json({ success: false, message: 'kuitansi_url wajib diisi' }); }

        // Get all pending items with this kuitansi_url
        const [rows] = await conn.query('SELECT * FROM barang_masuk WHERE kuitansi_url=? AND status="diajukan"', [kuitansi_url]);
        if (rows.length === 0) { await conn.rollback(); conn.release(); return res.status(404).json({ success: false, message: 'Tidak ada barang yang menunggu approve untuk nota ini' }); }

        // Update all to approved
        await conn.query(
            'UPDATE barang_masuk SET status="disetujui" WHERE kuitansi_url=? AND status="diajukan"',
            [kuitansi_url]
        );

        // Add stock for each item
        for (const row of rows) {
            await conn.query('UPDATE barang_persediaan SET saldo = saldo + ? WHERE id=?', [row.jumlah, row.barang_id]);
        }

        await conn.commit();
        res.json({ success: true, message: `${rows.length} barang disetujui, stok bertambah` });
    } catch (error) {
        await conn.rollback();
        console.error('Error batch approve:', error);
        res.status(500).json({ success: false, message: 'Gagal approve batch', error: pesanGalatAman(req, error) });
    } finally {
        conn.release();
    }
});

// PUT approve barang masuk (Kabag TU) — single item
router.put('/barang-masuk/:id/approve', keycloakAuth, async (req, res) => {
    if (!hasRole(req, ['kabag_tu', 'admin', 'superadmin'])) {
        return res.status(403).json({ success: false, message: 'Akses ditolak. Hanya kabag_tu yang dapat approve.' });
    }
    const conn = await db.pool.getConnection();
    try {
        await conn.beginTransaction();
        const { id } = req.params;

        // Get barang masuk data
        const [rows] = await conn.query('SELECT * FROM barang_masuk WHERE id=?', [id]);
        if (rows.length === 0) { await conn.rollback(); conn.release(); return res.status(404).json({ success: false, message: 'Data tidak ditemukan' }); }

        // Update status barang_masuk
        await conn.query(
            'UPDATE barang_masuk SET status="disetujui" WHERE id=?',
            [id]
        );

        // Tambah saldo barang_persediaan
        await conn.query(
            'UPDATE barang_persediaan SET saldo = saldo + ? WHERE id=?',
            [rows[0].jumlah, rows[0].barang_id]
        );

        await conn.commit();
        res.json({ success: true, message: 'Barang masuk disetujui, stok bertambah' });
    } catch (error) {
        await conn.rollback();
        console.error('Error approve barang masuk:', error);
        res.status(500).json({ success: false, message: 'Gagal approve', error: pesanGalatAman(req, error) });
    } finally {
        conn.release();
    }
});

// PUT tolak barang masuk
router.put('/barang-masuk/:id/tolak', keycloakAuth, async (req, res) => {
    if (!hasRole(req, ['kabag_tu', 'admin', 'superadmin'])) {
        return res.status(403).json({ success: false, message: 'Akses ditolak' });
    }
    try {
        const { id } = req.params;
        const { alasan } = req.body;
        await db.query('UPDATE barang_masuk SET status="ditolak", catatan=CONCAT(catatan, ?) WHERE id=?',
            [` | Ditolak: ${alasan || ''}`, id]);
        res.json({ success: true, message: 'Barang masuk ditolak' });
    } catch (error) {
        console.error('Error tolak barang masuk:', error);
        res.status(500).json({ success: false, message: 'Gagal', error: pesanGalatAman(req, error) });
    }
});

// ========== PERMINTAAN BARANG (PIC Persediaan request → Katim → Kabag → PIC Gudang deliver) ==========

// GET all permintaan — grouped by group_id
// Data dibatasi per role & identitas:
//  - PIC Persediaan : hanya permintaan miliknya sendiri (requested_by)
//  - Katim          : hanya yang dikirim ke dirinya (katim_id)
//  - PIC Gudang / Kabag TU / Admin : melihat semua
router.get('/permintaan', keycloakAuth, async (req, res) => {
    try {
        const username = getUsername(req);
        const userId = req.user?.user_id || req.user?.id || req.user?.sub || '';

        const isAdmin = hasRole(req, ['admin', 'superadmin']);
        const isPicGudang = hasRole(req, ['pic_gudang']);
        const isKabagTu = hasRole(req, ['kabag_tu']);
        const isKatim = hasRole(req, ['katim']);

        let whereClause = ' WHERE 1=1';
        const params = [];
        if (!isAdmin && !isPicGudang && !isKabagTu) {
            if (isKatim) {
                // Katim hanya melihat permintaan yang dikirim ke dirinya
                whereClause += ' AND p.katim_id = ?';
                params.push(userId);
            } else {
                // PIC Persediaan (dan role lain): hanya permintaan miliknya sendiri
                whereClause += ' AND p.requested_by = ?';
                params.push(username);
            }
        }

        const [rows] = await db.query(`
            SELECT p.*, bp.kode_barang, bp.nama_barang, bp.satuan
            FROM permintaan_barang p
            LEFT JOIN barang_persediaan bp ON p.barang_id = bp.id
            ${whereClause}
            ORDER BY p.created_at DESC
        `, params);

        // Group by group_id.
        // Metadata grup diambil dari nilai non-kosong baris mana pun: baris yang
        // ditolak tidak menyimpan delivered_by / delivered_at / approved_kabag_by,
        // sehingga TTD bisa hilang bila baris ditolak menjadi baris pertama.
        const FIELDS_GRUP = [
            'nomor_dokumen', 'fungsi', 'tanggal_permintaan', 'requested_by',
            'katim_id', 'katim_nama', 'approved_katim_by', 'approved_katim_at',
            'approved_kabag_by', 'approved_kabag_at', 'delivered_by', 'delivered_at',
            'created_at',
        ];
        const groups = {};
        for (const r of rows) {
            const gid = r.group_id || `sg-${r.id}`;
            if (!groups[gid]) {
                groups[gid] = { group_id: gid, status: r.status, catatan: null, items: [] };
            }
            const g = groups[gid];
            for (const f of FIELDS_GRUP) {
                const v = r[f];
                if ((g[f] === null || g[f] === undefined || g[f] === '') && v !== null && v !== undefined && v !== '') {
                    g[f] = v;
                }
            }
            // Catatan grup: utamakan baris yang tidak ditolak, agar alasan
            // penolakan per item tidak tampil sebagai catatan grup.
            if (r.catatan) {
                if (r.status !== 'ditolak') g.catatan = r.catatan;
                else if (!g.catatan) g.catatan = r.catatan;
            }
            g.items.push({
                id: r.id,
                barang_id: r.barang_id,
                kode_barang: r.kode_barang,
                nama_barang: r.nama_barang,
                jumlah: r.jumlah,
                jumlah_diminta: r.jumlah_diminta,
                satuan: r.satuan,
                catatan_item: r.catatan,
                status: r.status
            });
        }

        // Derive group status from all items + summary counts
        for (const gid of Object.keys(groups)) {
            const group = groups[gid];
            group.fungsi = group.fungsi || 'Tata Usaha';
            const itemStatuses = group.items.map(i => i.status);
            const uniqueStatuses = [...new Set(itemStatuses)];
            group.diserahkan_count = itemStatuses.filter(s => s === 'diserahkan').length;
            group.ditolak_count = itemStatuses.filter(s => s === 'ditolak').length;
            if (uniqueStatuses.length > 1) {
                // Jika ada item yang sudah disetujui Kabag TU, proses untuk item tsb sudah selesai
                // → grup dianggap sudah disetujui (bukan lagi "menunggu persetujuan"), walau ada item ditolak.
                if (itemStatuses.some(s => s === 'disetujui_kabag')) {
                    group.status = 'disetujui_kabag';
                } else {
                    group.status = 'diserahkan_sebagian';
                }
            }
        }

        res.json({
            success: true,
            data: Object.values(groups),
            total: Object.keys(groups).length
        });
    } catch (error) {
        console.error('Error fetch permintaan:', error);
        res.status(500).json({ success: false, message: 'Gagal mengambil data', error: pesanGalatAman(req, error) });
    }
});

// POST create permintaan (PIC Persediaan) — multiple items in one group (max 10)
const MAX_PERMINTAAN_ITEMS = 10;
const FUNGSI_PERMINTAAN = [
    'Tata Usaha', 'Penindakan', 'Pemeriksaan', 'Infokom',
    'Lab Pangan', 'Lab Mikro', 'Lab Terano',
];
router.post('/permintaan', keycloakAuth, async (req, res) => {
    if (!hasRole(req, ['pic_persediaan', 'admin', 'superadmin'])) {
        return res.status(403).json({ success: false, message: 'Akses ditolak. Hanya pic_persediaan yang dapat request barang.' });
    }
    try {
        const { items, catatan, tanggal } = req.body;
        const fungsi = FUNGSI_PERMINTAAN.includes(req.body.fungsi) ? req.body.fungsi : 'Tata Usaha';
        if (!items || !Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ success: false, message: 'Minimal 1 item barang harus dipilih' });
        }
        if (items.length > MAX_PERMINTAAN_ITEMS) {
            return res.status(400).json({ success: false, message: `Maksimal ${MAX_PERMINTAAN_ITEMS} item barang per permintaan` });
        }
        const username = getUsername(req);
        const { randomUUID: uuidv4 } = require('crypto');
        const groupId = uuidv4();
        const tgl = tanggal || new Date().toISOString().split('T')[0];

        // Cek stok untuk setiap item
        for (const item of items) {
            if (!item.barang_id) continue;
            const [barang] = await db.query('SELECT saldo, kode_barang, nama_barang FROM barang_persediaan WHERE id=?', [item.barang_id]);
            if (barang.length === 0) {
                return res.status(400).json({ success: false, message: `Barang ID ${item.barang_id} tidak ditemukan` });
            }
            const stok = Number(barang[0].saldo);
            const minta = Number(item.jumlah);
            const label = `${barang[0].kode_barang || ''} ${barang[0].nama_barang}`.trim();
            if (!Number.isFinite(minta) || minta <= 0) {
                return res.status(400).json({ success: false, message: `Jumlah permintaan "${label}" harus lebih dari 0` });
            }
            if (stok <= 0) {
                return res.status(400).json({ success: false, message: `"${label}" stok habis (0), tidak bisa diajukan` });
            }
            if (minta > stok) {
                return res.status(400).json({ success: false, message: `"${label}" stok tersisa ${stok}, tidak mencukupi permintaan ${minta}` });
            }
        }

        const results = [];
        // Nomor dokumen SPB/SBBK baru dialokasikan saat barang diserahkan (lihat
        // alokasiNomorDokumen), karena urutannya mengikuti tanggal serah.
        for (const item of items) {
            if (!item.barang_id) continue;
            const minta = Number(item.jumlah);
            const [result] = await db.query(
                'INSERT INTO permintaan_barang (group_id, fungsi, tanggal_permintaan, barang_id, jumlah, jumlah_diminta, catatan, status, requested_by) VALUES (?, ?, ?, ?, ?, ?, ?, "draft", ?)',
                [groupId, fungsi, tgl, item.barang_id, minta, minta, item.catatan || catatan || '', username]
            );
            results.push(result.insertId);
        }
        res.json({ success: true, data: { group_id: groupId, ids: results }, message: `Permintaan ${results.length} item disimpan sebagai draft` });
    } catch (error) {
        console.error('Error create permintaan:', error);
        res.status(500).json({ success: false, message: 'Gagal membuat permintaan', error: pesanGalatAman(req, error) });
    }
});

// PUT kirim ke katim — update all items in a group
router.put('/permintaan/:groupId/kirim-ke-katim', keycloakAuth, async (req, res) => {
    try {
        // Perbaikan PT-04: sebelumnya siapa pun yang punya token dapat mengirim
        // permintaan milik unit lain ke Katim mana pun. Sekarang dibatasi pada
        // peran pengelola persediaan, dan Katim tujuan harus berperan katim.
        if (!hasRole(req, ['pic_gudang', 'pic_persediaan', 'admin', 'superadmin', 'admin_pemeliharaan'])) {
            return res.status(403).json({ success: false, message: 'Akses ditolak. Peran Anda tidak berhak mengirim permintaan.' });
        }

        const { groupId } = req.params;
        const { katim_id, katim_nama } = req.body;
        if (!katim_id) return res.status(400).json({ success: false, message: 'Pilih Katim terlebih dahulu' });

        // Count items in group
        const [items] = await db.query('SELECT COUNT(*) as cnt FROM permintaan_barang WHERE group_id=?', [groupId]);
        if (items.length === 0 || items[0].cnt === 0) {
            return res.status(404).json({ success: false, message: 'Group permintaan tidak ditemukan' });
        }

        await db.query(
            'UPDATE permintaan_barang SET katim_id=?, katim_nama=?, status="menunggu_katim" WHERE group_id=? AND (status="draft" OR status="diajukan")',
            [katim_id, katim_nama || '', groupId]
        );
        // Notif ke Katim
        await createNotif(katim_id, 'katim', 'Permintaan Barang Baru',
            `Ada permintaan barang dari ${getUsername(req)} yang perlu disetujui`, `/persediaan`);
        // Notif ke Kabag TU & PIC Persediaan (permohonan masuk)
        await createNotif('', 'kabag_tu', 'Permohonan Barang Masuk',
            `Ada permohonan barang baru dari ${getUsername(req)} yang menunggu persetujuan`, `/persediaan`);
        await createNotif('', 'pic_persediaan', 'Permohonan Barang Masuk',
            `Permohonan barang telah dikirim ke Katim untuk disetujui`, `/persediaan`);
        res.json({ success: true, message: `Permintaan dikirim ke ${katim_nama || 'Katim'}` });
    } catch (error) {
        console.error('Error kirim ke katim:', error);
        res.status(500).json({ success: false, message: 'Gagal', error: pesanGalatAman(req, error) });
    }
});

// PUT approve katim — approve all items in a group
router.put('/permintaan/:groupId/approve-katim', keycloakAuth, async (req, res) => {
    if (!hasRole(req, ['katim', 'admin', 'superadmin'])) {
        return res.status(403).json({ success: false, message: 'Akses ditolak. Hanya katim yang dapat approve.' });
    }
    try {
        const { groupId } = req.params;
        const username = getUsername(req);

        // Validasi kepemilikan: Katim tidak boleh menyetujui permintaan Katim lain.
        const [cek] = await db.query(
            'SELECT katim_id FROM permintaan_barang WHERE group_id=? LIMIT 1',
            [groupId]
        );
        const errKatim = cekKatimPemilik(req, cek[0]?.katim_id);
        if (errKatim) {
            return res.status(403).json({ success: false, message: errKatim });
        }

        await db.query(
            'UPDATE permintaan_barang SET status="disetujui_katim", approved_katim_by=?, approved_katim_at=NOW() WHERE group_id=? AND (status="diajukan" OR status="menunggu_katim")',
            [username, groupId]
        );
        await createNotif('', 'pic_gudang', 'Permintaan Disetujui Katim',
            `Permintaan barang telah disetujui oleh Katim, menunggu verifikasi & penyerahan PIC Gudang`, `/persediaan`);
        res.json({ success: true, message: 'Disetujui Katim, menunggu verifikasi PIC Gudang' });
    } catch (error) {
        console.error('Error approve katim:', error);
        res.status(500).json({ success: false, message: 'Gagal', error: pesanGalatAman(req, error) });
    }
});

// PUT approve kabag — approve all items in a group
router.put('/permintaan/:groupId/approve-kabag', keycloakAuth, async (req, res) => {
    if (!hasRole(req, ['kabag_tu', 'admin', 'superadmin'])) {
        return res.status(403).json({ success: false, message: 'Akses ditolak. Hanya kabag_tu yang dapat approve.' });
    }
    try {
        const { groupId } = req.params;
        const username = getUsername(req);
        await db.query(
            'UPDATE permintaan_barang SET status="disetujui_kabag", approved_kabag_by=?, approved_kabag_at=NOW() WHERE group_id=? AND (status="diserahkan" OR status="diserahkan_sebagian")',
            [username, groupId]
        );
        await createNotif('', 'pic_persediaan', 'Permintaan Selesai',
            `Permintaan barang telah disetujui Kabag TU dan dinyatakan selesai`, `/persediaan`);
        res.json({ success: true, message: 'Disetujui Kabag TU, permintaan selesai' });
    } catch (error) {
        console.error('Error approve kabag:', error);
        res.status(500).json({ success: false, message: 'Gagal', error: pesanGalatAman(req, error) });
    }
});

// Nomor dokumen SPB/SBBK: MM + urut 3 digit, reset tiap bulan (mis. 10001).
// Urutan mengikuti tanggal barang diserahkan (bukan tanggal permintaan), sehingga
// nomor dialokasikan saat penyerahan pertama sebuah grup. Nomor milik grup yang
// belum pernah diserahkan diabaikan agar tidak menggeser urutan.
const alokasiNomorDokumen = async (conn, groupId, acuanTanggal) => {
    const [blnRows] = await conn.query("SELECT DATE_FORMAT(?, '%m') AS bln", [acuanTanggal]);
    const bulan = blnRows[0].bln;
    const [mxRows] = await conn.query(
        `SELECT COALESCE(MAX(CAST(SUBSTRING(nomor_dokumen, 3) AS UNSIGNED)), 0) AS maxseq
         FROM permintaan_barang
         WHERE LEFT(nomor_dokumen, 2) = ?
           AND delivered_at IS NOT NULL
           AND (group_id IS NULL OR group_id <> ?)`,
        [bulan, groupId]
    );
    const nomor = `${bulan}${String(Number(mxRows[0].maxseq) + 1).padStart(3, '0')}`;
    await conn.query('UPDATE permintaan_barang SET nomor_dokumen=? WHERE group_id=?', [nomor, groupId]);
    return nomor;
};

// POST proses-items (PIC Gudang) — serahkan per item, bisa koreksi jumlah & tolak per item
router.post('/permintaan/:groupId/proses-items', keycloakAuth, async (req, res) => {
    if (!hasRole(req, ['pic_gudang', 'admin', 'superadmin'])) {
        return res.status(403).json({ success: false, message: 'Akses ditolak. Hanya pic_gudang yang dapat memproses.' });
    }
    const conn = await db.pool.getConnection();
    try {
        await conn.beginTransaction();
        const { groupId } = req.params;
        const { items } = req.body; // [{id, jumlah_serahkan, ditolak, alasan}]
        const username = getUsername(req);

        if (!items || !Array.isArray(items) || items.length === 0) {
            await conn.rollback(); conn.release();
            return res.status(400).json({ success: false, message: 'Tidak ada item yang diproses' });
        }

        let serahCount = 0, tolakCount = 0;

        // Apakah grup ini sudah pernah diserahkan sebelumnya? Bila belum, nomor
        // dokumen dialokasikan berdasarkan penyerahan kali ini.
        const [serahSebelumnya] = await conn.query(
            'SELECT COUNT(*) AS cnt FROM permintaan_barang WHERE group_id=? AND delivered_at IS NOT NULL',
            [groupId]
        );
        const sudahAdaSerahan = Number(serahSebelumnya[0].cnt) > 0;

        for (const item of items) {
            // Ambil data permintaan & stok
            const [rows] = await conn.query('SELECT p.*, bp.saldo as stok_tersedia, bp.nama_barang FROM permintaan_barang p LEFT JOIN barang_persediaan bp ON p.barang_id = bp.id WHERE p.id=? AND p.group_id=?', [item.id, groupId]);
            if (rows.length === 0) continue;
            const p = rows[0];

            if (item.ditolak) {
                // Tolak item
                await conn.query(
                    'UPDATE permintaan_barang SET status="ditolak", catatan=CONCAT(IFNULL(catatan,""), ?) WHERE id=?',
                    [` | Ditolak oleh ${username}: ${item.alasan || 'Stok tidak tersedia'}`, item.id]
                );
                tolakCount++;
            } else {
                // Serahkan dengan jumlah yang sudah dikoreksi. Data lama bisa
                // menyimpan jumlah permintaan negatif; bila demikian, batas
                // penyerahan memakai stok agar PIC gudang tetap bisa mengoreksi.
                const diminta = Math.max(0, Number(p.jumlah) || 0);
                const stokTersedia = Math.max(0, Number(p.stok_tersedia) || 0);
                const dimintaSerah = Math.max(0, Number(item.jumlah_serahkan) || 0);
                const batasSerah = diminta > 0 ? Math.min(diminta, stokTersedia) : stokTersedia;
                const jumlahSerah = Math.min(dimintaSerah, batasSerah);
                if (jumlahSerah <= 0) {
                    // Jika setelah koreksi jadi 0, anggap ditolak
                    await conn.query(
                        'UPDATE permintaan_barang SET status="ditolak", catatan=CONCAT(IFNULL(catatan,""), ?) WHERE id=?',
                        [` | Ditolak oleh ${username}: Stok tidak mencukupi`, item.id]
                    );
                    tolakCount++;
                    continue;
                }

                // Update jumlah & status. Normalisasi juga jumlah_diminta bila
                // nilainya tidak valid (mis. negatif) agar cetak SPB/SBBK tidak
                // menampilkan angka minus.
                await conn.query(
                    'UPDATE permintaan_barang SET jumlah=?, jumlah_diminta=CASE WHEN jumlah_diminta IS NULL OR jumlah_diminta <= 0 THEN ? ELSE jumlah_diminta END, status="diserahkan", delivered_by=?, delivered_at=NOW() WHERE id=?',
                    [jumlahSerah, jumlahSerah, username, item.id]
                );

                // Kurangi stok
                await conn.query(
                    'UPDATE barang_persediaan SET saldo = saldo - ? WHERE id=?',
                    [jumlahSerah, p.barang_id]
                );

                serahCount++;
            }
        }

        // Nomor dokumen mengikuti tanggal serah: alokasikan pada penyerahan pertama
        // (atau bila data lama belum punya nomor).
        if (serahCount > 0) {
            const [grupRows] = await conn.query(
                'SELECT MIN(delivered_at) AS tgl_serah, MAX(nomor_dokumen) AS nomor FROM permintaan_barang WHERE group_id=?',
                [groupId]
            );
            if (!sudahAdaSerahan || !grupRows[0].nomor) {
                await alokasiNomorDokumen(conn, groupId, grupRows[0].tgl_serah);
            }
        }

        await conn.commit();
        const msgParts = [];
        if (serahCount > 0) msgParts.push(`${serahCount} item diserahkan`);
        if (tolakCount > 0) msgParts.push(`${tolakCount} item ditolak`);
        if (serahCount > 0) {
            await createNotif('', 'kabag_tu', 'Barang Telah Diserahkan',
                `Barang telah diserahkan oleh PIC Gudang, menunggu persetujuan akhir Kabag TU`, `/persediaan`);
        }
        res.json({ success: true, message: msgParts.join(', ') + (serahCount > 0 ? ', stok berkurang' : '') });
    } catch (error) {
        await conn.rollback();
        console.error('Error proses items:', error);
        res.status(500).json({ success: false, message: 'Gagal memproses', error: pesanGalatAman(req, error) });
    } finally {
        conn.release();
    }
});

// DELETE all items in a permintaan group (only if all draft)
router.delete('/permintaan/:groupId', keycloakAuth, async (req, res) => {
    try {
        // Perbaikan PT-04: sebelumnya hanya status draft yang diperiksa, sehingga
        // siapa pun yang punya token dapat menghapus draft permintaan unit lain.
        // Sekarang dibatasi pada peran pengelola persediaan.
        if (!hasRole(req, ['pic_gudang', 'pic_persediaan', 'admin', 'superadmin', 'admin_pemeliharaan'])) {
            return res.status(403).json({ success: false, message: 'Akses ditolak. Peran Anda tidak berhak menghapus permintaan.' });
        }

        const { groupId } = req.params;
        const [rows] = await db.query('SELECT status FROM permintaan_barang WHERE group_id=?', [groupId]);
        if (rows.length === 0) return res.status(404).json({ success: false, message: 'Data tidak ditemukan' });
        const allDraft = rows.every(r => r.status === 'draft');
        if (!allDraft) return res.status(400).json({ success: false, message: 'Hanya draft yang bisa dihapus' });
        await db.query('DELETE FROM permintaan_barang WHERE group_id=?', [groupId]);
        res.json({ success: true, message: 'Permintaan dihapus' });
    } catch (error) {
        console.error('Error delete permintaan:', error);
        res.status(500).json({ success: false, message: 'Gagal', error: pesanGalatAman(req, error) });
    }
});

// PUT tolak permintaan — group level, all items
router.put('/permintaan/:groupId/tolak', keycloakAuth, async (req, res) => {
    try {
        const { groupId } = req.params;
        const { alasan } = req.body;
        const username = getUsername(req);

        // Tolak di tahap Katim juga dibatasi ke pemiliknya (dalam satu UI dengan approve).
        // Role tahap berikutnya (pic_gudang / kabag_tu) tetap bebas menolak di tahapnya.
        const [cek] = await db.query(
            'SELECT status, katim_id FROM permintaan_barang WHERE group_id=? LIMIT 1',
            [groupId]
        );
        const grup = cek[0];
        if (grup
            && (grup.status === 'diajukan' || grup.status === 'menunggu_katim')
            && hasRole(req, ['katim'])
            && !hasRole(req, ['pic_gudang', 'kabag_tu'])) {
            const errKatim = cekKatimPemilik(req, grup.katim_id);
            if (errKatim) {
                return res.status(403).json({ success: false, message: errKatim });
            }
        }

        await db.query(
            'UPDATE permintaan_barang SET status="ditolak", catatan=CONCAT(IFNULL(catatan,""), ?) WHERE group_id=? AND status!="diserahkan" AND status!="ditolak"',
            [` | Ditolak oleh ${username}: ${alasan || ''}`, groupId]
        );
        res.json({ success: true, message: `Permintaan ditolak${alasan ? ': ' + alasan : ''}` });
    } catch (error) {
        console.error('Error tolak permintaan:', error);
        res.status(500).json({ success: false, message: 'Gagal', error: pesanGalatAman(req, error) });
    }
});

// ========== STOK OPNAME ==========

// GET all stok opname
router.get('/opname', keycloakAuth, async (req, res) => {
    try {
        const { tanggal_mulai, tanggal_akhir } = req.query;
        let query = `
            SELECT so.*, bp.kode_barang, bp.nama_barang, bp.satuan
            FROM stok_opname so
            LEFT JOIN barang_persediaan bp ON so.barang_id = bp.id
            WHERE 1=1
        `;
        const params = [];
        if (tanggal_mulai) { query += ' AND so.tanggal >= ?'; params.push(tanggal_mulai); }
        if (tanggal_akhir) { query += ' AND so.tanggal <= ?'; params.push(tanggal_akhir); }
        query += ' ORDER BY so.tanggal DESC, so.created_at DESC';
        const [rows] = await db.query(query, params);
        res.json({ success: true, data: rows, total: rows.length });
    } catch (error) {
        console.error('Error fetch opname:', error);
        res.status(500).json({ success: false, message: 'Gagal mengambil data opname', error: pesanGalatAman(req, error) });
    }
});

// GET mutasi stok — semua barang + mutasi masuk/keluar dalam range tanggal
router.get('/opname/mutasi', keycloakAuth, async (req, res) => {
    try {
        const { tanggal_mulai, tanggal_akhir } = req.query;

        // All items with current stock
        const [semuaBarang] = await db.query('SELECT * FROM barang_persediaan ORDER BY nama_barang ASC');

        // Mutasi masuk dalam range (filter pakai tanggal_pembelian)
        let masukQuery = 'SELECT barang_id, SUM(jumlah) as total_masuk FROM barang_masuk WHERE status="disetujui"';
        const masukParams = [];
        if (tanggal_mulai) { masukQuery += ' AND tanggal_pembelian >= ?'; masukParams.push(tanggal_mulai); }
        if (tanggal_akhir) { masukQuery += ' AND tanggal_pembelian <= ?'; masukParams.push(tanggal_akhir); }
        masukQuery += ' GROUP BY barang_id';
        const [masukRows] = await db.query(masukQuery, masukParams);
        const masukMap = {};
        masukRows.forEach(r => { masukMap[r.barang_id] = r.total_masuk; });

        // Mutasi keluar dalam range (status yang stoknya sudah berkurang: diserahkan / diserahkan_sebagian / disetujui_kabag)
        let keluarQuery = 'SELECT barang_id, SUM(jumlah) as total_keluar FROM permintaan_barang WHERE status IN ("diserahkan","diserahkan_sebagian","disetujui_kabag")';
        const keluarParams = [];
        if (tanggal_mulai) { keluarQuery += ' AND delivered_at >= ?'; keluarParams.push(tanggal_mulai); }
        if (tanggal_akhir) { keluarQuery += ' AND delivered_at <= ?'; keluarParams.push(tanggal_akhir + ' 23:59:59'); }
        keluarQuery += ' GROUP BY barang_id';
        const [keluarRows] = await db.query(keluarQuery, keluarParams);
        const keluarMap = {};
        keluarRows.forEach(r => { keluarMap[r.barang_id] = r.total_keluar; });

        // Penyesuaian dari stok opname (barang masuk/keluar yang tidak tercatat).
        // Tabel opsional: diabaikan bila migrasi data/migration_stok_opname_penyesuaian.sql belum dijalankan.
        try {
            let q = "SELECT barang_id, tipe, SUM(jumlah) as total FROM stok_opname_penyesuaian WHERE 1=1";
            const p = [];
            if (tanggal_mulai) { q += ' AND tanggal >= ?'; p.push(tanggal_mulai); }
            if (tanggal_akhir) { q += ' AND tanggal <= ?'; p.push(tanggal_akhir); }
            q += ' GROUP BY barang_id, tipe';
            const [rows] = await db.query(q, p);
            rows.forEach(r => {
                const map = r.tipe === 'masuk' ? masukMap : keluarMap;
                map[r.barang_id] = (Number(map[r.barang_id]) || 0) + Number(r.total);
            });
        } catch (e) {
            if (e.code !== 'ER_NO_SUCH_TABLE') throw e;
        }

        // Mutasi masuk SETELAH range (untuk kalkulasi stok_awal)
        let masukSetelahMap = {};
        if (tanggal_akhir) {
            let q = 'SELECT barang_id, SUM(jumlah) as total FROM barang_masuk WHERE status="disetujui" AND tanggal_pembelian > ?';
            const p = [tanggal_akhir];
            q += ' GROUP BY barang_id';
            const [rows] = await db.query(q, p);
            rows.forEach(r => { masukSetelahMap[r.barang_id] = r.total; });
        }

        // Mutasi keluar SETELAH range
        let keluarSetelahMap = {};
        if (tanggal_akhir) {
            let q = 'SELECT barang_id, SUM(jumlah) as total FROM permintaan_barang WHERE status IN ("diserahkan","diserahkan_sebagian","disetujui_kabag") AND delivered_at > ?';
            const p = [tanggal_akhir + ' 23:59:59'];
            q += ' GROUP BY barang_id';
            const [rows] = await db.query(q, p);
            rows.forEach(r => { keluarSetelahMap[r.barang_id] = r.total; });
        }

        // Penyesuaian opname SETELAH range (dibalik juga agar stok awal periode benar)
        if (tanggal_akhir) {
            try {
                const [rows] = await db.query(
                    `SELECT barang_id, tipe, SUM(jumlah) as total FROM stok_opname_penyesuaian
                     WHERE tanggal > ? GROUP BY barang_id, tipe`,
                    [tanggal_akhir]
                );
                rows.forEach(r => {
                    const map = r.tipe === 'masuk' ? masukSetelahMap : keluarSetelahMap;
                    map[r.barang_id] = (Number(map[r.barang_id]) || 0) + Number(r.total);
                });
            } catch (e) {
                if (e.code !== 'ER_NO_SUCH_TABLE') throw e;
            }
        }

        // Gabungkan (pake Number() biar gak concatenation string)
        const data = semuaBarang.map(b => {
            const masuk = Number(masukMap[b.id]) || 0;
            const keluar = Number(keluarMap[b.id]) || 0;
            const masukStlh = Number(masukSetelahMap[b.id]) || 0;
            const keluarStlh = Number(keluarSetelahMap[b.id]) || 0;
            const saldo = Number(b.saldo) || 0;
            const stok_awal = saldo - masuk + keluar - masukStlh + keluarStlh;
            const stok_akhir = stok_awal + masuk - keluar;
            return {
                id: b.id,
                kode_barang: b.kode_barang,
                nama_barang: b.nama_barang,
                jenis: b.jenis,
                kategori: b.kategori,
                satuan: b.satuan,
                stok_awal,
                masuk,
                keluar,
                stok_akhir,
            };
        });

        res.json({ success: true, data });
    } catch (error) {
        console.error('Error fetch mutasi:', error);
        res.status(500).json({ success: false, message: 'Gagal mengambil mutasi stok', error: pesanGalatAman(req, error) });
    }
});

// GET detail transaksi suatu barang (masuk/keluar) dalam range tanggal
router.get('/opname/mutasi/:barang_id/detail', keycloakAuth, async (req, res) => {
    try {
        const { barang_id } = req.params;
        const { tanggal_mulai, tanggal_akhir, jenis } = req.query; // jenis = 'masuk' | 'keluar'

        let result = [];
        if (!jenis || jenis === 'masuk') {
            let q = `SELECT bm.id, bm.jumlah, bm.tanggal_pembelian, bm.kuitansi_url, bm.catatan, bm.created_by,
                     bp.kode_barang, bp.nama_barang, bp.satuan FROM barang_masuk bm
                     LEFT JOIN barang_persediaan bp ON bm.barang_id = bp.id
                     WHERE bm.barang_id = ? AND bm.status="disetujui"`;
            const p = [barang_id];
            if (tanggal_mulai) { q += ' AND bm.tanggal_pembelian >= ?'; p.push(tanggal_mulai); }
            if (tanggal_akhir) { q += ' AND bm.tanggal_pembelian <= ?'; p.push(tanggal_akhir); }
            q += ' ORDER BY bm.tanggal_pembelian DESC';
            const [rows] = await db.query(q, p);
            result = [...result, ...rows.map(r => ({ ...r, tipe: 'masuk' }))];
        }

        if (!jenis || jenis === 'keluar') {
            let q = `SELECT p.id, p.jumlah, p.jumlah_diminta, p.group_id, p.status,
                     p.delivered_at as tanggal, p.catatan, p.requested_by, p.delivered_by,
                     bp.kode_barang, bp.nama_barang, bp.satuan FROM permintaan_barang p
                     LEFT JOIN barang_persediaan bp ON p.barang_id = bp.id
                     WHERE p.barang_id = ? AND p.status IN ("diserahkan","diserahkan_sebagian","disetujui_kabag")`;
            const p = [barang_id];
            if (tanggal_mulai) { q += ' AND p.delivered_at >= ?'; p.push(tanggal_mulai); }
            if (tanggal_akhir) { q += ' AND p.delivered_at <= ?'; p.push(tanggal_akhir + ' 23:59:59'); }
            q += ' ORDER BY p.delivered_at DESC';
            const [rows] = await db.query(q, p);
            result = [...result, ...rows.map(r => ({ ...r, tipe: 'keluar' }))];
        }

        // Penyesuaian dari stok opname (bila ada)
        try {
            let q = 'SELECT id, jumlah, tipe, tanggal, catatan, created_by FROM stok_opname_penyesuaian WHERE barang_id = ?';
            const p = [barang_id];
            if (jenis) q += ' AND tipe = ?';
            if (jenis) p.push(jenis);
            if (tanggal_mulai) { q += ' AND tanggal >= ?'; p.push(tanggal_mulai); }
            if (tanggal_akhir) { q += ' AND tanggal <= ?'; p.push(tanggal_akhir); }
            const [rows] = await db.query(q, p);
            result = [...result, ...rows.map(r => ({ ...r, id: `adj-${r.id}` }))];
        } catch (e) {
            if (e.code !== 'ER_NO_SUCH_TABLE') throw e;
        }

        // Sortir by tanggal (desc)
        result.sort((a, b) => {
            const da = new Date(a.tanggal_pembelian || a.tanggal || 0).getTime();
            const db = new Date(b.tanggal_pembelian || b.tanggal || 0).getTime();
            return db - da;
        });

        res.json({ success: true, data: result });
    } catch (error) {
        console.error('Error fetch detail mutasi:', error);
        res.status(500).json({ success: false, message: 'Gagal', error: pesanGalatAman(req, error) });
    }
});

// POST create stok opname
// Opsional: body.koreksi = [{ permintaan_id, jumlah_baru }] — mengoreksi jumlah disetujui pada
// transaksi SPB/SBBK (permintaan_barang) yang sudah terbit/diserahkan. Koreksi boleh sebagian:
// selisih yang tidak dikoreksi tetap disesuaikan langsung lewat stok nyata.
// Opsional: body.penyesuaian = 'masuk' | 'keluar' — mencatat selisih sebagai transaksi penyesuaian
// (tabel stok_opname_penyesuaian) agar laporan mutasi menampilkan stok awal yang benar tanpa
// mengubah SPB/SBBK. Tidak boleh digabung dengan koreksi.
router.post('/opname', keycloakAuth, async (req, res) => {
    if (!hasRole(req, ['pic_gudang', 'admin', 'superadmin', 'kabag_tu'])) {
        return res.status(403).json({ success: false, message: 'Akses ditolak' });
    }
    const conn = await db.pool.getConnection();
    try {
        await conn.beginTransaction();
        const { barang_id, stok_nyata, tanggal, catatan, koreksi, penyesuaian } = req.body;
        if (!barang_id || stok_nyata === undefined || !tanggal) {
            await conn.rollback(); conn.release();
            return res.status(400).json({ success: false, message: 'Barang, stok nyata, dan tanggal wajib diisi' });
        }

        const username = getUsername(req);

        // Ambil stok sistem saat ini
        const [barang] = await conn.query('SELECT saldo, nama_barang, satuan FROM barang_persediaan WHERE id=?', [barang_id]);
        if (barang.length === 0) { await conn.rollback(); conn.release(); return res.status(404).json({ success: false, message: 'Barang tidak ditemukan' }); }

        const stok_sistem = Number(barang[0].saldo) || 0;
        const stokNyata = Number(stok_nyata);
        if (!Number.isInteger(stokNyata) || stokNyata < 0) {
            await conn.rollback(); conn.release();
            return res.status(400).json({ success: false, message: 'Stok nyata harus bilangan bulat >= 0' });
        }
        const selisih = stokNyata - stok_sistem;

        let catatanFinal = (catatan || '').trim();
        const koreksiRows = [];

        // Penyesuaian: catat selisih sebagai transaksi masuk/keluar (terpisah dari SPB/SBBK)
        const penyesuaianTipe = ['masuk', 'keluar'].includes(penyesuaian) ? penyesuaian : null;
        if (penyesuaianTipe) {
            if (koreksi && Array.isArray(koreksi) && koreksi.length > 0) {
                await conn.rollback(); conn.release();
                return res.status(400).json({ success: false, message: 'Pilih salah satu: koreksi SPB/SBBK atau penyesuaian stok' });
            }
            if (selisih === 0) {
                await conn.rollback(); conn.release();
                return res.status(400).json({ success: false, message: 'Tidak ada selisih yang perlu dicatat sebagai penyesuaian' });
            }
            if (penyesuaianTipe === 'keluar' && selisih > 0) {
                await conn.rollback(); conn.release();
                return res.status(400).json({ success: false, message: 'Penyesuaian barang keluar hanya untuk selisih negatif (stok nyata < stok sistem)' });
            }
            if (penyesuaianTipe === 'masuk' && selisih < 0) {
                await conn.rollback(); conn.release();
                return res.status(400).json({ success: false, message: 'Penyesuaian barang masuk hanya untuk selisih positif (stok nyata > stok sistem)' });
            }
            const [tbl] = await conn.query(
                "SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'stok_opname_penyesuaian'"
            );
            if (!tbl[0].n) {
                await conn.rollback(); conn.release();
                return res.status(400).json({ success: false, message: 'Tabel stok_opname_penyesuaian belum ada. Jalankan data/migration_stok_opname_penyesuaian.sql' });
            }
            catatanFinal = (catatanFinal ? catatanFinal + ' | ' : '') +
                `Penyesuaian ${penyesuaianTipe === 'keluar' ? 'barang keluar' : 'barang masuk'} ${Math.abs(selisih)} (tidak mengubah SPB/SBBK)`;
        }

        // Terapkan koreksi SPB/SBBK (opsional)
        if (koreksi && Array.isArray(koreksi) && koreksi.length > 0) {
            let totalKoreksi = 0; // positif = stok bertambah lewat pengurangan jumlah serah
            const parts = [];
            for (const k of koreksi) {
                const permintaanId = k.permintaan_id;
                const jumlahBaru = Number(k.jumlah_baru);
                if (!permintaanId || !Number.isInteger(jumlahBaru) || jumlahBaru < 0) {
                    await conn.rollback(); conn.release();
                    return res.status(400).json({ success: false, message: 'Koreksi tidak valid: jumlah baru harus bilangan bulat >= 0' });
                }
                const [rows] = await conn.query('SELECT id, barang_id, jumlah, jumlah_diminta, status FROM permintaan_barang WHERE id=?', [permintaanId]);
                if (rows.length === 0 || Number(rows[0].barang_id) !== Number(barang_id)) {
                    await conn.rollback(); conn.release();
                    return res.status(400).json({ success: false, message: `Transaksi SPB/SBBK #${permintaanId} tidak ditemukan untuk barang "${barang[0].nama_barang}"` });
                }
                const p = rows[0];
                if (!['diserahkan', 'diserahkan_sebagian', 'disetujui_kabag'].includes(p.status)) {
                    await conn.rollback(); conn.release();
                    return res.status(400).json({ success: false, message: `Transaksi SPB/SBBK #${permintaanId} berstatus "${p.status}" tidak bisa dikoreksi (harus sudah diserahkan)` });
                }
                const jumlahLama = Number(p.jumlah) || 0;
                // Jumlah boleh dinaikkan melebihi jumlah_diminta (koreksi mengikuti kondisi nyata).
                totalKoreksi += (jumlahLama - jumlahBaru);
                koreksiRows.push({ id: permintaanId, jumlahLama, jumlahBaru });
                parts.push(`#${permintaanId}: ${jumlahLama}→${jumlahBaru}`);
            }
            // Koreksi boleh sebagian / tidak sama sekali; sisa selisih disesuaikan lewat stok nyata
            for (const kr of koreksiRows) {
                await conn.query(
                    'UPDATE permintaan_barang SET jumlah=?, catatan=CONCAT(IFNULL(catatan,""), ?) WHERE id=?',
                    [kr.jumlahBaru, ` | Koreksi opname ${tanggal} oleh ${username} (${kr.jumlahLama}→${kr.jumlahBaru})`, kr.id]
                );
            }
            catatanFinal = (catatanFinal ? catatanFinal + ' | ' : '') + `Koreksi SPB/SBBK: ${parts.join(', ')}`;
            if (totalKoreksi !== selisih) {
                catatanFinal += ` | Sisa selisih ${selisih - totalKoreksi >= 0 ? '+' : ''}${selisih - totalKoreksi} disesuaikan langsung ke stok nyata`;
            }
        }

        // Simpan opname
        const [soResult] = await conn.query(
            'INSERT INTO stok_opname (barang_id, stok_sistem, stok_nyata, selisih, tanggal, catatan, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [barang_id, stok_sistem, stokNyata, selisih, tanggal, catatanFinal, username]
        );

        if (penyesuaianTipe) {
            await conn.query(
                'INSERT INTO stok_opname_penyesuaian (stok_opname_id, barang_id, tipe, jumlah, tanggal, catatan, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
                [soResult.insertId, barang_id, penyesuaianTipe, Math.abs(selisih), tanggal, `Penyesuaian stok opname (selisih ${selisih >= 0 ? '+' : ''}${selisih})`, username]
            );
        }

        // Update saldo berdasarkan stok nyata
        await conn.query('UPDATE barang_persediaan SET saldo=? WHERE id=?', [stokNyata, barang_id]);

        await conn.commit();
        const msg = koreksiRows.length > 0
            ? `Stok opname dicatat. Selisih: ${selisih >= 0 ? '+' : ''}${selisih}. ${koreksiRows.length} transaksi SPB/SBBK dikoreksi.`
            : penyesuaianTipe
                ? `Stok opname dicatat. Selisih: ${selisih >= 0 ? '+' : ''}${selisih}. Dicatat sebagai penyesuaian barang ${penyesuaianTipe} ${Math.abs(selisih)}.`
                : `Stok opname dicatat. Selisih: ${selisih >= 0 ? '+' : ''}${selisih}`;
        res.json({ success: true, message: msg });
    } catch (error) {
        await conn.rollback();
        console.error('Error create opname:', error);
        res.status(500).json({ success: false, message: 'Gagal mencatat opname', error: pesanGalatAman(req, error) });
    } finally {
        conn.release();
    }
});

// ========== PEMANTAUAN BARANG TIDAK BERGERAK ==========
// Mendeteksi barang yang tidak mengalami pergerakan masuk/keluar dalam jangka waktu lama
// (mis. 6 bulan / 1 tahun). Setiap barang dikembalikan lengkap beserta tanggal terakhir
// masuk/keluar & jumlah hari tanpa pergerakan, sehingga frontend bisa memfilter.
router.get('/movement', keycloakAuth, async (req, res) => {
    try {
        // Semua master barang persediaan
        const [semuaBarang] = await db.query(
            'SELECT id, kode_barang, nama_barang, jenis, kategori, satuan, saldo FROM barang_persediaan ORDER BY jenis ASC, kode_barang ASC'
        );

        // Tanggal terakhir MASUK (hanya yang disetujui = stok bertambah)
        const [masukRows] = await db.query(
            `SELECT barang_id, DATE_FORMAT(MAX(tanggal_pembelian), '%Y-%m-%d') AS last_masuk
             FROM barang_masuk WHERE status = 'disetujui' GROUP BY barang_id`
        );
        const masukMap = {};
        masukRows.forEach(r => { masukMap[r.barang_id] = r.last_masuk; });

        // Tanggal terakhir KELUAR (status yang sudah mengurangi stok)
        const [keluarRows] = await db.query(
            `SELECT barang_id, DATE_FORMAT(MAX(delivered_at), '%Y-%m-%d') AS last_keluar
             FROM permintaan_barang
             WHERE status IN ('diserahkan','diserahkan_sebagian','disetujui_kabag')
             GROUP BY barang_id`
        );
        const keluarMap = {};
        keluarRows.forEach(r => { keluarMap[r.barang_id] = r.last_keluar; });

        // Hari ini (UTC, agar selisih hari konsisten tanpa pengaruh timezone)
        const now = new Date();
        const todayUTC = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
        const parseUTC = (s) => {
            const p = String(s).split('-').map(Number);
            return Date.UTC(p[0], p[1] - 1, p[2]);
        };
        const diffDays = (dateStr) => {
            try { return Math.max(0, Math.floor((todayUTC - parseUTC(dateStr)) / 86400000)); }
            catch (e) { return null; }
        };

        const data = semuaBarang.map(b => {
            const lastMasuk = masukMap[b.id] || null;
            const lastKeluar = keluarMap[b.id] || null;
            // Pergerakan terakhir = tanggal terbaru antara masuk & keluar
            const lastMovement = [lastMasuk, lastKeluar].filter(Boolean).sort().pop() || null;
            return {
                id: b.id,
                kode_barang: b.kode_barang,
                nama_barang: b.nama_barang,
                jenis: b.jenis,
                kategori: b.kategori,
                satuan: b.satuan,
                stok: Number(b.saldo) || 0,
                last_masuk: lastMasuk,
                last_keluar: lastKeluar,
                last_movement: lastMovement,
                hari_tidak_bergerak: lastMovement ? diffDays(lastMovement) : null,
                pernah_bergerak: !!lastMovement,
            };
        });

        res.json({ success: true, data });
    } catch (error) {
        console.error('Error fetch movement:', error);
        res.status(500).json({ success: false, message: 'Gagal mengambil data pemantauan barang tidak bergerak', error: pesanGalatAman(req, error) });
    }
});

module.exports = router;
