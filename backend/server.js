// backend/server.js
const express = require('express');
const path = require('path');
const cors = require('cors');
const fs = require('fs');
const jwt = require('jsonwebtoken');
const axios = require('axios');
const https = require('https');
const qs = require('qs');
const multer = require('multer');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

// ========== ENV ==========
// WAJIB dimuat di sini: tanpa ini KEYCLOAK_CLIENT_SECRET = undefined dan
// Keycloak membalas 401 unauthorized_client (terlihat seperti "password salah").
// Path ABSOLUT supaya tetap benar walau cwd bukan folder backend.
require('dotenv').config({ path: path.join(__dirname, '.env.local') });
require('dotenv').config({ path: path.join(__dirname, '.env') });

const app = express();
const PORT = process.env.PORT || 5002;
const { UPLOADS_DIR, ensureUploadsDir, findUpload } = require('./utils/uploadsDir');

// ========== KONFIGURASI UPLOAD (TIDAK DIUBAH) ==========
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, ensureUploadsDir());
    },
    filename: (req, file, cb) => {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        const ext = path.extname(file.originalname);
        cb(null, `foto-${uniqueSuffix}${ext}`);
    }
});

const fileFilter = (req, file, cb) => {
    // PDF ikut diizinkan: nota/kuitansi barang masuk sering diunggah dalam format PDF.
    const allowedTypes = /jpeg|jpg|png|gif|webp|pdf/;
    const extname = allowedTypes.test(path.extname(file.originalname).toLowerCase());
    const mimetype = allowedTypes.test(file.mimetype);
    
    if (mimetype && extname) {
        cb(null, true);
    } else {
        cb(new Error('Hanya file gambar (jpeg, jpg, png, gif, webp) atau PDF yang diperbolehkan'));
    }
};

const upload = multer({
    storage: storage,
    limits: { fileSize: 10 * 1024 * 1024 },
    fileFilter: fileFilter
});

// ========== MIDDLEWARE DASAR ==========
ensureUploadsDir();

// Aplikasi berjalan di belakang Cloudflare lalu reverse proxy container.
// Tanpa ini, req.ip berisi alamat proxy dan pembatas laju akan membatasi
// seluruh pengguna sebagai satu alamat. Nilai 1 = percayai satu lapisan proxy.
app.set('trust proxy', 1);

// ---------- Kepala respons keamanan ----------
// X-Powered-By dimatikan agar jenis kerangka kerja tidak terbongkar.
app.disable('x-powered-by');
// CSP/COEP dari helmet tidak dipasang di sini karena yang menyajikan halaman
// adalah antarmuka Next.js (lihat frontend/next.config.mjs). Yang dipasang di
// sini hanya perlindungan yang relevan untuk layanan API JSON.
app.use(helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: { policy: 'cross-origin' }
}));

// ---------- Batas badan permintaan ----------
// Nilainya ditetapkan di sini, tetapi PARSER-NYA dipasang nanti, SETELAH
// authMiddleware (lihat di bawah). Sebelumnya parser dipasang di sini —
// sebelum autentikasi — sehingga badan 40 MB tanpa token dibaca penuh
// sebelum ditolak 401 (PT-02).
// Catatan: berkas unggahan tidak melewati parser ini; multer menanganinya
// sendiri dengan batas 10 MB per berkas.
const BODY_LIMIT = process.env.BODY_LIMIT || '2mb';

// ---------- Kebijakan lintas asal ----------
// Sebelumnya cors() tanpa opsi: Access-Control-Allow-Origin bernilai * untuk
// asal mana pun. Sekarang hanya asal yang terdaftar yang diizinkan.
// Daftar diisi lewat CORS_ORIGINS (dipisah koma) pada berkas env.
const CORS_ORIGINS = (process.env.CORS_ORIGINS ||
    'https://tabela-raya.bbpompky.id,http://localhost:3003')
    .split(',').map((s) => s.trim()).filter(Boolean);

