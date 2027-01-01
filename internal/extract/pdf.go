package extract

import (
	"bytes"
	"compress/zlib"
	"io"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf16"
)

// Ekstraksi teks PDF sederhana dan lokal (v2.3.0): cari stream konten,
// dekompresi FlateDecode bila perlu, lalu baca operator teks Tj, TJ, ',
// dan " beserta perpindahan baris Td/TD/T*. Ini cukup untuk PDF yang
// dihasilkan aplikasi (laporan, dokumen ekspor); PDF hasil pindai/gambar
// tidak memuat operator teks dan diteruskan ke jalur OCR (ocr.go).
// Font dengan encoding kustom tanpa ToUnicode bisa menghasilkan teks yang
// tidak sempurna; itu keterbatasan yang dinyatakan ke pengguna lewat pesan
// bila hasilnya kosong.

const (
	maxPDFStreams     = 512
	maxPDFStreamBytes = 16 << 20 // per stream ter-dekompresi
	maxPDFTotalBytes  = 48 << 20 // total stream ter-dekompresi
)

var reFlateDecode = regexp.MustCompile(`/FlateDecode\b`)

func extractPDF(data []byte) Result {
	if !bytes.HasPrefix(bytes.TrimSpace(data), []byte("%PDF-")) {
		return Result{OK: false, Kind: "pdf", Message: "File PDF rusak: header %PDF tidak ditemukan."}
	}
	var sb strings.Builder
	total := 0
	streams := 0
	rest := data
	for streams < maxPDFStreams {
		start := bytes.Index(rest, []byte("stream"))
		if start < 0 {
			break
		}
		// "stream" harus berdiri sendiri (bukan bagian dari "endstream").
		if start >= 3 && string(rest[start-3:start]) == "end" {
			rest = rest[start+len("stream"):]
			continue
		}
		dict := rest[:start] // kamus objek tepat sebelum stream
		body := rest[start+len("stream"):]
		// Lewati CRLF/LF pembuka stream.
		body = bytes.TrimPrefix(body, []byte("\r\n"))
		body = bytes.TrimPrefix(body, []byte("\n"))
		end := bytes.Index(body, []byte("endstream"))
		if end < 0 {
			break
		}
		raw := bytes.TrimRight(body[:end], "\r\n")
		rest = body[end+len("endstream"):]
		streams++

		content := raw
		if reFlateDecode.Match(dict) {
			zr, err := zlib.NewReader(bytes.NewReader(raw))
			if err != nil {
				continue
			}
			decoded, err := io.ReadAll(io.LimitReader(zr, maxPDFStreamBytes+1))
			_ = zr.Close()
			if err != nil || len(decoded) > maxPDFStreamBytes {
				continue
			}
			content = decoded
		}
		total += len(content)
		if total > maxPDFTotalBytes {
			break
		}
		// Hanya stream konten yang memuat operator teks; stream gambar/
		// font tidak memuat BT..ET dan dilewati parser secara alami.
		if !bytes.Contains(content, []byte("BT")) {
			continue
		}
		text := pdfContentText(content)
		if strings.TrimSpace(text) != "" {
			if sb.Len() > 0 {
				sb.WriteString("\n")
			}
			sb.WriteString(text)
			if sb.Len() > MaxTextBytes {
				break
			}
		}
	}
	res := finish("pdf", sb.String())
	if res.OK {
		// Sebagian teks sebagian pindai: tambahkan OCR gambar besar.
		if extra := ocrLargeEmbeddedImages(data); extra != "" {
			res = finish("pdf", sb.String()+extra)
			note := "Sebagian halaman PDF ini gambar pindai; teks gambar besar ditambahkan dari OCR Windows."
			if res.Message != "" {
				res.Message = note + " " + res.Message
			} else {
				res.Message = note
			}
		}
		return res
	}
	if !res.OK {
		// Tanpa lapisan teks sama sekali: coba OCR gambar tertanam
		// (Windows.Media.Ocr di Windows; pesan jujur spesifik di
		// tempat lain / bila gambarnya bukan JPEG). Lihat ocr.go.
		return ocrScannedPDF(data)
	}
	return res
}

