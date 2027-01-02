// Package extract mengekstrak teks dari file lampiran chat secara lokal
// (v2.3.0), tanpa dependency eksternal:
//
//   - Teks/kode (txt, md, csv, json, log, xml, html, yaml, toml, ini, dan
//     ekstensi kode umum): divalidasi UTF-8 (UTF-16 ber-BOM dikonversi),
//     html dibersihkan dari tag.
//   - PDF: parser sederhana stream konten (FlateDecode atau polos) dengan
//     operator Tj/TJ/'/". PDF hasil pindai tanpa teks dicoba di-OCR dari
//     gambar JPEG tertanamnya lewat Windows.Media.Ocr di Windows
//     (v2.6.0, lihat ocr.go); di luar itu dilaporkan jujur ok=false
//     dengan alasan spesifik.
//   - DOCX/XLSX/PPTX: unzip XML lokal (archive/zip + encoding/xml).
//
// Batas: input base64 maks ~14 MB (≈10 MB file), teks hasil maks ~200 KB
// (dipotong dengan penanda). Format lain -> ok=false, kind "unknown".
package extract

import (
	"archive/zip"
	"bytes"
	"encoding/base64"
	"encoding/xml"
	"fmt"
	"html"
	"io"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

// Result adalah hasil ekstraksi; kontrak binding frontend
// {"ok":bool,"kind":string,"text":string,"message":string}.
// Kind: "text", "pdf", "docx", "xlsx", "pptx", atau "unknown".
type Result struct {
	OK      bool   `json:"ok"`
	Kind    string `json:"kind"`
	Text    string `json:"text"`
	Message string `json:"message"`
}

const (
	// MaxBase64Bytes adalah batas panjang input base64 (~14 MB ≈ file 10 MB).
	MaxBase64Bytes = 14 << 20
	// MaxFileBytes adalah batas ukuran file hasil decode (~10 MB).
	MaxFileBytes = 10 << 20
	// MaxTextBytes adalah batas teks hasil ekstraksi (~200 KB).
	MaxTextBytes = 200 << 10

	maxZipEntryBytes = 32 << 20 // batas satu entri XML ter-dekompresi
	maxZipEntries    = 4096
	// Batas TOTAL anti-DoS: akumulasi teks, dekompresi zip, shared
	// strings, dan jumlah slide/sheet dibatasi, bukan hanya per entri.
	maxZipTotalBytes      = 64 << 20
	maxSlides             = 500
	maxSheets             = 200
	maxSharedStrings      = 100000
	maxSharedStringBytes  = 8 << 20
	maxCellsPerRow        = 16384
	maxCellTextBytes      = 32 << 10
	textBuilderSlackBytes = 4 << 10
)

// textExts adalah ekstensi yang diperlakukan sebagai teks/kode polos.
var textExts = map[string]bool{
	"txt": true, "md": true, "markdown": true, "csv": true, "tsv": true,
	"json": true, "jsonc": true, "log": true, "xml": true, "html": true,
	"htm": true, "yaml": true, "yml": true, "toml": true, "ini": true,
	"cfg": true, "conf": true, "env": true, "gitignore": true,
	// Kode umum.
	"js": true, "mjs": true, "cjs": true, "ts": true, "tsx": true,
	"jsx": true, "py": true, "go": true, "rs": true, "java": true,
	"c": true, "h": true, "cpp": true, "cc": true, "hpp": true,
	"cs": true, "php": true, "rb": true, "sh": true, "bash": true,
	"zsh": true, "ps1": true, "bat": true, "cmd": true, "css": true,
	"scss": true, "less": true, "sql": true, "vue": true, "svelte": true,
	"kt": true, "kts": true, "swift": true, "dart": true, "lua": true,
	"pl": true, "r": true, "scala": true, "gradle": true, "dockerfile": true,
	"makefile": true,
}

// Extract mengekstrak teks dari isi file ber-base64. Kegagalan apa pun
// dikembalikan sebagai Result ok=false + pesan bahasa Indonesia yang jelas,
// bukan error Go, agar frontend bisa menampilkannya apa adanya.
func Extract(name, base64Content string) Result {
	if len(name) > 1024 {
		return Result{OK: false, Kind: "unknown", Message: "Nama file terlalu panjang."}
	}
	// Tolak input raksasa sebelum menyalin/memprosesnya.
	if len(base64Content) > MaxBase64Bytes+(1<<20) {
		ext := strings.ToLower(strings.TrimPrefix(filepath.Ext(strings.TrimSpace(name)), "."))
		return Result{OK: false, Kind: kindOf(ext), Message: fmt.Sprintf(
			"File terlalu besar untuk dilampirkan (maks ~%d MB). Perkecil file atau lampirkan sebagian isinya.", MaxFileBytes>>20)}
	}
	ext := strings.ToLower(strings.TrimPrefix(filepath.Ext(strings.TrimSpace(name)), "."))
	kind := kindOf(ext)

	content := strings.TrimSpace(base64Content)
	// Toleransi data URI (data:...;base64,XXXX) dari FileReader.
	if strings.HasPrefix(content, "data:") {
		if i := strings.Index(content, ";base64,"); i >= 0 {
			content = content[i+len(";base64,"):]
		}
	}
	content = strings.Join(strings.Fields(content), "") // buang whitespace
	if len(content) > MaxBase64Bytes {
		return Result{OK: false, Kind: kind, Message: fmt.Sprintf(
			"File terlalu besar untuk dilampirkan (maks ~%d MB). Perkecil file atau lampirkan sebagian isinya.", MaxFileBytes>>20)}
	}
	if content == "" {
		return Result{OK: false, Kind: kind, Message: "Isi file kosong; tidak ada teks yang bisa dibaca."}
	}
	data, err := base64.StdEncoding.DecodeString(content)
	if err != nil {
		// Coba varian tanpa padding yang kadang dihasilkan frontend lain.
		data, err = base64.RawStdEncoding.DecodeString(content)
		if err != nil {
			return Result{OK: false, Kind: kind, Message: "Isi file rusak: base64 tidak bisa dibaca."}
		}
	}
	return ExtractData(name, data)
}

// ExtractData seperti Extract, tetapi menerima isi file mentah (tanpa
// base64) untuk jalur dialog native yang membaca file langsung di Go.
// Batas dan pesan sama dengan Extract.
func ExtractData(name string, data []byte) Result {
	if len(name) > 1024 {
		return Result{OK: false, Kind: "unknown", Message: "Nama file terlalu panjang."}
	}
	ext := strings.ToLower(strings.TrimPrefix(filepath.Ext(strings.TrimSpace(name)), "."))
	kind := kindOf(ext)
	if len(data) == 0 {
		return Result{OK: false, Kind: kind, Message: "Isi file kosong; tidak ada teks yang bisa dibaca."}
	}
	if len(data) > MaxFileBytes {
		return Result{OK: false, Kind: kind, Message: fmt.Sprintf(
			"File terlalu besar untuk dilampirkan (maks ~%d MB). Perkecil file atau lampirkan sebagian isinya.", MaxFileBytes>>20)}
	}

	switch {
	case textExts[ext]:
		return extractText(ext, data)
	case ext == "pdf":
		return extractPDF(data)
	case ext == "docx":
		return extractDOCX(data)
	case ext == "xlsx":
		return extractXLSX(data)
	case ext == "pptx":
		return extractPPTX(data)
	case ext == "":
		// Tanpa ekstensi (mis. README): terima hanya bila benar-benar teks.
		if _, ok := decodeText(data); ok {
			return extractText(ext, data)
		}
		return unknownResult(ext)
	default:
		return unknownResult(ext)
	}
}

func kindOf(ext string) string {
	switch {
	case textExts[ext]:
		return "text"
	case ext == "pdf" || ext == "docx" || ext == "xlsx" || ext == "pptx":
		return ext
	default:
		return "unknown"
	}
}

func unknownResult(ext string) Result {
	label := "tanpa ekstensi"
	if ext != "" {
		label = "." + ext
	}
	return Result{OK: false, Kind: "unknown", Message: fmt.Sprintf(
		"Format file %s belum didukung; isi file tidak terbaca. Format yang bisa dibaca: teks/kode, PDF, DOCX, XLSX, PPTX.", label)}
}

// finish memotong teks ke MaxTextBytes (pada batas rune) dan memberi
// penanda + pesan bila terpotong.
func finish(kind, text string) Result {
	text = strings.TrimRight(text, " \t\r\n")
	if text == "" {
		return Result{OK: false, Kind: kind, Message: "Tidak ada teks yang ditemukan di dalam file ini."}
	}
	if len(text) > MaxTextBytes {
		cut := text[:MaxTextBytes]
		for len(cut) > 0 && !utf8.ValidString(cut) {
			cut = cut[:len(cut)-1]
		}
		return Result{
			OK: true, Kind: kind,
			Text:    cut + "\n\n[... teks dipotong pada ~200 KB pertama ...]",
			Message: "Teks file panjang; hanya ~200 KB pertama yang dilampirkan.",
		}
	}
	return Result{OK: true, Kind: kind, Text: text}
}

// cappedBuilder mengakumulasi teks hasil ekstraksi sampai batas total;
// sesudah penuh, penulisan berikutnya dibuang dan truncated ditandai,
// sehingga dokumen zip-bomb teks tidak menumbuhkan memori tanpa batas.
type cappedBuilder struct {
	sb        strings.Builder
	limit     int
	truncated bool
}

func newCappedBuilder() *cappedBuilder {
	return &cappedBuilder{limit: MaxTextBytes + textBuilderSlackBytes}
}

func (b *cappedBuilder) WriteString(text string) {
	if b.truncated {
		return
	}
	room := b.limit - b.sb.Len()
	if len(text) > room {
		if room > 0 {
			b.sb.WriteString(text[:room])
		}
		b.truncated = true
		return
	}
	b.sb.WriteString(text)
}

func (b *cappedBuilder) Len() int { return b.sb.Len() }

// finishCapped seperti finish, dengan penanda pemotongan eksplisit bila
// builder berhenti karena batas total (bukan hanya panjang akhir).
func finishCapped(kind string, b *cappedBuilder) Result {
	res := finish(kind, b.sb.String())
	if b.truncated && res.OK && !strings.Contains(res.Text, "dipotong") {
		res.Text += "\n\n[... teks dipotong pada ~200 KB pertama ...]"
		res.Message = "Teks file panjang; hanya ~200 KB pertama yang dilampirkan."
	}
	return res
}

// decodeText mengonversi byte menjadi string UTF-8: BOM UTF-8 dibuang,
// UTF-16 LE/BE ber-BOM dikonversi, sisanya wajib UTF-8 valid tanpa NUL.
func decodeText(data []byte) (string, bool) {
	switch {
	case bytes.HasPrefix(data, []byte{0xEF, 0xBB, 0xBF}):
		data = data[3:]
	case bytes.HasPrefix(data, []byte{0xFF, 0xFE}) || bytes.HasPrefix(data, []byte{0xFE, 0xFF}):
		return decodeUTF16(data)
	}
	if bytes.IndexByte(data, 0) >= 0 || !utf8.Valid(data) {
		return "", false
	}
	return string(data), true
}

func decodeUTF16(data []byte) (string, bool) {
	if len(data) < 2 {
		return "", false
	}
	bigEndian := data[0] == 0xFE
	data = data[2:]
	units := make([]uint16, 0, len(data)/2)
	for i := 0; i+1 < len(data); i += 2 {
		if bigEndian {
			units = append(units, uint16(data[i])<<8|uint16(data[i+1]))
		} else {
			units = append(units, uint16(data[i+1])<<8|uint16(data[i]))
		}
	}
	text := string(utf16.Decode(units))
	if strings.IndexByte(text, 0) >= 0 {
		return "", false
	}
	return text, true
}

func extractText(ext string, data []byte) Result {
	text, ok := decodeText(data)
	if !ok {
		return Result{OK: false, Kind: "text", Message: "Isi file bukan teks UTF-8 yang valid (mungkin biner); tidak bisa dibaca sebagai teks."}
	}
	if ext == "html" || ext == "htm" {
		text = htmlToText(text)
	}
	return finish("text", text)
}

var (
	reHTMLScriptStyle = regexp.MustCompile(`(?is)<(script|style|noscript)\b[^>]*>.*?</(script|style|noscript)>`)
	reHTMLBreak       = regexp.MustCompile(`(?i)<(br|/p|/div|/li|/tr|/h[1-6]|/section|/article)\b[^>]*>`)
	reHTMLTag         = regexp.MustCompile(`(?s)<[^>]+>`)
	reBlankLines      = regexp.MustCompile(`\n{3,}`)
)

// htmlToText membuang script/style/tag dan mengembalikan teks terbaca.
func htmlToText(s string) string {
	s = reHTMLScriptStyle.ReplaceAllString(s, " ")
	s = reHTMLBreak.ReplaceAllString(s, "\n")
	s = reHTMLTag.ReplaceAllString(s, " ")
	s = html.UnescapeString(s)
	lines := strings.Split(s, "\n")
	for i, line := range lines {
		lines[i] = strings.Join(strings.Fields(line), " ")
	}
	return reBlankLines.ReplaceAllString(strings.Join(lines, "\n"), "\n\n")
}

/* ---------------- Office Open XML (docx/xlsx/pptx) ---------------- */

func openZip(data []byte) (*zip.Reader, error) {
	r, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return nil, err
	}
	if len(r.File) > maxZipEntries {
		return nil, fmt.Errorf("terlalu banyak entri (%d)", len(r.File))
	}
	return r, nil
}

