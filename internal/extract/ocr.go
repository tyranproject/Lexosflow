package extract

// OCR PDF hasil pindai (v2.6.0, diperluas v2.6.1).
//
// PDF tanpa lapisan teks dicari gambar tertanamnya. JPEG (DCTDecode)
// dipakai apa adanya; FlateDecode/CCITTFaxDecode/LZW/ASCII85/ASCIIHex/
// RunLength didekode lokal di Go menjadi PNG (pdfimage.go). JBIG2/JPX
// dan format lain yang tidak terdekode jatuh ke render halaman
// Windows.Data.Pdf di Windows. OCR-nya Windows.Media.Ocr lewat
// PowerShell WinRT (ocr_windows.go), semua lokal. Di luar Windows
// hasilnya ok=false dengan pesan spesifik; tidak ada teks karangan.
//
// Batas: maks 20 gambar/halaman, maks 8 MB per gambar sumber, total
// 32 MB, dimensi maks 10000 px, piksel maks 40 MP. PDF sebagian teks
// sebagian pindai: teks yang ada dikembalikan plus OCR gambar besar
// tertanamnya, dilabeli.

import (
	"bytes"
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

const (
	maxOCRImages     = 20
	maxOCRImageBytes = 8 << 20
	maxOCRTotalBytes = 32 << 20
	// Total piksel semua gambar OCR (di samping batas per gambar).
	maxOCRTotalPixels = 80_000_000
	maxOCRDimension   = 10000 // Windows.Media.Ocr OcrEngine.MaxImageDimension
)

// pdfImage adalah satu gambar halaman siap OCR (JPEG atau PNG).
type pdfImage struct {
	data          []byte
	ext           string // "jpg" atau "png"
	width, height int
}

// ocrRunner menjalankan OCR atas gambar; implementasi platform ada di
// ocr_windows.go / ocr_other.go. Variabel agar test bisa menggantinya.
var ocrRunner = ocrImages

// ocrRenderRunner me-render halaman PDF (Windows.Data.Pdf) lalu OCR;
// hanya Windows. Variabel agar test bisa menggantinya.
var ocrRenderRunner = ocrRenderPDFPages

var (
	rePDFSubtypeImage = regexp.MustCompile(`/Subtype\s*/Image\b`)
	rePDFImageMask    = regexp.MustCompile(`/ImageMask\s+true\b`)
	rePDFWidth        = regexp.MustCompile(`/Width\s+(\d+)`)
	rePDFHeight       = regexp.MustCompile(`/Height\s+(\d+)`)
	rePDFLength       = regexp.MustCompile(`/Length\s+(\d+)(\s+\d+\s+R)?`)
)

// extractEmbeddedImages memindai stream PDF, mengambil gambar
// /Subtype /Image, dan mendekodenya siap OCR. unsupported = gambar
// yang formatnya tidak terdekode lokal (JBIG2/JPX/dll).
func extractEmbeddedImages(data []byte) (images []pdfImage, unsupported int, skipped int) {
	total := 0
	decodedTotal := 0
	pixelsTotal := int64(0)
	rest := data
	streams := 0
	for streams < maxPDFStreams {
		start := bytes.Index(rest, []byte("stream"))
		if start < 0 {
			break
		}
		if start >= 3 && string(rest[start-3:start]) == "end" {
			rest = rest[start+len("stream"):]
			continue
		}
		dict := pdfDictBefore(rest, start)
		body := rest[start+len("stream"):]
		body = bytes.TrimPrefix(body, []byte("\r\n"))
		body = bytes.TrimPrefix(body, []byte("\n"))
		raw, consumed := pdfStreamBody(dict, body)
		if consumed < 0 {
			break
		}
		rest = body[consumed:]
		streams++

		if !rePDFSubtypeImage.Match(dict) || rePDFImageMask.Match(dict) {
			continue
		}
		if len(images) >= maxOCRImages || total+len(raw) > maxOCRTotalBytes {
			skipped++
			continue
		}
		img, err := decodePDFImage(dict, raw)
		if err != nil {
			if err == errUnsupportedImage {
				unsupported++
			} else {
				skipped++
			}
			continue
		}
		// Batas total hasil DEKODE (PNG bisa jauh lebih besar dari
		// stream sumbernya): jangan tahan 20 PNG raksasa di memori.
		pixels := int64(img.width) * int64(img.height)
		if decodedTotal+len(img.data) > maxOCRTotalBytes ||
			pixelsTotal+pixels > maxOCRTotalPixels {
			skipped++
			continue
		}
		images = append(images, img)
		total += len(raw)
		decodedTotal += len(img.data)
		pixelsTotal += pixels
	}
	return images, unsupported, skipped
}

func pdfDictBefore(rest []byte, streamStart int) []byte {
	from := streamStart - 8192
	if from < 0 {
		from = 0
	}
	window := rest[from:streamStart]
	if i := bytes.LastIndex(window, []byte("obj")); i >= 0 {
		return window[i:]
	}
	return window
}

func pdfStreamBody(dict, body []byte) (raw []byte, consumed int) {
	end := bytes.Index(body, []byte("endstream"))
	if m := rePDFLength.FindSubmatch(dict); m != nil && len(m[2]) == 0 {
		if length, err := strconv.Atoi(string(m[1])); err == nil &&
			length >= 0 && length <= len(body) {
			tail := bytes.TrimLeft(body[length:], "\r\n")
			if bytes.HasPrefix(tail, []byte("endstream")) {
				return body[:length], len(body) - len(tail) + len("endstream")
			}
		}
	}
	if end < 0 {
		return nil, -1
	}
	return bytes.TrimRight(body[:end], "\r\n"), end + len("endstream")
}

func pdfDictInt(re *regexp.Regexp, dict []byte) int {
	m := re.FindSubmatch(dict)
	if m == nil {
		return 0
	}
	n, err := strconv.Atoi(string(m[1]))
	if err != nil {
		return 0
	}
	return n
}

func ocrTextsToResult(texts []string, imageCount, skipped int) Result {
	var sb strings.Builder
	pagesWithText := 0
	for i, text := range texts {
		text = strings.TrimSpace(text)
		if text == "" {
			continue
		}
		pagesWithText++
		if sb.Len() > 0 {
			sb.WriteString("\n\n")
		}
		fmt.Fprintf(&sb, "--- Halaman %d (OCR) ---\n%s", i+1, text)
	}
	if pagesWithText == 0 {
		return Result{OK: false, Kind: "pdf", Message: fmt.Sprintf(
			"OCR berjalan atas %d gambar halaman PDF ini, tetapi tidak menemukan teks yang terbaca (mungkin gambarnya buram, miring, atau bukan dokumen teks). Saran: pindai ulang dengan resolusi lebih tinggi, atau salin teksnya manual.",
			imageCount)}
	}
	res := finish("pdf", sb.String())
	note := fmt.Sprintf("Teks hasil OCR Windows (Windows.Media.Ocr) dari %d gambar halaman; akurasinya bergantung pada kualitas pindaian, periksa sebelum dipakai.", imageCount)
	if skipped > 0 {
		note += fmt.Sprintf(" %d gambar lain dilewati karena batas OCR (maks %d halaman, %d MB/gambar, dimensi %d px).",
			skipped, maxOCRImages, maxOCRImageBytes>>20, maxOCRDimension)
	}
	if res.Message != "" {
		res.Message = note + " " + res.Message
	} else {
		res.Message = note
	}
	return res
}

// ocrScannedPDF dipanggil extractPDF bila tidak ada teks sama sekali.
func ocrScannedPDF(data []byte) Result {
	images, unsupported, skipped := extractEmbeddedImages(data)
	if unsupported > 0 {
		// JBIG2/JPX/dll: render halaman utuh di Windows.
		if texts, err := ocrRenderRunner(data); err == nil && len(texts) > 0 {
			return ocrTextsToResult(texts, len(texts), skipped)
		} else if len(images) == 0 {
			return Result{OK: false, Kind: "pdf", Message: fmt.Sprintf(
				"Tidak ada teks yang bisa diekstrak dari PDF ini: isinya gambar hasil pindai berformat khusus (%d gambar JBIG2/JPEG2000 atau sejenisnya) dan render halaman untuk OCR gagal: %s Saran: OCR dulu PDF ini dengan aplikasi lain, lalu lampirkan PDF hasil OCR atau teksnya.",
				unsupported, err.Error())}
		}
	}
	if len(images) == 0 {
		return Result{OK: false, Kind: "pdf", Message: "Tidak ada teks yang bisa diekstrak dari PDF ini (mungkin hasil pindai/gambar, atau font-nya tidak terbaca). Coba salin teksnya manual atau lampirkan file sumbernya."}
	}
	texts, err := ocrRunner(images)
	if err != nil {
		return Result{OK: false, Kind: "pdf", Message: fmt.Sprintf(
			"PDF ini hasil pindai/gambar (%d gambar halaman tertanam, tanpa lapisan teks), tetapi OCR gagal: %s Saran: OCR dulu PDF ini dengan aplikasi lain, lalu lampirkan PDF hasil OCR atau teksnya.",
			len(images), err.Error())}
	}
	return ocrTextsToResult(texts, len(images), skipped)
}

// ocrLargeEmbeddedImages untuk PDF sebagian teks sebagian pindai:
// OCR hanya gambar besar (kemungkinan halaman pindai, bukan logo),
// kembalikan teks berlabel atau "" bila tidak ada/gagal.
func ocrLargeEmbeddedImages(data []byte) string {
	images, _, _ := extractEmbeddedImages(data)
	var large []pdfImage
	for _, img := range images {
		if img.width >= 600 && img.height >= 600 {
			large = append(large, img)
		}
	}
	if len(large) == 0 {
		return ""
	}
	texts, err := ocrRunner(large)
	if err != nil {
		return ""
	}
	var sb strings.Builder
	for i, text := range texts {
		text = strings.TrimSpace(text)
		if text == "" {
			continue
		}
		fmt.Fprintf(&sb, "\n\n--- Gambar halaman %d (OCR) ---\n%s", i+1, text)
	}
	return sb.String()
}