// pdfContentText membaca operator teks dari satu stream konten.
// Token yang dikenali: string literal (…), string hex <…>, array [ … ],
// angka, dan operator (kata). Operand dikumpulkan sampai operator muncul.
func pdfContentText(content []byte) string {
	var out strings.Builder
	var operands []pdfOperand
	i := 0
	for i < len(content) {
		c := content[i]
		switch {
		case c == '%': // komentar sampai akhir baris
			for i < len(content) && content[i] != '\n' {
				i++
			}
		case c == '(':
			str, next := pdfLiteralString(content, i)
			operands = append(operands, pdfOperand{str: str, isStr: true})
			i = next
		case c == '<' && i+1 < len(content) && content[i+1] == '<':
			// Kamus inline << >>: lewati seimbang.
			depth := 0
			for i+1 < len(content) {
				if content[i] == '<' && content[i+1] == '<' {
					depth++
					i += 2
				} else if content[i] == '>' && content[i+1] == '>' {
					depth--
					i += 2
					if depth == 0 {
						break
					}
				} else {
					i++
				}
			}
			operands = nil
		case c == '<':
			str, next := pdfHexString(content, i)
			operands = append(operands, pdfOperand{str: str, isStr: true})
			i = next
		case c == '[':
			arr, next := pdfArray(content, i)
			operands = append(operands, pdfOperand{array: arr, isArray: true})
			i = next
		case c == '/' || c == ']' || c == '>' || c == '{' || c == '}':
			// Nama /Font, penutup array/kamus: operand bukan teks.
			// Karakter pertama selalu dikonsumsi ("/" sendiri delimiter).
			i++
			for i < len(content) && !isPDFDelimiter(content[i]) {
				i++
			}
			operands = append(operands, pdfOperand{})
		case isPDFSpace(c):
			i++
		default:
			// Kata: operator atau angka.
			start := i
			for i < len(content) && !isPDFDelimiter(content[i]) {
				i++
			}
			word := string(content[start:i])
			if word == "" {
				i++ // delimiter asing: lewati, jangan macet
				continue
			}
			if _, err := strconv.ParseFloat(word, 64); err == nil {
				operands = append(operands, pdfOperand{num: word})
				continue
			}
			applyPDFOperator(&out, word, operands)
			operands = nil
		}
		if len(operands) > 10000 {
			operands = operands[len(operands)-1000:]
		}
		if out.Len() > MaxTextBytes {
			break
		}
	}
	return out.String()
}

type pdfOperand struct {
	str     string
	array   []pdfOperand
	num     string
	isStr   bool
	isArray bool
}

func applyPDFOperator(out *strings.Builder, op string, operands []pdfOperand) {
	lastStr := func() (string, bool) {
		for i := len(operands) - 1; i >= 0; i-- {
			if operands[i].isStr {
				return operands[i].str, true
			}
		}
		return "", false
	}
	switch op {
	case "Tj", "'", "\"":
		if op != "Tj" {
			out.WriteString("\n")
		}
		if s, ok := lastStr(); ok {
			out.WriteString(s)
		}
	case "TJ":
		for _, operand := range operands {
			if !operand.isArray {
				continue
			}
			for _, item := range operand.array {
				if item.isStr {
					out.WriteString(item.str)
				} else if item.num != "" {
					// Spasi antar-kata dalam TJ dinyatakan sebagai
					// penyesuaian posisi negatif besar (satuan 1/1000 em).
					if n, err := strconv.ParseFloat(item.num, 64); err == nil && n < -120 {
						out.WriteString(" ")
					}
				}
			}
		}
	case "Td", "TD", "T*":
		out.WriteString("\n")
	case "ET":
		out.WriteString("\n")
	}
}

func isPDFSpace(c byte) bool {
	return c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == '\f' || c == 0
}

func isPDFDelimiter(c byte) bool {
	return isPDFSpace(c) || strings.IndexByte("()<>[]{}/%", c) >= 0
}

