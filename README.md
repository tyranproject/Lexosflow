<p align="center">
  <img src="build/appicon.png" width="96" alt="Logo Lexosflow">
</p>

<h1 align="center">Lexosflow</h1>

<p align="center">
  Workspace agen AI lokal untuk Windows: chat, task board, dan review file
  dalam satu aplikasi, memakai API key milikmu sendiri.
</p>

<p align="center">
  <a href="https://github.com/tyranproject/Lexosflow/releases/latest">Unduh versi terbaru</a>
  ·
  <a href="LICENSE">Lisensi Apache-2.0</a>
</p>

## Unduh

Ambil dari [Releases](https://github.com/tyranproject/Lexosflow/releases/latest):

- **`Lexosflow-Setup-<versi>.exe`** — installer per-user, tanpa hak administrator.
- **`Lexosflow.exe`** — versi portable, langsung jalan tanpa instalasi.

Syarat: Windows 10/11 dan Microsoft Edge WebView2 Runtime (umumnya sudah
terpasang; installer memberi tahu bila belum ada).

Exe dan installer **belum ditandatangani digital**, jadi SmartScreen mungkin
menampilkan peringatan: **More info → Run anyway**. SHA-256 tiap file tercantum
di catatan rilis untuk verifikasi.

Data workspace tersimpan di `%AppData%\Lexosflow`, terpisah dari program.
Update dan uninstall tidak menghapus data itu.

## Fitur

- **Chat agen** — agent membaca folder proyek yang dibuka, mencari teks, dan
  mengedit/membuat file dengan persetujuan diff darimu. Indikator langkah
  nyata, tombol Stop, batas waktu jelas.
- **Board & List** — Backlog → Queue → In Progress → Waiting Approval → Done,
  dengan acceptance criteria dan persetujuan sebelum task dianggap selesai.
- **Files & Git** — explorer dan editor file proyek asli; status, diff, stage,
  commit, push/pull dengan gerbang persetujuan.
- **Terminal** — PowerShell/CMD (WSL bila terdeteksi) di folder proyek.
- **Lampiran semua format** — dokumen diekstrak jadi konteks teks; gambar
  dikirim sebagai konteks vision bila model mendukung.
- **Panel artefak** — kode/dokumen dari agent dibuka di panel kanan untuk
  dipratinjau, diubah, diunduh, atau disimpan ke proyek.
- **Multi-provider** — banyak profil provider tersimpan, dipilih langsung dari
  chat beserta model dan level Low/Medium/High.
- **Memory** — catatan proyek dan house rules yang dipakai agent.
- **Extensions lokal** — PRD Canvas, Vibe Guard, UI Craft, Design canvas,
  Rewrite App, export Notion (Markdown), Companion.
- **Tampilan** — tema terang/gelap, latar bisa diganti (preset, warna solid,
  gambar sendiri), antarmuka Indonesia/English.
- **MCP server lokal** — bind `127.0.0.1`, token wajib, audit log, persetujuan
  untuk penulisan.

## Cara pakai cepat

1. Pasang atau jalankan Lexosflow.
2. Buka folder proyekmu dari pemilih proyek di header.
3. Di **Settings → Provider**, pilih preset atau isi Base URL dan API key
   provider-mu, lalu klik **Pakai**.
4. Chat dengan agent, atau buat task di **Board** dan jalankan antreannya.
5. Review hasil di **Files/Git**, lalu setujui.

Tanpa API key, chat berjalan dalam mode lokal terbatas dan dilabeli jelas
di antarmuka.

## Provider

Lexosflow memakai endpoint **OpenAI-compatible** dengan kunci milikmu sendiri
(BYOK) — tidak ada akun Lexosflow dan tidak ada kunci tertanam. Preset
tersedia untuk 9Router, OpenRouter, Gemini, OpenAI, Groq, Ollama, dan
LM Studio; provider lain cukup isi Base URL-nya. Daftar model diambil dari
endpoint `/models` provider lewat tombol Refresh.

Kemampuan agent bergantung pada provider/model: membaca/mengedit file butuh
function calling, gambar butuh vision, pembuatan gambar butuh endpoint
`/images/generations`. Bila tidak didukung, aplikasi menyatakannya, bukan
berpura-pura bisa.

Harness CLI eksternal (Claude Code, OpenCode, Pi) juga bisa dipakai bila
terpasang di komputermu; setiap menjalankannya meminta persetujuanmu.

## Keamanan & privasi

- API key terenkripsi **DPAPI** di Windows (terikat akun Windows-mu), tidak
  ditampilkan lagi, tidak masuk ekspor atau log.
- Semua operasi file terkurung di folder proyek aktif. File sensitif
  (`.env*`, `*.pem`, `*.key`, `id_rsa*`, dan sejenisnya) tidak dibaca tanpa
  izin eksplisit per file dan tidak pernah ditulis agent.
- Aksi berisiko — menulis file, menjalankan perintah, commit/push, menghapus —
  selalu meminta persetujuan berisi aksi persisnya.
- Tanpa telemetry, tanpa CDN saat runtime. Jaringan keluar hanya ke provider
  pilihanmu dan, saat kamu menekan **Periksa Update**, ke GitHub untuk
  memeriksa versi. Update tidak diunduh atau dipasang otomatis.

## Batas saat ini

- Editor memakai Monaco; belum ada LSP/autocomplete proyek.
- Terminal PTY penuh untuk shell yang terdeteksi (PowerShell/CMD/WSL).
- Memory memakai skor kata kunci lokal secara bawaan. Pencarian semantik
  embedding bersifat opsional: hanya berjalan setelah toggle persetujuan
  di menu Memory dinyalakan (teks memory dikirim ke provider aktif), dan
  hanya bila provider mendukung endpoint `/embeddings`; bila tidak,
  pencarian jatuh kembali ke kata kunci dan dilabeli apa adanya.
- PDF hasil scan di-OCR di Windows (Windows.Media.Ocr, maks 20
  halaman): gambar JPEG, FlateDecode, CCITT, LZW, ASCII85/Hex, dan
  RunLength didekode lokal; JBIG2/JPEG2000 di-render per halaman
  dengan Windows.Data.Pdf. PDF sebagian teks sebagian pindai
  mengembalikan keduanya. Di sistem non-Windows OCR tidak tersedia;
  aplikasi menyatakannya beserta saran tindak lanjut.
- Belum ditandatangani digital (lihat [docs/SIGNING.md](docs/SIGNING.md));
  butuh WebView2 Runtime — installer memeriksanya dan menawarkan unduh
  resmi Microsoft bila belum ada, tidak membundelnya.

## Bangun dari sumber

Syarat toolchain (dicek otomatis oleh file `.bat`):

- **Go 1.23.x** — Wails v2.12.0 belum kompatibel dengan Go jauh lebih baru.
- **Node.js 20 atau lebih baru** (LTS 20/22 disarankan) + npm 10+.
- WebView2 Runtime untuk menjalankan hasilnya; NSIS hanya untuk installer.

`frontend/dist` **tidak di-commit** (ada di `.gitignore`): ia hasil build
frontend yang ditanam ke exe. Clone segar karena itu wajib membangun
frontend dulu. **Jangan** membangun dengan `go build` sendirian pada
clone segar — tanpa dist lengkap hasilnya exe berlayar kosong.
`scripts/check-frontend-dist.mjs` memeriksa kelengkapan dist dan gagal
dengan pesan jelas bila belum siap.

```powershell
go install github.com/wailsapp/wails/v2/cmd/wails@v2.12.0
$env:NODE_OPTIONS = '--max-old-space-size=4096'  # build Monaco rawan OOM
cd frontend; npm ci; npm run build; cd ..
node scripts/check-frontend-dist.mjs
wails build -platform windows/amd64 -clean -s   # hasil: build\bin\Lexosflow.exe
wails dev                                       # pengembangan
```

`npm ci` (bukan `npm install`) memasang dependency persis
`package-lock.json`. `wails build` tanpa `-s` juga benar: ia menjalankan
`npm ci` + build frontend sendiri sesuai `wails.json`.

Atau klik dua kali `MULAI-DI-WINDOWS.bat` / `BUAT-EXE-WINDOWS.bat`
(keduanya mengecek versi Go/Node, memasang Wails CLI bila belum ada,
menjalankan `npm ci`, dan memverifikasi dist). Installer dibangun
dengan NSIS: `BUAT-INSTALLER-WINDOWS.bat` (menghitung `EstimatedSize`
dari ukuran exe nyata dan mencetak SHA-256).

```powershell
go vet ./...
go test ./...
cd frontend; npm run build
```

CI GitHub Actions (`.github/workflows/build-windows.yml`) menjalankan
urutan yang sama pada clone segar Windows — `npm ci` + `NODE_OPTIONS`,
cek dist, `go vet`/`go test`, `wails build`, installer NSIS, dan
`SHA256SUMS.txt` — lalu mengunggah exe + installer sebagai artefak.

Stack: Go + Wails v2 + WebView2, frontend React + TypeScript + Vite yang
dibundel lokal. State workspace berupa JSON atomik di folder data aplikasi.

## Troubleshooting

- **`go build` menghasilkan exe berlayar kosong** — frontend belum
  dibangun. Jalankan `cd frontend; npm ci; npm run build; cd ..`, lalu
  `node scripts/check-frontend-dist.mjs`, baru `wails build ...`.
  Jangan commit `frontend/dist`.
- **Versi Go ditolak file `.bat`** — terpasang bukan Go 1.23.x. Pasang
  Go 1.23.x dari https://go.dev/dl/ (Wails v2.12.0 belum cocok dengan
  Go yang jauh lebih baru), buka terminal baru, coba lagi.
