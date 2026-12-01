# VisionWall — Web CCTV Monitor & Android TV/STB (`BL VisionWall`)

Dashboard web modern bergaya **Aurora Bento Glass** untuk memantau live CCTV **Dahua XVR / NVR / DVR** langsung di browser maupun sebagai aplikasi **Android TV / STB (`BL VisionWall`)**, lengkap dengan manajemen multi-user, multi-device, dan deployment Docker.

---

## Fitur Utama

### Web Dashboard (`VisionWall`)
- **Live Streaming & Snapshot**
  - **LIVE (HLS):** RTSP XVR (HEVC/H.264) → transcode H.264 via `ffmpeg` (`h264_videotoolbox` di macOS, `libx264` di Linux/Docker) → diputar di browser menggunakan `hls.js`.
  - **SNAPSHOT:** Polling JPEG via CGI (`snapshot.cgi`) dengan interval yang dapat diatur, sekaligus fallback otomatis jika stream RTSP tidak tersedia.
- **Grid, Navigasi & Memori Tampilan**
  - Pilihan layout **1 / 4 / 9 / 16** (plus tombol otomatis sesuai jumlah channel terdeteksi dari XVR).
  - Tombol navigasi **kanan/kiri** (`‹` / `›`) serta shortcut keyboard `←` / `→` untuk berpindah channel/halaman saat memakai tampilan **1**, **4**, atau **9**.
  - **Penyimpanan tampilan terakhir:** Pilihan layout, mode (`LIVE`/`SNAPSHOT`), halaman, dan channel fokus otomatis tersimpan di `localStorage` dan langsung dipulihkan saat aplikasi dibuka kembali.
  - Klik tile untuk perbesar ke 1 channel, fullscreen, unduh snapshot, dan reconnect.
- **Manajemen Multi-User & Multi-Device**
  - Role **`superadmin`**, **`admin`**, dan **`user`** dengan autentikasi JWT + `HttpOnly` cookie dan validasi status aktif/kedaluwarsa di SQLite.
  - Indikator akun pada topbar menampilkan **`username/ROLE`** (mis. `tvtcl/USER`).
  - Pembuatan, penonaktifan, reset password, penghapusan user, dan pengaturan tanggal berakhir masa berlaku akun (`date picker`).
  - Penautan device dilakukan terpusat di halaman **Manage User**, dan halaman **Daftar Device** menampilkan daftar **User Tertaut** pada setiap device.
  - Activity log untuk audit login, perubahan user, dan pengelolaan device.
- **Tampilan Aurora Bento Glass**
  - Desain frosted glass dengan latar belakang aurora mesh, responsif, dan konsisten di halaman Live Monitor, Login, serta Admin Dashboard.

### Aplikasi Android TV / STB (`BL VisionWall`)
- Source project berada di [`android-tv/`](android-tv/) dan APK siap pakai tersedia di [`android-tv/BL-VisionWall.apk`](android-tv/BL-VisionWall.apk) (`com.bondanglangit.visionwall`).
- **Setup Awal & Pengaturan di Dalam Aplikasi:**
  - Saat pertama kali dibuka, muncul dialog **Setup Awal** untuk mengatur **URL Backend/Web** (default `https://visionwall.bondanglangit.com`), **Orientasi Layar** (`Landscape`, `Portrait`, `Otomatis`), dan **Auto Start on Boot** (`RECEIVE_BOOT_COMPLETED`).
  - Pengaturan dapat diubah kapan saja lewat tombol pengaturan Android di **sebelah kanan tombol Ganti Password** pada topbar, tombol `MENU`/`INFO`/`SETTINGS` di remote TV, atau menu `Back`.
- **Mode TV/STB:** Fullscreen otomatis (tersembunyi sidebar agar area kamera penuh), layar tetap menyala (`FLAG_KEEP_SCREEN_ON`), autoplay media, serta dukungan navigasi D-pad kiri/kanan untuk ganti channel/halaman.

---

## Arsitektur

```text
Browser / BL VisionWall (Android)
        │
        ▼ (HLS / JPEG / REST API)
Express Server (:3100) ──► SQLite (users, devices, user_devices, activity_log)
        │
        ▼ (RTSP + HTTP Digest CGI)
Dahua XVR / NVR / DVR
```

- `server.js` — REST API, autentikasi JWT/cookie, proxy snapshot, dan routing HLS per device.
- `lib/dahua.js` — HTTP Digest authentication & CGI Dahua (`ChannelTitle`, `VideoIn`, `Encode`, `snapshot.cgi`).
- `lib/streamManager.js` — Pengelola proses `ffmpeg` on-demand per `deviceId:channel` dengan auto-stop saat idle.
- `lib/database.js`, `lib/auth.js`, `lib/devices.js` — Penyimpanan SQLite, migrasi skema otomatis, hashing password (`bcryptjs`), dan kontrol akses per device.
- `public/` — Frontend vanilla JS + CSS Aurora Bento Glass (`index.html`, `login.html`, `admin.html`).
- `android-tv/` — Project Android TV/STB (`BL VisionWall`) + `BL-VisionWall.apk`.

---

## Menjalankan Server

### 1. Lokal (Node.js 20+)
```bash
npm install
npm start
```
Buka **http://localhost:3100**

> Akun `superadmin` default dibuat otomatis saat database baru dibuat:
> - **Username:** `superadmin`
> - **Password:** `changeme123` (atau sesuai env `DEFAULT_SUPERADMIN_PASSWORD`)
>
> Segera ganti password setelah login pertama kali.

### 2. Docker / NAS
Project ini sudah dilengkapi `Dockerfile` dan `docker-compose.yml` (`node:20-trixie-slim`, `ffmpeg-static`, `network_mode: host` agar container dapat mengakses perangkat XVR di LAN secara langsung, volume persisten `./data:/app/data`, dan `tmpfs` untuk segmen HLS).

> Server secara otomatis memprioritaskan resolusi **IPv4** untuk koneksi HTTP CGI dan RTSP `ffmpeg` sehingga domain dengan dual-stack IPv4/IPv6 tetap terhubung stabil ke XVR.

```bash
mkdir -p data
docker compose up -d --build
```
Aplikasi berjalan di port `3100` (`http://<IP-NAS>:3100`).

---

## Instalasi Aplikasi Android TV / STB (`BL VisionWall`)

- **Langsung dari APK:** Unduh [`android-tv/BL-VisionWall.apk`](android-tv/BL-VisionWall.apk) lalu install di Android TV/STB (via File Manager / USB atau `adb install -r android-tv/BL-VisionWall.apk`).
- **Build ulang dari source:**
  ```bash
  cd android-tv
  ./gradlew assembleDebug
  ```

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

File sensitif berikut dikecualikan di `.gitignore` dan **tidak boleh** di-commit ke repository publik:
- `.env`
- `users.db`
- `config.json`
- `.jwt_secret`
- `*.log`
