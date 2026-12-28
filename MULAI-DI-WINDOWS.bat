@echo off
chcp 65001 >nul
title Lexosflow - Mode Pengembangan
cd /d "%~dp0"
echo ============================================
echo  Lexosflow (Go + Wails) - menjalankan aplikasi
echo ============================================
where go >nul 2>nul
if errorlevel 1 (
  echo [X] Go belum terpasang. Unduh Go 1.23.x dari https://go.dev/dl/ (Wails v2.12 belum cocok Go yang jauh lebih baru) lalu jalankan file ini lagi.
  pause
  exit /b 1
)
where node >nul 2>nul
if errorlevel 1 (
  echo [X] Node.js belum terpasang. Unduh Node.js LTS dari https://nodejs.org/ lalu jalankan lagi.
  pause
  exit /b 1
)
where wails >nul 2>nul
if errorlevel 1 (
  echo Memasang Wails CLI v2.12.0 (sekali saja, butuh internet)...
  go install github.com/wailsapp/wails/v2/cmd/wails@v2.12.0
  if errorlevel 1 (
    echo [X] Gagal memasang Wails CLI. Periksa internet, lalu coba lagi.
    pause
    exit /b 1
  )
  echo Wails CLI terpasang. Bila perintah wails belum dikenal, tutup jendela ini,
  echo buka terminal baru, lalu jalankan file ini lagi. Pastikan folder %%USERPROFILE%%\go\bin ada di PATH.
)
if not exist frontend\node_modules (
  echo Memasang dependency frontend (sekali saja)...
  pushd frontend
  call npm install
  if errorlevel 1 ( popd & echo [X] npm install gagal. & pause & exit /b 1 )
  popd
)
echo Menjalankan Lexosflow... (jendela aplikasi akan terbuka)
wails dev
pause
