package extract

// Dekode gambar XObject PDF non-JPEG (v2.6.1) menjadi PNG untuk OCR.
//
// Format yang didekode lokal di Go: FlateDecode (sampel mentah
// Gray/RGB/CMYK/Indexed, 1/2/4/8/16 bit, prediktor PNG/TIFF),
// CCITTFaxDecode (Group 3/4 via golang.org/x/image/ccitt),
// LZWDecode, ASCIIHexDecode, ASCII85Decode, RunLengthDecode, dan
// rantai filter gabungannya. DCTDecode tetap JPEG apa adanya.
// JBIG2Decode/JPXDecode tidak didekode di Go; pemanggil jatuh ke
// render halaman Windows.Data.Pdf di Windows (ocr_windows.go).
//
// Batas anti decode-bomb: dimensi <= 10000 px/sisi, total piksel
// <= 40 MP, data ter-dekompresi dibatasi, PNG hasil <= 16 MB.

import (
	"bytes"
	"compress/lzw"
	"compress/zlib"
	"encoding/hex"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"io"
	"regexp"
	"strconv"
	"strings"

	"golang.org/x/image/ccitt"
)

const (
	maxOCRPixels    = 40_000_000
	maxDecodedBytes = 64 << 20
	maxPNGBytes     = 16 << 20
)

var errUnsupportedImage = errors.New("format gambar PDF tidak didukung dekode lokal")

type imageDict struct {
	width, height, bpc int
	filters            []string
	parms              []map[string]int
	colorSpace         string
	palette            []byte
	decode             []float64
}

var (
	reFilter     = regexp.MustCompile(`(?s)/Filter\s*(\[[^\]]*\]|/[A-Za-z0-9]+)`)
	reColorSpace = regexp.MustCompile(`(?s)/ColorSpace\s*(\[[^\]]*\]|/[A-Za-z0-9]+)`)
	reDecodeArr  = regexp.MustCompile(`(?s)/Decode\s*\[([^\]]*)\]`)
	reName       = regexp.MustCompile(`/([A-Za-z0-9]+)`)
	reNumber     = regexp.MustCompile(`-?\d+(?:\.\d+)?`)
	reBPC        = regexp.MustCompile(`/BitsPerComponent\s+(\d+)`)
)

var filterAliases = map[string]string{
	"Fl": "FlateDecode", "DCT": "DCTDecode", "CCITTF": "CCITTFaxDecode",
	"AHx": "ASCIIHexDecode", "A85": "ASCII85Decode", "LZW": "LZWDecode",
	"RL": "RunLengthDecode", "JPXDecode": "JPXDecode", "JBIG2Decode": "JBIG2Decode",
}

