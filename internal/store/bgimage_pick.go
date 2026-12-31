package store

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	_ "image/gif"
	"image/jpeg"
	_ "image/png"
	"os"
	"path/filepath"
)

// Batas baca file gambar latar dari dialog native. File sumber boleh
// lebih besar dari batas simpan karena PNG/JPEG/GIF yang valid akan
// diperkecil/dikompres aman di Go sebelum dikirim ke frontend.
const (
	MaxBgImageSourceBytes = 32 << 20 // 32 MB
	bgImageTargetWidth    = 2560
	bgImageTargetHeight   = 1600
)

// BgImagePickResult adalah hasil PickBackgroundImage untuk frontend.
type BgImagePickResult struct {
	Cancelled bool   `json:"cancelled"`
	Name      string `json:"name,omitempty"`
	DataURL   string `json:"dataUrl,omitempty"`
	Width     int    `json:"width,omitempty"`
	Height    int    `json:"height,omitempty"`
	Resized   bool   `json:"resized,omitempty"`
}

// ReadBackgroundImageFile membaca dan memvalidasi file gambar latar.
// Error memakai awalan kode stabil [bgimage:<kode>] agar frontend bisa
// menampilkan pesan dwibahasa; detail sesudahnya untuk diagnosis.
func ReadBackgroundImageFile(path string) (*BgImagePickResult, error) {
	info, err := os.Stat(path)
	if err != nil {
		return nil, fmt.Errorf("[bgimage:read] %w", err)
	}
	if info.IsDir() {
		return nil, fmt.Errorf("[bgimage:wrong_type] %s adalah folder", filepath.Base(path))
	}
	if info.Size() == 0 {
		return nil, fmt.Errorf("[bgimage:corrupt] %s kosong", filepath.Base(path))
	}
	if info.Size() > MaxBgImageSourceBytes {
		return nil, fmt.Errorf("[bgimage:too_big] %s berukuran %.2f MB (maks 32 MB)", filepath.Base(path), float64(info.Size())/1_000_000)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("[bgimage:read] %w", err)
	}
	return ProcessBackgroundImage(filepath.Base(path), raw)
}

// ProcessBackgroundImage memvalidasi magic bytes + dimensi header sebelum
// decode apa pun (anti decode-bomb), lalu mengembalikan data URL aman.
func ProcessBackgroundImage(name string, raw []byte) (*BgImagePickResult, error) {
	if len(raw) == 0 {
		return nil, fmt.Errorf("[bgimage:corrupt] %s kosong", name)
	}
	if len(raw) > MaxBgImageSourceBytes {
		return nil, fmt.Errorf("[bgimage:too_big] %s berukuran %.2f MB (maks 32 MB)", name, float64(len(raw))/1_000_000)
	}
	width, height, format, err := bgImageDimensions(raw)
	if err != nil {
		return nil, fmt.Errorf("[bgimage:wrong_type] %s bukan PNG, JPEG, WebP, atau GIF yang valid", name)
	}
	if width <= 0 || height <= 0 || width > MaxBgImageDimension || height > MaxBgImageDimension ||
		int64(width)*int64(height) > MaxBgImagePixels {
		return nil, fmt.Errorf("[bgimage:dimensions] %s berdimensi %dx%d melebihi batas aman %d px per sisi / %d piksel", name, width, height, MaxBgImageDimension, MaxBgImagePixels)
	}
	mime := "image/" + format
	dataURL := "data:" + mime + ";base64," + base64.StdEncoding.EncodeToString(raw)
	// Kecil dan dimensinya wajar: pakai file asli apa adanya
	// (termasuk WebP/GIF animasi yang tidak bisa didekode stdlib).
	if len(dataURL) <= MaxBgImageDataURLLength && width <= 4096 && height <= 4096 {
		if err := ValidateBgImageDataURL(dataURL); err != nil {
			return nil, fmt.Errorf("[bgimage:corrupt] %s: %v", name, err)
		}
		return &BgImagePickResult{Name: name, DataURL: dataURL, Width: width, Height: height}, nil
	}
	if format == "webp" {
		return nil, fmt.Errorf("[bgimage:too_big] %s berukuran %.2f MB; WebP besar tidak bisa diperkecil otomatis, kompres di bawah 1,1 MB dulu", name, float64(len(raw))/1_000_000)
	}
	// Decode hanya setelah dimensi header terbukti dalam batas aman.
	img, decodedFormat, err := image.Decode(bytes.NewReader(raw))
	if err != nil || decodedFormat != format {
		return nil, fmt.Errorf("[bgimage:corrupt] %s rusak dan tidak bisa dibaca", name)
	}
	resized := resizeToFit(img, bgImageTargetWidth, bgImageTargetHeight)
	out, err := encodeJPEGWithinLimit(resized)
	if err != nil {
		return nil, fmt.Errorf("[bgimage:too_big] %s tidak bisa dikompres cukup kecil", name)
	}
	dataURL = "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(out)
	if err := ValidateBgImageDataURL(dataURL); err != nil {
		return nil, fmt.Errorf("[bgimage:corrupt] hasil kompres %s tidak valid: %v", name, err)
	}
	b := resized.Bounds()
	return &BgImagePickResult{
		Name: name, DataURL: dataURL, Width: b.Dx(), Height: b.Dy(),
		Resized: b.Dx() != width || b.Dy() != height || format != "jpeg",
	}, nil
}