// zipBudget membatasi TOTAL byte ter-dekompresi semua entri yang dibaca
// dari satu arsip, di samping batas per entri.
type zipBudget struct {
	r     *zip.Reader
	total int64
}

func (z *zipBudget) entry(name string) ([]byte, bool) {
	for _, f := range z.r.File {
		if f.Name != name {
			continue
		}
		if f.UncompressedSize64 > maxZipEntryBytes {
			return nil, false
		}
		rc, err := f.Open()
		if err != nil {
			return nil, false
		}
		defer rc.Close()
		data, err := io.ReadAll(io.LimitReader(rc, maxZipEntryBytes+1))
		if err != nil || len(data) > maxZipEntryBytes {
			return nil, false
		}
		z.total += int64(len(data))
		if z.total > maxZipTotalBytes {
			return nil, false
		}
		return data, true
	}
	return nil, false
}

// xmlTextRuns mengurai XML dan memanggil fn untuk tiap elemen: nama lokal,
// atribut (local->value), dan teks langsung di dalamnya. Elemen penutup
// dilaporkan dengan teks "" dan closing=true. Parser longgar: XML rusak di
// tengah jalan menghentikan urai dan mengembalikan yang sudah terkumpul.
func xmlWalk(data []byte, fn func(local string, attrs map[string]string, text string, closing bool) bool) {
	dec := xml.NewDecoder(bytes.NewReader(data))
	dec.Strict = false
	type frame struct {
		local string
		attrs map[string]string
		text  strings.Builder
	}
	var stack []*frame
	for {
		tok, err := dec.Token()
		if err != nil {
			return
		}
		switch t := tok.(type) {
		case xml.StartElement:
			attrs := map[string]string{}
			for _, a := range t.Attr {
				attrs[a.Name.Local] = a.Value
			}
			stack = append(stack, &frame{local: t.Name.Local, attrs: attrs})
			if !fn(t.Name.Local, attrs, "", false) {
				return
			}
		case xml.CharData:
			if len(stack) > 0 {
				stack[len(stack)-1].text.Write([]byte(t))
			}
		case xml.EndElement:
			if len(stack) == 0 {
				continue
			}
			top := stack[len(stack)-1]
			stack = stack[:len(stack)-1]
			if !fn(top.local, top.attrs, top.text.String(), true) {
				return
			}
			// Teks anak tidak diteruskan ke induk: pemanggil hanya
			// peduli teks elemen daun (w:t, a:t, v, dst).
		}
	}
}

