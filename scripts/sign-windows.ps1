<#
.SYNOPSIS
  Menandatangani binary Windows Lexosflow dengan signtool (Authenticode).

.DESCRIPTION
  Skrip rilis untuk maintainer. TANPA sertifikat code-signing, skrip ini
  berhenti dengan pesan jelas dan tidak mengubah file apa pun — rilis
  Lexosflow saat ini BELUM ditandatangani (lihat docs/SIGNING.md).

  Sumber sertifikat (pilih satu):
    1. File PFX:  -PfxPath <path>  atau env LEXOSFLOW_SIGN_PFX.
       Password PFX SELALU diminta lewat prompt aman (Read-Host
       -AsSecureString); jangan pernah menaruh password di argumen,
       env, atau file skrip. Password hanya diteruskan ke signtool
       sebagai argumen /p saat proses berjalan dan tidak dicetak.
    2. Sertifikat di Windows Certificate Store:
       -CertThumbprint <thumbprint> atau env LEXOSFLOW_SIGN_THUMBPRINT.

  Setiap file ditandatangani SHA-256 + timestamp RFC 3161, lalu
  diverifikasi dengan `signtool verify /pa`. Kegagalan apa pun
  menghentikan skrip dengan exit code bukan nol.

  URUTAN RILIS YANG BENAR:
    1. Bangun Lexosflow.exe (BUAT-EXE-WINDOWS.bat).
    2. Tandatangani Lexosflow.exe dengan skrip ini.
    3. Bangun installer (BUAT-INSTALLER-WINDOWS.bat) — NSIS menyematkan
       exe yang SUDAH ditandatangani.
    4. Tandatangani Lexosflow-Setup-<versi>.exe dengan skrip ini.
  Menandatangani installer saja tidak menandatangani exe di dalamnya.

.PARAMETER Files
  File .exe yang ditandatangani. Bawaan: build\bin\Lexosflow.exe dan
  build\bin\Lexosflow-Setup-*.exe yang ada.

.PARAMETER PfxPath
  Path file .pfx. Bawaan dari env LEXOSFLOW_SIGN_PFX.

.PARAMETER CertThumbprint
  Thumbprint sertifikat di Certificate Store (CurrentUser\My atau
  LocalMachine\My). Bawaan dari env LEXOSFLOW_SIGN_THUMBPRINT.

.PARAMETER TimestampUrl
  Server timestamp RFC 3161. Bawaan DigiCert.

.PARAMETER SignToolPath
  Path signtool.exe bila tidak ada di PATH (bagian dari Windows SDK).

.EXAMPLE
  $env:LEXOSFLOW_SIGN_PFX = 'C:\sertifikat\lexosflow.pfx'
  .\scripts\sign-windows.ps1 -Files .\build\bin\Lexosflow.exe

.EXAMPLE
  .\scripts\sign-windows.ps1 -CertThumbprint 'AB12CD...' -Files .\build\bin\Lexosflow-Setup-2.6.0.exe
