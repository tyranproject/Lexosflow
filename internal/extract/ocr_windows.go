//go:build windows

package extract

// OCR Windows.Media.Ocr lewat PowerShell WinRT (v2.6.0).
//
// Gambar JPEG tertanam PDF ditulis ke folder sementara per pengguna,
// lalu satu proses powershell.exe (Windows PowerShell 5.1, selalu ada
// di Windows 10/11) memuat tipe WinRT Windows.Media.Ocr.OcrEngine,
// membuka tiap gambar dengan BitmapDecoder, dan mengenali teksnya
// dengan bahasa profil pengguna (TryCreateFromUserProfileLanguages).
// Semua lokal: tidak ada file yang dikirim ke jaringan. Folder
// sementara dihapus sesudahnya, berhasil atau gagal.
//
// Skrip dikirim sebagai -EncodedCommand (base64 UTF-16LE) agar tidak
// ada masalah quoting; path gambar lewat argumen ($args), bukan
// disisipkan ke teks skrip.

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unicode/utf16"
)

const (
	ocrTimeout       = 2 * time.Minute
	ocrMaxOutputByte = 1 << 20 // teks OCR 20 halaman jauh di bawah ini
	ocrPageMarker    = "===LEXOSFLOW-OCR-PAGE==="
)

// Skrip WinRT. Penanda error khusus di stderr dipetakan Go menjadi
// pesan bahasa Indonesia yang spesifik.
const ocrPowerShellScript = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
$null = [Windows.Storage.Streams.IRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType = WindowsRuntime]
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation` + "`1" + `'
})[0]
function Await($task, $type) {
  $method = $asTaskGeneric.MakeGenericMethod($type)
  $netTask = $method.Invoke($null, @($task))
  $netTask.Wait(-1) | Out-Null
  $netTask.Result
}
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if ($null -eq $engine) {
  [Console]::Error.WriteLine('LEXOSFLOW_OCR_NO_ENGINE')
  exit 3
}
foreach ($path in $args) {
  $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($path)) ([Windows.Storage.StorageFile])
  $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  try {
    $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    if ($bitmap.PixelWidth -gt [Windows.Media.Ocr.OcrEngine]::MaxImageDimension -or
        $bitmap.PixelHeight -gt [Windows.Media.Ocr.OcrEngine]::MaxImageDimension) {
      [Console]::Error.WriteLine('LEXOSFLOW_OCR_TOO_BIG')
      exit 4
    }
    if ($bitmap.BitmapPixelFormat -ne [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8) {
      $bitmap = [Windows.Graphics.Imaging.SoftwareBitmap]::Convert($bitmap, [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8)
    }
    $result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
    [Console]::Out.WriteLine('===LEXOSFLOW-OCR-PAGE===')
    [Console]::Out.WriteLine($result.Text)
  } finally {
    $stream.Dispose()
  }
}
`

// limitedBuffer menampung keluaran proses sampai batas, membuang
// sisanya, agar proses OCR yang berisik tidak menghabiskan memori.
type limitedBuffer struct {
	buf       bytes.Buffer
	remaining int
	truncated bool
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	if b.remaining <= 0 {
		b.truncated = true
		return len(p), nil
	}
	if len(p) > b.remaining {
		b.buf.Write(p[:b.remaining])
		b.remaining = 0
		b.truncated = true
		return len(p), nil
	}
	b.remaining -= len(p)
	return b.buf.Write(p)
}

func ocrImages(images []pdfImage) ([]string, error) {
	powershell, err := exec.LookPath("powershell.exe")
	if err != nil {
		powershell, err = exec.LookPath("pwsh.exe")
		if err != nil {
			return nil, errors.New("powershell.exe tidak ditemukan, jadi Windows.Media.Ocr tidak bisa dipanggil.")
		}
	}
	dir, err := os.MkdirTemp("", "lexosflow-ocr-*")
	if err != nil {
		return nil, fmt.Errorf("folder sementara OCR tidak bisa dibuat: %s.", err)
	}
	defer os.RemoveAll(dir)

	paths := make([]string, 0, len(images))
	for i, image := range images {
		path := filepath.Join(dir, fmt.Sprintf("halaman-%03d.%s", i+1, image.ext))
		if err := os.WriteFile(path, image.data, 0o600); err != nil {
			return nil, fmt.Errorf("gambar halaman %d tidak bisa ditulis untuk OCR: %s.", i+1, err)
		}
		paths = append(paths, path)
	}

	ctx, cancel := context.WithTimeout(context.Background(), ocrTimeout)
	defer cancel()
	args := append([]string{
		"-NoProfile", "-NonInteractive",
		"-EncodedCommand", encodePowerShellCommand(ocrPowerShellScript),
	}, paths...)
	cmd := exec.CommandContext(ctx, powershell, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	stdout := &limitedBuffer{remaining: ocrMaxOutputByte}
	stderr := &limitedBuffer{remaining: 16 << 10}
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	runErr := cmd.Run()
	if ctx.Err() != nil {
		return nil, fmt.Errorf("OCR kehabisan waktu (%d menit) dan dihentikan.", int(ocrTimeout.Minutes()))
	}
	if runErr != nil {
		errText := stderr.buf.String()
		switch {
		case strings.Contains(errText, "LEXOSFLOW_OCR_NO_ENGINE"):
			return nil, errors.New("Windows.Media.Ocr tidak tersedia untuk bahasa profil Windows ini (paket bahasa OCR belum terpasang). Pasang paket bahasa lewat Settings → Time & language → Language & region, lalu coba lagi.")
		case strings.Contains(errText, "LEXOSFLOW_OCR_TOO_BIG"):
			return nil, fmt.Errorf("gambar halaman melebihi dimensi maksimum OCR Windows (%d px).", maxOCRDimension)
		default:
			snippet := strings.TrimSpace(errText)
			if len(snippet) > 300 {
				snippet = snippet[:300]
			}
			if snippet == "" {
				return nil, fmt.Errorf("proses OCR Windows gagal (%s).", runErr)
			}
			return nil, fmt.Errorf("proses OCR Windows gagal: %s.", snippet)
		}
	}
	if stdout.truncated {
		return nil, errors.New("teks hasil OCR terlalu besar dan dipotong demi keamanan; lampirkan PDF yang lebih kecil.")
	}
	parts := strings.Split(stdout.buf.String(), ocrPageMarker)
	// Bagian pertama sebelum penanda pertama harus kosong/spasi.
	if len(parts) < 2 || strings.TrimSpace(parts[0]) != "" {
		return nil, errors.New("keluaran OCR Windows tidak dikenali.")
	}
	texts := parts[1:]
	if len(texts) != len(images) {
		return nil, fmt.Errorf("OCR Windows mengembalikan %d halaman untuk %d gambar.", len(texts), len(images))
	}
	for i := range texts {
		texts[i] = strings.TrimSpace(texts[i])
	}
	return texts, nil
}

// encodePowerShellCommand mengodekan skrip sebagai base64 UTF-16LE
// untuk -EncodedCommand.
func encodePowerShellCommand(script string) string {
	units := utf16.Encode([]rune(script))
	raw := make([]byte, 0, len(units)*2)
	for _, u := range units {
		raw = append(raw, byte(u), byte(u>>8))
	}
	return base64.StdEncoding.EncodeToString(raw)
}

// ocrRenderPDFPages me-render halaman PDF dengan Windows.Data.Pdf
// (menangani JBIG2/JPEG2000 dll yang tidak terdekode Go), menyimpan
// PNG per halaman, lalu OCR dengan skrip yang sama.
func ocrRenderPDFPages(data []byte) ([]string, error) {
	powershell, err := exec.LookPath("powershell.exe")
	if err != nil {
		powershell, err = exec.LookPath("pwsh.exe")
		if err != nil {
			return nil, errors.New("powershell.exe tidak ditemukan, jadi Windows.Data.Pdf tidak bisa dipanggil.")
		}
	}
	dir, err := os.MkdirTemp("", "lexosflow-ocr-render-*")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	pdfPath := filepath.Join(dir, "dokumen.pdf")
	if err := os.WriteFile(pdfPath, data, 0o600); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), ocrTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, powershell,
		"-NoProfile", "-NonInteractive",
		"-EncodedCommand", encodePowerShellCommand(ocrRenderPowerShellScript),
		pdfPath, dir)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	stdout := &limitedBuffer{remaining: ocrMaxOutputByte}
	stderr := &limitedBuffer{remaining: 16 << 10}
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	runErr := cmd.Run()
	if ctx.Err() != nil {
		return nil, fmt.Errorf("render+OCR kehabisan waktu (%d menit) dan dihentikan.", int(ocrTimeout.Minutes()))
	}
	if runErr != nil {
		errText := stderr.buf.String()
		if strings.Contains(errText, "LEXOSFLOW_OCR_NO_ENGINE") {
			return nil, errors.New("Windows.Media.Ocr tidak tersedia untuk bahasa profil Windows ini (paket bahasa OCR belum terpasang).")
		}
		snippet := strings.TrimSpace(errText)
		if len(snippet) > 300 {
			snippet = snippet[:300]
		}
		if snippet == "" {
			return nil, fmt.Errorf("render halaman PDF Windows gagal (%s).", runErr)
		}
		return nil, fmt.Errorf("render halaman PDF Windows gagal: %s.", snippet)
	}
	if stdout.truncated {
		return nil, errors.New("teks hasil OCR terlalu besar dan dipotong demi keamanan.")
	}
	parts := strings.Split(stdout.buf.String(), ocrPageMarker)
	if len(parts) < 2 || strings.TrimSpace(parts[0]) != "" {
		return nil, errors.New("keluaran render+OCR Windows tidak dikenali.")
	}
	texts := parts[1:]
	for i := range texts {
		texts[i] = strings.TrimSpace(texts[i])
	}
	return texts, nil
}

const ocrRenderPowerShellScript = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
$null = [Windows.Storage.Streams.IRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]
$null = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]
$null = [Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType = WindowsRuntime]
$null = [Windows.Data.Pdf.PdfPageRenderOptions, Windows.Data.Pdf, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType = WindowsRuntime]
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation` + "`1" + `'
})[0]
function Await($task, $type) {
  $method = $asTaskGeneric.MakeGenericMethod($type)
  $netTask = $method.Invoke($null, @($task))
  $netTask.Wait(-1) | Out-Null
  $netTask.Result
}
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if ($null -eq $engine) {
  [Console]::Error.WriteLine('LEXOSFLOW_OCR_NO_ENGINE')
  exit 3
}
$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($args[0])) ([Windows.Storage.StorageFile])
$doc = Await ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($file)) ([Windows.Data.Pdf.PdfDocument])
$count = [Math]::Min([int]$doc.PageCount, 20)
for ($i = 0; $i -lt $count; $i++) {
  $page = $doc.GetPage([uint32]$i)
  try {
    $options = New-Object Windows.Data.Pdf.PdfPageRenderOptions
    $options.DestinationWidth = [uint32]2480
    $options.DestinationHeight = [uint32]3508
    $stream = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
    try {
      [System.WindowsRuntimeSystemExtensions]::AsTask($page.RenderToStreamAsync($stream, $options)).Wait()
      $stream.Seek(0)
      $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
      if ($decoder.PixelWidth -gt [Windows.Media.Ocr.OcrEngine]::MaxImageDimension -or $decoder.PixelHeight -gt [Windows.Media.Ocr.OcrEngine]::MaxImageDimension) {
        [Console]::Out.WriteLine('===LEXOSFLOW-OCR-PAGE===')
        [Console]::Out.WriteLine('')
        continue
      }
      $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
      if ($bitmap.BitmapPixelFormat -ne [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8) {
        $bitmap = [Windows.Graphics.Imaging.SoftwareBitmap]::Convert($bitmap, [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8)
      }
      $result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
      [Console]::Out.WriteLine('===LEXOSFLOW-OCR-PAGE===')
      [Console]::Out.WriteLine($result.Text)
    } finally {
      $stream.Dispose()
    }
  } finally {
    $page.Dispose()
  }
}
`