func extractDOCX(data []byte) Result {
	r, err := openZip(data)
	if err != nil {
		return Result{OK: false, Kind: "docx", Message: "File DOCX rusak: bukan arsip Office yang valid."}
	}
	zb := &zipBudget{r: r}
	doc, ok := zb.entry("word/document.xml")
	if !ok {
		return Result{OK: false, Kind: "docx", Message: "File DOCX rusak: word/document.xml tidak ditemukan."}
	}
	sb := newCappedBuilder()
	xmlWalk(doc, func(local string, _ map[string]string, text string, closing bool) bool {
		if closing {
			switch local {
			case "t":
				sb.WriteString(text)
			case "tab":
				sb.WriteString("\t")
			case "br", "cr":
				sb.WriteString("\n")
			case "p":
				sb.WriteString("\n")
			}
		}
		return !sb.truncated
	})
	res := finishCapped("docx", sb)
	if !res.OK {
		res.Message = "Tidak ada teks yang ditemukan di dokumen DOCX ini."
	}
	return res
}

func extractPPTX(data []byte) Result {
	r, err := openZip(data)
	if err != nil {
		return Result{OK: false, Kind: "pptx", Message: "File PPTX rusak: bukan arsip Office yang valid."}
	}
	slides := []string{}
	for _, f := range r.File {
		if strings.HasPrefix(f.Name, "ppt/slides/slide") && strings.HasSuffix(f.Name, ".xml") {
			slides = append(slides, f.Name)
		}
	}
	if len(slides) == 0 {
		return Result{OK: false, Kind: "pptx", Message: "File PPTX rusak: tidak ada slide (ppt/slides/slide*.xml) di dalamnya."}
	}
	sort.Slice(slides, func(i, j int) bool { return slideNumber(slides[i]) < slideNumber(slides[j]) })
	if len(slides) > maxSlides {
		slides = slides[:maxSlides]
	}
	zb := &zipBudget{r: r}
	sb := newCappedBuilder()
	for _, name := range slides {
		if sb.truncated {
			break
		}
		data, ok := zb.entry(name)
		if !ok {
			continue
		}
		sb.WriteString(fmt.Sprintf("--- Slide %d ---\n", slideNumber(name)))
		xmlWalk(data, func(local string, _ map[string]string, text string, closing bool) bool {
			if closing {
				switch local {
				case "t":
					sb.WriteString(text)
				case "br":
					sb.WriteString("\n")
				case "p":
					sb.WriteString("\n")
				}
			}
			return !sb.truncated
		})
		sb.WriteString("\n")
	}
	res := finishCapped("pptx", sb)
	if !res.OK {
		res.Message = "Tidak ada teks yang ditemukan di presentasi PPTX ini."
	}
	return res
}

