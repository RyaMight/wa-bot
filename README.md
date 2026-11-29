# WA Sound Sticker Bot

Bot WhatsApp berbasis **Node.js** dan **[@open-wa/wa-automate](https://github.com/open-wa/wa-automate-nodejs)** untuk membuat **stiker bersuara** (WhatsApp sound sticker), lengkap dengan konfigurasi **Docker** untuk deployment di server Linux.

Login pertama memakai **kode tautan (pairing code)**, bukan scan QR: cukup masukkan nomor WhatsApp, lalu ketik kode 8 karakter yang muncul di log ke menu **Perangkat Tertaut** di ponsel.

> WhatsApp tidak mengirim SMS OTP untuk menautkan perangkat. Yang muncul adalah **pairing code** yang harus kamu masukkan sendiri di WhatsApp > Perangkat tertaut > Tautkan dengan nomor telepon.

Proyek ini memakai API native `client.sendSticker(..., { audio })` dari open-wa v5. **ffmpeg/fluent-ffmpeg** dipakai untuk memotong durasi dan menyiapkan audio mono Ogg Opus agar kompatibel dengan WhatsApp.

---

## Fitur

- **`.sa` — stiker bersuara**
  - Video bersuara + caption `.sa` → stiker dengan audio dari video.
  - Gambar + voice note/audio + caption `.sa` → stiker gambar dengan suara.
  - Mendukung balasan (reply) dua arah: media gambar/audio boleh berada di pesan saat ini atau di pesan yang di-reply.
- **`.s` — stiker tanpa suara**
  - Gambar atau video biasa → stiker WebP tanpa audio.
- **Keamanan & pemrosesan**
  - Durasi video/audio dipotong otomatis ke maksimal **9 detik** (bisa diatur 8–10 detik).
  - Audio dikonversi ke **mono Ogg Opus 48 kHz** agar siap dipakai sound sticker WhatsApp.
  - Semua file sementara dihapus di blok `finally`, baik berhasil maupun gagal.
  - Pesan status `⏳ Memproses...`, lalu diedit menjadi sukses/gagal.
  - Error handling informatif, batas ukuran media, deduplikasi pesan, dan antrean agar Chromium/ffmpeg tidak kelebihan beban.
- **Docker siap server**
  - Base image `node:20-bookworm-slim`.
  - Chromium, ffmpeg, font emoji, dan library pendukung Chromium.
  - Berjalan sebagai user non-root `node`.
  - `shm_size: "1gb"` untuk mencegah Chromium crash.
  - Login pertama memakai **kode tautan**, jadi tidak perlu scan QR.
  - Volume `./session:/app/session` agar tidak perlu login ulang setelah restart/rebuild.
  - `restart: unless-stopped`.

---

## Struktur proyek

```text
wa-sound-sticker-bot/
├── package.json
├── index.js
├── Dockerfile
├── docker-compose.yml
├── .dockerignore
├── .gitignore
├── .env.example
├── README.md
└── session/
    └── .gitkeep
```

---

## Prasyarat

- Docker Engine + Docker Compose v2 (untuk deployment Docker).
- Akun WhatsApp yang bisa dipakai untuk WhatsApp Web/tautan perangkat.
- Akun/versi WhatsApp yang mendukung **sound sticker**. Jika belum didukung, WhatsApp akan menampilkan stiker biasa atau pengiriman akan gagal.
- Disarankan memakai **nomor cadangan**, bukan nomor utama.

> Chromium **tidak perlu diinstal manual** di server. Image Docker sudah menyertakannya dan menjalankannya secara headless di dalam container. Kamu juga tidak perlu scan QR; login memakai kode tautan.

> Automation WhatsApp tidak resmi dan dapat melanggar ToS WhatsApp. Risiko pembatasan akun ditanggung pengguna. Gunakan dengan bijak.

---

## Quick start dengan Docker

Dari folder proyek:

```bash
# 1. Salin konfigurasi
cp .env.example .env

# 2. Edit .env dan isi nomor WhatsApp (format internasional tanpa +)
#    Contoh: WA_PHONE_NUMBER=628123456789
nano .env

# 3. Siapkan folder session di host
mkdir -p session

# 4. Linux: container berjalan sebagai user "node" (UID 1000).
#    Pastikan folder session bisa ditulis oleh UID tersebut.
sudo chown -R 1000:1000 session

# 5. Build dan jalankan
docker compose up -d --build

# 6. Lihat kode tautan
docker logs -f wa-sticker-bot
```

Alternatif log via Compose:

```bash
docker compose logs -f bot
```

Setelah beberapa saat, log akan menampilkan kode tautan (8 karakter), misalnya:

```text
Link code (local console only): AB12CD34
```

Masukkan kode tersebut di ponsel:

1. Buka **WhatsApp**.
2. Masuk ke **Perangkat tertaut / Linked devices**.
3. Pilih **Tautkan perangkat / Link a device**.
4. Pilih **Tautkan dengan nomor telepon / Link with phone number instead**.
5. Ketik kode 8 karakter dari log.

Setelah berhasil, log akan menampilkan pesan seperti:

```text
✅ WhatsApp siap. Bot stiker aktif.
```

Tekan `Ctrl+C` untuk berhenti mengikuti log. Container tetap berjalan karena memakai mode detach (`-d`).

> Kode tautan hanya muncul saat session belum ada. Setelah session tersimpan, restart/rebuild tidak akan meminta kode lagi. Kode bersifat rahasia dan hanya dicetak di log lokal; jangan dibagikan.
>
> `authTimeout: 0` membuat bot menunggu tanpa batas sampai proses tautan selesai. Jika kode kedaluwarsa, restart container untuk mendapatkan kode baru.

### Jika `WA_PHONE_NUMBER` kosong

- Saat dijalankan dengan Docker detach (`-d`), bot akan error karena tidak ada terminal interaktif. Isi `WA_PHONE_NUMBER` di `.env`.
- Saat dijalankan lokal dengan `npm start`, bot akan menanyakan nomor di terminal.
- Nomor `08123456789` otomatis dinormalisasi menjadi `628123456789`.

### Alternatif: login interaktif tanpa mengedit `.env`

```bash
docker compose down
docker compose run --rm -it bot
```

Masukkan nomor saat diminta, lalu ketik kode tautan di WhatsApp. Setelah muncul `✅ WhatsApp siap`, tekan `Ctrl+C`. Session sudah tersimpan di `./session`, sehingga kamu bisa menyalakan bot permanen dengan:

```bash
docker compose up -d
```

---

## Session agar tidak login ulang

Session disimpan di host melalui bind mount:

```yaml
volumes:
  - ./session:/app/session
```

Dengan `WA_SESSION_ID=session` dan `WA_SESSION_DATA_PATH=/app/session`, file yang dibuat adalah:

```text
./session/session.data.json
```

Selama volume ini dipertahankan:

- `docker restart`, `docker compose restart`, rebuild image, dan recreate container **tidak perlu kode tautan baru**.
- Jangan menghapus `session.data.json` kecuali memang ingin logout/menautkan ulang.
- File session adalah **kredensial**. Perlakukan seperti password. Jangan commit ke Git dan jangan bagikan.

Backup (opsional):

```bash
tar -czf session-backup.tgz session/
```

Reset/login ulang:

```bash
docker compose down
rm -f session/session.data.json
docker compose up -d --build
docker logs -f wa-sticker-bot
```

`open-wa` v5 memakai autentikasi compact dan menyimpan kredensial terenkripsi di `session.data.json`. Browser profile-nya bersifat sementara; folder `./session` tetap menjadi lokasi data sesi yang di-mount.

### Permission folder session

Di Linux, jika muncul error seperti:

```text
Folder sesi "/app/session" tidak dapat ditulis...
```

jalankan:

```bash
mkdir -p session
sudo chown -R 1000:1000 session
docker compose restart bot
```

UID `1000` adalah UID default user `node` pada image `node:20-bookworm-slim`.

---

## Cara memakai bot

Perintah harus berada di **awal caption/body** dan tidak peka huruf besar/kecil. Contoh: `.sa`, `.SA`, `.s`.

### 1. Video bersuara → stiker bersuara

Kirim video yang memiliki audio dengan caption:

```text
.sa
```

Bot mengambil **9 detik pertama** video beserta audionya. Jika video tidak memiliki trek audio, bot akan memberi error dan menyarankan `.s`.

### 2. Gambar + voice note/audio → stiker bersuara

Ada dua cara praktis:

**A. Gambar dulu, lalu balas dengan voice note**

1. Kirim gambar dengan caption `.sa`.
2. Balas gambar tersebut dengan **voice note**. Voice note tidak perlu caption karena bot membaca `.sa` dari gambar yang di-reply.

**B. Voice note dulu, lalu balas dengan gambar**

1. Kirim voice note.
2. Balas voice note tersebut dengan **gambar yang diberi caption `.sa`**.

Bot akan menggabungkan gambar dan audio/voice note tersebut menjadi satu stiker bersuara.

### 3. Gambar/video biasa → stiker tanpa suara

Kirim gambar atau video dengan caption:

```text
.s
```

Atau balas media lama dengan pesan `.s`.

### Batas durasi dan ukuran

- Durasi maksimal default: **9 detik** (`STICKER_MAX_SECONDS`, boleh 8–10).
- Audio dipotong dan di-encode ke mono Ogg Opus 48 kbps.
- Ukuran media unduhan dibatasi `MAX_MEDIA_MB` (default 64 MB).
- Jika stiker video terlalu besar, turunkan `STICKER_FPS` / `STICKER_QUALITY` atau gunakan video yang lebih pendek.

---

## Konfigurasi environment

| Variabel | Default | Keterangan |
|---|---:|---|
| `WA_SESSION_ID` | `session` | Nama session. Bersama path di bawah menghasilkan `session.data.json`. |
| `WA_SESSION_DATA_PATH` | `/app/session` (Docker) | Folder penyimpanan file session. |
| `WA_PHONE_NUMBER` | kosong | Nomor WhatsApp untuk login pertama, format internasional tanpa `+` (contoh `628123456789`). |
| `PUPPETEER_EXECUTABLE_PATH` | `/usr/bin/chromium` | Path Chromium yang dipakai Puppeteer. |
| `PUPPETEER_SKIP_CHROMIUM_DOWNLOAD` | `true` | Jangan unduh Chromium saat `npm install`. |
| `STICKER_MAX_SECONDS` | `9` | Batas durasi stiker, dijepit ke 8–10 detik. |
| `STICKER_FPS` | `15` | FPS stiker animasi (1–30). |
| `STICKER_QUALITY` | `0.6` | Kualitas encoding WebP (0.05–1). |
| `STICKER_PACK` | `Stiker Suara` | Label pack di detail stiker. |
| `STICKER_AUTHOR` | `WA Sticker Bot` | Label author di detail stiker. |
| `MAX_MEDIA_MB` | `64` | Batas ukuran media yang diunduh (5–128 MB). |
| `FFMPEG_PATH` | `ffmpeg` | Path binary ffmpeg (opsional). |
| `FFPROBE_PATH` | `ffprobe` | Path binary ffprobe (opsional). |
| `WA_LICENSE_KEY` | kosong | Opsional, hanya jika memakai fitur open-wa berlisensi. |
| `WA_SESSION_DATA_ENCRYPTION_KEY` | kosong | Opsional, base64 32 byte untuk enkripsi session. |
| `TZ` | `Asia/Jakarta` | Zona waktu container. |

Salin `.env.example` menjadi `.env` bila ingin mengubah nilai default Compose:

```bash
cp .env.example .env
```

Compose otomatis membaca `.env` untuk interpolasi `${...}`.

### Enkripsi session (opsional)

Buat kunci:

```bash
openssl rand -base64 32
```

Lalu:

1. Buka komentar `WA_SESSION_DATA_ENCRYPTION_KEY` di `docker-compose.yml`.
2. Isi nilainya di `.env`.
3. Jangan mengganti kunci setelah session dibuat, atau file session lama tidak bisa dibuka.

---

## Menjalankan tanpa Docker (development)

Prasyarat lokal:

- Node.js 20+.
- ffmpeg + ffprobe di `PATH`.
- Chromium/Google Chrome terpasang.
- Folder `session/` dapat ditulis.

Install dependency:

```bash
npm install
```

Contoh Linux:

```bash
export PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium
export PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true
npm start
```

Contoh macOS (Google Chrome):

```bash
export PUPPETEER_EXECUTABLE_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
export PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true
npm start
```

Saat pertama kali, isi nomor WhatsApp lewat `WA_PHONE_NUMBER` atau ketik nomornya saat diminta di terminal. Kode tautan akan tampil di terminal. Jika ingin memakai folder session lain:

```bash
export WA_SESSION_DATA_PATH="$PWD/session"
npm start
```

Jika `npm install` terlanjur mengunduh Chromium dan ingin menghindarinya, set environment `PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true` sebelum install.

---

## Cara kerja singkat

1. `onMessage` membaca caption/body yang diawali `.sa` atau `.s`.
2. Untuk `.sa`:
   - Bot menentukan sumber visual (gambar/video) dan audio dari pesan saat ini atau pesan yang di-reply.
   - Media diunduh lewat `client.decryptMedia()`.
   - ffmpeg memotong audio ke batas durasi dan meng-encode-nya ke mono Ogg Opus.
   - `client.sendSticker(chatId, visualPath, { audio: audioPath, trim, ... })` mengirim stiker bersuara.
3. Untuk `.s`, bot memanggil `client.sendSticker()` tanpa `audio`, dengan `trim` untuk video.
4. Folder temporary per pesan dihapus di blok `finally`.
5. Job diproses berurutan agar pemakaian CPU/memori Chromium + ffmpeg tetap stabil.

> Stiker bersuara ditangani oleh implementasi native open-wa. ffmpeg tidak “menempelkan” audio ke WebP secara manual; ffmpeg hanya menyiapkan audio yang valid dan memotong durasinya.

---

## Troubleshooting

### Kode tautan tidak muncul

- Pastikan `WA_PHONE_NUMBER` sudah diisi di `.env` dan container dijalankan ulang:

  ```bash
  docker compose up -d --build
  docker logs -f wa-sticker-bot
  ```

- Pastikan session masih kosong. Kalau `session/session.data.json` sudah ada, bot menganggap login sudah selesai dan tidak mencetak kode baru. Untuk menautkan ulang, hapus file session terlebih dahulu (lihat bagian reset di atas).
- Jika kode sudah kedaluwarsa atau ditolak, restart container untuk meminta kode baru:

  ```bash
  docker compose restart bot
  docker logs -f wa-sticker-bot
  ```

- Pastikan container tidak restart terus-menerus:

  ```bash
  docker compose ps
  docker compose logs --tail=100 bot
  ```

- Cek apakah ada error permission, Chromium, atau dependency di log.

### `Folder sesi ... tidak dapat ditulis`

```bash
mkdir -p session
sudo chown -R 1000:1000 session
docker compose restart bot
```

### Chromium crash / halaman WhatsApp tidak termuat

- Pastikan `shm_size` tetap `"1gb"` atau naikkan ke `"2gb"`.
- Pastikan server punya RAM yang cukup (minimal sekitar 1–2 GB untuk satu session).
- Jangan menambahkan `--single-process` atau `--no-zygote`; open-wa modern menolaknya karena menyebabkan crash.

### `ffmpeg` / `ffprobe` tidak ditemukan

- Di Docker, keduanya sudah terpasang.
- Di host, install ffmpeg:

  ```bash
  # Debian/Ubuntu
  sudo apt-get update && sudo apt-get install -y ffmpeg
  ```

- Atau set `FFMPEG_PATH` / `FFPROBE_PATH` ke binary yang sesuai.

### Stiker bersuara gagal / hanya menjadi stiker biasa

- Fitur sound sticker bergantung pada dukungan akun dan versi WhatsApp.
- Perbarui WhatsApp di perangkat pengirim/penerima.
- Coba dengan video/audio pendek (2–5 detik) terlebih dahulu.

### Stiker video gagal karena terlalu besar

Turunkan di `.env`:

```dotenv
STICKER_FPS=10
STICKER_QUALITY=0.45
STICKER_MAX_SECONDS=8
```

Lalu:

```bash
docker compose up -d
```

### Error yang menyebut Node.js >= 22

Dockerfile proyek ini sengaja memakai **Node 20** sesuai kebutuhan. Jika versi dependency terbaru pada suatu saat mencetak error yang meminta Node >= 22, ubah baris pertama Dockerfile menjadi:

```dockerfile
FROM node:22-bookworm-slim
```

Tidak ada perubahan kode yang diperlukan.

---

## Ingin benar-benar tanpa Chromium?

Perlu dipahami: **kode tautan bukan berarti tanpa browser.** open-wa tetap menjalankan Chromium di dalam container untuk mengendalikan WhatsApp Web. Kamu tidak perlu menginstal, membuka, atau scan apa pun, tetapi mesin browser-nya tetap ada. Ini yang membuat stiker bersuara bisa dikirim lewat API native open-wa.

Kalau targetnya benar-benar **tanpa Chromium sama sekali**, mesin bot harus diganti ke **Baileys** (koneksi WebSocket langsung ke WhatsApp Web, tanpa browser). Login dengan pairing code juga didukung Baileys.

Konsekuensinya:

- **Baileys resmi** (`@whiskeysockets/baileys`) belum mendukung sound sticker secara native. Bot masih bisa membuat stiker biasa, tetapi fitur audio stiker perlu implementasi tambahan/fork.
- Fork seperti `baileys-rec` menambahkan dukungan sound sticker, tetapi merupakan proyek pihak ketiga yang lebih jarang dipakai. Untuk akun WhatsApp pribadi, risikonya perlu dipertimbangkan.
- Docker image bisa jauh lebih kecil: Node + ffmpeg, tanpa Chromium dan library GTK/NSS.

Jika kamu ingin versi tanpa Chromium, sebaiknya tentukan dulu prioritasnya:

1. **Stiker bersuara tetap jalan + login pakai kode** → tetap open-wa seperti proyek ini (Chromium di belakang layar).
2. **Benar-benar tanpa Chromium + stiker bersuara** → Baileys fork (`baileys-rec`), dengan catatan risiko fork.
3. **Benar-benar tanpa Chromium + hanya stiker biasa** → Baileys resmi, lebih aman dan ringan.

---

## Keamanan

- File `session/session.data.json` adalah kredensial akun. Jangan commit, jangan unggah, dan batasi akses folder.
- Gunakan nomor WhatsApp cadangan.
- Jangan membuka port apa pun; bot ini berjalan sebagai SDK tanpa HTTP API.
- Container berjalan sebagai user non-root `node`.
- Batas ukuran media dan antrean serial membantu mengurangi risiko kehabisan memori/CPU.
- Selalu review log dan update dependency secara berkala.

---

## Lisensi & atribusi

- Kode proyek ini: MIT.
- [`@open-wa/wa-automate`](https://github.com/open-wa/wa-automate-nodejs) memiliki lisensi dan ketentuan penggunaan tersendiri. Baca `LICENSE.md` proyek tersebut sebelum dipakai.
- [`fluent-ffmpeg`](https://github.com/fluent-ffmpeg/node-fluent-ffmpeg) — MIT.
- WhatsApp adalah merek dagang Meta. Proyek ini tidak berafiliasi dengan WhatsApp/Meta.