- **Node.js ditolak / `npm ci` gagal** — butuh Node.js 20+ (LTS 20/22)
  dari https://nodejs.org/. `npm ci` menghapus `node_modules` dan
  memasang persis lockfile; bila gagal karena jaringan, ulangi setelah
  koneksi stabil. Jangan mengganti dengan `npm install` untuk rilis —
  hasilnya bisa beda dari lockfile/CI.
- **Build frontend kehabisan memori (OOM / "heap out of memory")** —
  set `$env:NODE_OPTIONS = '--max-old-space-size=4096'` di PowerShell
  (file `.bat` dan CI sudah melakukannya), tutup aplikasi berat lain,
  lalu ulangi.
- **Perintah `wails` tidak dikenal setelah terpasang** — tutup terminal,
  buka yang baru, dan pastikan `%USERPROFILE%\go\bin` ada di PATH.
- **`makensis` tidak dikenal** — pasang NSIS dari
  https://nsis.sourceforge.io/Download dan tambahkan folder NSIS ke
  PATH, atau bangun installer lewat CI.
- **SmartScreen memperingatkan saat exe/installer dijalankan** — rilis
  belum ditandatangani digital. Unduh hanya dari Releases resmi,
  cocokkan SHA-256 dengan catatan rilis, lalu **More info → Run
  anyway**. Lihat [docs/SIGNING.md](docs/SIGNING.md).
- **Aplikasi tidak terbuka / meminta WebView2** — pasang Microsoft Edge
  WebView2 Runtime dari
  https://developer.microsoft.com/en-us/microsoft-edge/webview2/
  (installer Lexosflow memeriksanya dan menawarkan tautan resmi ini).
- **Ikon shortcut masih ikon lama setelah upgrade** — cache ikon
  Windows. Hapus shortcut lama, buat ulang dari
  `%LocalAppData%\Programs\Lexosflow\Lexosflow.exe`, atau restart
  Windows Explorer.

## Lisensi

[Apache License 2.0](LICENSE). Copyright 2026 Argih (tyranproject).
Lihat juga [NOTICE](NOTICE) dan atribusi komponen pihak ketiga di
[docs/THIRD_PARTY_NOTICES.md](docs/THIRD_PARTY_NOTICES.md) (ikut
terpasang oleh installer; dihasilkan ulang dengan
`node scripts/generate-third-party-notices.mjs` setelah `npm ci` dan
`go mod download` bila dependensi berubah).
