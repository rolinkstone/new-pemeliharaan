const express = require('express');
const router = express.Router();
const db = require('../db');
const { pesanGalatAman } = require('../utils/routeHelpers');
const { keycloakAuth } = require('../middleware/keycloakAuth');

// GET — ambil notifikasi untuk user yang login
router.get('/', keycloakAuth, async (req, res) => {
    try {
        const userId = req.user?.id;
        const roles = req.user?.roles || [];
        if (!userId && roles.length === 0) return res.json({ success: true, data: [], unread: 0 });

        let query = 'SELECT * FROM notifications WHERE (user_id = ?';
        const params = [userId];

        // Juga ambil notifikasi berdasarkan role
        for (const role of roles) {
            query += ' OR user_role = ?';
            params.push(role);
        }
        query += ') ORDER BY created_at DESC LIMIT 50';

        const [rows] = await db.query(query, params);
        const unread = rows.filter(r => !r.is_read).length;

        res.json({ success: true, data: rows, unread });
    } catch (error) {
        console.error('Error fetch notifications:', error);
        res.status(500).json({ success: false, message: 'Gagal', error: pesanGalatAman(req, error) });
    }
});

// PUT — tandai sudah dibaca
// Perbaikan IDOR: sebelumnya kueri hanya `WHERE id=?` tanpa syarat pemilik,
// sehingga pengguna mana pun dapat menandai notifikasi milik pengguna lain
// sebagai terbaca (menyembunyikan pemberitahuan penting). Sekarang baris hanya
// diubah bila notifikasi itu milik pemanggil (user_id) atau ditujukan ke salah
// satu perannya.
router.put('/:id/read', keycloakAuth, async (req, res) => {
    try {
        const userId = req.user?.id || '';
        const roles = req.user?.roles || [];

        let query = 'UPDATE notifications SET is_read=1 WHERE id=? AND (user_id = ?';
        const params = [req.params.id, userId];
        for (const role of roles) { query += ' OR user_role = ?'; params.push(role); }
        query += ')';

        const [hasil] = await db.query(query, params);
        if (hasil.affectedRows === 0) {
            return res.status(404).json({
                success: false,
                message: 'Notifikasi tidak ditemukan atau bukan milik Anda'
            });
        }
        res.json({ success: true });
    } catch (error) {
        console.error('Error mark read:', error);
        res.status(500).json({ success: false, message: 'Gagal menandai notifikasi' });
    }
});

// PUT — tandai semua sudah dibaca
router.put('/read-all', keycloakAuth, async (req, res) => {
    try {
        const userId = req.user?.id;
        const roles = req.user?.roles || [];
        let query = 'UPDATE notifications SET is_read=1 WHERE (user_id = ?';
        const params = [userId];
        for (const role of roles) { query += ' OR user_role = ?'; params.push(role); }
        query += ')';
        await db.query(query, params);
        res.json({ success: true });
    } catch (error) {
        console.error('Error mark all read:', error);
        res.status(500).json({ success: false, message: 'Gagal menandai notifikasi' });
    }
});

module.exports = router;
