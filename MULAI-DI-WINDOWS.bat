@echo off
chcp 65001 >nul
title Lexosflow - Mode Pengembangan
cd /d "%~dp0"
echo ============================================
echo  Lexosflow (Go + Wails) - menjalankan aplikasi
echo ============================================
call scripts\check-toolchain.bat
if errorlevel 1 ( pause & exit /b 1 )
where wails >nul 2>nul
if errorlevel 1 (
  echo Memasang Wails CLI v2.12.0 ^(sekali saja, butuh internet^)...
  go install github.com/wailsapp/wails/v2/cmd/wails@v2.12.0
  if errorlevel 1 (
    echo [X] Gagal memasang Wails CLI. Periksa internet, lalu coba lagi.
    echo     Lihat Troubleshooting di README.md.
    pause
    exit /b 1
  )
  echo Wails CLI terpasang. Bila perintah wails belum dikenal, tutup jendela ini,
  echo buka terminal baru, lalu jalankan file ini lagi. Pastikan folder %%USERPROFILE%%\go\bin ada di PATH.
)
set "NODE_OPTIONS=--max-old-space-size=4096"
if not exist frontend\node_modules (
  echo Memasang dependency frontend persis lockfile ^(npm ci, sekali saja^)...
  pushd frontend
  call npm ci
  if errorlevel 1 ( popd & echo [X] npm ci gagal. Lihat Troubleshooting di README.md. & pause & exit /b 1 )
  popd
)
echo Menjalankan Lexosflow... (jendela aplikasi akan terbuka)
wails dev
pause
