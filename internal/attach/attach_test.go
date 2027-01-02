package attach

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"hash/crc32"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"math/rand"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeFile(t *testing.T, dir, name string, data []byte) string {
	t.Helper()
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func noisyImage(w, h int) image.Image {
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	rng := rand.New(rand.NewSource(7))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.SetRGBA(x, y, color.RGBA{uint8(rng.Intn(256)), uint8(rng.Intn(256)), uint8(rng.Intn(256)), 255})
		}
	}
	return img
}

// makePNGHeader membuat PNG mungil yang hanya berisi IHDR berdimensi
// tertentu (decode bomb klasik): harus ditolak dari header saja.
func makePNGHeader(w, h int) []byte {
	var buf bytes.Buffer
	buf.Write([]byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'})
	ihdr := make([]byte, 13)
	binary.BigEndian.PutUint32(ihdr[0:4], uint32(w))
	binary.BigEndian.PutUint32(ihdr[4:8], uint32(h))
	ihdr[8] = 8
	ihdr[9] = 2
	chunk := append([]byte("IHDR"), ihdr...)
	_ = binary.Write(&buf, binary.BigEndian, uint32(len(ihdr)))
	buf.Write(chunk)
	_ = binary.Write(&buf, binary.BigEndian, crc32.ChecksumIEEE(chunk))
	return buf.Bytes()
}

// makeWebPHeader membuat header WebP VP8X valid berdimensi tertentu,
// diisi padding sampai ukuran yang diminta.
func makeWebPHeader(w, h, totalSize int) []byte {
	raw := make([]byte, totalSize)
	copy(raw[0:4], "RIFF")
	binary.LittleEndian.PutUint32(raw[4:8], uint32(totalSize-8))
	copy(raw[8:12], "WEBP")
	copy(raw[12:16], "VP8X")
	binary.LittleEndian.PutUint32(raw[16:20], 10)
	raw[24] = byte(w - 1)
	raw[25] = byte((w - 1) >> 8)
	raw[26] = byte((w - 1) >> 16)
	raw[27] = byte(h - 1)
	raw[28] = byte((h - 1) >> 8)
	raw[29] = byte((h - 1) >> 16)
	return raw
}

func dataURISize(t *testing.T, dataURI string) int {
	t.Helper()
	i := strings.Index(dataURI, ";base64,")
	if i < 0 {
		t.Fatalf("bukan data URI base64: %.40s", dataURI)
	}
	raw, err := base64.StdEncoding.DecodeString(dataURI[i+len(";base64,"):])
	if err != nil {
		t.Fatal(err)
	}
	return len(raw)
}

func TestProcessPathsImageSmallOriginal(t *testing.T) {
	dir := t.TempDir()
	var buf bytes.Buffer
	if err := png.Encode(&buf, noisyImage(64, 48)); err != nil {
		t.Fatal(err)
	}
	// Ekstensi sengaja salah: magic bytes yang menentukan.
	path := writeFile(t, dir, "foto.txt", buf.Bytes())
	res := ProcessPaths([]string{path}, 10)
	if res.Cancelled || res.Skipped != 0 || len(res.Items) != 1 {
		t.Fatalf("hasil tak terduga: %+v", res)
	}
	item := res.Items[0]
	if item.Kind != "image" || item.Name != "foto.txt" || item.Size != int64(buf.Len()) ||
		item.Width != 64 || item.Height != 48 || item.Resized ||
		!strings.HasPrefix(item.DataURI, "data:image/png;base64,") {
		t.Fatalf("item gambar kecil salah: %+v", item)
	}
}

func TestProcessPathsImageRejects(t *testing.T) {
	dir := t.TempDir()
	cases := []struct {
		name string
		data []byte
		code string
	}{
		// Dimensi raksasa di header: ditolak tanpa decode.
		{"bomb.png", makePNGHeader(20000, 20000), "dimensions"},
		{"bomb2.png", makePNGHeader(8192, 8192), "dimensions"}, // piksel > batas
		// File menyamar: teks berekstensi .png.
		{"menyamar.png", []byte("ini teks biasa, bukan gambar"), "wrong_type"},
		{"menyamar.jpg", []byte("{\"json\":true}"), "wrong_type"},
		// Magic JPEG benar tetapi isi rusak.
		{"korup.jpg", []byte{0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 'J', 'F', 'I', 'F', 0, 1, 2, 3}, "corrupt"},
		// Magic PNG benar, header terpotong.
		{"korup.png", []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0, 0}, "corrupt"},
		// WebP besar: tidak bisa di-downscale stdlib.
		{"besar.webp", makeWebPHeader(800, 600, 6<<20), "too_big"},
		{"kosong.png", []byte{}, "corrupt"},
		{"kosong.txt", []byte{}, "corrupt"},
	}
	for _, tc := range cases {
		path := writeFile(t, dir, tc.name, tc.data)
		res := ProcessPaths([]string{path}, 10)
		if len(res.Items) != 1 {
			t.Fatalf("%s: items=%d", tc.name, len(res.Items))
		}
		item := res.Items[0]
		if item.Kind != "error" || item.Code != tc.code || item.Note == "" || item.DataURI != "" {
			t.Fatalf("%s: mau error/%s, dapat %+v", tc.name, tc.code, item)
		}
		if item.Size != int64(len(tc.data)) {
			t.Fatalf("%s: size=%d mau %d", tc.name, item.Size, len(tc.data))
		}
	}
	// WebP kecil valid diterima apa adanya.
	path := writeFile(t, dir, "kecil.webp", makeWebPHeader(320, 240, 1024))
	item := ProcessPaths([]string{path}, 10).Items[0]
	if item.Kind != "image" || item.Width != 320 || item.Height != 240 || item.Resized ||
		!strings.HasPrefix(item.DataURI, "data:image/webp;base64,") {
		t.Fatalf("WebP kecil salah: %+v", item)
	}
	// Gambar sumber > 32 MB ditolak dari stat, tanpa dibaca.
	big := filepath.Join(dir, "raksasa.png")
	f, err := os.Create(big)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(33 << 20); err != nil {
		t.Fatal(err)
	}
	f.Close()
	item = ProcessPaths([]string{big}, 10).Items[0]
	if item.Kind != "error" || item.Code != "too_big" {
		t.Fatalf("gambar 33MB: %+v", item)
	}
}

