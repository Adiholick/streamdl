# StreamDL - High-Performance Parallel Video Stream Downloader

**StreamDL** adalah bot terminal Windows untuk mendownload video streaming dari situs web pemutar video atau link `.m3u8` langsung. Dirancang dengan **arsitektur multi-job paralel (hingga 4 video sekaligus)**, **Segment Pool multi-koneksi (16 koneksi paralel per video)**, serta sistem **Zero-Residual Lifecycle Cleaner** yang menjamin 100% tidak ada berkas atau folder temporary yang tertinggal.

---

## ⚡ Fitur Utama & Peningkatan Performa

- **Zero-Residual Temporary Cleaner (Jaminan 100% Bersih)**:
  - Setiap folder segmen temporary (`.temp_*`) dibungkus dalam blok `try ... finally` yang **pasti menghapus folder seketika** baik unduhan berhasil maupun gagal.
  - Hook proses darurat (`SIGINT` / `Ctrl+C`, `SIGTERM`, dan `exit`): jika pengguna membatalkan proses secara paksa di tengah jalan, semua direktori temporary aktif dihapus secara instan.
  - Auto-sweeper saat startup dan selesai batch: memindai dan membersihkan otomatis folder residu lama jika pernah terjadi force close/mati lampu.
  - Pembersihan berkas `.mp4` parsial: jika unduhan gagal di tengah jalan, berkas yang belum tuntas langsung dihapus agar tidak meninggalkan file korup 0-byte.
- **4 Job Video Bersamaan (*Concurrent Jobs*)**:
  - Secara default memproses hingga **4 video secara simultan** jika daftar link lebih dari 1.
  - Slot antrean cerdas: begitu salah satu video selesai, slot langsung diisi oleh video berikutnya dari antrean.
  - Jumlah job bersamaan dapat diatur secara fleksibel lewat opsi `-c` / `--concurrency` (contoh: `-c 4` atau `-c 2`).
- **Segment Pool (16 Koneksi Paralel per Video)**:
  - Mengunduh potongan segmen video (`.ts`, `.m4s`, `.js`) secara multi-threaded (16 thread paralel) via HTTP Keep-Alive.
  - Memotong jeda latensi RTT jaringan CDN: unduhan video 12 menit selesai hanya dalam **~36 detik** (5x lebih cepat dibanding unduhan sekuensial bawaan FFmpeg).
  - Mendukung dekripsi native HLS **AES-128-CBC** secara otomatis.
- **Tampilan Multi-Progress Bar yang Rapih**:
  - Setiap job yang aktif memiliki bar progress tersendiri (`[Slot 1]` s/d `[Slot 4]`) lengkap dengan persentase, jumlah segmen, dan kecepatan transfer bita real-time (`MB/s`).
  - Terminal bersih tanpa tumpang-tindih teks (*no stdout scramble*).
- **Ekstraksi Header Lengkap & Bypass Ekstensi**:
  - Menyadap header asli (`Referer`, `Cookie`, `User-Agent`, `Origin`) untuk menghindari blokir `HTTP 403 Forbidden`.
  - Mengizinkan segmen tersamar (`.js`, `.bin`, `.png`) via `-allowed_segment_extensions ALL`.
- **Dukungan Situs Fleksibel (Vidara, Vikuy & Universal MP4/HLS)**:
  - Ekstraktor cepat instan tanpa browser (~400ms) untuk **Vidara** (`vidara.to`, `sufgbva.com`) dan **Vikuy** (`vikuy.click`).
  - Sniffer otomatis Playwright untuk situs pemutar video HLS (`.m3u8`) maupun direct video (`.mp4`, `.webm`).
- **Pelepasan Memori Browser Seketika**:
  - Browser Playwright hanya hidup 2–3 detik untuk menyadap stream, kemudian langsung ditutup seketika untuk melepaskan 100% RAM browser.

---

## 📁 Struktur Direktori Proyek

```
streamdl/
├── package.json          # Konfigurasi dependensi (playwright-core)
├── README.md             # Dokumentasi lengkap sistem
├── links.example.txt     # Contoh berkas antrean tautan video
├── src/
│   ├── cli.js            # Entrypoint terminal (REPL & argumen CLI batch)
│   ├── queue.js          # Pengelola antrean 4 job bersamaan & alokasi slot
│   ├── multibar.js       # Engine visualisasi multi-progress bar terminal
│   ├── segment_pool.js   # Engine download 16 segmen paralel + dekripsi AES-128
│   ├── sniffer.js        # Playwright headless browser sniffer & header extractor
│   ├── downloader.js     # Engine fallback transmuxing FFmpeg langsung
│   └── utils.js          # Zero-residual cleaner, parser URL, ANSI warna, sanitasi
└── downloads/            # Direktori penyimpanan berkas video .mp4 hasil unduhan
```

---

## 🚀 Panduan Penggunaan

Buka terminal (PowerShell atau Command Prompt), lalu masuk ke direktori `streamdl`:

```powershell
cd streamdl
```

### 1. Download Banyak Link Sekaligus (Batch 4 Job Bersamaan)

#### A. Menggunakan Berkas Daftar Tautan (`-f` / `--file`)
Buat berkas teks (contoh `links.txt`) berisi satu URL per baris:
```text
https://vidara.to/v/TW8llpENulKui
https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8
https://site-lain.com/video3
https://site-lain.com/video4
```
Jalankan:
```powershell
npm start -- -f links.txt
```
*Catatan:* Tidak perlu menuliskan `-c 4` karena nilai 4 sudah menjadi bawaan (*default*).

#### B. Menggunakan Banyak Argumen Sekaligus
```powershell
npm start -- "https://vidara.to/v/TW8llpENulKui" "https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8"
```

#### C. Lewat Prompt Interaktif REPL
Cukup jalankan `npm start`, lalu tempel beberapa link yang dipisahkan oleh spasi, koma, atau baris baru:
```text
StreamDL > https://vidara.to/v/TW8llpENulKui https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8
```

---

## 🛡️ Jaminan Kebersihan Disk (Zero-Residual Engine)

1. **Blok Eksekusi `try ... finally`**: Direktori temporary `.temp_*` dihapus seketika begitu proses transmuxing lokal selesai atau jika terjadi kegagalan (100% fail-safe).
2. **Penanganan `Ctrl + C` (SIGINT)**: Jika Anda membatalkan proses di tengah jalan, handler darurat langsung memusnahkan seluruh folder segmen sementara dan file parsial sebelum aplikasi keluar.
3. **Penyisiran Otomatis (*Auto-Sweeper*)**: Setiap kali `streamdl` dimulai atau selesai memproses antrean, folder `downloads/` dipindai untuk memastikan tidak ada residu folder `.temp_*` yang tersisa.
