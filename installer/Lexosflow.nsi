; ============================================================================
; Lexosflow — skrip installer NSIS (per-user, tanpa admin)
;
; Kompilasi (dari folder proyek):
;   makensis installer\Lexosflow.nsi
; Hasil bawaan: build\bin\Lexosflow-Setup-2.7.2.exe
; Lokasi hasil dan exe sumber bisa ditimpa saat kompilasi, contoh:
;   makensis /DOUTFILE=C:\hasil\Lexosflow-Setup-2.7.2.exe installer\Lexosflow.nsi
;
; Prinsip data: installer ini TIDAK PERNAH menyentuh %AppData%\Lexosflow
; (data workspace, pengaturan, API key terenkripsi). Install, upgrade, dan
; uninstall hanya mengurus file program, shortcut, dan registry per-user.
; ============================================================================

Unicode True
!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "WordFunc.nsh" ; ${VersionCompare} untuk cek downgrade
!include "x64.nsh"      ; ${RunningX64} untuk guard arsitektur
!include "WinVer.nsh"   ; ${AtLeastWin10} untuk guard versi Windows

!define APPNAME "Lexosflow"
!define APPVERSION "2.7.2"
!define PUBLISHER "Argih (tyranproject)"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\Lexosflow"
!define APP_KEY "Software\Lexosflow"

; Exe sumber: binary portable yang sama persis dengan rilis portable.
!ifndef EXE_SRC
  !define EXE_SRC "..\build\bin\Lexosflow.exe"
!endif
!ifndef OUTFILE
  !define OUTFILE "..\build\bin\Lexosflow-Setup-${APPVERSION}.exe"
!endif
; EstimatedSize (KB) untuk entri Installed apps. CI dan
; BUAT-INSTALLER-WINDOWS.bat menghitungnya dari ukuran exe nyata dan
; meneruskannya sebagai /DESTIMATED_SIZE_KB=<kb>; nilai bawaan di bawah
; adalah ukuran terpasang v2.6.1 (exe 28.011.008 byte + LICENSE/NOTICE/
; THIRD_PARTY_NOTICES + uninstaller). Perbarui bila build manual tanpa
; skrip pembantu dan ukuran exe berubah jauh.
!ifndef ESTIMATED_SIZE_KB
  !define ESTIMATED_SIZE_KB 27611
!endif

Name "${APPNAME} ${APPVERSION}"
OutFile "${OUTFILE}"
InstallDir "$LOCALAPPDATA\Programs\Lexosflow"
InstallDirRegKey HKCU "${APP_KEY}" "InstallDir"
RequestExecutionLevel user
SetCompressor /SOLID lzma
ShowInstDetails show
ShowUninstDetails show

; --- Ikon -------------------------------------------------------------------
!define MUI_ICON "..\build\windows\icon.ico"
!define MUI_UNICON "..\build\windows\icon.ico"

; --- Info versi file installer ----------------------------------------------
VIProductVersion "2.7.2.0"
VIAddVersionKey "ProductName" "Lexosflow"
VIAddVersionKey "CompanyName" "Argih (tyranproject)"
VIAddVersionKey "FileDescription" "Lexosflow Setup"
VIAddVersionKey "FileVersion" "2.7.2.0"
VIAddVersionKey "ProductVersion" "2.7.2.0"
VIAddVersionKey "LegalCopyright" "Copyright 2026 Argih (tyranproject)"

; --- Teks halaman (Bahasa Indonesia) -----------------------------------------
!define MUI_WELCOMEPAGE_TITLE "Selamat datang di pemasangan Lexosflow"
!define MUI_WELCOMEPAGE_TEXT "Program ini akan memasang Lexosflow ${APPVERSION} di akun Windows kamu (tanpa hak administrator).$\r$\n$\r$\nData workspace kamu tersimpan terpisah di %AppData%\Lexosflow dan tidak akan dihapus oleh pemasangan, pembaruan, maupun penghapusan aplikasi ini.$\r$\n$\r$\nKlik Lanjut untuk meneruskan."
!define MUI_FINISHPAGE_RUN "$INSTDIR\Lexosflow.exe"
!define MUI_FINISHPAGE_RUN_TEXT "Jalankan Lexosflow sekarang"
!define MUI_FINISHPAGE_LINK "Lexosflow membutuhkan Microsoft Edge WebView2 Runtime (umumnya sudah ada di Windows 10/11)"
!define MUI_FINISHPAGE_LINK_LOCATION "https://developer.microsoft.com/en-us/microsoft-edge/webview2/"
!define MUI_ABORTWARNING

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_LICENSE "..\LICENSE"
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_UNPAGE_FINISH

!insertmacro MUI_LANGUAGE "Indonesian"

; ============================================================================
; Fungsi bantu
; ============================================================================