app.use(cors({
    origin: (origin, cb) => {
        // Permintaan tanpa Origin (curl, health check internal, server-ke-server)
        // tetap dilayani, tetapi tanpa kepala CORS.
        if (!origin) return cb(null, false);
        if (CORS_ORIGINS.includes(origin)) return cb(null, true);
        return cb(null, false);
    },
    credentials: false,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type', 'Accept'],
    maxAge: 600
}));

// ---------- Pembatas laju ----------
// express-rate-limit sudah terpasang tetapi sebelumnya TIDAK pernah dimuat,
// sehingga 30 percobaan login berturut-turut seluruhnya dibalas 401 tanpa 429.
const limiterLogin = rateLimit({
    windowMs: 15 * 60 * 1000,          // 15 menit
    max: Number(process.env.RATELIMIT_LOGIN_MAX || 10),
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skipSuccessfulRequests: true,      // login yang berhasil tidak dihitung
    message: {
        success: false,
        message: 'Terlalu banyak percobaan masuk. Coba lagi dalam 15 menit.'
    }
});

const limiterKetat = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: Number(process.env.RATELIMIT_STRICT_MAX || 30),
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: {
        success: false,
        message: 'Terlalu banyak permintaan. Coba lagi beberapa saat lagi.'
    }
});

const limiterUmum = rateLimit({
    windowMs: 60 * 1000,               // 1 menit
    max: Number(process.env.RATELIMIT_GENERAL_MAX || 300),
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: {
        success: false,
        message: 'Terlalu banyak permintaan. Coba lagi beberapa saat lagi.'
    }
});

// ========== KEYCLOAK CONFIG ==========
const KEYCLOAK_CONFIG = {
    // .env memakai nama KEYCLOAK_SERVER_URL; KEYCLOAK_URL dipertahankan sebagai alias
    url: process.env.KEYCLOAK_URL || process.env.KEYCLOAK_SERVER_URL || 'https://auth.bbpompky.id',
    realm: process.env.KEYCLOAK_REALM || 'master',
    clientId: process.env.KEYCLOAK_CLIENT_ID || 'nextjs-local',
    // WAJIB diisi lewat environment variable (.env.local) - jangan hardcode di source
    clientSecret: process.env.KEYCLOAK_CLIENT_SECRET
};

if (!KEYCLOAK_CONFIG.clientSecret) {
    console.error('⚠️  KEYCLOAK_CLIENT_SECRET tidak terbaca - endpoint /api/login akan gagal (unauthorized_client).');
}

// ========== VERIFIKASI TANDA TANGAN TOKEN (JWKS Keycloak) ==========
// Sebelumnya token hanya di-`jwt.decode` TANPA verifikasi tanda tangan, sehingga
// token buatan sendiri (ditandatangani dengan secret apa pun) bisa lolos.
// Verifikasi otomatis AKTIF di produksi; di dev bisa dipaksa:
//   JWT_VERIFY_TOKENS=true   -> wajib tanda tangan valid
//   JWT_VERIFY_TOKENS=false  -> hanya decode (khusus pengujian lokal)
const { createPublicKey } = require('crypto');

const VERIFY_TOKENS = process.env.JWT_VERIFY_TOKENS !== undefined
    ? String(process.env.JWT_VERIFY_TOKENS).toLowerCase() === 'true'
    : process.env.NODE_ENV === 'production';

const KEYCLOAK_ISSUER = process.env.KEYCLOAK_ISSUER || `${KEYCLOAK_CONFIG.url}/realms/${KEYCLOAK_CONFIG.realm}`;
const JWKS_URI = `${KEYCLOAK_ISSUER}/protocol/openid-connect/certs`;
const JWKS_TTL = 10 * 60 * 1000;

let jwksCache = { keys: [], fetchedAt: 0 };

async function fetchJwks(force = false) {
    const masihSegar = jwksCache.keys.length > 0 && (Date.now() - jwksCache.fetchedAt) < JWKS_TTL;
    if (!force && masihSegar) return jwksCache.keys;

    const response = await fetch(JWKS_URI);
    if (!response.ok) throw new Error(`Gagal mengambil JWKS (HTTP ${response.status})`);

    const body = await response.json();
    jwksCache = { keys: body.keys || [], fetchedAt: Date.now() };
    return jwksCache.keys;
}

