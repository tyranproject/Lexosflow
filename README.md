# Lexosflow — Workspace Agen AI Lokal (Go + Wails)

Lexosflow adalah aplikasi desktop lokal untuk bekerja dengan agen AI pada proyek
folder nyata: rencanakan di **Chat**, pecah jadi task di **Board**, jalankan
antrean, review hasil di **Files/Git**, lalu setujui. Semua data tetap di
komputermu, tanpa akun, dan API key memakai kunci milikmu sendiri (BYOK).

Stack: **Go + Wails v2 + WebView2**, frontend **React + TypeScript + Vite**
yang dibundel lokal penuh (tanpa CDN). Hasil build Windows berupa satu file
`Lexosflow.exe` sekitar 12 MB.

## Cara paling mudah (Windows)

Kamu hanya butuh file `Lexosflow.exe` untuk menjalankan aplikasi (Windows
10/11, WebView2 umumnya sudah terpasang). Klik dua kali — selesai. Karena
exe ini belum ditandatangani digital, Windows SmartScreen mungkin menampilkan
peringatan "Windows protected your PC": klik **More info → Run anyway** bila
kamu percaya sumber file-nya.

## Versi installer (Windows)

Selain portable, ada `Lexosflow-Setup-2.5.3.exe` — installer per-user
**tanpa hak administrator** yang memasang Lexosflow ke
`%LOCALAPPDATA%\Programs\Lexosflow`, membuat shortcut Desktop dan Start
Menu (ikon shortcut eksplisit memakai ikon final yang tertanam di
`Lexosflow.exe`), dan mendaftarkan entri uninstall di *Settings →
Installed apps*.
Klik dua kali installer-nya dan ikuti halamannya (termasuk halaman
lisensi Apache-2.0); folder tujuan boleh diganti. Publisher terdaftar
sebagai Argih (tyranproject). Bila versi yang sudah terpasang lebih baru
daripada installer yang dijalankan, installer memperingatkan dulu sebelum
menurunkan versi (downgrade) — pemasangan senyap `/S` dalam keadaan itu
dibatalkan. Installer ini juga belum ditandatangani digital, jadi SmartScreen
mungkin menampilkan peringatan yang sama: **More info → Run anyway** bila
kamu percaya sumber file-nya.

Soal data — ini yang terpenting:

- Data workspace (proyek, chat, board, pengaturan, API key terenkripsi)
  tersimpan terpisah di `%AppData%\Lexosflow`, **bukan** di folder
  instalasi dan bukan di dalam exe.
- **Update**: jalankan installer versi baru di atas yang lama (tutup dulu
  Lexosflow bila sedang berjalan — installer akan mengingatkan). File
  program ditimpa, data tidak disentuh, jadi tidak ada yang hilang.
  Hal yang sama berlaku untuk versi portable: cukup ganti exe-nya.
- **Uninstall**: lewat *Installed apps* atau shortcut "Hapus Lexosflow".
  Program, shortcut, dan registry dihapus, tetapi folder
  `%AppData%\Lexosflow` **sengaja dipertahankan** supaya datamu kembali
  utuh bila nanti memasang lagi. Bila ingin bersih total, hapus folder itu
  secara manual setelah uninstall.
- Installer memeriksa keberadaan Microsoft Edge WebView2 Runtime; bila
  belum ada, ia memberi tahu dan menawarkan membuka halaman unduh resmi
  Microsoft — ia tidak mengunduh apa pun secara diam-diam.
- Instalasi senyap juga bisa: `Lexosflow-Setup-2.5.3.exe /S`.

Membangun ulang installer dari kode sumber: pasang
[NSIS](https://nsis.sourceforge.io/Download) (pastikan `makensis` ada di
PATH), pastikan `build\bin\Lexosflow.exe` sudah ada (lihat
`BUAT-EXE-WINDOWS.bat`), lalu klik dua kali
**`BUAT-INSTALLER-WINDOWS.bat`** atau jalankan manual:

```powershell
makensis installer\Lexosflow.nsi
# hasil: build\bin\Lexosflow-Setup-2.5.3.exe
```

## Membangun dari kode sumber (Windows)

Syarat:

- **Go 1.23.x** dari https://go.dev/dl/ — penting: Wails v2.12.0 gagal
  membuat bindings dengan Go yang jauh lebih baru (terbukti error
  `package "fmt" without types` pada Go 1.27). Pakai Go 1.23.x.
