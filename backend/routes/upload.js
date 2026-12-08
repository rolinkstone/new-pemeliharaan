// backend/routes/upload.js

const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { keycloakAuth } = require('../middleware/keycloakAuth');
const { ensureUploadsDir, findUpload } = require('../utils/uploadsDir');

// Pastikan folder uploads ada
const uploadDir = ensureUploadsDir();

// Konfigurasi multer untuk upload file
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, uploadDir);
    },
    filename: (req, file, cb) => {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        const ext = path.extname(file.originalname);
        cb(null, `foto-${uniqueSuffix}${ext}`);
    }
});

const upload = multer({ 
    storage: storage,
    limits: {
        fileSize: 10 * 1024 * 1024 // 10MB per file
    },
    fileFilter: (req, file, cb) => {
        // Daftar putih eksplisit - `mimetype.startsWith('image/')` juga meloloskan
        // image/svg+xml, dan SVG bisa memuat <script> (stored XSS
        // bila file itu dibuka langsung dari origin API). PDF diizinkan untuk
        // nota/kuitansi barang masuk.
        const allowedExt = /\.(jpe?g|png|gif|webp|pdf)$/i;
        const allowedMime = /^(image\/(jpeg|jpg|png|gif|webp)|application\/pdf)$/i;
        if (allowedExt.test(file.originalname) && allowedMime.test(file.mimetype)) {
            cb(null, true);
        } else {
            cb(new Error('Hanya file gambar (jpeg, jpg, png, gif, webp) atau PDF yang diperbolehkan'));
        }
    }
});

// backend/routes/upload.js

// Pastikan di response menggunakan endpoint publik
router.post('/foto', keycloakAuth, upload.array('foto_kerusakan', 10), (req, res) => {
    try {
        const files = req.files;
        
        if (!files || files.length === 0) {
            return res.status(400).json({
                success: false,
                message: 'Tidak ada file yang diupload'
            });
        }
        
        // Buat array URL file - GUNAKAN ENDPOINT PUBLIK
        const fileUrls = files.map(file => ({
            filename: file.filename,
            originalName: file.originalname,
            size: file.size,
            url: `/uploads/${file.filename}`, // Gunakan endpoint publik, BUKAN /api/uploads/
            path: file.path
        }));
        
        console.log(`✅ ${files.length} file berhasil diupload oleh ${req.user?.username}`);
        
        res.json({
            success: true,
            message: `${files.length} file berhasil diupload`,
            data: fileUrls
        });
        
    } catch (error) {
        console.error('Error uploading files:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal upload file',
            error: pesanGalatAman(req, error)
        });
    }
});

// Endpoint untuk single file upload
router.post('/foto/single', keycloakAuth, upload.single('foto'), (req, res) => {
    try {
        const file = req.file;
        
        if (!file) {
            return res.status(400).json({
                success: false,
                message: 'Tidak ada file yang diupload'
            });
        }
        
        res.json({
            success: true,
            message: 'File berhasil diupload',
            data: {
                filename: file.filename,
                originalName: file.originalname,
                size: file.size,
                url: `/uploads/${file.filename}`, // Gunakan endpoint publik
                path: file.path
            }
        });
        
    } catch (error) {
        console.error('Error uploading file:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal upload file',
            error: pesanGalatAman(req, error)
        });
    }
});

// Endpoint untuk delete file
// Perbaikan PT-04: sebelumnya setiap pengguna terautentikasi dapat menghapus
// berkas unggahan siapa pun yang namanya diketahui — termasuk bukti foto
// kerusakan milik unit lain. Sekarang penghapusan dibatasi pada peran yang
// memang mengelola data, dan berkas yang masih dirujuk laporan kerusakan aktif
// tidak boleh dihapus.
router.delete('/foto/:filename', keycloakAuth, async (req, res) => {
    try {
        const { filename } = req.params;

        const { hasRole, pesanGalatAman } = require('../utils/routeHelpers');
        if (!hasRole(req, ['admin', 'superadmin', 'admin_pemeliharaan', 'pic_gudang'])) {
            return res.status(403).json({
                success: false,
                message: 'Akses ditolak. Peran Anda tidak berhak menghapus berkas.'
            });
        }

        // Tolak nama berkas yang mengandung pemisah jalur.
        if (String(filename) !== path.basename(String(filename)) || String(filename).includes('..')) {
            return res.status(400).json({ success: false, message: 'Nama file tidak valid' });
        }

        const filePath = findUpload(filename);

        // Cek apakah file ada (folder aktif maupun folder lama)
        if (!filePath) {
            return res.status(404).json({
                success: false,
                message: 'File tidak ditemukan'
            });
        }

        // Berkas yang masih dirujuk laporan kerusakan tidak boleh dihapus,
        // agar bukti kerusakan tidak hilang.
        const db = require('../db');
        const [dipakai] = await db.query(
            'SELECT COUNT(*) AS n FROM laporan_rusak WHERE foto_kerusakan LIKE ?',
            [`%${filename}%`]
        );
        if (dipakai[0] && Number(dipakai[0].n) > 0) {
            return res.status(409).json({
                success: false,
                message: 'Berkas masih dipakai pada laporan kerusakan dan tidak dapat dihapus'
            });
        }

        fs.unlinkSync(filePath);

        console.log(`✅ File ${filename} dihapus oleh ${req.user?.username} (${(req.user?.roles || []).join(',')})`);

        res.json({
            success: true,
            message: 'File berhasil dihapus'
        });

    } catch (error) {
        console.error('Error deleting file:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal menghapus file'
        });
    }
});

module.exports = router;