function publicKeyFromJwks(keys, kid) {
    // Hanya pakai key untuk tanda tangan (use=sig) - JWKS Keycloak juga memuat
    // key enkripsi (alg=RSA-OAEP) yang tidak dipakai untuk verifikasi.
    const signingKeys = keys.filter((k) => !k.use || k.use === 'sig');
    const jwk = signingKeys.find((k) => k.kid === kid) || (signingKeys.length === 1 ? signingKeys[0] : null);
    if (!jwk) return null;
    return createPublicKey({ key: jwk, format: 'jwk' });
}

async function verifyKeycloakToken(token) {
    const decoded = jwt.decode(token, { complete: true });
    if (!decoded || !decoded.header) throw new Error('Token tidak dapat dibaca');

    const kid = decoded.header.kid;
    let key = publicKeyFromJwks(await fetchJwks(), kid);
    if (!key) {
        // Keycloak bisa merotasi key -> paksa ambil ulang JWKS sekali.
        key = publicKeyFromJwks(await fetchJwks(true), kid);
    }
    if (!key) throw new Error(`Public key untuk kid "${kid}" tidak ditemukan di JWKS`);

    return jwt.verify(token, key, { algorithms: ['RS256'], issuer: KEYCLOAK_ISSUER });
}

if (VERIFY_TOKENS) {
    console.log(`🔐 Verifikasi tanda tangan JWT: AKTIF (${JWKS_URI})`);
} else {
    console.warn('⚠️  Verifikasi tanda tangan JWT: NONAKTIF (mode dev). Set NODE_ENV=production atau JWT_VERIFY_TOKENS=true saat produksi.');
}

const httpsAgent = new https.Agent({ rejectUnauthorized: true });

// ========== PUBLIC ROUTES ==========
const publicRoutes = ['/api/login', '/api/health', '/uploads', '/api/persediaan/barang/template-xlsx', '/api/reagen/reagen/import-stok/template', '/api/asetRuangan/import/template', '/api/ruangan/import/template', '/api/aset/import/template'];

// ========== AUTH MIDDLEWARE ==========
const authMiddleware = async (req, res, next) => {
    if (publicRoutes.some(route => req.path.startsWith(route))) {
        return next();
    }

    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    const token = authHeader.slice(7);
    try {
        // Verifikasi tanda tangan (produksi) atau sekadar decode (dev).
        const decoded = VERIFY_TOKENS ? await verifyKeycloakToken(token) : jwt.decode(token);
        if (!decoded || (decoded.exp && decoded.exp < Date.now() / 1000)) {
            return res.status(401).json({ success: false, message: 'Token invalid or expired' });
        }
        
        // Gabungkan realm roles + client roles (resource_access).
        // Role seperti admin_pemeliharaan bisa dibuat sebagai realm role ATAU client role,
        // jadi keduanya harus diperhitungkan.
        const realmRoles = decoded.realm_access?.roles || [];
        const clientRoles = Object.values(decoded.resource_access || {})
            .flatMap((resource) => resource?.roles || []);
        const roles = [...new Set([...realmRoles, ...clientRoles])];

        req.user = {
            id: decoded.sub,
            username: decoded.preferred_username || decoded.email,
            email: decoded.email,
            name: decoded.name,
            roles,
            // Simpan klaim asli + token agar helper (hasRole / extractUserRoles) lengkap
            realm_access: decoded.realm_access,
            resource_access: decoded.resource_access,
            accessToken: token
        };
        next();
    } catch (error) {
        return res.status(401).json({ success: false, message: 'Invalid token' });
    }
};

app.use(authMiddleware);

