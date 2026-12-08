FROM node:24.22.1-alpine

WORKDIR /usr/src/app

COPY package*.json ./
# xlsx dipasang dari tarball lokal (file:vendor/xlsx-0.20.3.tgz), jadi folder
# vendor WAJIB disalin sebelum npm install atau build gagal ENOENT.
COPY vendor ./vendor
RUN npm install --omit=dev

# Sisa kode disalin. Berkas rahasia TIDAK ikut karena dikecualikan oleh
# .dockerignore. JANGAN menambahkan `COPY .env*` di sini: kredensial harus
# diberikan saat menjalankan container (docker-compose `environment:`).
COPY . .

# Jalankan sebagai pengguna tanpa hak istimewa. Folder unggahan dibuat dan
# diberi hak tulis agar multer tetap dapat menyimpan berkas.
RUN mkdir -p /data/public/uploads \
    && chown -R node:node /usr/src/app /data

USER node

EXPOSE 5000

# Pemeriksaan kesehatan: container dianggap sehat bila /api/health membalas 200.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD node -e "require('http').get('http://127.0.0.1:'+(process.env.PORT||5002)+'/api/health',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

CMD ["node", "server.js"]