package extract

import (
	"archive/zip"
	"bytes"
	"compress/zlib"
	"encoding/base64"
	"fmt"
	"strings"
	"testing"
)

func b64(data []byte) string { return base64.StdEncoding.EncodeToString(data) }

func makeZip(t *testing.T, entries map[string]string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for name, content := range entries {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(content)); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestExtractText(t *testing.T) {
	res := Extract("catatan.md", b64([]byte("# Halo\nIsi catatan.")))
	if !res.OK || res.Kind != "text" || !strings.Contains(res.Text, "Isi catatan.") {
		t.Fatalf("md = %+v", res)
	}
	res = Extract("data.csv", b64([]byte("nama,harga\nkopi,85000\n")))
	if !res.OK || !strings.Contains(res.Text, "kopi,85000") {
		t.Fatalf("csv = %+v", res)
	}
	res = Extract("main.go", b64([]byte("package main\n")))
	if !res.OK || res.Kind != "text" {
		t.Fatalf("go = %+v", res)
	}
	// HTML: tag/script dibuang, entitas di-unescape.
	res = Extract("halaman.html", b64([]byte(
		`<html><head><style>.x{}</style><script>alert(1)</script></head><body><h1>Judul</h1><p>Kopi &amp; teh</p></body></html>`)))
	if !res.OK || !strings.Contains(res.Text, "Judul") || !strings.Contains(res.Text, "Kopi & teh") ||
		strings.Contains(res.Text, "alert") || strings.Contains(res.Text, "<") {
		t.Fatalf("html = %+v", res)
	}
	// UTF-16 LE ber-BOM (Notepad Windows) dikonversi.
	utf16le := []byte{0xFF, 0xFE, 'H', 0, 'a', 0, 'l', 0, 'o', 0}
	res = Extract("lama.txt", b64(utf16le))
	if !res.OK || res.Text != "Halo" {
		t.Fatalf("utf16 = %+v", res)
	}
	// Biner menyamar .txt ditolak jujur.
	res = Extract("palsu.txt", b64([]byte{0x00, 0x01, 0x02, 0xff, 0xfe}))
	if res.OK {
		t.Fatalf("biner .txt harus ok=false: %+v", res)
	}
}

func TestExtractTextTruncation(t *testing.T) {
	big := strings.Repeat("baris teks panjang\n", 30000) // >200KB
	res := Extract("besar.log", b64([]byte(big)))
	if !res.OK || len(res.Text) > MaxTextBytes+200 || !strings.Contains(res.Text, "dipotong") || res.Message == "" {
		t.Fatalf("truncation = ok=%v len=%d msg=%q", res.OK, len(res.Text), res.Message)
	}
}

func TestExtractUnknownAndCorrupt(t *testing.T) {
	res := Extract("arsip.zip", b64([]byte("PK\x03\x04 bukan teks")))
	if res.OK || res.Kind != "unknown" || !strings.Contains(res.Message, "tidak terbaca") {
		t.Fatalf("zip = %+v", res)
	}
	res = Extract("foto.png", b64([]byte{0x89, 'P', 'N', 'G'}))
	if res.OK || res.Kind != "unknown" {
		t.Fatalf("png = %+v", res)
	}
	res = Extract("rusak.docx", b64([]byte("bukan zip sama sekali")))
	if res.OK || res.Kind != "docx" {
		t.Fatalf("docx rusak = %+v", res)
	}
	res = Extract("rusak.pdf", b64([]byte("bukan pdf")))
	if res.OK || res.Kind != "pdf" {
		t.Fatalf("pdf rusak = %+v", res)
	}
	res = Extract("x.txt", "!!!bukan-base64!!!")
	if res.OK {
		t.Fatalf("base64 rusak harus ok=false: %+v", res)
	}
	res = Extract("x.txt", "")
	if res.OK {
		t.Fatalf("kosong harus ok=false: %+v", res)
	}
}

func TestExtractOversizeBase64(t *testing.T) {
	res := Extract("besar.txt", strings.Repeat("A", MaxBase64Bytes+1))
	if res.OK || !strings.Contains(res.Message, "terlalu besar") {
		t.Fatalf("oversize = %+v", res)
	}
}

// makePDF membangun PDF minimal satu halaman; stream konten opsional
// di-FlateDecode.
func makePDF(t *testing.T, content string, flate bool) []byte {
	t.Helper()
	stream := []byte(content)
	filter := ""
	if flate {
		var buf bytes.Buffer
		zw := zlib.NewWriter(&buf)
		if _, err := zw.Write(stream); err != nil {
			t.Fatal(err)
		}
		if err := zw.Close(); err != nil {
			t.Fatal(err)
		}
		stream = buf.Bytes()
		filter = " /Filter /FlateDecode"
	}
	var pdf bytes.Buffer
	pdf.WriteString("%PDF-1.4\n")
	fmt.Fprintf(&pdf, "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n")
	fmt.Fprintf(&pdf, "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n")
	fmt.Fprintf(&pdf, "3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n")
	fmt.Fprintf(&pdf, "4 0 obj\n<< /Length %d%s >>\nstream\n", len(stream), filter)
	pdf.Write(stream)
	pdf.WriteString("\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n")
	return pdf.Bytes()
}

func TestExtractPDF(t *testing.T) {
	content := "BT /F1 12 Tf 72 720 Td (Halo dari PDF) Tj " +
		"0 -20 Td [(Baris) -250 (kedua) 40 (tanpa spasi)] TJ " +
		"0 -20 Td (Kurung \\(di dalam\\)) Tj ET"
	for _, flate := range []bool{true, false} {
		res := Extract("laporan.pdf", b64(makePDF(t, content, flate)))
		if !res.OK || res.Kind != "pdf" {
			t.Fatalf("flate=%v pdf = %+v", flate, res)
		}
		for _, want := range []string{"Halo dari PDF", "Baris kedua", "tanpa spasi", "Kurung (di dalam)"} {
			if !strings.Contains(res.Text, want) {
				t.Fatalf("flate=%v teks %q tidak memuat %q", flate, res.Text, want)
			}
		}
	}
	// Hex string + UTF-16BE.
	hexContent := "BT /F1 12 Tf <FEFF00480061006C006F> Tj ET"
	res := Extract("hex.pdf", b64(makePDF(t, hexContent, true)))
	if !res.OK || !strings.Contains(res.Text, "Halo") {
		t.Fatalf("hex pdf = %+v", res)
	}
	// PDF tanpa operator teks (seperti hasil pindai): ok=false jujur.
	res = Extract("pindai.pdf", b64(makePDF(t, "q 200 0 0 200 0 0 cm /Im1 Do Q", true)))
	if res.OK || res.Kind != "pdf" || !strings.Contains(res.Message, "pindai") {
		t.Fatalf("pdf pindai = %+v", res)
	}
}

func TestExtractDOCX(t *testing.T) {
	data := makeZip(t, map[string]string{
		"[Content_Types].xml": `<?xml version="1.0"?><Types/>`,
		"word/document.xml": `<?xml version="1.0" encoding="UTF-8"?>` +
			`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>` +
			`<w:p><w:r><w:t>Judul Dokumen</w:t></w:r></w:p>` +
			`<w:p><w:r><w:t>Paragraf kedua </w:t></w:r><w:r><w:t>dengan teks.</w:t></w:r></w:p>` +
			`</w:body></w:document>`,
	})
	res := Extract("dokumen.docx", b64(data))
	if !res.OK || res.Kind != "docx" ||
		!strings.Contains(res.Text, "Judul Dokumen\n") ||
		!strings.Contains(res.Text, "Paragraf kedua dengan teks.") {
		t.Fatalf("docx = %+v", res)
	}
	// Zip valid tanpa document.xml = rusak.
	res = Extract("kosong.docx", b64(makeZip(t, map[string]string{"lain.xml": "<x/>"})))
	if res.OK || res.Kind != "docx" {
		t.Fatalf("docx tanpa document.xml = %+v", res)
	}
}

func TestExtractXLSX(t *testing.T) {
	data := makeZip(t, map[string]string{
		"xl/workbook.xml": `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
			`<sheets><sheet name="Penjualan" sheetId="1" r:id="rId1"/></sheets></workbook>`,
		"xl/sharedStrings.xml": `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
			`<si><t>Produk</t></si><si><t>Kopi arabika</t></si></sst>`,
		"xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>` +
			`<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>Harga</t></is></c></row>` +
			`<row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2"><v>85000</v></c><c r="C2" t="b"><v>1</v></c></row>` +
			`</sheetData></worksheet>`,
	})
	res := Extract("penjualan.xlsx", b64(data))
	if !res.OK || res.Kind != "xlsx" {
		t.Fatalf("xlsx = %+v", res)
	}
	for _, want := range []string{"Sheet: Penjualan", "Produk\tHarga", "Kopi arabika\t85000\tTRUE"} {
		if !strings.Contains(res.Text, want) {
			t.Fatalf("xlsx teks %q tidak memuat %q", res.Text, want)
		}
	}
}

func TestExtractPPTX(t *testing.T) {
	slide := func(title, body string) string {
		return `<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ` +
			`xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>` +
			`<p:sp><p:txBody><a:p><a:r><a:t>` + title + `</a:t></a:r></a:p>` +
			`<a:p><a:r><a:t>` + body + `</a:t></a:r></a:p></p:txBody></p:sp>` +
			`</p:spTree></p:cSld></p:sld>`
	}
	data := makeZip(t, map[string]string{
		"ppt/slides/slide2.xml":  slide("Slide Dua", "Isi kedua"),
		"ppt/slides/slide10.xml": slide("Slide Sepuluh", "Isi kesepuluh"),
		"ppt/slides/slide1.xml":  slide("Pembuka", "Selamat datang"),
	})
	res := Extract("presentasi.pptx", b64(data))
	if !res.OK || res.Kind != "pptx" {
		t.Fatalf("pptx = %+v", res)
	}
	// Urutan slide numerik: 1, 2, 10 (bukan leksikografis).
	i1 := strings.Index(res.Text, "Pembuka")
	i2 := strings.Index(res.Text, "Slide Dua")
	i10 := strings.Index(res.Text, "Slide Sepuluh")
	if !(i1 >= 0 && i1 < i2 && i2 < i10) {
		t.Fatalf("urutan slide salah: %q", res.Text)
	}
}