// ---------- Parser badan permintaan (SETELAH autentikasi) ----------
// Inilah perbaikan inti PT-02. Sebelumnya express.json dipasang sebelum
// autentikasi, sehingga badan 40 MB tanpa token dibaca penuh (7,1 detik)
// sebelum ditolak 401. Sekarang permintaan tanpa token ditolak lebih dulu,
// sehingga badan permintaan berukuran besar tidak pernah dibaca.
// Kedua endpoint di bawah ini sengaja dikecualikan karena memang publik:
// /api/login butuh badan untuk menerima kredensial, dan
// /api/persediaan/barang/template-xlsx tidak memakai badan sama sekali.
const badanPublik = express.json({ limit: BODY_LIMIT });
const badanUrlPublik = express.urlencoded({ extended: true, limit: BODY_LIMIT });

app.use((req, res, next) => {
    if (req.path === '/api/login') {
        return badanUrlPublik(req, res, () => badanPublik(req, res, next));
    }
    return badanPublik(req, res, next);
});

// ---------- Pembatas laju (SETELAH parser agar 429 tetap berjalan) ----------
// '/api/login'     : dibatasi ketat untuk mencegah tebak kata sandi
// '/api/upload'    : dibatasi untuk mencegah pengiriman berkas berulang
// sisa endpoint    : batas umum agar tidak menghambat pemakaian normal
app.use('/api/login', limiterLogin);
app.use('/api/upload', limiterKetat);
app.use('/api', limiterUmum);

// ========== ENDPOINTS DASAR ==========
app.get('/api/health', (req, res) => {
    res.json({ success: true, message: 'Server running', timestamp: new Date().toISOString() });
});

app.post('/api/login', async (req, res) => {
    const { username, password } = req.body;
    
    if (!username || !password) {
        return res.status(400).json({ success: false, message: 'Username dan password required' });
    }

    try {
        const response = await axios.post(
            `${KEYCLOAK_CONFIG.url}/realms/${KEYCLOAK_CONFIG.realm}/protocol/openid-connect/token`,
            qs.stringify({
                grant_type: 'password',
                client_id: KEYCLOAK_CONFIG.clientId,
                client_secret: KEYCLOAK_CONFIG.clientSecret,
                username,
                password,
                scope: 'openid profile email'
            }),
            { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, httpsAgent }
        );

        const decoded = jwt.decode(response.data.access_token);
        res.json({
            success: true,
            data: {
                access_token: response.data.access_token,
                refresh_token: response.data.refresh_token,
                user: {
                    id: decoded?.sub,
                    username: decoded?.preferred_username || username,
                    email: decoded?.email,
                    name: decoded?.name,
                    roles: decoded?.realm_access?.roles || []
                }
            }
        });
    } catch (error) {
        const kcError = error.response?.data?.error;
        const status = error.response?.status;
        console.error(`❌ Login gagal: HTTP ${status ?? '-'} ${kcError || error.message}`);

        // invalid_client/unauthorized_client = konfigurasi (client id/secret), BUKAN salah password.
        // Detail konfigurasi TIDAK dikirim ke klien: pesan disamakan dengan galat umum,
        // sedangkan petunjuk sebenarnya hanya dicatat di log server.
        if (kcError === 'invalid_client' || kcError === 'unauthorized_client') {
            return res.status(500).json({
                success: false,
                message: 'Layanan autentikasi sedang tidak dapat digunakan. Hubungi administrator.'
            });
        }

        // Kode galat Keycloak (invalid_grant) tidak lagi diteruskan ke klien (PT-07).
        res.status(kcError === 'invalid_grant' ? 401 : 500).json({
            success: false,
            message: kcError === 'invalid_grant'
                ? 'Username atau password salah'
                : 'Login gagal. Coba lagi beberapa saat lagi.'
        });
    }
});

