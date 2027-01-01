@echo off
rem check-toolchain.bat - dipanggil file .bat lain (call scripts\check-toolchain.bat).
rem Memastikan Go 1.23.x dan Node.js >= 20 (LTS) terpasang; versi lain
rem ditolak dengan pesan jelas, bukan gagal misterius di tengah build.
rem Keluar dengan errorlevel 1 bila tidak cocok. Lihat README bagian
rem "Bangun dari sumber" dan "Troubleshooting".

where go >nul 2>nul
if errorlevel 1 goto :go_tidak_ada
for /f "tokens=3" %%v in ('go version') do set "LEXO_GO_VER=%%v"
if not "%LEXO_GO_VER:~0,7%"=="go1.23." goto :go_salah_versi
echo [OK] Go %LEXO_GO_VER%

where node >nul 2>nul
if errorlevel 1 goto :node_tidak_ada
for /f %%v in ('node --version') do set "LEXO_NODE_VER=%%v"
set "LEXO_NODE_MAJOR=%LEXO_NODE_VER:~1%"
for /f "tokens=1 delims=." %%m in ("%LEXO_NODE_MAJOR%") do set "LEXO_NODE_MAJOR=%%m"
if %LEXO_NODE_MAJOR% LSS 20 goto :node_salah_versi
echo [OK] Node.js %LEXO_NODE_VER%

where npm >nul 2>nul
if errorlevel 1 goto :npm_tidak_ada
exit /b 0

:go_tidak_ada
echo [X] Go belum terpasang. Unduh Go 1.23.x dari https://go.dev/dl/ lalu jalankan lagi.
exit /b 1

:go_salah_versi
echo [X] Versi Go terpasang %LEXO_GO_VER%, Lexosflow butuh Go 1.23.x
echo     ^(Wails v2.12.0 belum cocok dengan Go yang jauh lebih baru^).
echo     Pasang Go 1.23.x dari https://go.dev/dl/ - lihat Troubleshooting di README.md.
exit /b 1

:node_tidak_ada
echo [X] Node.js belum terpasang. Unduh Node.js LTS 20/22 dari https://nodejs.org/ lalu jalankan lagi.
exit /b 1

:node_salah_versi
echo [X] Node.js terpasang %LEXO_NODE_VER%, Lexosflow butuh Node.js 20 atau lebih baru ^(LTS 20/22 disarankan^).
echo     Unduh dari https://nodejs.org/ - lihat Troubleshooting di README.md.
exit /b 1

:npm_tidak_ada
echo [X] npm tidak ditemukan padahal Node.js ada. Pasang ulang Node.js LTS dari https://nodejs.org/
exit /b 1