- **Node.js LTS** dari https://nodejs.org/
- **WebView2 Runtime** (bawaan Windows 11 dan sebagian besar Windows 10;
  bila belum ada, unduh Evergreen Bootstrapper dari Microsoft).

Lalu ekstrak ZIP proyek dan pilih salah satu:

- Klik dua kali **`MULAI-DI-WINDOWS.bat`** — memeriksa Go/Node, memasang
  Wails CLI v2.12.0 dan dependency frontend bila belum ada, lalu menjalankan
  `wails dev`.
- Klik dua kali **`BUAT-EXE-WINDOWS.bat`** — sama, tetapi menghasilkan
  `build\bin\Lexosflow.exe`.

Manual:

```powershell
go install github.com/wailsapp/wails/v2/cmd/wails@v2.12.0
cd frontend; npm install; cd ..
wails dev        # mode pengembangan
wails build -platform windows/amd64 -clean   # hasil: build\bin\Lexosflow.exe
```

Pastikan folder `%USERPROFILE%\go\bin` ada di PATH agar perintah `wails`
dikenal.

## Fitur per menu

- **v2.5.3** — panel pemilih model dibatasi tingginya (daftar digeser di dalam panel, pencarian dan level selalu terlihat, tidak menabrak atas jendela); gambar latar sendiri kini dipilih lewat dialog file native Windows dengan validasi aman dan perkecilan otomatis, mengatasi force close/tombol tidak berfungsi pada jalur lama.
- **v2.5.2** — panel pemilih provider/model diringkas profesional ala OpenCode: hanya pencarian, daftar berkelompok, level Low/Medium/High dan Muat ulang dalam satu baris; fitur ketik model manual di panel dihapus.
- **Perbaikan v2.5.1** — navigasi Settings tidak menempel tepi, dropdown model menampilkan seluruh daftar provider, gambar latar berdimensi raksasa ditolak aman (tidak force close), panel pemilih provider/model lebih pekat dan rapi, error provider diterjemahkan jelas dengan tombol Coba lagi.
- **Tampilan Glassmorphism (v2.5.0)** — panel kaca buram melayang di
  atas latar berpendar, sudut membulat besar, garis terang tipis; layout
  dan semua fitur tetap sama. Latar bisa diubah di **Settings >
  Tampilan**: preset pendaran Oranye–Biru (bawaan), Hijau–Biru, Merah
  Muda–Ungu, Gelap Polos, warna solid pilihan sendiri, atau gambar
  sendiri dari file (maks. ±1,1 MB, tersimpan di state lokal dan ikut
  ekspor workspace), plus slider blur dan transparansi panel serta
  sakelar mematikan blur bila terasa berat. Pilihan tersimpan; tema
  terang tetap tersedia dengan gaya kaca yang sama.
- **Top bar & sidebar** — logo Lexosflow, project switcher, pencarian
  **Ctrl+P** (file/task/pesan/memory proyek aktif), badge model aktif
  (sama persis dengan model di composer chat), ikon matahari/bulan untuk
  tema terang/gelap (pilihan tersimpan), pemilih bahasa antarmuka
  **Indonesia/English** (pilihan tersimpan; seluruh teks antarmuka ikut
  bahasa terpilih — isi chat/file dan pesan error dari provider tidak
  diterjemahkan), Settings. Menu Files ada di sidebar, dan di bagian
  bawah sidebar ada tombol **Periksa Update** (pemeriksaan manual yang
  sama seperti panel Update di Settings; tidak mengunduh/memasang
  otomatis, dan alamat pemeriksaannya tertanam di backend, tidak
  ditampilkan).
- **Projects** — tambah folder (Browse/ketik path/buat folder), switch, edit
  nama, hapus dari daftar (folder di disk tidak dihapus), proyek contoh
  nyata berlabel [Contoh]. State tiap proyek terpisah.
