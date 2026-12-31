package extract

// OCR PDF hasil pindai (v2.6.0).
//
// Jalur nyata yang dipakai: PDF tanpa lapisan teks dicari gambar
// tertanamnya. Gambar JPEG (filter DCTDecode, format umum hasil
// pemindai) diekstrak apa adanya, lalu di-OCR dengan Windows.Media.Ocr
// lewat PowerShell WinRT (ocr_windows.go) — mesin OCR bawaan Windows,
// tanpa dependency dan tanpa mengirim file ke mana pun. Di luar
// Windows, atau bila gambarnya bukan JPEG, hasilnya ok=false dengan
// pesan spesifik + saran; tidak ada teks karangan.
//
// Batas: maks 20 gambar/halaman, maks 8 MB per gambar, total 32 MB,
// dimensi maks 10000 px (batas Windows.Media.Ocr). PDF yang sebagian
// halamannya punya teks dan sebagian pindai hanya mengembalikan teks
// yang ada; OCR hanya berjalan bila tidak ada teks sama sekali.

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
	maxOCRDimension  = 10000 // Windows.Media.Ocr OcrEngine.MaxImageDimension
)

// pdfImage adalah satu gambar JPEG tertanam dari PDF hasil pindai.
type pdfImage struct {
	jpeg          []byte
	width, height int // 0 bila kamus PDF tidak menyebutkannya
}

// ocrRunner menjalankan OCR atas gambar JPEG; implementasi platform ada
// di ocr_windows.go / ocr_other.go. Variabel agar test bisa menggantinya
// (produksi selalu memakai implementasi platform).
var ocrRunner = ocrJPEGImages

var (
	rePDFSubtypeImage = regexp.MustCompile(`/Subtype\s*/Image\b`)
	rePDFDCTDecode    = regexp.MustCompile(`/DCTDecode\b`)
	rePDFImageMask    = regexp.MustCompile(`/ImageMask\s+true\b`)
	rePDFWidth        = regexp.MustCompile(`/Width\s+(\d+)`)
	rePDFHeight       = regexp.MustCompile(`/Height\s+(\d+)`)
	rePDFLength       = regexp.MustCompile(`/Length\s+(\d+)(\s+\d+\s+R)?`)
)

// extractEmbeddedJPEGs memindai stream PDF dan mengambil gambar
// /Subtype /Image berfilter DCTDecode (JPEG). Mengembalikan gambar
// yang bisa di-OCR (dalam batas), jumlah gambar non-JPEG yang
// ditemukan, dan apakah ada gambar yang dilewati karena batas.
func extractEmbeddedJPEGs(data []byte) (images []pdfImage, otherImages int, skipped int) {
	total := 0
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
		if !rePDFDCTDecode.Match(dict) {
			otherImages++
			continue
		}
		// JPEG asli selalu diawali SOI FF D8; stream DCTDecode yang
		// tidak diawali itu rusak/bukan JPEG yang bisa di-OCR.
		if len(raw) < 2 || raw[0] != 0xFF || raw[1] != 0xD8 {
			otherImages++
			continue
		}
		width := pdfDictInt(rePDFWidth, dict)
		height := pdfDictInt(rePDFHeight, dict)
		if len(raw) > maxOCRImageBytes || total+len(raw) > maxOCRTotalBytes ||
			width > maxOCRDimension || height > maxOCRDimension ||
			len(images) >= maxOCRImages {
			skipped++
			continue
		}
		jpeg := make([]byte, len(raw))
		copy(jpeg, raw)
		images = append(images, pdfImage{jpeg: jpeg, width: width, height: height})
		total += len(raw)
	}
	return images, otherImages, skipped
}

// pdfDictBefore mengambil kamus objek tepat sebelum kata "stream":
// dari "obj" terakhir sebelum stream (maks 8 KB ke belakang), agar
// /Subtype//Filter milik objek lain tidak ikut terbaca.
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

// pdfStreamBody mengambil isi stream: memakai /Length kamus bila ada
// dan masuk akal (JPEG bisa saja memuat byte "endstream"), selain itu
// mencari penanda endstream. Mengembalikan isi dan jumlah byte body
// yang terpakai sampai sesudah endstream; consumed -1 bila rusak.
func pdfStreamBody(dict, body []byte) (raw []byte, consumed int) {
	end := bytes.Index(body, []byte("endstream"))
	if m := rePDFLength.FindSubmatch(dict); m != nil && len(m[2]) == 0 {
		if length, err := strconv.Atoi(string(m[1])); err == nil &&
			length >= 0 && length <= len(body) {
			// Pastikan sesudah /Length byte memang ada endstream
			// (toleransi CRLF) sebelum mempercayainya.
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

// ocrScannedPDF dipanggil extractPDF bila tidak ada teks sama sekali:
// coba OCR gambar tertanam, atau jelaskan dengan spesifik kenapa tidak
// bisa. Tidak pernah mengarang teks.
func ocrScannedPDF(data []byte) Result {
	images, otherImages, skipped := extractEmbeddedJPEGs(data)
	if len(images) == 0 {
		if otherImages > 0 {
			return Result{OK: false, Kind: "pdf", Message: fmt.Sprintf(
				"Tidak ada teks yang bisa diekstrak dari PDF ini: isinya gambar hasil pindai, tetapi %d gambar tertanamnya bukan JPEG/DCTDecode (mis. FlateDecode/CCITT/JBIG2) sehingga jalur OCR Lexosflow belum bisa membacanya. Saran: OCR dulu PDF ini dengan aplikasi lain, lalu lampirkan PDF hasil OCR atau teksnya.",
				otherImages)}
		}
		return Result{OK: false, Kind: "pdf", Message: "Tidak ada teks yang bisa diekstrak dari PDF ini (mungkin hasil pindai/gambar, atau font-nya tidak terbaca). Coba salin teksnya manual atau lampirkan file sumbernya."}
	}

	texts, err := ocrRunner(images)
	if err != nil {
		return Result{OK: false, Kind: "pdf", Message: fmt.Sprintf(
			"PDF ini hasil pindai/gambar (%d gambar JPEG tertanam, tanpa lapisan teks), tetapi OCR gagal: %s Saran: OCR dulu PDF ini dengan aplikasi lain, lalu lampirkan PDF hasil OCR atau teksnya.",
			len(images), err.Error())}
	}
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
			len(images))}
	}
	res := finish("pdf", sb.String())
	note := fmt.Sprintf("Teks hasil OCR Windows (Windows.Media.Ocr) dari %d gambar halaman; akurasinya bergantung pada kualitas pindaian, periksa sebelum dipakai.", len(images))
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
