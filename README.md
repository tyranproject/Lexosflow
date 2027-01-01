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

Syarat: **Go 1.23.x** (Wails v2.12.0 belum kompatibel dengan Go jauh lebih
baru), **Node.js LTS**, WebView2 Runtime.

```powershell
go install github.com/wailsapp/wails/v2/cmd/wails@v2.12.0
cd frontend; npm install; cd ..
wails dev                                  # pengembangan
wails build -platform windows/amd64 -clean # hasil: build\bin\Lexosflow.exe
```

Atau klik dua kali `MULAI-DI-WINDOWS.bat` / `BUAT-EXE-WINDOWS.bat`.
Installer dibangun dengan NSIS: `BUAT-INSTALLER-WINDOWS.bat`.

```powershell
go vet ./...
go test ./...
cd frontend; npm run build
```

Stack: Go + Wails v2 + WebView2, frontend React + TypeScript + Vite yang
dibundel lokal. State workspace berupa JSON atomik di folder data aplikasi.

## Lisensi

[Apache License 2.0](LICENSE). Copyright 2026 Argih (tyranproject).
Lihat juga [NOTICE](NOTICE).