// ========== UPLOAD ENDPOINTS ==========
app.post('/api/upload/foto', upload.array('foto_kerusakan', 10), (req, res) => {
    try {
        if (!req.files || req.files.length === 0) {
            return res.status(400).json({ success: false, message: 'Tidak ada file yang diupload' });
        }
        
        const uploadedFiles = req.files.map(file => ({
            filename: file.filename,
            originalName: file.originalname,
            url: `/uploads/${file.filename}`,
            size: file.size,
            mimetype: file.mimetype
        }));
        
        res.json({ success: true, message: 'Foto berhasil diupload', data: uploadedFiles });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.get('/uploads/:filename', (req, res) => {
    // Pengaman path traversal: hanya nama file polos yang diterima.
    const namaFile = String(req.params.filename || '');
    if (!namaFile || namaFile !== path.basename(namaFile) || namaFile.includes('..')) {
        return res.status(400).json({ success: false, message: 'Nama file tidak valid' });
    }

    const filePath = findUpload(namaFile);
    if (!filePath) {
        return res.status(404).json({ success: false, message: 'File not found' });
    }

    // File upload = konten tak terpercaya. nosniff + CSP ketat mencegah file yang
    // disamarkan (HTML/SVG berisi skrip) dieksekusi sebagai dokumen di origin API
    // -> mitigasi stored XSS. Gambar tetap tampil normal lewat <img>.
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.sendFile(filePath);
});

// Endpoint pemeriksa berkas: hanya saat pengembangan.
// Sebelumnya selalu aktif di produksi dan dapat dipakai menebak keberadaan
// berkas unggahan milik pengguna lain. Sekarang dibatasi NODE_ENV dan peran.
if (process.env.NODE_ENV !== 'production') {
    app.get('/api/check-file/:filename', (req, res) => {
        const { hasRole } = require('./utils/routeHelpers');
        if (!hasRole(req, ['admin', 'superadmin', 'admin_pemeliharaan'])) {
            return res.status(403).json({ success: false, message: 'Akses ditolak' });
        }
        const filePath = findUpload(req.params.filename);
        res.json({ success: true, exists: Boolean(filePath), filename: req.params.filename });
    });
}

// ========== DATABASE ==========
const db = require('./db');

// ========== ROUTES ==========
const routes = [
    { name: 'laporanRusak', path: '/api/laporanrusak', file: './routes/laporanRusak' },
    { name: 'picRuangan', path: '/api/picruangan', file: './routes/picruangan' },
    { name: 'ruangan', path: '/api/ruangan', file: './routes/ruangan' },
    { name: 'keycloak', path: '/api/keycloak', file: './routes/keycloak' },
    { name: 'asetRuangan', path: '/api/asetRuangan', file: './routes/asetRuangan' },
    { name: 'aset', path: '/api/aset', file: './routes/aset' },
    { name: 'dashboard', path: '/api/dashboard', file: './routes/dashboard' },
    { name: 'vendor', path: '/api/vendor', file: './routes/vendor' },
    { name: 'disposisi', path: '/api/disposisi', file: './routes/disposisi' },
    { name: 'perbaikan', path: '/api/perbaikan', file: './routes/perbaikan' },
    { name: 'verifikasi', path: '/api/verifikasi', file: './routes/verifikasi' },
    { name: 'monitoring', path: '/api/monitoring', file: './routes/monitoring' },
    { name: 'export', path: '/api/export', file: './routes/export' },
    { name: 'upload', path: '/api/upload', file: './routes/upload' },
    { name: 'persediaan', path: '/api/persediaan', file: './routes/persediaan' },
    { name: 'reagen', path: '/api/reagen', file: './routes/reagen' },
    { name: 'pencatatan', path: '/api/pencatatan', file: './routes/pencatatan' },
    { name: 'glassware', path: '/api/glassware', file: './routes/glassware' },
    { name: 'ttd', path: '/api/ttd', file: './routes/ttd' },
    { name: 'notifications', path: '/api/notifications', file: './routes/notifications' }
];

routes.forEach(route => {
    try {
        const routeModule = require(route.file);
        app.use(route.path, routeModule);
        console.log(`✅ Loaded: ${route.path}`);
    } catch (error) {
        console.log(`⚠️ Skip: ${route.path} (${error.message})`);
    }
});

// ========== DEBUG (hanya saat pengembangan) ==========
// Sebelumnya route ini selalu terdaftar, juga di produksi. Sekarang hanya
// tersedia bila NODE_ENV bukan 'production'. Route ini juga memerlukan sesi
// admin, sehingga tidak dapat dipakai pengguna berperan rendah untuk memetakan
// seluruh endpoint.
if (process.env.NODE_ENV !== 'production') {
    app.get('/api/debug/routes', (req, res) => {
        const { hasRole } = require('./utils/routeHelpers');
        if (!hasRole(req, ['admin', 'superadmin', 'admin_pemeliharaan'])) {
            return res.status(403).json({ success: false, message: 'Akses ditolak' });
        }
        const routesList = [];
        app._router.stack.forEach(m => {
            if (m.route) routesList.push({ path: m.route.path, methods: Object.keys(m.route.methods) });
            else if (m.name === 'router' && m.handle.stack) {
                m.handle.stack.forEach(h => {
                    if (h.route) routesList.push({ path: h.route.path, methods: Object.keys(h.route.methods) });
                });
            }
        });
        res.json({ success: true, routes: routesList });
    });
}

// ========== ERROR HANDLER ==========
// Detail galat HANYA dikirim ke klien saat pengembangan. Di produksi klien
// menerima pesan umum, sedangkan detail sebenarnya dicatat ke log server.
// Sebelumnya error.message basis data (nama tabel, potongan kueri) ikut
// terkirim ke klien.
const TAMPILKAN_DETAIL = process.env.NODE_ENV !== 'production';

app.use((err, req, res, next) => {
    if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ success: false, message: 'Ukuran file terlalu besar. Maksimal 10MB.' });
    }
    // Batas badan JSON/urlencoded (PT-02). Sebelumnya badan 100 MB diterima;
    // sekarang badan melebihi BODY_LIMIT ditolak dengan 413 yang jelas.
    if (err.type === 'entity.too.large' || err.code === 'LIMIT_BODY_SIZE') {
        return res.status(413).json({
            success: false,
            message: `Badan permintaan terlalu besar. Maksimal ${BODY_LIMIT} untuk permintaan JSON. Unggahan berkas memakai endpoint /api/upload.`
        });
    }
    // Badan tidak dapat dibaca sebagai JSON.
    if (err.type === 'entity.parse.failed') {
        return res.status(400).json({ success: false, message: 'Badan permintaan bukan JSON yang sah' });
    }
    // Pesan penolakan fileFilter bisa berawalan huruf besar ("Hanya file gambar..."),
    // jadi pencocokan WAJIB case-insensitive agar pengguna menerima 400 + alasannya,
    // bukan 500 "Internal server error".
    if (err.message && /hanya file gambar/i.test(err.message)) {
        return res.status(400).json({ success: false, message: err.message });
    }
    console.error(`❌ Unhandled error [${req.method} ${req.path}]:`, err.stack || err.message);
    res.status(500).json({
        success: false,
        message: 'Internal server error',
        ...(TAMPILKAN_DETAIL ? { error: err.message } : {})
    });
});

// 404 handler
app.use((req, res) => {
    res.status(404).json({ success: false, message: `Route ${req.path} tidak ditemukan` });
});

// ========== START SERVER ==========
app.listen(PORT, () => {
    // Perbaikan PT-12: rute debug hanya didaftarkan di luar produksi, jadi
    // jangan dicantumkan di banner saat produksi agar tidak menyesatkan operator.
    const ruteDebug = process.env.NODE_ENV !== 'production'
        ? '\n    - GET    /api/debug/routes         (hanya non-produksi)'
        : '';
    console.log(`
    ════════════════════════════════════════
    🚀 Server running on port ${PORT}
    📁 Uploads: ${UPLOADS_DIR}
    
    📋 Available Routes:
    - POST   /api/login
    - POST   /api/upload/foto
    - GET    /api/asetRuangan
    - GET    /api/asetRuangan/options/aset
    - GET    /api/asetRuangan/options/ruangan
    - GET    /api/aset${ruteDebug}
    ════════════════════════════════════════
    `);
});

module.exports = app;