- **Chat** — sesi per proyek; agent bawaan (Built-in API) bisa membaca
  folder proyek yang sedang dibuka lewat tools (`list_files`, `read_file`,
  `search_text`) dan mengedit/membuat file (`edit_file`, `write_file`)
  bila provider/model mendukung function calling. Setiap penulisan wajib
  persetujuanmu dulu dengan pratinjau diff; file sensitif (`.env*`,
  `*.pem`, `*.key`, `id_rsa*`, dll.) tidak dibaca tanpa izin eksplisit
  per file dan tidak pernah ditulis agent. Semua akses terkurung di folder
  proyek aktif. Indikator proses menampilkan langkah nyata (membaca/
  mencari/menulis file apa), daftar file yang dibaca/diubah tampil di
  jawaban, dan ada batas waktu (total 3 menit) plus tombol Stop yang
  benar-benar membatalkan — agent tidak menjanjikan pekerjaan latar.
  Bila provider tidak mendukung tools, agent menerima ringkasan struktur
  proyek + isi file `@file` yang kamu sebut (mode konteks ringkasan,
  dilabeli di UI; dalam mode ini agent tidak bisa menulis file).
  Mention `@file` dengan konteks isi file,
  Brainstorm → Create Task (review draft sebelum masuk Backlog), harness
  satu sumber di Settings (Built-in BYOK / Claude Code / OpenCode / Pi),
  indikator house rules & memory terpakai, compact session. Composer ala
  AI coding: tombol Plus untuk melampirkan **berkas format apa pun**
  (maks 10 berkas, tiap maks 10MB). Gambar raster (PNG/JPEG/GIF/WebP,
  maks 4, tiap maks 5MB) terkirim sebagai konteks vision. Berkas
  non-gambar diekstrak isinya di backend menjadi teks konteks (dipotong
  pada batas konteks ±200KB agar tidak membebani model, dan pemotongan
  itu diberitahukan); berkas yang isinya tidak terbaca — misalnya biner,
  terenkripsi, atau format yang tidak didukung ekstraktor — tetap
  terlampir sebagai catatan nama + ukuran saja, dilabeli jujur di
  composer dan di pesan, bukan pura-pura terbaca. Pemilih model dari
  profil provider tersimpan + Refresh + ketik manual, level bekerja
  Low/Medium/High (reasoning_effort bila provider mendukung), dan mode
  **Buat gambar** lewat endpoint `/images/generations` provider (perlu
  model pendukung; gagal dilaporkan jelas). Blok kode substansial dari
  agent (≥8 baris, atau HTML/SVG/Markdown/dokumen) bisa dibuka di
  **panel artefak** di kanan: daftar artefak sesi, pratinjau (HTML di
  iframe sandbox tanpa eksekusi skrip, SVG sebagai gambar, Markdown
  ter-render, kode sebagai teks), ubah judul/isi, unduh, atau simpan ke
  folder proyek (menimpa file yang sudah ada selalu minta persetujuan).
  Blok kode SVG juga dirender jadi gambar aman + unduh/simpan ke proyek;
  blok kode punya tombol salin/unduh. Tanpa API key: mode lokal
  berbasis aturan, dilabeli jujur.
- **Board / List** — kolom Backlog → Queue → In Progress → Waiting
  Approval → Done → Archived, drag-drop, New Task lengkap (prioritas
  P1–P3, acceptance criteria, agent context, nomor tiket), preflight untuk
  task tanpa criteria, Start Queue top-down, summary/logs/recheck/retry
  with feedback/approve/archive, Recent activity, export/import JSON.
- **Files** — explorer folder asli, editor bertab (Ctrl+S simpan asli),
  new/rename/delete/duplicate, search isi proyek, Source Control git
  (status/diff/stage/commit/push/pull berpersetujuan), Git Graph, blame,
  stash, branch checkout, panel Review analisis aturan lokal dengan
  apply/dismiss, Ctrl+Shift+L kirim konteks ke Chat, preview Markdown.
- **Terminal** — tab terminal perintah, shell picker PowerShell/CMD (WSL
  bila terdeteksi), cwd proyek, riwayat, kill/clear.
- **Memory** — catatan berjenis per proyek, pin/disable/edit/hapus, Project
  Learnings, Consolidate menjadi house rules, skor relevansi + decay.
- **Extensions** (toggle, panel hanya muncul bila aktif) — PRD Canvas lokal,
  Vibe Guard (Nudge/Guarded/Strict + scan), UI Craft checklist, Design
  canvas blok, Rewrite App (peta kemampuan folder referensi → draft task),
  Notion lokal (export Markdown, bukan sinkronisasi OAuth), Companion
  (status + pengingat approval, tanpa vision).
