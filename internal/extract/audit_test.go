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

// Regresi audit 2027-01-01: batas TOTAL akumulasi extract/OCR.

func makeZipB64(t *testing.T, files map[string]string) string {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for name, content := range files {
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
	return base64.StdEncoding.EncodeToString(buf.Bytes())
}

func TestPPTXBanyakSlideTeksBesarTerbatas(t *testing.T) {
	files := map[string]string{}
	big := strings.Repeat("kata ", 20000) // ~100 KB per slide
	for i := 1; i <= 10; i++ {
		files[fmt.Sprintf("ppt/slides/slide%d.xml", i)] =
			`<p:sld xmlns:p="x" xmlns:a="y"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>` +
				big + `</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`
	}
	res := Extract("besar.pptx", makeZipB64(t, files))
	if !res.OK {
		t.Fatalf("extract pptx gagal: %+v", res)
	}
	if len(res.Text) > MaxTextBytes+4096 {
		t.Fatalf("teks pptx tidak terbatas: %d byte", len(res.Text))
	}
	if !strings.Contains(res.Text, "dipotong") {
		t.Fatal("pemotongan pptx tidak ditandai")
	}
}

func TestXLSXSharedStringsRaksasaTerbatas(t *testing.T) {
	var ss strings.Builder
	ss.WriteString(`<sst xmlns="x">`)
	for i := 0; i < 5000; i++ {
		ss.WriteString(`<si><t>` + strings.Repeat("x", 2000) + `</t></si>`)
	}
	ss.WriteString(`</sst>`)
	files := map[string]string{
		"xl/sharedStrings.xml":     ss.String(),
		"xl/workbook.xml":          `<workbook xmlns="x"><sheets><sheet name="Data"/></sheets></workbook>`,
		"xl/worksheets/sheet1.xml": `<worksheet xmlns="x"><sheetData><row><c t="s"><v>0</v></c></row></sheetData></worksheet>`,
	}
	res := Extract("besar.xlsx", makeZipB64(t, files))
	if !res.OK {
		t.Fatalf("extract xlsx gagal: %+v", res)
	}
	if len(res.Text) > MaxTextBytes+4096 {
		t.Fatalf("teks xlsx tidak terbatas: %d byte", len(res.Text))
	}
}

func TestExtractInputRaksasaDitolakAwal(t *testing.T) {
	res := Extract("a.txt", strings.Repeat("A", MaxBase64Bytes+(2<<20)))
	if res.OK || !strings.Contains(res.Message, "terlalu besar") {
		t.Fatalf("input raksasa = %+v", res)
	}
}

// Gambar abu-abu gradien 4000x4000 (16 MP, PNG kecil): total piksel OCR
// dibatasi 80 MP, jadi gambar ke-6 harus dilewati (skipped).
func TestOCRTotalPikselTerbatas(t *testing.T) {
	const w, h = 4000, 4000
	raw := make([]byte, w*h)
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			raw[y*w+x] = byte(x + y)
		}
	}
	var comp bytes.Buffer
	zw := zlib.NewWriter(&comp)
	zw.Write(raw)
	zw.Close()

	var pdf bytes.Buffer
	pdf.WriteString("%PDF-1.4\n")
	for i := 0; i < 6; i++ {
		fmt.Fprintf(&pdf, "%d 0 obj\n<< /Type /XObject /Subtype /Image /Width %d /Height %d "+
			"/ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length %d >>\nstream\n",
			i+1, w, h, comp.Len())
		pdf.Write(comp.Bytes())
		pdf.WriteString("\nendstream\nendobj\n")
	}
	images, _, skipped := extractEmbeddedImages(pdf.Bytes())
	if len(images) != 5 || skipped != 1 {
		t.Fatalf("gambar diterima %d, dilewati %d; mau 5 dan 1 (batas total piksel)", len(images), skipped)
	}
}
