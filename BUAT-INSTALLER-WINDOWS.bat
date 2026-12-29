@echo off
chcp 65001 >nul
title Lexosflow - Buat Installer Windows
cd /d "%~dp0"
echo ============================================
echo  Lexosflow - membuat installer (NSIS)
echo ============================================
where makensis >nul 2>nul
if errorlevel 1 (
  echo [X] NSIS ^(makensis^) belum terpasang.
  echo     Unduh NSIS dari https://nsis.sourceforge.io/Download lalu pasang,
  echo     pastikan folder NSIS ada di PATH, kemudian jalankan file ini lagi.
  pause
  exit /b 1
)
if not exist build\bin\Lexosflow.exe (
  echo [X] build\bin\Lexosflow.exe belum ada.
  echo     Jalankan dulu BUAT-EXE-WINDOWS.bat untuk membuat aplikasinya,
  echo     atau letakkan Lexosflow.exe portable di build\bin\.
  pause
  exit /b 1
)
echo Mengompilasi installer...
makensis installer\Lexosflow.nsi
if errorlevel 1 (
  echo [X] Kompilasi installer gagal. Baca pesan error di atas.
  pause
  exit /b 1
)
echo.
echo [OK] Selesai: build\bin\Lexosflow-Setup-2.2.0.exe
echo Catatan: installer ini belum ditandatangani digital, Windows SmartScreen mungkin memberi peringatan.
start "" explorer "build\bin"
pause