- **Settings** — **multi-profil provider**: simpan banyak profil
  (nama, Base URL, model, daftar model hasil Refresh, dan API key
  masing-masing) lalu tandai satu sebagai **AKTIF** dengan tombol
  **Pakai**; profil aktif itulah yang dipakai Chat/Board. Preset
  9Router/OpenRouter/Gemini/OpenAI/Groq/Ollama/LM Studio/Kustom membuat
  **profil baru** (tidak menimpa profil lama). Tiap profil bisa diubah,
  di-**Refresh** daftar modelnya (endpoint `/models` OpenAI-compatible,
  tersimpan per profil; isian manual tetap bisa diketik), dites
  koneksinya, dan dihapus dengan konfirmasi (API key-nya ikut dihapus;
  profil terakhir tidak bisa dihapus, dan bila profil aktif dihapus
  profil aktif pindah ke profil lain). API key lama dari versi
  sebelumnya dimigrasi otomatis ke profil aktif saat Settings dibuka.
  Template harness CLI + deteksi CLI, persetujuan, bahasa antarmuka
  Indonesia/English, tema terang/gelap + warna aksen + kepadatan, MCP
  server lokal, panel **Update** dan panel **Laporan Bug & Saran** yang
  terpisah, ekspor/impor workspace, reset. Diagnostik pada laporan bug
  (versi, OS, nama provider aktif, Base URL, model, jumlah proyek —
  tanpa secret) bisa dimatikan lewat kotak centang sebelum laporan
  disusun.

## Keamanan

- **API key tidak plaintext**: tiap profil provider punya API key sendiri
  di secret store; di Windows disimpan terenkripsi **DPAPI** (terikat
  akun Windows-mu); tidak pernah ditampilkan lagi, tidak masuk
  export/log. Di OS lain fallback AES-256-GCM file 0600.
- Aksi berisiko (perintah dari task/harness, hapus file, commit/push/pull,
  checkout/revert/stash, tool MCP write) berhenti meminta persetujuan berisi
  aksi persis. Pengaturan approvals tidak bisa mematikan konfirmasi
  hapus/commit/push.
- Semua operasi file wajib di dalam folder proyek (path guard anti-traversal,
  teruji termasuk symlink).
- **MCP server** hanya bind `127.0.0.1`, token wajib, allowed projects,
  blocklist, audit log; write tool hanya mode developer + persetujuan di
  aplikasi. Jangan meneruskan (tunnel) MCP ke internet tanpa memahami
  risikonya: token yang bocor berarti orang lain bisa menjalankan perintah.
- Tanpa telemetry, tanpa CDN runtime; jaringan keluar hanya ke provider AI
  pilihanmu dan, saat kamu menekan **Periksa Update** di sidebar atau
  panel Update di Settings, ke alamat pemeriksaan update resmi yang
  tertanam di backend (tidak
  ditampilkan dan tidak bisa diganti dari aplikasi). Pemeriksaan bersifat
  manual: Lexosflow tidak mengunduh atau memasang update secara otomatis;
  bila ada versi baru, tombol **Buka halaman release resmi** membuka
  halaman rilis di browser agar kamu mengunduhnya sendiri.
- Data workspace: JSON atomik di folder data aplikasi
  (`%AppData%\Lexosflow` di Windows). Antarmuka repository disiapkan untuk
  migrasi SQLite kelak.

## Batas jujur

- Editor adalah textarea + highlight sederhana, bukan Monaco, dan belum
  punya autocomplete.
- Terminal adalah terminal perintah satu-satu, bukan PTY penuh (program
  interaktif/REPL tidak didukung).
- Tool agent bawaan (baca/edit/buat file proyek) butuh provider/model yang
  mendukung function calling OpenAI-compatible; tanpa itu berlaku mode
  konteks ringkasan (tidak bisa menulis). Jawaban akhir mode tools tidak
  stream token-per-token. Task Board tanpa perintah menghasilkan ringkasan
  berlabel; task dengan perintah menjalankan perintah asli setelah
  persetujuan.
