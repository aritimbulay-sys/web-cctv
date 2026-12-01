# VisionWall — Web CCTV Monitor (Dahua XVR / NVR / DVR)

Dashboard web modern bergaya **Aurora Bento Glass** untuk memantau live CCTV **Dahua XVR / NVR / DVR** langsung di browser, lengkap dengan manajemen multi-user, multi-device, dan deployment Docker.

## Fitur Utama

- **Live Streaming & Snapshot**
  - **LIVE (HLS):** RTSP XVR (HEVC/H.264) → transcode H.264 via `ffmpeg` (`h264_videotoolbox` di macOS, `libx264` di Linux/Docker) → diputar di browser menggunakan `hls.js`.
  - **SNAPSHOT:** Polling JPEG via CGI (`snapshot.cgi`) dengan interval yang dapat diatur, sekaligus fallback otomatis jika stream RTSP tidak tersedia.
- **Grid & Navigasi Fleksibel**
  - Pilihan layout **1 / 4 / 9 / 16** (plus tombol otomatis sesuai jumlah channel terdeteksi dari XVR).
  - Tombol navigasi **kanan/kiri** (`‹` / `›`) serta shortcut keyboard `←` / `→` untuk berpindah channel/halaman saat memakai tampilan **1**, **4**, atau **9**.
  - Klik tile untuk perbesar ke 1 channel, fullscreen, unduh snapshot, dan reconnect.
- **Manajemen Multi-User & Multi-Device**
  - Role **`superadmin`**, **`admin`**, dan **`user`** dengan autentikasi JWT + `HttpOnly` cookie dan validasi status aktif/kedaluwarsa di SQLite.
  - Pengaturan tanggal berakhir masa berlaku akun (`date picker`).
  - Setiap user dapat di-assign ke satu atau beberapa device XVR/NVR/DVR secara terpisah tanpa saling menimpa stream antar user.
  - Activity log untuk audit login, perubahan user, dan pengelolaan device.
- **Tampilan Aurora Bento Glass**
  - Desain frosted glass dengan latar belakang aurora mesh, responsif, dan konsisten di halaman Live Monitor, Login, serta Admin Dashboard.

---

## Arsitektur

```text
Browser (hls.js)  ←HLS/JPEG→  Express (:3100)  ←RTSP/CGI Digest→  Dahua XVR/NVR/DVR
                                   │
                                   └── SQLite (users, devices, user_devices, activity_log)
```

- `server.js` — REST API, autentikasi JWT/cookie, proxy snapshot, dan routing HLS per device.
- `lib/dahua.js` — HTTP Digest authentication & CGI Dahua (`ChannelTitle`, `VideoIn`, `Encode`, `snapshot.cgi`).
- `lib/streamManager.js` — Pengelola proses `ffmpeg` on-demand per `deviceId:channel` dengan auto-stop saat idle.
- `lib/database.js`, `lib/auth.js`, `lib/devices.js` — Penyimpanan SQLite, hashing password (`bcryptjs`), dan kontrol akses per device.
- `public/` — Frontend vanilla JS + CSS Aurora Bento Glass (`index.html`, `login.html`, `admin.html`).

---

## Menjalankan Secara Lokal

### Prasyarat
- Node.js 20+

### Langkah
```bash
npm install
npm start
```

Buka **http://localhost:3100**

> Akun `superadmin` default dibuat otomatis saat pertama kali dijalankan:
> - **Username:** `superadmin`
> - **Password:** `changeme123` (atau sesuai env `DEFAULT_SUPERADMIN_PASSWORD`)
>
> Segera ganti password setelah login pertama kali.

---

## Menjalankan dengan Docker / NAS

Project ini sudah dilengkapi `Dockerfile` dan `docker-compose.yml` (menggunakan `node:20-trixie-slim`, `ffmpeg-static`, volume persisten `./data:/app/data`, dan `tmpfs` untuk segmen HLS).

```bash
mkdir -p data
docker compose up -d --build
```

Aplikasi akan berjalan di port `3100` (`http://<IP-NAS>:3100`).

---

## Environment Variables

| Variabel | Default | Keterangan |
|---|---|---|
| `PORT` | `3100` | Port HTTP server |
| `DATA_DIR` | root project | Direktori penyimpanan `users.db`, `config.json`, dan `.jwt_secret` |
| `JWT_SECRET` | auto-generate `.jwt_secret` | Secret penanda tangan JWT (disarankan diset di produksi) |
| `DEFAULT_SUPERADMIN_PASSWORD` | `changeme123` | Password awal superadmin saat database baru dibuat |
| `STREAM_DIR` | `<tmpdir>/web-cctv-hls` | Direktori sementara segmen `.ts` dan playlist `.m3u8` |
| `STREAM_ENCODER` | `h264_videotoolbox` (macOS) / `libx264` (Linux) | Encoder video `ffmpeg` (`copy` jika kamera sudah H.264) |
| `STREAM_BITRATE` | `1000k` | Target bitrate transcode HLS |
| `STREAM_FPS` | mengikuti setting XVR | Override manual FPS transcode |
| `STREAM_MAX` | `16` | Batas maksimal proses `ffmpeg` bersamaan |
| `STREAM_IDLE_TIMEOUT` | `90000` | Timeout (ms) sebelum stream idle dihentikan |

---

## Keamanan & Data Lokal

File sensitif berikut sudah dikecualikan di `.gitignore` dan **tidak boleh** di-commit ke repository publik:
- `.env`
- `users.db`
- `config.json`
- `.jwt_secret`
- `*.log`