; Minta pengguna menutup Lexosflow bila prosesnya berjalan. Deteksi lewat
; daftar proses (tasklist, nama image persis Lexosflow.exe), BUKAN judul
; jendela: judul bisa berubah/tertutup aplikasi lain, dan proses tanpa
; jendela (mis. sedang start) tetap mengunci file exe. Tidak pernah
; membunuh proses secara diam-diam.
!macro EnsureAppClosedImpl FUNCNAME ACTION
Function ${FUNCNAME}
  ${Do}
    nsExec::ExecToStack 'tasklist /FI "IMAGENAME eq Lexosflow.exe" /NH'
    Pop $R0 ; exit code tasklist
    Pop $R1 ; keluaran tasklist
    StrCpy $R9 0
    ${If} $R0 == 0
      ; Cari substring "Lexosflow.exe" (13 karakter) secara manual agar
      ; tidak bergantung plugin/makro tambahan.
      StrLen $R2 $R1
      StrCpy $R3 0
      ${DoWhile} $R3 < $R2
        StrCpy $R4 $R1 13 $R3
        ${If} $R4 == "Lexosflow.exe"
          StrCpy $R9 1
          ${ExitDo}
        ${EndIf}
        IntOp $R3 $R3 + 1
      ${Loop}
    ${EndIf}
    ${If} $R9 == 0
      ${ExitDo}
    ${EndIf}
    ${If} ${Silent}
      Abort "Lexosflow sedang berjalan. Tutup dulu aplikasinya, lalu jalankan ${ACTION} lagi."
    ${EndIf}
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Lexosflow sedang berjalan.$\r$\n$\r$\nTutup dulu aplikasinya agar file program bisa diperbarui dengan aman, lalu klik Coba Lagi. Data kamu tidak akan hilang." IDRETRY +2
    Abort "${ACTION} dibatalkan karena Lexosflow masih berjalan."
  ${Loop}
FunctionEnd
!macroend

!insertmacro EnsureAppClosedImpl EnsureAppClosed "pemasangan"
!insertmacro EnsureAppClosedImpl un.EnsureAppClosed "penghapusan"

; Cek Microsoft Edge WebView2 Runtime dari registry. Bila tidak ditemukan,
; beri tahu + tawarkan membuka halaman unduh resmi Microsoft. Installer
; tidak mengunduh apa pun secara diam-diam dan pemasangan tetap selesai.
Function CheckWebView2
  StrCpy $1 ""
  ReadRegStr $1 HKLM "SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" "pv"
  ${If} $1 == ""
    ReadRegStr $1 HKLM "SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" "pv"
  ${EndIf}
  ${If} $1 == ""
    ReadRegStr $1 HKCU "SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" "pv"
  ${EndIf}
  ${If} $1 == ""
  ${OrIf} $1 == "0.0.0.0"
    DetailPrint "Microsoft Edge WebView2 Runtime tidak terdeteksi."
    ${IfNot} ${Silent}
      MessageBox MB_YESNO|MB_ICONINFORMATION "Lexosflow membutuhkan Microsoft Edge WebView2 Runtime, yang tampaknya belum terpasang di komputer ini (umumnya sudah ada di Windows 10/11).$\r$\n$\r$\nPemasangan Lexosflow tetap selesai. Unduh WebView2 Runtime resmi dari Microsoft di:$\r$\nhttps://developer.microsoft.com/en-us/microsoft-edge/webview2/$\r$\n$\r$\nBuka halaman unduhnya sekarang?" IDNO +2
      ExecShell "open" "https://developer.microsoft.com/en-us/microsoft-edge/webview2/"
    ${EndIf}
  ${Else}
    DetailPrint "Microsoft Edge WebView2 Runtime terdeteksi (versi $1)."
  ${EndIf}
FunctionEnd

; Peringatkan bila versi terpasang (registry DisplayVersion) lebih baru
; daripada installer ini, supaya downgrade tidak terjadi diam-diam.
; Data di %AppData%\Lexosflow tidak disentuh dalam kedua pilihan.
Function CheckDowngrade
  ReadRegStr $2 HKCU "${UNINSTALL_KEY}" "DisplayVersion"
  ${If} $2 == ""
    Return ; belum terpasang — bukan downgrade
  ${EndIf}
  ${VersionCompare} $2 "${APPVERSION}" $3
  ; $3: 0 = sama, 1 = terpasang lebih baru, 2 = installer lebih baru
  ${If} $3 == 1
    ${If} ${Silent}
      Abort "Versi terpasang ($2) lebih baru daripada installer ini (${APPVERSION}). Pemasangan senyap dibatalkan agar tidak downgrade diam-diam."
    ${EndIf}
    MessageBox MB_YESNO|MB_ICONEXCLAMATION "Versi Lexosflow yang terpasang ($2) lebih baru daripada installer ini (${APPVERSION}).$\r$\n$\r$\nMelanjutkan berarti menurunkan versi (downgrade). Data kamu di %AppData%\Lexosflow tidak dihapus, tetapi versi lama mungkin tidak memahami data dari versi baru.$\r$\n$\r$\nTetap lanjutkan downgrade?" IDYES +2
    Abort "Pemasangan dibatalkan: versi terpasang lebih baru."
  ${EndIf}
FunctionEnd