// slideNumber mengambil nomor dari "ppt/slides/slide12.xml" -> 12.
func slideNumber(name string) int {
	base := strings.TrimSuffix(filepath.Base(name), ".xml")
	n, err := strconv.Atoi(strings.TrimPrefix(base, "slide"))
	if err != nil {
		return 0
	}
	return n
}

func extractXLSX(data []byte) Result {
	r, err := openZip(data)
	if err != nil {
		return Result{OK: false, Kind: "xlsx", Message: "File XLSX rusak: bukan arsip Office yang valid."}
	}
	// Shared strings: tiap <si> bisa memuat beberapa <t>.
	zb := &zipBudget{r: r}
	var shared []string
	sharedBytes := 0
	if ss, ok := zb.entry("xl/sharedStrings.xml"); ok {
		var cur strings.Builder
		inSI := false
		xmlWalk(ss, func(local string, _ map[string]string, text string, closing bool) bool {
			switch {
			case local == "si" && !closing:
				inSI = true
				cur.Reset()
			case local == "t" && closing && inSI:
				if cur.Len() < maxCellTextBytes {
					cur.WriteString(text)
				}
			case local == "si" && closing:
				shared = append(shared, cur.String())
				sharedBytes += cur.Len()
				inSI = false
			}
			return len(shared) < maxSharedStrings && sharedBytes < maxSharedStringBytes
		})
	}
	// Nama sheet dari workbook.xml (urutan tampil), file sheet diurutkan
	// numerik; keduanya biasanya sejajar.
	var sheetNames []string
	if wb, ok := zb.entry("xl/workbook.xml"); ok {
		xmlWalk(wb, func(local string, attrs map[string]string, _ string, closing bool) bool {
			if local == "sheet" && !closing && attrs["name"] != "" {
				sheetNames = append(sheetNames, attrs["name"])
			}
			return len(sheetNames) < maxSheets
		})
	}
	sheets := []string{}
	for _, f := range r.File {
		if strings.HasPrefix(f.Name, "xl/worksheets/sheet") && strings.HasSuffix(f.Name, ".xml") {
			sheets = append(sheets, f.Name)
		}
	}
	if len(sheets) == 0 {
		return Result{OK: false, Kind: "xlsx", Message: "File XLSX rusak: tidak ada sheet (xl/worksheets/sheet*.xml) di dalamnya."}
	}
	sort.Slice(sheets, func(i, j int) bool { return sheetNumber(sheets[i]) < sheetNumber(sheets[j]) })
	if len(sheets) > maxSheets {
		sheets = sheets[:maxSheets]
	}

	sb := newCappedBuilder()
	for idx, name := range sheets {
		if sb.truncated {
			break
		}
		data, ok := zb.entry(name)
		if !ok {
			continue
		}
		label := fmt.Sprintf("Sheet%d", sheetNumber(name))
		if idx < len(sheetNames) {
			label = sheetNames[idx]
		}
		sb.WriteString(fmt.Sprintf("--- Sheet: %s ---\n", label))
		// Sel: <c r="A1" t="s|inlineStr|str|b"><v>..</v> / <is><t>..</t></is></c>
		var row []string
		var cellType, cellValue string
		inCell := false
		flushRow := func() {
			// Buang sel kosong di ekor baris.
			for len(row) > 0 && row[len(row)-1] == "" {
				row = row[:len(row)-1]
			}
			if len(row) > 0 {
				sb.WriteString(strings.Join(row, "\t"))
				sb.WriteString("\n")
			}
			row = nil
		}
		xmlWalk(data, func(local string, attrs map[string]string, text string, closing bool) bool {
			switch {
			case local == "row" && closing:
				flushRow()
			case local == "c" && !closing:
				inCell = true
				cellType = attrs["t"]
				cellValue = ""
			case local == "v" && closing && inCell:
				if len(text) > maxCellTextBytes {
					text = text[:maxCellTextBytes]
				}
				cellValue = text
			case local == "t" && closing && inCell:
				if len(cellValue) < maxCellTextBytes {
					cellValue += text // inlineStr
				}
			case local == "c" && closing && inCell:
				inCell = false
				if len(row) < maxCellsPerRow {
					row = append(row, xlsxCellText(cellType, cellValue, shared))
				}
			}
			return !sb.truncated
		})
		flushRow()
		sb.WriteString("\n")
	}
	res := finishCapped("xlsx", sb)
	if !res.OK {
		res.Message = "Tidak ada data sel yang ditemukan di file XLSX ini."
	}
	return res
}

func xlsxCellText(cellType, value string, shared []string) string {
	switch cellType {
	case "s": // indeks shared string
		if i, err := strconv.Atoi(strings.TrimSpace(value)); err == nil && i >= 0 && i < len(shared) {
			return shared[i]
		}
		return ""
	case "b": // boolean
		if value == "1" {
			return "TRUE"
		}
		return "FALSE"
	default: // angka, str (hasil rumus), inlineStr, e (error)
		return value
	}
}

func sheetNumber(name string) int {
	base := strings.TrimSuffix(filepath.Base(name), ".xml")
	n, err := strconv.Atoi(strings.TrimPrefix(base, "sheet"))
	if err != nil {
		return 0
	}
	return n
}