func TestProcessPathsLargeImageDownscaled(t *testing.T) {
	dir := t.TempDir()
	// PNG noise 2600x1800: file jauh di atas 5 MB, dimensi di atas 2048.
	var buf bytes.Buffer
	enc := png.Encoder{CompressionLevel: png.BestSpeed}
	if err := enc.Encode(&buf, noisyImage(2600, 1800)); err != nil {
		t.Fatal(err)
	}
	if buf.Len() <= 5<<20 {
		t.Fatalf("prasyarat gagal: PNG uji hanya %d byte", buf.Len())
	}
	path := writeFile(t, dir, "besar.png", buf.Bytes())
	item := ProcessPaths([]string{path}, 10).Items[0]
	if item.Kind != "image" || !item.Resized {
		t.Fatalf("gambar besar tidak di-downscale: %+v", item)
	}
	if item.Width > 2048 || item.Height > 2048 || item.Width >= 2600 {
		t.Fatalf("dimensi hasil tidak turun: %dx%d", item.Width, item.Height)
	}
	if size := dataURISize(t, item.DataURI); size > 5<<20 {
		t.Fatalf("hasil akhir %d byte melebihi 5 MB", size)
	}
	if item.Size != int64(buf.Len()) {
		t.Fatalf("size harus ukuran asli %d, dapat %d", buf.Len(), item.Size)
	}

	// JPEG besar valid juga di-downscale.
	buf.Reset()
	if err := jpeg.Encode(&buf, noisyImage(3200, 2400), &jpeg.Options{Quality: 95}); err != nil {
		t.Fatal(err)
	}
	if buf.Len() <= 5<<20 {
		t.Skipf("JPEG uji hanya %d byte, tidak melewati 5 MB", buf.Len())
	}
	path = writeFile(t, dir, "besar.jpg", buf.Bytes())
	item = ProcessPaths([]string{path}, 10).Items[0]
	if item.Kind != "image" || !item.Resized || item.Width > 2048 || item.Height > 2048 {
		t.Fatalf("JPEG besar salah: %+v", item)
	}
	if size := dataURISize(t, item.DataURI); size > 5<<20 {
		t.Fatalf("hasil JPEG %d byte melebihi 5 MB", size)
	}
}

func TestProcessPathsTextAndUnreadable(t *testing.T) {
	dir := t.TempDir()
	txt := writeFile(t, dir, "catatan.md", []byte("# Judul\n\nIsi catatan penting.\n"))
	item := ProcessPaths([]string{txt}, 10).Items[0]
	if item.Kind != "text" || !strings.Contains(item.Text, "Isi catatan penting") {
		t.Fatalf("teks tidak diekstrak: %+v", item)
	}

	bin := writeFile(t, dir, "data.bin", []byte{0x00, 0x01, 0x02, 0x03, 0xff, 0xfe})
	item = ProcessPaths([]string{bin}, 10).Items[0]
	if item.Kind != "unreadable" || item.Note == "" || item.Text != "" {
		t.Fatalf("biner seharusnya unreadable: %+v", item)
	}

	docx := writeFile(t, dir, "rusak.docx", []byte("bukan zip sama sekali"))
	item = ProcessPaths([]string{docx}, 10).Items[0]
	if item.Kind != "unreadable" || item.Note == "" {
		t.Fatalf("docx rusak seharusnya unreadable: %+v", item)
	}
}

