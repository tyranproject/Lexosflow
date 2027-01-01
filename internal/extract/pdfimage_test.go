package extract

import (
	"bytes"
	"compress/lzw"
	"compress/zlib"
	"encoding/base64"
	"fmt"
	"image/png"
	"strings"
	"testing"
)

// makeCustomImagePDF: PDF satu halaman gambar dengan kamus bebas.
func makeCustomImagePDF(dictExtra string, imageData []byte) []byte {
	var pdf bytes.Buffer
	pdf.WriteString("%PDF-1.4\n")
	content := "q 200 0 0 200 0 0 cm /Im1 Do Q"
	fmt.Fprintf(&pdf, "4 0 obj\n<< /Length %d >>\nstream\n%s\nendstream\nendobj\n", len(content), content)
	fmt.Fprintf(&pdf, "5 0 obj\n<< /Type /XObject /Subtype /Image %s /Length %d >>\nstream\n",
		dictExtra, len(imageData))
	pdf.Write(imageData)
	pdf.WriteString("\nendstream\nendobj\n%%EOF\n")
	return pdf.Bytes()
}

func zlibBytes(t *testing.T, raw []byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zlib.NewWriter(&buf)
	if _, err := zw.Write(raw); err != nil {
		t.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func decodeOne(t *testing.T, pdf []byte) pdfImage {
	t.Helper()
	images, unsupported, skipped := extractEmbeddedImages(pdf)
	if len(images) != 1 {
		t.Fatalf("images=%d unsupported=%d skipped=%d", len(images), unsupported, skipped)
	}
	return images[0]
}

func pngPixel(t *testing.T, img pdfImage, x, y int) (uint32, uint32, uint32) {
	t.Helper()
	if img.ext != "png" {
		t.Fatalf("ext=%s, mau png", img.ext)
	}
	decoded, err := png.Decode(bytes.NewReader(img.data))
	if err != nil {
		t.Fatal(err)
	}
	r, g, b, _ := decoded.At(x, y).RGBA()
	return r >> 8, g >> 8, b >> 8
}

func TestFlateRGBImage(t *testing.T) {
	// 2x1 RGB: merah, hijau.
	raw := []byte{255, 0, 0, 0, 255, 0}
	pdf := makeCustomImagePDF("/Width 2 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode",
		zlibBytes(t, raw))
	img := decodeOne(t, pdf)
	if r, g, _ := pngPixel(t, img, 0, 0); r != 255 || g != 0 {
		t.Fatalf("piksel0=%d,%d", r, g)
	}
	if r, g, _ := pngPixel(t, img, 1, 0); r != 0 || g != 255 {
		t.Fatalf("piksel1=%d,%d", r, g)
	}
}

func TestFlateGray1BitPredictorPNG(t *testing.T) {
	// 8x2 abu 1-bit, prediktor PNG: baris0 filter0 0b10101010,
	// baris1 filter2 (Up) selisih 0 -> sama dengan baris0.
	raw := []byte{0, 0b10101010, 2, 0}
	pdf := makeCustomImagePDF("/Width 8 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 1 "+
		"/Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 8 /Colors 1 /BitsPerComponent 1 >>",
		zlibBytes(t, raw))
	img := decodeOne(t, pdf)
	if r, _, _ := pngPixel(t, img, 0, 0); r != 255 {
		t.Fatalf("bit1 harus putih, dapat %d", r)
	}
	if r, _, _ := pngPixel(t, img, 1, 1); r != 0 {
		t.Fatalf("bit0 harus hitam, dapat %d", r)
	}
}

func TestFlateCMYKAndIndexed(t *testing.T) {
	// CMYK 1x1 cyan penuh -> RGB (0,255,255).
	pdf := makeCustomImagePDF("/Width 1 /Height 1 /ColorSpace /DeviceCMYK /BitsPerComponent 8 /Filter /FlateDecode",
		zlibBytes(t, []byte{255, 0, 0, 0}))
	img := decodeOne(t, pdf)
	if r, g, b := pngPixel(t, img, 0, 0); r != 0 || g != 255 || b != 255 {
		t.Fatalf("cmyk=%d,%d,%d", r, g, b)
	}
	// Indexed: palet [merah, biru], indeks 1 -> biru.
	pdf = makeCustomImagePDF("/Width 1 /Height 1 /ColorSpace [/Indexed /DeviceRGB 1 <FF00000000FF>] "+
		"/BitsPerComponent 8 /Filter /FlateDecode", zlibBytes(t, []byte{1}))
	img = decodeOne(t, pdf)
	if r, _, b := pngPixel(t, img, 0, 0); r != 0 || b != 255 {
		t.Fatalf("indexed=%d,,%d", r, b)
	}
}

func TestCCITTGroup4And3(t *testing.T) {
	// Contoh dibuat PIL: 64x32 putih, persegi hitam x10-53 y10-21.
	g4, _ := base64.StdEncoding.DecodeString("JqB4b///yELf///////H//+ACACA")
	pdf := makeCustomImagePDF("/Width 64 /Height 32 /ColorSpace /DeviceGray /BitsPerComponent 1 "+
		"/Filter /CCITTFaxDecode /DecodeParms << /K -1 >>", g4)
	img := decodeOne(t, pdf)
	if r, _, _ := pngPixel(t, img, 0, 0); r != 255 {
		t.Fatalf("sudut CCITT G4 harus putih, dapat %d", r)
	}
	if r, _, _ := pngPixel(t, img, 32, 16); r != 0 {
		t.Fatalf("tengah CCITT G4 harus hitam, dapat %d", r)
	}
	g3, _ := base64.StdEncoding.DecodeString("ABNQPDcAE1A8NwATUDw3ABNQPDcAE1A8NwATUDw3ABNQPDcAE1A8NwATUDw3ABNQPDcAE1CFoQAE1CFoQAE1CFoQAE1CFoQAE1CFoQAE1CFoQAE1CFoQAE1CFoQAE1A8NwATUDw3ABNQPDcAE1A8NwATUDw3ABNQPDcAE1A8NwATUDw3ABNQPDcAE1A8Nw==")
	pdf = makeCustomImagePDF("/Width 64 /Height 32 /ColorSpace /DeviceGray /BitsPerComponent 1 "+
		"/Filter /CCITTFaxDecode /DecodeParms << /K 0 >>", g3)
	img = decodeOne(t, pdf)
	if r, _, _ := pngPixel(t, img, 32, 16); r != 0 {
		t.Fatalf("tengah CCITT G3 harus hitam, dapat %d", r)
	}
}

func TestOtherFilters(t *testing.T) {
	raw := []byte{0, 128, 255, 255} // 2x2 abu 8-bit
	dict := "/Width 2 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /%s"
	// LZW
	var lzwBuf bytes.Buffer
	lw := lzw.NewWriter(&lzwBuf, lzw.MSB, 8)
	_, _ = lw.Write(raw)
	_ = lw.Close()
	img := decodeOne(t, makeCustomImagePDF(fmt.Sprintf(dict, "LZWDecode"), lzwBuf.Bytes()))
	if r, _, _ := pngPixel(t, img, 1, 0); r != 128 {
		t.Fatalf("lzw piksel=%d", r)
	}
	// ASCIIHex
	img = decodeOne(t, makeCustomImagePDF(fmt.Sprintf(dict, "ASCIIHexDecode"),
		[]byte("0080FFFF>")))
	if r, _, _ := pngPixel(t, img, 0, 1); r != 255 {
		t.Fatalf("asciihex piksel=%d", r)
	}
	// ASCII85: "z" = 4 byte nol untuk 2x2 hitam.
	img = decodeOne(t, makeCustomImagePDF(fmt.Sprintf(dict, "ASCII85Decode"), []byte("z~>")))
	if r, _, _ := pngPixel(t, img, 0, 0); r != 0 {
		t.Fatalf("ascii85 piksel=%d", r)
	}
	// RunLength: 3 literal + EOD.
	img = decodeOne(t, makeCustomImagePDF(fmt.Sprintf(dict, "RunLengthDecode"),
		[]byte{3, 0, 128, 255, 255, 128}))
	if r, _, _ := pngPixel(t, img, 1, 0); r != 128 {
		t.Fatalf("runlength piksel=%d", r)
	}
	// Rantai ASCII85 + Flate.
	flate := zlibBytes(t, raw)
	var a85 bytes.Buffer
	// Encode ASCII85 sederhana per 4 byte.
	for i := 0; i < len(flate); i += 4 {
		chunk := flate[i:]
		n := 4
		if len(chunk) < 4 {
			n = len(chunk)
			padded := make([]byte, 4)
			copy(padded, chunk)
			chunk = padded
		}
		val := uint32(chunk[0])<<24 | uint32(chunk[1])<<16 | uint32(chunk[2])<<8 | uint32(chunk[3])
		var enc [5]byte
		for k := 4; k >= 0; k-- {
			enc[k] = byte(val%85) + '!'
			val /= 85
		}
		a85.Write(enc[:n+1])
	}
	a85.WriteString("~>")
	img = decodeOne(t, makeCustomImagePDF(
		"/Width 2 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter [/ASCII85Decode /FlateDecode]",
		a85.Bytes()))
	if r, _, _ := pngPixel(t, img, 1, 0); r != 128 {
		t.Fatalf("rantai filter piksel=%d", r)
	}
}

func TestDecodeBombGuard(t *testing.T) {
	pdf := makeCustomImagePDF("/Width 10000 /Height 10000 /ColorSpace /DeviceGray /BitsPerComponent 1 /Filter /FlateDecode",
		zlibBytes(t, []byte{0}))
	images, _, skipped := extractEmbeddedImages(pdf)
	if len(images) != 0 || skipped != 1 {
		t.Fatalf("decode bomb: images=%d skipped=%d", len(images), skipped)
	}
}

// JBIG2 jatuh ke render halaman (runner diganti di test).
func TestJBIG2RenderFallback(t *testing.T) {
	orig := ocrRenderRunner
	defer func() { ocrRenderRunner = orig }()
	ocrRenderRunner = func(data []byte) ([]string, error) {
		return []string{"Teks dari render JBIG2"}, nil
	}
	res := Extract("pindai.pdf", b64(makeImagePDF("JBIG2Decode", []byte{0, 1, 2, 3})))
	if !res.OK || !strings.Contains(res.Text, "Teks dari render JBIG2") {
		t.Fatalf("jbig2 render = %+v", res)
	}
}

// PDF sebagian teks + gambar pindai besar: keduanya dikembalikan.
func TestPartialTextPlusScan(t *testing.T) {
	orig := ocrRunner
	defer func() { ocrRunner = orig }()
	ocrRunner = func(images []pdfImage) ([]string, error) {
		return []string{"Teks halaman pindai"}, nil
	}
	// Gambar Flate abu 800x800 putih.
	raw := bytes.Repeat([]byte{255}, 800*800)
	var pdf bytes.Buffer
	pdf.WriteString("%PDF-1.4\n")
	content := "BT (Halo teks) Tj ET"
	fmt.Fprintf(&pdf, "4 0 obj\n<< /Length %d >>\nstream\n%s\nendstream\nendobj\n", len(content), content)
	flate := zlibBytes(t, raw)
	fmt.Fprintf(&pdf, "5 0 obj\n<< /Type /XObject /Subtype /Image /Width 800 /Height 800 "+
		"/ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length %d >>\nstream\n", len(flate))
	pdf.Write(flate)
	pdf.WriteString("\nendstream\nendobj\n%%EOF\n")
	res := Extract("campur.pdf", b64(pdf.Bytes()))
	if !res.OK || !strings.Contains(res.Text, "Halo teks") ||
		!strings.Contains(res.Text, "Teks halaman pindai") {
		t.Fatalf("sebagian pindai = %+v", res)
	}
}
