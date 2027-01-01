# Penandatanganan digital (code signing) & WebView2

## Status saat ini: BELUM ditandatangani

Rilis Lexosflow saat ini **belum ditandatangani digital** — belum ada
sertifikat code-signing untuk proyek ini. Akibatnya Windows SmartScreen
mungkin menampilkan peringatan saat installer/exe pertama dijalankan:
klik **More info → Run anyway** bila kamu mengunduhnya dari
[Releases resmi](https://github.com/tyranproject/Lexosflow/releases)
dan SHA-256 file cocok dengan yang tercantum di catatan rilis.

Dokumen ini menjelaskan cara maintainer menandatangani rilis **nanti,
setelah punya sertifikat**. Sampai itu terjadi, jangan mengklaim
rilis sudah signed di mana pun.

## Cara menandatangani (maintainer, setelah punya sertifikat)

Syarat: Windows + `signtool.exe` (bagian dari Windows SDK, komponen
*Windows SDK Signing Tools*), dan salah satu dari:

- file sertifikat `.pfx` (sertifikat OV/EV dari CA), atau
- sertifikat yang terpasang di Windows Certificate Store
  (mis. dari token USB EV / Azure Trusted Signing yang mengekspos
  sertifikat ke store).

Skripnya: [`scripts/sign-windows.ps1`](../scripts/sign-windows.ps1).
Password PFX selalu diminta lewat prompt aman dan tidak pernah
disimpan di argumen/env/file. Setiap file ditandatangani SHA-256
dengan timestamp RFC 3161 (agar tanda tangan tetap valid setelah
sertifikat kedaluwarsa), lalu diverifikasi `signtool verify /pa`.

**Urutan rilis yang benar** — menandatangani installer saja tidak
menandatangani exe di dalamnya:

```powershell
# 1. Bangun exe portable
.\BUAT-EXE-WINDOWS.bat

# 2. Tandatangani exe-nya dulu
$env:LEXOSFLOW_SIGN_PFX = 'C:\sertifikat\lexosflow.pfx'
.\scripts\sign-windows.ps1 -Stage App

# 3. Bangun installer (NSIS menyematkan exe yang sudah signed)
.\BUAT-INSTALLER-WINDOWS.bat

# 4. Tandatangani installer-nya
.\scripts\sign-windows.ps1 -Stage Installer
```

Alternatif sertifikat di Certificate Store:

```powershell
.\scripts\sign-windows.ps1 -CertThumbprint '<thumbprint>' -Stage App
```

Tanpa sertifikat, skrip berhenti dengan pesan jelas dan tidak mengubah
file apa pun — itu perilaku yang disengaja, bukan error. Skrip juga
sengaja tidak punya bawaan "tandatangani exe + installer sekaligus":
tanpa `-Stage App|Installer` (atau `-Files <path>` eksplisit) ia
berhenti, karena jalan pintas itu membuat exe di dalam installer tetap
unsigned.

File sertifikat (`.pfx`, `.p12`, `.pem`, `.key`, dan `.env*`) sudah
masuk `.gitignore`; tetap simpan PFX di luar folder repo dan jangan
pernah menaruh password-nya di argumen, env, atau file.

Catatan memilih sertifikat (ringkas, periksa harga/kebijakan terbaru
sendiri): sertifikat OV butuh validasi organisasi/individu dan
reputasi SmartScreen dibangun bertahap; EV (token hardware) dan
Azure Trusted Signing memberi reputasi SmartScreen lebih cepat.
Self-signed certificate **tidak** menghilangkan peringatan SmartScreen
untuk pengguna lain dan tidak boleh dipakai untuk rilis publik.

## WebView2 Runtime: diperiksa + tawar unduh resmi, tidak dibundel

Lexosflow (Wails) membutuhkan **Microsoft Edge WebView2 Runtime**,
yang umumnya sudah terpasang di Windows 10/11. Keputusan saat ini
(v2.6.0, dipertahankan dari perilaku installer yang sudah ada):

- Installer NSIS (`installer/Lexosflow.nsi`, fungsi `CheckWebView2`)
  memeriksa WebView2 Runtime di registry
  (`HKLM\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}`,
  lalu `HKLM\SOFTWARE\...`, lalu `HKCU\SOFTWARE\...`, nilai `pv`;
  kosong/`0.0.0.0` dianggap belum terpasang).
- Bila tidak terdeteksi, installer memberi tahu pengguna dan
  **menawarkan membuka halaman unduh resmi Microsoft**
  (https://developer.microsoft.com/en-us/microsoft-edge/webview2/).
  Pemasangan Lexosflow tetap selesai; installer tidak mengunduh atau
  memasang apa pun secara diam-diam. Pada mode senyap (`/S`) tawaran
  tidak ditampilkan, hanya dicatat di detail pemasangan.
- Halaman selesai installer juga memuat tautan WebView2 yang sama.

Kenapa tidak membundel WebView2 (Evergreen Bootstrapper / Fixed
Version) ke dalam installer: bootstrapper resmi tetap mengunduh dari
Microsoft saat pemasangan (butuh jaringan dan persetujuan pengguna
yang jelas), sedangkan membundel Fixed Version menambah ukuran
installer puluhan–ratusan MB, mengunci versi runtime lama yang tidak
menerima pembaruan keamanan otomatis dari Microsoft, dan menambah
kewajiban redistribusi. Selama WebView2 hampir selalu sudah ada di
Windows 10/11, memeriksa + menawarkan unduh resmi adalah pilihan yang
lebih aman dan jujur. Keputusan ini ditinjau lagi bila banyak pengguna
melaporkan WebView2 tidak terpasang.