func TestProcessPathsNonImageTooBig(t *testing.T) {
	dir := t.TempDir()
	big := filepath.Join(dir, "arsip.zip")
	f, err := os.Create(big)
	if err != nil {
		t.Fatal(err)
	}
	// Header bukan gambar; ukuran 11 MB melewati batas non-gambar.
	if _, err := f.Write([]byte("PK\x03\x04")); err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(11 << 20); err != nil {
		t.Fatal(err)
	}
	f.Close()
	item := ProcessPaths([]string{big}, 10).Items[0]
	if item.Kind != "error" || item.Code != "too_big" || item.Size != 11<<20 {
		t.Fatalf("non-gambar 11MB: %+v", item)
	}
}

func TestProcessPathsSkippedAndClamp(t *testing.T) {
	dir := t.TempDir()
	var paths []string
	for i := 0; i < 12; i++ {
		paths = append(paths, writeFile(t, dir, filepath.Base(filepath.Join(dir, "f"))+string(rune('a'+i))+".txt", []byte("isi")))
	}
	// maxFiles di atas batas di-clamp ke 10.
	res := ProcessPaths(paths, 99)
	if len(res.Items) != 10 || res.Skipped != 2 {
		t.Fatalf("clamp 99: items=%d skipped=%d", len(res.Items), res.Skipped)
	}
	// maxFiles <= 0 berarti 10.
	res = ProcessPaths(paths, 0)
	if len(res.Items) != 10 || res.Skipped != 2 {
		t.Fatalf("clamp 0: items=%d skipped=%d", len(res.Items), res.Skipped)
	}
	res = ProcessPaths(paths, -3)
	if len(res.Items) != 10 || res.Skipped != 2 {
		t.Fatalf("clamp -3: items=%d skipped=%d", len(res.Items), res.Skipped)
	}
	// Batas kecil dihormati persis.
	res = ProcessPaths(paths, 3)
	if len(res.Items) != 3 || res.Skipped != 9 {
		t.Fatalf("maxFiles 3: items=%d skipped=%d", len(res.Items), res.Skipped)
	}
	if ClampMaxFiles(1) != 1 || ClampMaxFiles(10) != 10 {
		t.Fatal("ClampMaxFiles batas dalam salah")
	}
}

func TestProcessPathsFolderAndMissing(t *testing.T) {
	dir := t.TempDir()
	sub := filepath.Join(dir, "folder")
	if err := os.Mkdir(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	item := ProcessPaths([]string{sub}, 10).Items[0]
	if item.Kind != "error" || item.Code != "read" || item.Name != "folder" {
		t.Fatalf("folder: %+v", item)
	}
	item = ProcessPaths([]string{filepath.Join(dir, "tidak-ada.txt")}, 10).Items[0]
	if item.Kind != "error" || item.Code != "read" || item.Size != 0 {
		t.Fatalf("file hilang: %+v", item)
	}
	// Campuran buruk dan baik: yang baik tetap diproses.
	good := writeFile(t, dir, "baik.txt", []byte("halo"))
	res := ProcessPaths([]string{sub, good}, 10)
	if len(res.Items) != 2 || res.Items[0].Kind != "error" || res.Items[1].Kind != "text" {
		t.Fatalf("campuran: %+v", res.Items)
	}
}

func TestReadTasksImportFile(t *testing.T) {
	dir := t.TempDir()
	good := writeFile(t, dir, "tugas.json", []byte(`{"tasks":[]}`))
	text, err := ReadTasksImportFile(good)
	if err != nil || text != `{"tasks":[]}` {
		t.Fatalf("impor valid: %q %v", text, err)
	}

	big := filepath.Join(dir, "besar.json")
	f, err := os.Create(big)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(MaxTasksImportBytes + 1); err != nil {
		t.Fatal(err)
	}
	f.Close()
	if _, err := ReadTasksImportFile(big); err == nil || !strings.Contains(err.Error(), "[attach:too_big]") {
		t.Fatalf("impor besar: %v", err)
	}
	if _, err := ReadTasksImportFile(dir); err == nil || !strings.Contains(err.Error(), "[attach:read]") {
		t.Fatalf("impor folder: %v", err)
	}
	if _, err := ReadTasksImportFile(filepath.Join(dir, "hilang.json")); err == nil ||
		!strings.Contains(err.Error(), "[attach:read]") {
		t.Fatalf("impor hilang: %v", err)
	}
}
