@echo off
chcp 65001 >nul
title Lexosflow - Buat EXE Windows
cd /d "%~dp0"
echo ============================================
echo  Lexosflow - membuat Lexosflow.exe
echo ============================================
call scripts\check-toolchain.bat
if errorlevel 1 ( pause & exit /b 1 )
where wails >nul 2>nul
if errorlevel 1 (
  echo Memasang Wails CLI v2.12.0 ^(sekali saja, butuh internet^)...
  go install github.com/wailsapp/wails/v2/cmd/wails@v2.12.0
  if errorlevel 1 ( echo [X] Gagal memasang Wails CLI. Lihat Troubleshooting di README.md. & pause & exit /b 1 )
)
rem Build frontend (Monaco) rawan kehabisan memori tanpa batas heap ini.
set "NODE_OPTIONS=--max-old-space-size=4096"
echo Memasang dependency frontend persis lockfile ^(npm ci^)...
pushd frontend
call npm ci
if errorlevel 1 ( popd & echo [X] npm ci gagal. Lihat Troubleshooting di README.md. & pause & exit /b 1 )
echo Membangun frontend...
call npm run build
if errorlevel 1 ( popd & echo [X] Build frontend gagal. Lihat Troubleshooting di README.md. & pause & exit /b 1 )
popd
rem Gagal keras bila dist tidak lengkap; tanpa ini exe bisa kosong diam-diam.
node scripts\check-frontend-dist.mjs
if errorlevel 1 ( pause & exit /b 1 )
echo Membangun aplikasi... ini bisa beberapa menit pada kali pertama.
rem -s: frontend sudah dibangun + diverifikasi di atas, jangan diulang.
wails build -platform windows/amd64 -clean -s
if errorlevel 1 (
  echo [X] Build gagal. Baca pesan error di atas; lihat bagian Troubleshooting di README.md.
  pause
  exit /b 1
)
echo.
echo [OK] Selesai: build\bin\Lexosflow.exe
echo Catatan: exe ini belum ditandatangani digital, Windows SmartScreen mungkin memberi peringatan.
certutil -hashfile build\bin\Lexosflow.exe SHA256
start "" explorer "build\bin"
pause