func resizeToFit(img image.Image, maxW, maxH int) image.Image {
	b := img.Bounds()
	w, h := b.Dx(), b.Dy()
	if w <= maxW && h <= maxH {
		return img
	}
	scale := float64(maxW) / float64(w)
	if s := float64(maxH) / float64(h); s < scale {
		scale = s
	}
	nw := max(1, int(float64(w)*scale+0.5))
	nh := max(1, int(float64(h)*scale+0.5))
	dst := image.NewRGBA(image.Rect(0, 0, nw, nh))
	// Latar putih agar PNG transparan tidak jadi hitam saat JPEG.
	draw.Draw(dst, dst.Bounds(), &image.Uniform{color.White}, image.Point{}, draw.Src)
	// Bilinear sederhana: cukup untuk wallpaper, tanpa library eksternal.
	for y := 0; y < nh; y++ {
		sy := float64(y) * float64(h-1) / float64(max(1, nh-1))
		y0 := int(sy)
		y1 := min(h-1, y0+1)
		fy := sy - float64(y0)
		for x := 0; x < nw; x++ {
			sx := float64(x) * float64(w-1) / float64(max(1, nw-1))
			x0 := int(sx)
			x1 := min(w-1, x0+1)
			fx := sx - float64(x0)
			c00 := color.RGBAModel.Convert(img.At(b.Min.X+x0, b.Min.Y+y0)).(color.RGBA)
			c10 := color.RGBAModel.Convert(img.At(b.Min.X+x1, b.Min.Y+y0)).(color.RGBA)
			c01 := color.RGBAModel.Convert(img.At(b.Min.X+x0, b.Min.Y+y1)).(color.RGBA)
			c11 := color.RGBAModel.Convert(img.At(b.Min.X+x1, b.Min.Y+y1)).(color.RGBA)
			blend := func(a, bb, c, d uint8) uint8 {
				top := float64(a)*(1-fx) + float64(bb)*fx
				bot := float64(c)*(1-fx) + float64(d)*fx
				return uint8(top*(1-fy) + bot*fy + 0.5)
			}
			dst.SetRGBA(x, y, color.RGBA{
				R: blend(c00.R, c10.R, c01.R, c11.R),
				G: blend(c00.G, c10.G, c01.G, c11.G),
				B: blend(c00.B, c10.B, c01.B, c11.B),
				A: 255,
			})
		}
	}
	return dst
}

func encodeJPEGWithinLimit(img image.Image) ([]byte, error) {
	maxBytes := MaxBgImageDataURLLength * 3 / 4
	for _, quality := range []int{88, 80, 72, 64, 56, 48, 40} {
		var buf bytes.Buffer
		if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: quality}); err != nil {
			return nil, err
		}
		if buf.Len() <= maxBytes {
			return buf.Bytes(), nil
		}
	}
	// Terakhir: perkecil lagi separuh.
	b := img.Bounds()
	smaller := resizeToFit(img, max(320, b.Dx()/2), max(200, b.Dy()/2))
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, smaller, &jpeg.Options{Quality: 72}); err != nil {
		return nil, err
	}
	if buf.Len() > maxBytes {
		return nil, fmt.Errorf("hasil kompres %d byte melebihi batas %d", buf.Len(), maxBytes)
	}
	return buf.Bytes(), nil
}