func parseImageDict(dict []byte) imageDict {
	d := imageDict{
		width:  pdfDictInt(rePDFWidth, dict),
		height: pdfDictInt(rePDFHeight, dict),
		bpc:    pdfDictInt(reBPC, dict),
	}
	if d.bpc == 0 {
		d.bpc = 1
	}
	if m := reFilter.FindSubmatch(dict); m != nil {
		for _, n := range reName.FindAllSubmatch(m[1], -1) {
			name := string(n[1])
			if alias, ok := filterAliases[name]; ok {
				name = alias
			}
			d.filters = append(d.filters, name)
		}
	}
	// DecodeParms: satu kamus atau array kamus/null, urut per filter.
	if i := bytes.Index(dict, []byte("/DecodeParms")); i >= 0 {
		rest := dict[i:]
		// Ambil sampai kunci berikutnya yang bukan bagian parms secara kasar:
		// kumpulkan semua <<...>> dalam 2 KB pertama.
		if len(rest) > 2048 {
			rest = rest[:2048]
		}
		for _, dm := range regexp.MustCompile(`(?s)<<([^>]*)>>`).FindAllSubmatch(rest, -1) {
			parms := map[string]int{}
			for _, key := range []string{"Predictor", "Columns", "Colors", "BitsPerComponent", "K", "Rows"} {
				if v := pdfDictInt(regexp.MustCompile(`/`+key+`\s+(-?\d+)`), dm[1]); v != 0 {
					parms[key] = v
				}
			}
			if bytes.Contains(dm[1], []byte("/BlackIs1 true")) {
				parms["BlackIs1"] = 1
			}
			if bytes.Contains(dm[1], []byte("/EncodedByteAlign true")) {
				parms["EncodedByteAlign"] = 1
			}
			if bytes.Contains(dm[1], []byte("/EarlyChange 0")) {
				parms["EarlyChange"] = 0
			} else {
				parms["EarlyChange"] = 1
			}
			d.parms = append(d.parms, parms)
		}
	}
	if m := reColorSpace.FindSubmatch(dict); m != nil {
		names := reName.FindAllSubmatch(m[1], -1)
		if len(names) > 0 {
			d.colorSpace = string(names[0][1])
		}
		if d.colorSpace == "Indexed" || d.colorSpace == "I" {
			d.colorSpace = "Indexed"
			if hm := regexp.MustCompile(`(?s)<([0-9A-Fa-f\s]+)>`).FindSubmatch(m[1]); hm != nil {
				clean := strings.Join(strings.Fields(string(hm[1])), "")
				if len(clean)%2 == 1 {
					clean += "0"
				}
				d.palette, _ = hex.DecodeString(clean)
			}
		}
		if (d.colorSpace == "ICCBased" || d.colorSpace == "CalRGB") && len(names) > 1 {
			// Komponen ditebak dari BPC di decodeRawSamples via Colors parms;
			// tandai RGB sebagai tebakan umum pemindai warna.
			d.colorSpace = "DeviceRGB"
		}
	}
	if m := reDecodeArr.FindSubmatch(dict); m != nil {
		for _, n := range reNumber.FindAll(m[1], -1) {
			if v, err := strconv.ParseFloat(string(n), 64); err == nil {
				d.decode = append(d.decode, v)
			}
		}
	}
	return d
}

func (d imageDict) parmsFor(i int) map[string]int {
	if i < len(d.parms) {
		return d.parms[i]
	}
	return map[string]int{}
}

func colorsOf(cs string) int {
	switch cs {
	case "DeviceGray", "G", "Indexed", "Pattern":
		return 1
	case "DeviceRGB", "RGB", "CalRGB", "Lab":
		return 3
	case "DeviceCMYK", "CMYK":
		return 4
	}
	return 0
}

// decodePDFImage mengubah stream gambar XObject menjadi pdfImage siap
// OCR (JPEG apa adanya atau PNG hasil dekode).
func decodePDFImage(dict, raw []byte) (pdfImage, error) {
	d := parseImageDict(dict)
	if d.width <= 0 || d.height <= 0 {
		return pdfImage{}, errUnsupportedImage
	}
	if d.width > maxOCRDimension || d.height > maxOCRDimension ||
		int64(d.width)*int64(d.height) > maxOCRPixels {
		return pdfImage{}, fmt.Errorf("dimensi gambar %dx%d melebihi batas OCR", d.width, d.height)
	}
	data := raw
	for i, filter := range d.filters {
		parms := d.parmsFor(i)
		var err error
		switch filter {
		case "DCTDecode":
			if i != len(d.filters)-1 || len(data) < 2 || data[0] != 0xFF || data[1] != 0xD8 {
				return pdfImage{}, errUnsupportedImage
			}
			if len(data) > maxOCRImageBytes {
				return pdfImage{}, fmt.Errorf("gambar JPEG %d byte melebihi batas", len(data))
			}
			cp := make([]byte, len(data))
			copy(cp, data)
			return pdfImage{data: cp, ext: "jpg", width: d.width, height: d.height}, nil
		case "FlateDecode":
			data, err = inflateCapped(data)
			if err == nil {
				data, err = applyPredictor(data, d, parms)
			}
		case "LZWDecode":
			data, err = readCapped(lzw.NewReader(bytes.NewReader(data), lzw.MSB, 8))
			if err == nil {
				data, err = applyPredictor(data, d, parms)
			}
		case "ASCIIHexDecode":
			data, err = decodeASCIIHex(data)
		case "ASCII85Decode":
			data, err = decodeASCII85(data)
		case "RunLengthDecode":
			data, err = decodeRunLength(data)
		case "CCITTFaxDecode":
			return decodeCCITT(d, parms, data)
		default: // JBIG2Decode, JPXDecode, Crypt, dll.
			return pdfImage{}, errUnsupportedImage
		}
		if err != nil {
			return pdfImage{}, err
		}
	}
	return rawSamplesToPNG(d, data)
}

