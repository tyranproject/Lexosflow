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
  echo     Lihat Troubleshooting di README.md.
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
if not exist docs\THIRD_PARTY_NOTICES.md (
  echo [X] docs\THIRD_PARTY_NOTICES.md belum ada ^(atribusi lisensi pihak ketiga^).
  echo     Hasilkan dengan: node scripts\generate-third-party-notices.mjs
  pause
  exit /b 1
)
rem EstimatedSize installer dihitung dari ukuran exe nyata (+ ruang
rem LICENSE/NOTICE/notices/uninstaller), bukan angka basi di skrip NSIS.
for %%F in (build\bin\Lexosflow.exe) do set /a LEXO_SIZE_KB=%%~zF/1024+257
echo Mengompilasi installer ^(EstimatedSize %LEXO_SIZE_KB% KB^)...
makensis /DESTIMATED_SIZE_KB=%LEXO_SIZE_KB% installer\Lexosflow.nsi
if errorlevel 1 (
  echo [X] Kompilasi installer gagal. Baca pesan error di atas.
  echo     Lihat Troubleshooting di README.md.
  pause
  exit /b 1
)
echo.
echo [OK] Selesai: build\bin\Lexosflow-Setup-2.7.2.exe
echo Catatan: installer ini belum ditandatangani digital, Windows SmartScreen mungkin memberi peringatan.
certutil -hashfile build\bin\Lexosflow-Setup-2.7.2.exe SHA256
start "" explorer "build\bin"
pause