Function .onInit
  SetShellVarContext current
  ; Lexosflow hanya dibangun untuk Windows 10/11 x64 (windows/amd64).
  ; Gagal jelas di awal lebih baik daripada terpasang lalu tidak jalan.
  ${IfNot} ${RunningX64}
    ${If} ${Silent}
      Abort "Lexosflow membutuhkan Windows 64-bit (x64); komputer ini bukan x64."
    ${EndIf}
    MessageBox MB_OK|MB_ICONSTOP "Lexosflow membutuhkan Windows 64-bit (x64).$\r$\n$\r$\nKomputer ini tampaknya bukan x64, jadi pemasangan dibatalkan."
    Abort
  ${EndIf}
  ${IfNot} ${AtLeastWin10}
    ${If} ${Silent}
      Abort "Lexosflow membutuhkan Windows 10 atau 11."
    ${EndIf}
    MessageBox MB_OK|MB_ICONSTOP "Lexosflow membutuhkan Windows 10 atau 11.$\r$\n$\r$\nVersi Windows di komputer ini lebih lama, jadi pemasangan dibatalkan."
    Abort
  ${EndIf}
  Call CheckDowngrade
  Call EnsureAppClosed
FunctionEnd

Function un.onInit
  SetShellVarContext current
  Call un.EnsureAppClosed
FunctionEnd

; ============================================================================
; Pemasangan
; ============================================================================

Section "Lexosflow" SecMain
  SetOutPath "$INSTDIR"
  ; Menimpa exe lama saat upgrade; folder data %AppData%\Lexosflow tidak
  ; disentuh sama sekali oleh installer ini.
  File "${EXE_SRC}"
  ; Lisensi & atribusi pihak ketiga ikut terpasang di folder program.
  File "..\LICENSE"
  File "..\NOTICE"
  File "..\docs\THIRD_PARTY_NOTICES.md"

  ; Shortcut Desktop + Start Menu (per-user). Ikon shortcut dinyatakan
  ; EKSPLISIT: ikon final yang tertanam di Lexosflow.exe (indeks 0), bukan
  ; file ikon terpisah/lama — jadi upgrade selalu menulis ulang shortcut
  ; dengan ikon exe terbaru. (Windows kadang masih menampilkan ikon lama
  ; dari cache; lihat catatan refresh cache ikon di README.)
  CreateShortcut "$DESKTOP\Lexosflow.lnk" "$INSTDIR\Lexosflow.exe" "" "$INSTDIR\Lexosflow.exe" 0
  CreateDirectory "$SMPROGRAMS\Lexosflow"
  CreateShortcut "$SMPROGRAMS\Lexosflow\Lexosflow.lnk" "$INSTDIR\Lexosflow.exe" "" "$INSTDIR\Lexosflow.exe" 0
  CreateShortcut "$SMPROGRAMS\Lexosflow\Hapus Lexosflow.lnk" "$INSTDIR\Uninstall.exe" "" "$INSTDIR\Uninstall.exe" 0

  ; Uninstaller + entri Installed apps (HKCU, tanpa admin).
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  WriteRegStr HKCU "${APP_KEY}" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "${APP_KEY}" "Version" "${APPVERSION}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "Lexosflow"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${APPVERSION}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "Publisher" "${PUBLISHER}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\Lexosflow.exe"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${UNINSTALL_KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "EstimatedSize" ${ESTIMATED_SIZE_KB}
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1

  Call CheckWebView2
SectionEnd

; ============================================================================
; Penghapusan — data di %AppData%\Lexosflow SENGAJA dipertahankan.
; ============================================================================

Section "Uninstall"
  Delete "$DESKTOP\Lexosflow.lnk"
  Delete "$SMPROGRAMS\Lexosflow\Lexosflow.lnk"
  Delete "$SMPROGRAMS\Lexosflow\Hapus Lexosflow.lnk"
  RMDir "$SMPROGRAMS\Lexosflow"

  Delete "$INSTDIR\Lexosflow.exe"
  Delete "$INSTDIR\LICENSE"
  Delete "$INSTDIR\NOTICE"
  Delete "$INSTDIR\THIRD_PARTY_NOTICES.md"
  Delete "$INSTDIR\Uninstall.exe"
  ; RMDir tanpa /r: hanya menghapus folder instalasi bila sudah kosong,
  ; supaya file lain milik pengguna di folder itu tidak ikut terhapus.
  RMDir "$INSTDIR"

  DeleteRegKey HKCU "${UNINSTALL_KEY}"
  DeleteRegKey HKCU "${APP_KEY}"

  ${IfNot} ${Silent}
    MessageBox MB_OK|MB_ICONINFORMATION "Lexosflow sudah dihapus.$\r$\n$\r$\nData kamu (proyek, chat, board, pengaturan, API key) SENGAJA tetap disimpan di:$\r$\n%AppData%\Lexosflow$\r$\n$\r$\nJadi bila nanti memasang Lexosflow lagi, datamu langsung kembali. Bila ingin bersih total, hapus folder itu secara manual."
  ${EndIf}
SectionEnd