// pdfLiteralString membaca string literal PDF mulai di '('; menangani
// escape \( \) \\ \n \r \t \b \f, oktal \ddd, line continuation, dan
// kurung bersarang. Mengembalikan teks ter-decode dan posisi sesudah ')'.
func pdfLiteralString(content []byte, start int) (string, int) {
	var raw []byte
	depth := 1
	i := start + 1
	for i < len(content) && depth > 0 {
		c := content[i]
		switch c {
		case '\\':
			i++
			if i >= len(content) {
				break
			}
			e := content[i]
			switch {
			case e == 'n':
				raw = append(raw, '\n')
			case e == 'r':
				raw = append(raw, '\r')
			case e == 't':
				raw = append(raw, '\t')
			case e == 'b':
				raw = append(raw, '\b')
			case e == 'f':
				raw = append(raw, '\f')
			case e == '(' || e == ')' || e == '\\':
				raw = append(raw, e)
			case e == '\r' || e == '\n':
				// Line continuation: lewati (CRLF sekaligus).
				if e == '\r' && i+1 < len(content) && content[i+1] == '\n' {
					i++
				}
			case e >= '0' && e <= '7':
				val := int(e - '0')
				for k := 0; k < 2 && i+1 < len(content) && content[i+1] >= '0' && content[i+1] <= '7'; k++ {
					i++
					val = val*8 + int(content[i]-'0')
				}
				raw = append(raw, byte(val))
			default:
				raw = append(raw, e)
			}
			i++
		case '(':
			depth++
			raw = append(raw, c)
			i++
		case ')':
			depth--
			if depth > 0 {
				raw = append(raw, c)
			}
			i++
		default:
			raw = append(raw, c)
			i++
		}
	}
	return decodePDFStringBytes(raw), i
}

// pdfHexString membaca string hex PDF mulai di '<'.
func pdfHexString(content []byte, start int) (string, int) {
	i := start + 1
	var digits []byte
	for i < len(content) && content[i] != '>' {
		c := content[i]
		if (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F') {
			digits = append(digits, c)
		}
		i++
	}
	if i < len(content) {
		i++ // lewati '>'
	}
	if len(digits)%2 == 1 {
		digits = append(digits, '0')
	}
	raw := make([]byte, 0, len(digits)/2)
	for j := 0; j+1 < len(digits); j += 2 {
		v, err := strconv.ParseUint(string(digits[j:j+2]), 16, 8)
		if err == nil {
			raw = append(raw, byte(v))
		}
	}
	return decodePDFStringBytes(raw), i
}

// pdfArray membaca array PDF [ … ] berisi string dan angka (untuk TJ).
func pdfArray(content []byte, start int) ([]pdfOperand, int) {
	var items []pdfOperand
	i := start + 1
	for i < len(content) {
		c := content[i]
		switch {
		case c == ']':
			return items, i + 1
		case c == '(':
			str, next := pdfLiteralString(content, i)
			items = append(items, pdfOperand{str: str, isStr: true})
			i = next
		case c == '<':
			str, next := pdfHexString(content, i)
			items = append(items, pdfOperand{str: str, isStr: true})
			i = next
		case isPDFSpace(c):
			i++
		default:
			s := i
			for i < len(content) && !isPDFDelimiter(content[i]) {
				i++
			}
			if i == s {
				i++ // delimiter asing di dalam array: lewati, jangan macet
				continue
			}
			items = append(items, pdfOperand{num: string(content[s:i])})
		}
	}
	return items, i
}

// decodePDFStringBytes mengubah byte string PDF menjadi teks: UTF-16BE
// ber-BOM dikonversi; sisanya diperlakukan sebagai PDFDocEncoding yang
// untuk rentang ASCII/Latin-1 sama dengan Latin-1.
func decodePDFStringBytes(raw []byte) string {
	if len(raw) >= 2 && raw[0] == 0xFE && raw[1] == 0xFF {
		units := make([]uint16, 0, (len(raw)-2)/2)
		for i := 2; i+1 < len(raw); i += 2 {
			units = append(units, uint16(raw[i])<<8|uint16(raw[i+1]))
		}
		return string(utf16.Decode(units))
	}
	runes := make([]rune, len(raw))
	for i, b := range raw {
		runes[i] = rune(b) // Latin-1
	}
	return string(runes)
}