- Notion masih export Markdown lokal; Companion tanpa vision/klik layar.
- Memory memakai skor kata kunci + decay lokal, bukan embedding model.
- Ekstraksi lampiran bukan sulap: format biner/proprietary yang tidak
  didukung, berkas terenkripsi/berpassword, dan PDF hasil scan (tanpa
  lapisan teks/OCR) tidak terbaca isinya — berkas seperti itu hanya
  terlampir sebagai catatan nama + ukuran. Isi yang terbaca pun
  dipotong pada batas konteks (±200KB) dan pemotongannya diberitahukan.
  Apakah model benar-benar "melihat" gambar juga tergantung dukungan
  vision provider/model yang dipilih.
- Exe dan installer belum ditandatangani digital; cek update hanya
  memeriksa versi secara manual, tidak mengunduh/memasang otomatis.
- Perilaku khusus Windows (DPAPI, PowerShell/CMD, taskkill) terverifikasi
  lewat cross-compile + test logika; uji akhir tetap di Windows-mu.

## Struktur proyek

```text
main.go, app.go        Wails app + binding ke frontend (validasi input)
internal/store         state JSON atomik
internal/secret        DPAPI (Windows) / AES-GCM (lainnya)
internal/files         operasi file + path guard + search
internal/gitx          git whitelist + gerbang persetujuan
internal/proc          proses/terminal/harness CLI streaming
internal/chat          panggilan OpenAI-compatible streaming SSE
internal/analyze       analisis kode aturan lokal
internal/mcp           MCP server localhost + token + audit
frontend/src           React/TS: App, bridge, state, komponen per menu
build/                 ikon aplikasi
installer/             skrip NSIS installer per-user (Lexosflow.nsi)
scripts/               bump-version.sh — satu perintah ganti versi di semua file
```

## Mengganti versi (bump)

Satu perintah mengganti versi di semua file yang memuatnya (`wails.json`,
`frontend/package.json` + `package-lock.json`, `installer/Lexosflow.nsi`,
`BUAT-INSTALLER-WINDOWS.bat`, README ini, `app.go`, `internal/mcp/mcp.go`,
`frontend/src/bridge.ts`). Skrip berhenti tanpa mengubah apa pun bila ada
pola versi yang tidak ditemukan:

```bash
./scripts/bump-version.sh 2.2.0   # Git Bash / WSL / Linux
```

Setelah bump, bangun ulang frontend (`frontend/dist` ter-commit di repo),
exe, dan installer, lalu commit semuanya bersamaan.

## Pengujian

```powershell
go vet ./...
go test ./...
cd frontend; npm run build
```

## Troubleshooting

- **`wails` tidak dikenal** — tambahkan `%USERPROFILE%\go\bin` ke PATH,
  buka terminal baru.
- **Error bindings `package "fmt" without types`** — versi Go terlalu baru
  untuk Wails v2.12.0; pasang Go 1.23.x.
- **Jendela kosong / WebView2** — pasang Microsoft Edge WebView2 Runtime
  (Evergreen) lalu jalankan lagi.
- **SmartScreen/antivirus** — exe belum ditandatangani; periksa hash file
  dari sumber tepercaya sebelum Run anyway.
- **Path dengan spasi di PowerShell** — bungkus tanda kutip:
  `cd "C:\Users\Kamu\Documents\AGENT CODE\lexosflow-wails"`.
- **Harness CLI "tidak terpasang"** — pasang CLI-nya (Claude Code/OpenCode/
  Pi) dan pastikan ada di PATH; template perintah bisa diedit di Settings.
- **Ikon Desktop/Start Menu masih ikon lama setelah update** — shortcut
  yang dibuat installer sudah eksplisit menunjuk ikon final yang tertanam
  di `Lexosflow.exe`, jadi ini hampir selalu cache ikon Windows. Coba
  berurutan: (1) hapus shortcut lama di Desktop, lalu buat shortcut baru
  dari `Lexosflow.exe` terpasang (atau jalankan ulang installer);
  (2) restart Windows Explorer (Task Manager → Windows Explorer →
  Restart); (3) jalankan `ie4uinit.exe -show` dari Run (Win+R) untuk
  menyegarkan cache ikon; bila masih bandel, sign out lalu sign in lagi.
  Langkah-langkah ini tidak menyentuh data di `%AppData%\Lexosflow`.

## Lisensi

Lexosflow dilisensikan di bawah [Apache License 2.0](LICENSE).
Copyright 2026 Argih (tyranproject). Lihat juga file [NOTICE](NOTICE).
