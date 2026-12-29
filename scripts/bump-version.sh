#!/usr/bin/env bash
# bump-version.sh — mengganti versi Lexosflow di SEMUA file yang memuatnya
# dengan satu perintah, supaya versi tidak lagi ketinggalan di satu file.
#
# Pemakaian (dari root repo, Git Bash / WSL / Linux):
#   ./scripts/bump-version.sh 2.2.0
#
# Aman: skrip memeriksa dulu bahwa setiap pola versi ditemukan di file
# tujuannya. Bila ada satu saja yang tidak ditemukan (mis. format file
# berubah), skrip berhenti SEBELUM mengubah file apa pun.
#
# File yang diubah (daftar eksplisit — tambah di sini bila ada lokasi baru):
#   wails.json                    info.productVersion
#   frontend/package.json         "version"
#   frontend/package-lock.json    "version" root (2 kemunculan pertama)
#   installer/Lexosflow.nsi       APPVERSION, VIProductVersion,
#                                 FileVersion/ProductVersion (x.y.z.0),
#                                 nama Lexosflow-Setup-x.y.z.exe di komentar
#   BUAT-INSTALLER-WINDOWS.bat    nama Lexosflow-Setup-x.y.z.exe
#   README.md                     nama Lexosflow-Setup-x.y.z.exe
#   app.go                        const Version
#   internal/mcp/mcp.go           serverInfo "version"
#   frontend/src/bridge.ts        versi pratinjau + latest simulasi
#
# TIDAK diubah: versi Wails CLI (v2.12.0), versi dependency, go.mod/go.sum.
# Setelah bump: bangun ulang frontend (frontend/dist ter-commit), build
# exe + installer, lalu commit semuanya bersamaan.
set -euo pipefail

V="${1:-}"
if ! [[ "$V" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "Pemakaian: $0 <versi x.y.z>   contoh: $0 2.2.0" >&2
  exit 1
fi
cd "$(dirname "$0")/.."

# Pola pemeriksaan (grep -E) per file: file|pola
CHECKS=(
  'wails.json|"productVersion":"[0-9]+\.[0-9]+\.[0-9]+"'
  'frontend/package.json|"version":"[0-9]+\.[0-9]+\.[0-9]+"'
  'frontend/package-lock.json|"version": "[0-9]+\.[0-9]+\.[0-9]+"'
  'installer/Lexosflow.nsi|!define APPVERSION "[0-9]+\.[0-9]+\.[0-9]+"'
  'installer/Lexosflow.nsi|VIProductVersion "[0-9]+\.[0-9]+\.[0-9]+\.0"'
  'installer/Lexosflow.nsi|Lexosflow-Setup-[0-9]+\.[0-9]+\.[0-9]+\.exe'
  'BUAT-INSTALLER-WINDOWS.bat|Lexosflow-Setup-[0-9]+\.[0-9]+\.[0-9]+\.exe'
  'README.md|Lexosflow-Setup-[0-9]+\.[0-9]+\.[0-9]+\.exe'
  'app.go|const Version = "[0-9]+\.[0-9]+\.[0-9]+"'
  'internal/mcp/mcp.go|const Version = \"[0-9]+\.[0-9]+\.[0-9]+\"'
  'frontend/src/bridge.ts|version: .[0-9]+\.[0-9]+\.[0-9]+-pratinjau.'
  'frontend/src/bridge.ts|latest: .[0-9]+\.[0-9]+\.[0-9]+.'
)

gagal=0
for entri in "${CHECKS[@]}"; do
  file="${entri%%|*}"; pola="${entri#*|}"
  if [[ ! -f "$file" ]]; then
    echo "[X] File tidak ada: $file" >&2; gagal=1
  elif ! grep -qE "$pola" "$file"; then
    echo "[X] Pola versi tidak ditemukan di $file: $pola" >&2; gagal=1
  fi
done
if [[ "$gagal" -ne 0 ]]; then
  echo "Bump dibatalkan — tidak ada file yang diubah. Perbaiki pola/file di atas, lalu ulangi." >&2
  exit 1
fi

# Fase ubah. Semua pola sudah terverifikasi ada di fase sebelumnya.
# Versi diteruskan lewat environment agar program Perl tidak perlu
# interpolasi shell (menghindari bug escaping).
export LEXOSFLOW_NEW_VERSION="$V"
perl -i -pe 's/("productVersion":")[0-9]+\.[0-9]+\.[0-9]+(")/$1$ENV{LEXOSFLOW_NEW_VERSION}$2/' wails.json
perl -i -pe 's/("version":")[0-9]+\.[0-9]+\.[0-9]+(")/$1$ENV{LEXOSFLOW_NEW_VERSION}$2/' frontend/package.json
# package-lock: hanya 2 kemunculan pertama (root + packages[""]), bukan dependency.
perl -i -pe 's/("version": ")[0-9]+\.[0-9]+\.[0-9]+(")/$n++ < 2 ? "$1$ENV{LEXOSFLOW_NEW_VERSION}$2" : $&/ge' frontend/package-lock.json
perl -i -pe 's/(!define APPVERSION ")[0-9]+\.[0-9]+\.[0-9]+(")/$1$ENV{LEXOSFLOW_NEW_VERSION}$2/; s/(VIProductVersion ")[0-9]+\.[0-9]+\.[0-9]+\.0(")/$1$ENV{LEXOSFLOW_NEW_VERSION}.0$2/; s/(VIAddVersionKey "(?:FileVersion|ProductVersion)" ")[0-9]+\.[0-9]+\.[0-9]+\.0(")/$1$ENV{LEXOSFLOW_NEW_VERSION}.0$2/g; s/Lexosflow-Setup-[0-9]+\.[0-9]+\.[0-9]+\.exe/Lexosflow-Setup-$ENV{LEXOSFLOW_NEW_VERSION}.exe/g' installer/Lexosflow.nsi
perl -i -pe 's/Lexosflow-Setup-[0-9]+\.[0-9]+\.[0-9]+\.exe/Lexosflow-Setup-$ENV{LEXOSFLOW_NEW_VERSION}.exe/g' BUAT-INSTALLER-WINDOWS.bat README.md
perl -i -pe 's/(const Version = ")[0-9]+\.[0-9]+\.[0-9]+(")/$1$ENV{LEXOSFLOW_NEW_VERSION}$2/' app.go
perl -i -pe 's/(const Version = ")[0-9]+\.[0-9]+\.[0-9]+(")/$1$ENV{LEXOSFLOW_NEW_VERSION}$2/' internal/mcp/mcp.go
perl -i -pe "s/(version: ')[0-9]+\.[0-9]+\.[0-9]+(-pratinjau')/\$1\$ENV{LEXOSFLOW_NEW_VERSION}\$2/; s/(latest: ')[0-9]+\.[0-9]+\.[0-9]+(')/\$1\$ENV{LEXOSFLOW_NEW_VERSION}\$2/" frontend/src/bridge.ts

# Verifikasi hasil: versi baru harus muncul di setiap file tujuan.
for file in wails.json frontend/package.json frontend/package-lock.json \
            installer/Lexosflow.nsi BUAT-INSTALLER-WINDOWS.bat README.md \
            app.go internal/mcp/mcp.go frontend/src/bridge.ts; do
  if ! grep -qF "$V" "$file"; then
    echo "[X] Verifikasi gagal: $V tidak ditemukan di $file setelah bump." >&2
    exit 1
  fi
  echo "[OK] $file -> $V"
done
echo "Selesai. Berikutnya: bangun ulang frontend/dist, exe, dan installer Lexosflow-Setup-$V.exe, lalu commit bersamaan."
