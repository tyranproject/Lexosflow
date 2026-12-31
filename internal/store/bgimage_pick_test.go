package store

import (
	"bytes"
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

func noisyImage(w, h int) image.Image {
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	rng := rand.New(rand.NewSource(42))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.SetRGBA(x, y, color.RGBA{uint8(rng.Intn(256)), uint8(rng.Intn(256)), uint8(rng.Intn(256)), 255})
		}
	}
	return img
}

func TestProcessBackgroundImageValidSmall(t *testing.T) {
	var buf bytes.Buffer
	if err := png.Encode(&buf, noisyImage(64, 48)); err != nil {
		t.Fatal(err)
	}
	res, err := ProcessBackgroundImage("kecil.png", buf.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	if res.Cancelled || res.Width != 64 || res.Height != 48 || res.Resized {
		t.Fatalf("hasil tak terduga: %+v", res)
	}
	if err := ValidateBgImageDataURL(res.DataURL); err != nil {
		t.Fatal(err)
	}
}

func TestProcessBackgroundImageLargeResized(t *testing.T) {
	// JPEG noise 3000x2000: file besar + dimensi > target -> diperkecil.
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, noisyImage(3000, 2000), &jpeg.Options{Quality: 95}); err != nil {
		t.Fatal(err)
	}
	res, err := ProcessBackgroundImage("besar.jpg", buf.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	if !res.Resized || res.Width > 2560 || res.Height > 1600 {
		t.Fatalf("tidak diperkecil dengan benar: %+v", res)
	}
	if len(res.DataURL) > MaxBgImageDataURLLength {
		t.Fatalf("data URL %d melebihi batas", len(res.DataURL))
	}
	if err := ValidateBgImageDataURL(res.DataURL); err != nil {
		t.Fatal(err)
	}
}

func TestProcessBackgroundImageRejects(t *testing.T) {
	// PNG mungil ber-IHDR raksasa (decode bomb): ditolak dari header.
	bomb := makePNGHeader(20000, 20000)
	cases := map[string][]byte{
		"bomb.png":   bomb,
		"teks.png":   []byte("ini bukan gambar sama sekali"),
		"kosong.png": {},
		"rusak.jpg":  {0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 'J', 'F', 'I', 'F', 0},
		"svg.svg":    []byte(`<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>`),
	}
	for name, raw := range cases {
		if _, err := ProcessBackgroundImage(name, raw); err == nil {
			t.Fatalf("%s seharusnya ditolak", name)
		} else if !strings.Contains(err.Error(), "[bgimage:") {
			t.Fatalf("%s error tanpa kode: %v", name, err)
		}
	}
	// Terlalu besar dari metadata file.
	dir := t.TempDir()
	big := filepath.Join(dir, "raksasa.png")
	f, err := os.Create(big)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(MaxBgImageSourceBytes + 1); err != nil {
		t.Fatal(err)
	}
	f.Close()
	if _, err := ReadBackgroundImageFile(big); err == nil || !strings.Contains(err.Error(), "too_big") {
		t.Fatalf("file raksasa seharusnya ditolak too_big: %v", err)
	}
	// File valid lewat jalur file.
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, noisyImage(320, 200), nil); err != nil {
		t.Fatal(err)
	}
	ok := filepath.Join(dir, "wallpaper.jpg")
	if err := os.WriteFile(ok, buf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	res, err := ReadBackgroundImageFile(ok)
	if err != nil || res.Width != 320 {
		t.Fatalf("file valid gagal: %+v %v", res, err)
	}
}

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