#>
[CmdletBinding()]
param(
    [string[]]$Files,
    [string]$PfxPath = $env:LEXOSFLOW_SIGN_PFX,
    [string]$CertThumbprint = $env:LEXOSFLOW_SIGN_THUMBPRINT,
    [string]$TimestampUrl = 'http://timestamp.digicert.com',
    [string]$SignToolPath
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot

function Fail([string]$Message) {
    Write-Host "[X] $Message" -ForegroundColor Red
    exit 1
}

# --- signtool -------------------------------------------------------------
if (-not $SignToolPath) {
    $found = Get-Command signtool.exe -ErrorAction SilentlyContinue
    if ($found) {
        $SignToolPath = $found.Source
    } else {
        # Lokasi umum Windows SDK (x64).
        $candidates = Get-ChildItem -Path "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\signtool.exe" -ErrorAction SilentlyContinue |
            Sort-Object FullName -Descending
        if ($candidates) { $SignToolPath = $candidates[0].FullName }
    }
}
if (-not $SignToolPath -or -not (Test-Path -LiteralPath $SignToolPath)) {
    Fail "signtool.exe tidak ditemukan. Pasang Windows SDK (komponen Windows SDK Signing Tools) atau beri -SignToolPath <path signtool.exe>."
}

# --- sertifikat -----------------------------------------------------------
$usePfx = -not [string]::IsNullOrWhiteSpace($PfxPath)
$useStore = -not [string]::IsNullOrWhiteSpace($CertThumbprint)
if ($usePfx -and $useStore) {
    Fail "Pilih satu sumber sertifikat: -PfxPath ATAU -CertThumbprint, bukan keduanya."
}
if (-not $usePfx -and -not $useStore) {
    Fail "Belum ada sertifikat code-signing. Beri -PfxPath <file.pfx> (atau env LEXOSFLOW_SIGN_PFX), atau -CertThumbprint <thumbprint> (atau env LEXOSFLOW_SIGN_THUMBPRINT). Tanpa sertifikat, rilis tetap belum ditandatangani — lihat docs/SIGNING.md."
}
if ($usePfx -and -not (Test-Path -LiteralPath $PfxPath)) {
    Fail "File PFX tidak ditemukan: $PfxPath"
}

# --- file target ----------------------------------------------------------
if (-not $Files -or $Files.Count -eq 0) {
    $binDir = Join-Path $repoRoot 'build\bin'
    $Files = @()
    $exe = Join-Path $binDir 'Lexosflow.exe'
    if (Test-Path -LiteralPath $exe) { $Files += $exe }
    $Files += @(Get-ChildItem -Path (Join-Path $binDir 'Lexosflow-Setup-*.exe') -ErrorAction SilentlyContinue |
        ForEach-Object { $_.FullName })
    if ($Files.Count -eq 0) {
        Fail "Tidak ada file untuk ditandatangani di build\bin. Bangun dulu Lexosflow.exe / installer, atau beri -Files <path>."
    }
}
foreach ($file in $Files) {
    if (-not (Test-Path -LiteralPath $file)) {
        Fail "File tidak ditemukan: $file"
    }
}

# --- password PFX (prompt aman, hanya bila memakai PFX) -------------------
$pfxPassword = $null
if ($usePfx) {
    $secure = Read-Host -Prompt "Password PFX untuk $PfxPath" -AsSecureString
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try {
        $pfxPassword = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
    } finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
    if ([string]::IsNullOrEmpty($pfxPassword)) {
        Fail "Password PFX kosong; penandatanganan dibatalkan."
    }
}

try {
    foreach ($file in $Files) {
        Write-Host "Menandatangani $file ..."
        $signArgs = @(
            'sign',
            '/fd', 'sha256',
            '/tr', $TimestampUrl,
            '/td', 'sha256',
            '/d', 'Lexosflow',
            '/du', 'https://github.com/tyranproject/Lexosflow'
        )
        if ($usePfx) {
            $signArgs += @('/f', $PfxPath, '/p', $pfxPassword)
        } else {
            $signArgs += @('/sha1', $CertThumbprint)
        }
        $signArgs += $file

        & $SignToolPath @signArgs
        if ($LASTEXITCODE -ne 0) {
            Fail "signtool sign gagal untuk $file (exit $LASTEXITCODE). Periksa sertifikat, password, dan koneksi ke server timestamp."
        }

        Write-Host "Memverifikasi $file ..."
        & $SignToolPath verify /pa /v $file
        if ($LASTEXITCODE -ne 0) {
            Fail "signtool verify GAGAL untuk $file (exit $LASTEXITCODE). Jangan rilis file ini."
        }
        Write-Host "[OK] Ditandatangani + terverifikasi: $file" -ForegroundColor Green
    }
} finally {
    # Jangan simpan password lebih lama dari yang perlu.
    $pfxPassword = $null
}

Write-Host ""
Write-Host "Selesai. Ingat urutan rilis: tanda tangani Lexosflow.exe DULU, bangun installer, lalu tanda tangani installer-nya (docs/SIGNING.md)."
