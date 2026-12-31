package store

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"hash/crc32"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// stateDenganBg menyusun state minimal dengan settings.appearance.bgImage.
func stateDenganBg(t *testing.T, bgImage any) string {
	t.Helper()
	state := map[string]any{
		"version":  2,
		"projects": []any{},
		"settings": map[string]any{
			"appearance": map[string]any{"bgPreset": "image", "bgImage": bgImage},
		},
	}
	data, err := json.Marshal(state)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func dataURL(mime string, raw []byte) string {
	return "data:image/" + mime + ";base64," + base64.StdEncoding.EncodeToString(raw)
}

func encodePNG(t *testing.T, w, h int) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.Set(x, y, color.RGBA{R: 30, G: 60, B: 120, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// pngHeaderSaja membuat PNG yang hanya berisi IHDR+IDAT mungil+IEND dengan
// dimensi deklarasi w x h: file sangat kecil, tetapi decode penuhnya
// mengalokasikan w*h*4 byte. Ini bentuk file yang lolos cek ukuran lama.
func pngHeaderSaja(w, h int) []byte {
	chunk := func(name string, data []byte) []byte {
		out := make([]byte, 0, 12+len(data))
		var tmp [4]byte
		binary.BigEndian.PutUint32(tmp[:], uint32(len(data)))
		out = append(out, tmp[:]...)
		out = append(out, name...)
		out = append(out, data...)
		binary.BigEndian.PutUint32(tmp[:], crc32.ChecksumIEEE(append([]byte(name), data...)))
		return append(out, tmp[:]...)
	}
	ihdr := make([]byte, 13)
	binary.BigEndian.PutUint32(ihdr[0:4], uint32(w))
	binary.BigEndian.PutUint32(ihdr[4:8], uint32(h))
	ihdr[8] = 8 // bit depth
	ihdr[9] = 2 // color type RGB
	out := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}
	out = append(out, chunk("IHDR", ihdr)...)
	out = append(out, chunk("IEND", nil)...)
	return out
}

func webpVP8X(w, h int) []byte {
	out := make([]byte, 30)
	copy(out[0:4], "RIFF")
	binary.LittleEndian.PutUint32(out[4:8], uint32(len(out)-8))
	copy(out[8:12], "WEBP")
	copy(out[12:16], "VP8X")
	binary.LittleEndian.PutUint32(out[16:20], 10)
	// byte 20 = flags, 21..23 reserved, lalu w-1 dan h-1 24-bit LE.
	out[24] = byte(w - 1)
	out[25] = byte((w - 1) >> 8)
	out[26] = byte((w - 1) >> 16)
	out[27] = byte(h - 1)
	out[28] = byte((h - 1) >> 8)
	out[29] = byte((h - 1) >> 16)
	return out
}

func webpVP8L(w, h int) []byte {
	out := make([]byte, 25)
	copy(out[0:4], "RIFF")
	binary.LittleEndian.PutUint32(out[4:8], uint32(len(out)-8))
	copy(out[8:12], "WEBP")
	copy(out[12:16], "VP8L")
	binary.LittleEndian.PutUint32(out[16:20], 5)
	out[20] = 0x2f
	binary.LittleEndian.PutUint32(out[21:25], uint32(w-1)|uint32(h-1)<<14)
	return out
}

func webpVP8Lossy(w, h int) []byte {
	out := make([]byte, 30)
	copy(out[0:4], "RIFF")
	binary.LittleEndian.PutUint32(out[4:8], uint32(len(out)-8))
	copy(out[8:12], "WEBP")
	copy(out[12:16], "VP8 ")
	binary.LittleEndian.PutUint32(out[16:20], 10)
	out[23], out[24], out[25] = 0x9d, 0x01, 0x2a
	binary.LittleEndian.PutUint16(out[26:28], uint16(w))
	binary.LittleEndian.PutUint16(out[28:30], uint16(h))
	return out
}

func TestSaveBgImageValidPersistenSetelahRestart(t *testing.T) {
	dir := t.TempDir()
	s, err := New(dir)
	if err != nil {
		t.Fatal(err)
	}
	// Wallpaper Full HD nyata (solid, terkompresi kecil) harus diterima.
	bg := dataURL("png", encodePNG(t, 1920, 1080))
	if err := s.Save(stateDenganBg(t, bg)); err != nil {
		t.Fatalf("gambar latar valid ditolak: %v", err)
	}
	// "Restart": store baru di folder yang sama membaca gambar yang sama.
	s2, err := New(dir)
	if err != nil {
		t.Fatal(err)
	}
	got, err := s2.Load()
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(got, bg) {
		t.Fatal("gambar latar tidak persisten setelah restart")
	}
}

func TestSaveBgImageFormatValidLain(t *testing.T) {
	img := image.NewRGBA(image.Rect(0, 0, 64, 48))
	var jpgBuf, gifBuf bytes.Buffer
	if err := jpeg.Encode(&jpgBuf, img, nil); err != nil {
		t.Fatal(err)
	}
	if err := gif.Encode(&gifBuf, img, nil); err != nil {
		t.Fatal(err)
	}
	valid := map[string]string{
		"jpeg":      dataURL("jpeg", jpgBuf.Bytes()),
		"jpg":       dataURL("jpg", jpgBuf.Bytes()),
		"gif":       dataURL("gif", gifBuf.Bytes()),
		"webp":      dataURL("webp", webpVP8X(800, 600)),
		"webp vp8l": dataURL("webp", webpVP8L(800, 600)),
		"webp vp8":  dataURL("webp", webpVP8Lossy(800, 600)),
		"png":       dataURL("png", encodePNG(t, 32, 32)),
	}
	for nama, bg := range valid {
		s, err := New(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		if err := s.Save(stateDenganBg(t, bg)); err != nil {
			t.Errorf("%s valid ditolak: %v", nama, err)
		}
	}
}

func TestSaveBgImageBerbahayaDitolak(t *testing.T) {
	jpgImg := image.NewRGBA(image.Rect(0, 0, 8, 8))
	var jpgBuf bytes.Buffer
	if err := jpeg.Encode(&jpgBuf, jpgImg, nil); err != nil {
		t.Fatal(err)
	}
	var gifBuf bytes.Buffer
	if err := gif.Encode(&gifBuf, jpgImg, nil); err != nil {
		t.Fatal(err)
	}
	gifRaksasa := gifBuf.Bytes()
	binary.LittleEndian.PutUint16(gifRaksasa[6:8], 16000)
	binary.LittleEndian.PutUint16(gifRaksasa[8:10], 16000)
	jpegRaksasa := append([]byte(nil), jpgBuf.Bytes()...)
	for i := 0; i+9 < len(jpegRaksasa); i++ {
		if jpegRaksasa[i] == 0xff && jpegRaksasa[i+1] == 0xc0 { // SOF0
			binary.BigEndian.PutUint16(jpegRaksasa[i+5:i+7], 16000)
			binary.BigEndian.PutUint16(jpegRaksasa[i+7:i+9], 16000)
			break
		}
	}
	// Data URL melebihi batas 1.500.000 karakter (isi base64 valid).
	terlaluPanjang := dataURL("png", append(encodePNG(t, 4, 4), make([]byte, 1_200_000)...))
	kasus := map[string]any{
		// Inti bug force-close: file 45 byte, dimensi deklarasi raksasa.
		"png dimensi raksasa file mungil": dataURL("png", pngHeaderSaja(20000, 20000)),
		"png lebar melebihi batas":        dataURL("png", pngHeaderSaja(8193, 100)),
		"png piksel melebihi batas":       dataURL("png", pngHeaderSaja(8000, 4000)),
		"webp dimensi raksasa":            dataURL("webp", webpVP8X(16000, 16000)),
		"webp vp8l dimensi raksasa":       dataURL("webp", webpVP8L(16000, 16000)),
		"webp vp8 dimensi raksasa":        dataURL("webp", webpVP8Lossy(16000, 16000)),
		"gif dimensi raksasa":             dataURL("gif", gifRaksasa),
		"jpeg dimensi raksasa":            dataURL("jpeg", jpegRaksasa),
		"data url terlalu panjang":        terlaluPanjang,
		"svg ditolak":                     "data:image/svg+xml;base64," + base64.StdEncoding.EncodeToString([]byte("<svg onload=alert(1)>")),
		"url http ditolak":                "https://contoh.invalid/latar.png",
		"blob ditolak":                    "blob:http://localhost/abc",
		"magic tidak cocok mime":          dataURL("png", jpgBuf.Bytes()),
		"bukan gambar sama sekali":        dataURL("png", []byte("ini bukan gambar, hanya teks biasa yang panjang")),
		"base64 rusak":                    "data:image/png;base64,!!!bukan-base64!!!",
		"base64 padding salah":            "data:image/png;base64,abc",
		"bgImage bukan string":            12345,
		"bgImage objek":                   map[string]any{"url": "x"},
	}
	for nama, bg := range kasus {
		t.Run(nama, func(t *testing.T) {
			s, err := New(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			// State baik dulu, agar terbukti save buruk tidak menimpanya.
			baik := stateDenganBg(t, dataURL("png", encodePNG(t, 16, 16)))
			if err := s.Save(baik); err != nil {
				t.Fatal(err)
			}
			err = s.Save(stateDenganBg(t, bg))
			if err == nil {
				t.Fatalf("gambar latar %s harus ditolak", nama)
			}
			if !strings.Contains(err.Error(), "gambar latar") {
				t.Fatalf("error harus menyebut gambar latar dengan jelas: %v", err)
			}
			got, lerr := s.Load()
			if lerr != nil || got != baik {
				t.Fatalf("state lama tertimpa save yang ditolak: %v", lerr)
			}
		})
	}
}

func TestSaveTanpaBgImageTetapValid(t *testing.T) {
	s, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for _, state := range []string{
		`{"version":2}`,
		`{"version":2,"settings":{}}`,
		`{"version":2,"settings":{"appearance":{"bgPreset":"orange-blue"}}}`,
		`{"version":2,"settings":{"appearance":{"bgPreset":"image","bgImage":""}}}`,
		`{"version":2,"settings":{"appearance":{"bgPreset":"image","bgImage":null}}}`,
		`{"version":2,"settings":{"appearance":"bukan-objek"}}`,
	} {
		if err := s.Save(state); err != nil {
			t.Errorf("Save %s ditolak: %v", state, err)
		}
	}
}

// State lama (v2.5.0) yang sudah terlanjur berisi gambar latar berbahaya
// TIDAK boleh dikarantina saat Load (itu akan menghilangkan workspace);
// frontend menormalisasi/membuangnya, lalu save bersih berikutnya berhasil.
// Save yang masih membawa gambar berbahaya tetap ditolak.
func TestLoadStateLamaBgBerbahayaTidakDikarantina(t *testing.T) {
	dir := t.TempDir()
	s, err := New(dir)
	if err != nil {
		t.Fatal(err)
	}
	lama := stateDenganBg(t, dataURL("png", pngHeaderSaja(20000, 20000)))
	if err := os.WriteFile(filepath.Join(dir, "state.json"), []byte(lama), 0o600); err != nil {
		t.Fatal(err)
	}
	got, err := s.Load()
	if err != nil {
		t.Fatalf("Load state lama tidak boleh error/karantina: %v", err)
	}
	if got != lama {
		t.Fatal("Load harus mengembalikan state lama apa adanya")
	}
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), "state.json.corrupt-") {
			t.Fatalf("state lama dikarantina: %s", e.Name())
		}
	}
	if err := s.Save(lama); err == nil {
		t.Fatal("Save yang masih membawa gambar berbahaya harus ditolak")
	}
	bersih := `{"version":2,"settings":{"appearance":{"bgPreset":"orange-blue"}}}`
	if err := s.Save(bersih); err != nil {
		t.Fatalf("save bersih setelah normalisasi harus berhasil: %v", err)
	}
}
