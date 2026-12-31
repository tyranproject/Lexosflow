package extract

import (
	"bytes"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"runtime"
	"strings"
	"testing"
)

func testJPEG(t *testing.T) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 16, 16))
	for y := 0; y < 16; y++ {
		for x := 0; x < 16; x++ {
			img.Set(x, y, color.White)
		}
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, nil); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// makeImagePDF membangun PDF satu halaman tanpa teks, dengan satu
// gambar XObject berfilter tertentu (seperti hasil pemindai).
func makeImagePDF(filter string, imageData []byte) []byte {
	var pdf bytes.Buffer
	pdf.WriteString("%PDF-1.4\n")
	pdf.WriteString("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n")
	pdf.WriteString("2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n")
	pdf.WriteString("3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R " +
		"/Resources << /XObject << /Im1 5 0 R >> >> >>\nendobj\n")
	content := "q 200 0 0 200 0 0 cm /Im1 Do Q"
	fmt.Fprintf(&pdf, "4 0 obj\n<< /Length %d >>\nstream\n%s\nendstream\nendobj\n", len(content), content)
	fmt.Fprintf(&pdf, "5 0 obj\n<< /Type /XObject /Subtype /Image /Width 16 /Height 16 "+
		"/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /%s /Length %d >>\nstream\n",
		filter, len(imageData))
	pdf.Write(imageData)
	pdf.WriteString("\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n")
	return pdf.Bytes()
}

func TestExtractEmbeddedJPEGs(t *testing.T) {
	jpg := testJPEG(t)
	images, other, skipped := extractEmbeddedJPEGs(makeImagePDF("DCTDecode", jpg))
	if len(images) != 1 || other != 0 || skipped != 0 {
		t.Fatalf("jpeg: images=%d other=%d skipped=%d", len(images), other, skipped)
	}
	if !bytes.Equal(images[0].jpeg, jpg) || images[0].width != 16 || images[0].height != 16 {
		t.Fatalf("gambar tidak utuh: %d byte %dx%d", len(images[0].jpeg), images[0].width, images[0].height)
	}
	// Gambar FlateDecode bukan JPEG: dihitung sebagai other, bukan di-OCR.
	images, other, _ = extractEmbeddedJPEGs(makeImagePDF("FlateDecode", []byte{1, 2, 3, 4}))
	if len(images) != 0 || other != 1 {
		t.Fatalf("flate: images=%d other=%d", len(images), other)
	}
	// DCTDecode tetapi bukan JPEG (tanpa SOI): juga other.
	images, other, _ = extractEmbeddedJPEGs(makeImagePDF("DCTDecode", []byte("bukan jpeg sama sekali")))
	if len(images) != 0 || other != 1 {
		t.Fatalf("dct rusak: images=%d other=%d", len(images), other)
	}
}

func TestExtractEmbeddedJPEGsLimit(t *testing.T) {
	jpg := testJPEG(t)
	var pdf bytes.Buffer
	pdf.WriteString("%PDF-1.4\n")
	for i := 0; i < maxOCRImages+5; i++ {
		fmt.Fprintf(&pdf, "%d 0 obj\n<< /Type /XObject /Subtype /Image /Width 16 /Height 16 "+
			"/Filter /DCTDecode /Length %d >>\nstream\n", i+1, len(jpg))
		pdf.Write(jpg)
		pdf.WriteString("\nendstream\nendobj\n")
	}
	images, _, skipped := extractEmbeddedJPEGs(pdf.Bytes())
	if len(images) != maxOCRImages || skipped != 5 {
		t.Fatalf("batas halaman: images=%d skipped=%d", len(images), skipped)
	}
}

// PDF pindai JPEG di sistem non-Windows: ok=false, pesan menyebut OCR
// hanya Windows + saran. Di Windows jalur OCR sungguhan berjalan
// (gambar putih polos -> gagal/tidak ada teks), pesannya tetap soal OCR.
func TestExtractScannedPDFJPEG(t *testing.T) {
	res := Extract("pindai.pdf", b64(makeImagePDF("DCTDecode", testJPEG(t))))
	if res.OK || res.Kind != "pdf" || !strings.Contains(res.Message, "OCR") {
		t.Fatalf("pdf pindai jpeg = %+v", res)
	}
	if runtime.GOOS != "windows" {
		for _, want := range []string{"hasil pindai", "hanya berjalan di Windows", "Saran:"} {
			if !strings.Contains(res.Message, want) {
				t.Fatalf("pesan fallback %q tidak memuat %q", res.Message, want)
			}
		}
	}
}

// PDF pindai gambar non-JPEG: pesan spesifik menyebut bukan JPEG.
func TestExtractScannedPDFNonJPEG(t *testing.T) {
	res := Extract("pindai.pdf", b64(makeImagePDF("CCITTFaxDecode", []byte{0, 1, 2, 3})))
	if res.OK || !strings.Contains(res.Message, "bukan JPEG/DCTDecode") ||
		!strings.Contains(res.Message, "Saran:") {
		t.Fatalf("pdf pindai non-jpeg = %+v", res)
	}
}

// Jalur sukses OCR (runner diganti di test; produksi memakai
// Windows.Media.Ocr): teks per halaman + catatan OCR jujur.
func TestOCRScannedPDFSuccess(t *testing.T) {
	orig := ocrRunner
	defer func() { ocrRunner = orig }()
	ocrRunner = func(images []pdfImage) ([]string, error) {
		if len(images) != 1 {
			t.Fatalf("runner menerima %d gambar", len(images))
		}
		return []string{"Halo dari hasil OCR"}, nil
	}
	res := Extract("pindai.pdf", b64(makeImagePDF("DCTDecode", testJPEG(t))))
	if !res.OK || res.Kind != "pdf" ||
		!strings.Contains(res.Text, "Halaman 1 (OCR)") ||
		!strings.Contains(res.Text, "Halo dari hasil OCR") ||
		!strings.Contains(res.Message, "OCR") {
		t.Fatalf("ocr sukses = %+v", res)
	}
}

// OCR berjalan tetapi tidak menemukan teks: ok=false jujur, bukan teks kosong ok.
func TestOCRScannedPDFNoTextFound(t *testing.T) {
	orig := ocrRunner
	defer func() { ocrRunner = orig }()
	ocrRunner = func(images []pdfImage) ([]string, error) { return []string{"  "}, nil }
	res := Extract("pindai.pdf", b64(makeImagePDF("DCTDecode", testJPEG(t))))
	if res.OK || !strings.Contains(res.Message, "tidak menemukan teks") {
		t.Fatalf("ocr tanpa teks = %+v", res)
	}
}

// Kegagalan runner diteruskan spesifik ke pesan.
func TestOCRScannedPDFFailure(t *testing.T) {
	orig := ocrRunner
	defer func() { ocrRunner = orig }()
	ocrRunner = func(images []pdfImage) ([]string, error) {
		return nil, errors.New("mesin OCR contoh gagal.")
	}
	res := Extract("pindai.pdf", b64(makeImagePDF("DCTDecode", testJPEG(t))))
	if res.OK || !strings.Contains(res.Message, "mesin OCR contoh gagal") ||
		!strings.Contains(res.Message, "Saran:") {
		t.Fatalf("ocr gagal = %+v", res)
	}
}