func readCapped(r io.Reader) ([]byte, error) {
	defer func() {
		if c, ok := r.(io.Closer); ok {
			_ = c.Close()
		}
	}()
	out, err := io.ReadAll(io.LimitReader(r, maxDecodedBytes+1))
	if err != nil {
		return nil, err
	}
	if len(out) > maxDecodedBytes {
		return nil, errors.New("data gambar ter-dekompresi melebihi batas")
	}
	return out, nil
}

func inflateCapped(data []byte) ([]byte, error) {
	zr, err := zlib.NewReader(bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	return readCapped(zr)
}

func decodeASCIIHex(data []byte) ([]byte, error) {
	var digits []byte
	for _, c := range data {
		if c == '>' {
			break
		}
		if (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F') {
			digits = append(digits, c)
		}
	}
	if len(digits)%2 == 1 {
		digits = append(digits, '0')
	}
	if len(digits)/2 > maxDecodedBytes {
		return nil, errors.New("data gambar melebihi batas")
	}
	return hex.DecodeString(string(digits))
}

func decodeASCII85(data []byte) ([]byte, error) {
	var out []byte
	var group []byte
	flush := func(final bool) error {
		if len(group) == 0 {
			return nil
		}
		if len(group) == 1 {
			return errors.New("ASCII85 rusak")
		}
		n := len(group)
		for len(group) < 5 {
			group = append(group, 'u')
		}
		var val uint32
		for _, c := range group {
			val = val*85 + uint32(c-'!')
		}
		b := []byte{byte(val >> 24), byte(val >> 16), byte(val >> 8), byte(val)}
		if final {
			out = append(out, b[:n-1]...)
		} else {
			out = append(out, b...)
		}
		group = group[:0]
		if len(out) > maxDecodedBytes {
			return errors.New("data gambar melebihi batas")
		}
		return nil
	}
	for i := 0; i < len(data); i++ {
		c := data[i]
		switch {
		case c == 'z' && len(group) == 0:
			out = append(out, 0, 0, 0, 0)
		case c >= '!' && c <= 'u':
			group = append(group, c)
			if len(group) == 5 {
				if err := flush(false); err != nil {
					return nil, err
				}
			}
		case c == '~':
			return out, flush(true)
		}
	}
	if err := flush(true); err != nil {
		return nil, err
	}
	return out, nil
}

func decodeRunLength(data []byte) ([]byte, error) {
	var out []byte
	for i := 0; i < len(data); {
		n := int(data[i])
		i++
		if n == 128 {
			break
		}
		if n < 128 {
			count := n + 1
			if i+count > len(data) {
				return nil, errors.New("RunLength rusak")
			}
			out = append(out, data[i:i+count]...)
			i += count
		} else {
			if i >= len(data) {
				return nil, errors.New("RunLength rusak")
			}
			for k := 0; k < 257-n; k++ {
				out = append(out, data[i])
			}
			i++
		}
		if len(out) > maxDecodedBytes {
			return nil, errors.New("data gambar melebihi batas")
		}
	}
	return out, nil
}

// applyPredictor membalik prediktor Flate/LZW: 1 tidak ada, 2 TIFF,
// 10-15 PNG (filter per baris).
func applyPredictor(data []byte, d imageDict, parms map[string]int) ([]byte, error) {
	predictor := parms["Predictor"]
	if predictor <= 1 {
		return data, nil
	}
	columns := parms["Columns"]
	if columns <= 0 {
		columns = d.width
	}
	colors := parms["Colors"]
	if colors <= 0 {
		colors = colorsOf(d.colorSpace)
	}
	if colors <= 0 {
		colors = 1
	}
	bpc := parms["BitsPerComponent"]
	if bpc <= 0 {
		bpc = d.bpc
	}
	rowBytes := (columns*colors*bpc + 7) / 8
	if rowBytes <= 0 {
		return nil, errUnsupportedImage
	}
	if predictor == 2 {
		if bpc != 8 && bpc != 16 {
			return data, nil
		}
		step := colors * (bpc / 8)
		out := make([]byte, len(data))
		copy(out, data)
		for rowStart := 0; rowStart+rowBytes <= len(out); rowStart += rowBytes {
			row := out[rowStart : rowStart+rowBytes]
			for i := step; i < len(row); i++ {
				row[i] += row[i-step]
			}
		}
		return out, nil
	}
	// PNG: tiap baris diawali byte filter.
	bpp := (colors*bpc + 7) / 8
	if bpp < 1 {
		bpp = 1
	}
	var out []byte
	var prev []byte
	for pos := 0; pos < len(data); {
		if pos+1+rowBytes > len(data) {
			return nil, errors.New("data prediktor PNG terpotong")
		}
		filter := data[pos]
		row := make([]byte, rowBytes)
		copy(row, data[pos+1:pos+1+rowBytes])
		pos += 1 + rowBytes
		for i := range row {
			left, up, upLeft := byte(0), byte(0), byte(0)
			if i >= bpp {
				left = row[i-bpp]
			}
			if prev != nil {
				up = prev[i]
				if i >= bpp {
					upLeft = prev[i-bpp]
				}
			}
			switch filter {
			case 0:
			case 1:
				row[i] += left
			case 2:
				row[i] += up
			case 3:
				row[i] += byte((int(left) + int(up)) / 2)
			case 4:
				row[i] += paeth(left, up, upLeft)
			default:
				return nil, fmt.Errorf("filter PNG %d tidak dikenal", filter)
			}
		}
		out = append(out, row...)
		prev = row
		if len(out) > maxDecodedBytes {
			return nil, errors.New("data gambar melebihi batas")
		}
	}
	return out, nil
}

func paeth(a, b, c byte) byte {
	p := int(a) + int(b) - int(c)
	pa, pb, pc := abs(p-int(a)), abs(p-int(b)), abs(p-int(c))
	if pa <= pb && pa <= pc {
		return a
	}
	if pb <= pc {
		return b
	}
	return c
}

func abs(n int) int {
	if n < 0 {
		return -n
	}
	return n
}

func decodeCCITT(d imageDict, parms map[string]int, data []byte) (pdfImage, error) {
	if len(data) > maxOCRImageBytes {
		return pdfImage{}, fmt.Errorf("gambar CCITT %d byte melebihi batas", len(data))
	}
	format := ccitt.Group4
	if parms["K"] >= 0 {
		format = ccitt.Group3
	}
	// PDF: sampel 1 = hitam bila BlackIs1, selain itu 1 = putih
	// (Decode bawaan [0 1] untuk DeviceGray 1-bit berarti 0 hitam).
	// ccitt.Invert berarti bit 1 adalah hitam.
	invert := parms["BlackIs1"] == 1
	if len(d.decode) >= 2 && d.decode[0] > d.decode[1] {
		invert = !invert
	}
	r := ccitt.NewReader(bytes.NewReader(data), ccitt.MSB, format, d.width, d.height,
		&ccitt.Options{Invert: invert, Align: parms["EncodedByteAlign"] == 1})
	rowBytes := (d.width + 7) / 8
	raw, err := io.ReadAll(io.LimitReader(r, int64(rowBytes*d.height)+1))
	if len(raw) < rowBytes*d.height {
		// Sebagian encoder Group 3 mengakhiri stream tanpa EOL/RTC
		// lengkap; baris yang sudah terdekode tetap dipakai, sisanya
		// putih. Di bawah separuh baris dianggap rusak.
		if len(raw) < rowBytes*d.height/2 {
			if err != nil {
				return pdfImage{}, fmt.Errorf("CCITT rusak: %w", err)
			}
			return pdfImage{}, errors.New("CCITT terpotong")
		}
		padded := make([]byte, rowBytes*d.height)
		copy(padded, raw)
		raw = padded
	}
	img := image.NewGray(image.Rect(0, 0, d.width, d.height))
	for y := 0; y < d.height; y++ {
		for x := 0; x < d.width; x++ {
			bit := (raw[y*rowBytes+x/8] >> (7 - uint(x%8))) & 1
			// Keluaran ccitt: bit 1 = hitam, bit 0 = putih
			// (Invert di atas menangani BlackIs1/Decode terbalik).
			if bit == 0 {
				img.SetGray(x, y, color.Gray{Y: 255})
			}
		}
	}
	return encodePNG(d, img)
}

func rawSamplesToPNG(d imageDict, data []byte) (pdfImage, error) {
	colors := colorsOf(d.colorSpace)
	if colors == 0 {
		// Tanpa ColorSpace: tebak dari ukuran data.
		switch {
		case len(data) >= d.width*d.height*3:
			colors, d.colorSpace = 3, "DeviceRGB"
		case len(data) >= d.width*d.height:
			colors, d.colorSpace = 1, "DeviceGray"
		default:
			return pdfImage{}, errUnsupportedImage
		}
	}
	if d.bpc != 1 && d.bpc != 2 && d.bpc != 4 && d.bpc != 8 && d.bpc != 16 {
		return pdfImage{}, errUnsupportedImage
	}
	rowBits := d.width * colors * d.bpc
	rowBytes := (rowBits + 7) / 8
	if len(data) < rowBytes*d.height {
		return pdfImage{}, errors.New("data gambar terpotong")
	}
	maxVal := float64(int(1)<<uint(d.bpc) - 1)
	sample := func(row []byte, idx int) float64 {
		bitPos := idx * d.bpc
		val := 0
		for b := 0; b < d.bpc; b++ {
			p := bitPos + b
			val = val<<1 | int((row[p/8]>>(7-uint(p%8)))&1)
		}
		return float64(val) / maxVal
	}
	mapVal := func(comp int, v float64) float64 {
		if len(d.decode) >= 2*colors {
			lo, hi := d.decode[2*comp], d.decode[2*comp+1]
			v = lo + v*(hi-lo)
		}
		if v < 0 {
			v = 0
		}
		if v > 1 {
			v = 1
		}
		return v
	}
	img := image.NewRGBA(image.Rect(0, 0, d.width, d.height))
	for y := 0; y < d.height; y++ {
		row := data[y*rowBytes : (y+1)*rowBytes]
		for x := 0; x < d.width; x++ {
			base := x * colors
			var r, g, b uint8
			switch d.colorSpace {
			case "Indexed":
				idx := int(sample(row, base)*maxVal + 0.5)
				if len(d.palette) >= (idx+1)*3 {
					r, g, b = d.palette[idx*3], d.palette[idx*3+1], d.palette[idx*3+2]
				} else if idx < len(d.palette) {
					r = d.palette[idx]
					g, b = r, r
				} else {
					return pdfImage{}, errUnsupportedImage
				}
			case "DeviceCMYK", "CMYK":
				c := mapVal(0, sample(row, base))
				m := mapVal(1, sample(row, base+1))
				ye := mapVal(2, sample(row, base+2))
				k := mapVal(3, sample(row, base+3))
				r = uint8(255 * (1 - c) * (1 - k))
				g = uint8(255 * (1 - m) * (1 - k))
				b = uint8(255 * (1 - ye) * (1 - k))
			case "DeviceRGB", "RGB", "CalRGB", "Lab":
				r = uint8(255 * mapVal(0, sample(row, base)))
				g = uint8(255 * mapVal(1, sample(row, base+1)))
				b = uint8(255 * mapVal(2, sample(row, base+2)))
			default: // Gray
				v := mapVal(0, sample(row, base))
				// DeviceGray PDF: 0 hitam, 1 putih — sudah sesuai mapVal.
				r = uint8(255 * v)
				g, b = r, r
			}
			img.SetRGBA(x, y, color.RGBA{R: r, G: g, B: b, A: 255})
		}
	}
	return encodePNG(d, img)
}

func encodePNG(d imageDict, img image.Image) (pdfImage, error) {
	var buf bytes.Buffer
	enc := png.Encoder{CompressionLevel: png.BestSpeed}
	if err := enc.Encode(&buf, img); err != nil {
		return pdfImage{}, err
	}
	if buf.Len() > maxPNGBytes {
		return pdfImage{}, errors.New("PNG hasil dekode melebihi batas")
	}
	return pdfImage{data: buf.Bytes(), ext: "png", width: d.width, height: d.height}, nil
}
