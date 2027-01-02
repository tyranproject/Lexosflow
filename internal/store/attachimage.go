package store

// Pemrosesan gambar lampiran chat dari dialog native (PickAttachments).
//
// Prinsip sama dengan gambar latar (bgimage.go): format dikenali dari
// magic bytes, dimensi header divalidasi SEBELUM decode apa pun
// (anti decode-bomb / force close), dan hasil akhir dibatasi ukuran
// agar aman dikirim ke frontend/model. Perilaku gambar latar tidak
// diubah; file ini hanya memakai ulang bgImageDimensions dan batas
// dimensi yang sama.

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	_ "image/gif"
	"image/jpeg"
	"image/png"
	_ "image/png"

	xdraw "golang.org/x/image/draw"
)

const (
	// MaxAttachmentImageSourceBytes adalah batas file gambar sumber
	// lampiran (32 MB); di atas itu ditolak tanpa dibaca penuh.
	MaxAttachmentImageSourceBytes = 32 << 20
	// MaxAttachmentImageBytes adalah batas hasil akhir gambar lampiran
	// (5 MB): file asli di bawah batas ini dipakai apa adanya, file
	// lebih besar diperkecil/dikompres sampai di bawah batas ini.
	MaxAttachmentImageBytes = 5 << 20

	attachmentImageTarget   = 2048    // maks lebar/tinggi hasil downscale
	attachmentPNGMaxBytes   = 4 << 20 // PNG dipakai bila hasil <= 4 MB
	attachmentJPEGMinPixels = 320     // batas bawah pengecilan ulang JPEG
)

// AttachmentImageResult adalah hasil ProcessAttachmentImage.
type AttachmentImageResult struct {
	DataURI string
	Width   int // dimensi hasil akhir (sesudah downscale bila ada)
	Height  int
	Resized bool
	Note    string // keterangan tambahan, mis. GIF jadi gambar diam
}

// AttachmentImageError adalah error berkode stabil untuk lampiran;
// Code salah satu dari wrong_type, corrupt, dimensions, too_big.
type AttachmentImageError struct {
	Code    string
	Message string
}

func (e *AttachmentImageError) Error() string {
	return "[attach:" + e.Code + "] " + e.Message
}

func attachImageErr(code, format string, args ...any) error {
	return &AttachmentImageError{Code: code, Message: fmt.Sprintf(format, args...)}
}

// DetectImageFormat mengenali format gambar dari magic bytes saja
// (bukan ekstensi): "png", "jpeg", "gif", "webp", atau "" bila bukan
// salah satunya.
func DetectImageFormat(raw []byte) string {
	switch {
	case len(raw) >= 8 && bytes.Equal(raw[:8], []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}):
		return "png"
	case len(raw) >= 3 && raw[0] == 0xff && raw[1] == 0xd8 && raw[2] == 0xff:
		return "jpeg"
	case len(raw) >= 6 && (string(raw[:6]) == "GIF87a" || string(raw[:6]) == "GIF89a"):
		return "gif"
	case isWebP(raw):
		return "webp"
	default:
		return ""
	}
}

// ProcessAttachmentImage memvalidasi dan menyiapkan satu gambar lampiran.
//
//   - Sumber maks 32 MB, dimensi header maks 8192/sisi dan 16.777.216
//     piksel (sama dengan gambar latar), dicek sebelum decode.
//   - File <= 5 MB: data URI asli apa adanya (termasuk WebP dan GIF
//     animasi yang tidak bisa didekode stdlib).
//   - File > 5 MB PNG/JPEG/GIF: didekode setelah header aman, di-downscale
//     ke maks 2048x2048, di-encode PNG bila hasil <= 4 MB (transparansi
//     terjaga; hanya untuk sumber PNG/GIF), selain itu JPEG kualitas
//     menurun; hasil akhir selalu <= 5 MB dan Resized=true.
//   - WebP > 5 MB ditolak too_big: stdlib tidak bisa mendekode WebP
//     untuk diperkecil.
func ProcessAttachmentImage(name string, raw []byte) (*AttachmentImageResult, error) {
	if len(raw) == 0 {
		return nil, attachImageErr("corrupt", "%s kosong", name)
	}
	if len(raw) > MaxAttachmentImageSourceBytes {
		return nil, attachImageErr("too_big", "%s berukuran %.2f MB (maks 32 MB)", name, float64(len(raw))/1_000_000)
	}
	format := DetectImageFormat(raw)
	if format == "" {
		return nil, attachImageErr("wrong_type", "%s bukan gambar PNG, JPEG, GIF, atau WebP (isi file tidak cocok)", name)
	}
	width, height, headerFormat, err := bgImageDimensions(raw)
	if err != nil || headerFormat != format {
		return nil, attachImageErr("corrupt", "%s rusak: header gambar %s tidak bisa dibaca", name, format)
	}
	if width <= 0 || height <= 0 || width > MaxBgImageDimension || height > MaxBgImageDimension ||
		int64(width)*int64(height) > MaxBgImagePixels {
		return nil, attachImageErr("dimensions", "%s berdimensi %dx%d melebihi batas aman %d px per sisi / %d piksel; perkecil resolusi gambar lalu coba lagi",
			name, width, height, MaxBgImageDimension, MaxBgImagePixels)
	}
	if len(raw) <= MaxAttachmentImageBytes {
		return &AttachmentImageResult{
			DataURI: "data:image/" + format + ";base64," + base64.StdEncoding.EncodeToString(raw),
			Width:   width,
			Height:  height,
		}, nil
	}
	if format == "webp" {
		return nil, attachImageErr("too_big", "%s berukuran %.2f MB; WebP di atas 5 MB tidak bisa diperkecil otomatis, kompres/konversi ke JPEG atau PNG dulu", name, float64(len(raw))/1_000_000)
	}
	// Decode hanya setelah dimensi header terbukti dalam batas aman.
	img, decodedFormat, err := image.Decode(bytes.NewReader(raw))
	if err != nil || decodedFormat != format {
		return nil, attachImageErr("corrupt", "%s rusak dan tidak bisa dibaca sebagai gambar %s", name, format)
	}
	resized := resizeAttachmentImage(img, attachmentImageTarget, attachmentImageTarget)
	finalImg, out, mime, err := encodeAttachmentImage(resized, format)
	if err != nil {
		return nil, attachImageErr("too_big", "%s tidak bisa dikompres sampai di bawah 5 MB", name)
	}
	b := finalImg.Bounds()
	result := &AttachmentImageResult{
		DataURI: "data:" + mime + ";base64," + base64.StdEncoding.EncodeToString(out),
		Width:   b.Dx(),
		Height:  b.Dy(),
		Resized: true,
	}
	if format == "gif" {
		result.Note = "GIF besar diperkecil menjadi gambar diam (frame pertama)."
	}
	return result, nil
}

// encodeAttachmentImage meng-encode gambar hasil downscale sampai
// <= MaxAttachmentImageBytes. PNG dicoba dulu untuk sumber PNG/GIF
// (transparansi) dan dipakai bila <= 4 MB; selain itu JPEG kualitas
// menurun, dan bila masih terlalu besar dimensinya dihalving berulang.
func encodeAttachmentImage(img image.Image, sourceFormat string) (image.Image, []byte, string, error) {
	if sourceFormat == "png" || sourceFormat == "gif" {
		var buf bytes.Buffer
		if err := png.Encode(&buf, img); err == nil && buf.Len() <= attachmentPNGMaxBytes {
			return img, buf.Bytes(), "image/png", nil
		}
	}
	current := img
	for {
		flat := flattenOnWhite(current)
		for _, quality := range []int{88, 80, 72, 64, 56, 48, 40} {
			var buf bytes.Buffer
			if err := jpeg.Encode(&buf, flat, &jpeg.Options{Quality: quality}); err != nil {
				return nil, nil, "", err
			}
			if buf.Len() <= MaxAttachmentImageBytes {
				return current, buf.Bytes(), "image/jpeg", nil
			}
		}
		b := current.Bounds()
		if b.Dx() <= attachmentJPEGMinPixels && b.Dy() <= attachmentJPEGMinPixels {
			return nil, nil, "", fmt.Errorf("hasil kompres JPEG tetap di atas %d byte", MaxAttachmentImageBytes)
		}
		current = resizeAttachmentImage(current, max(attachmentJPEGMinPixels, b.Dx()/2), max(attachmentJPEGMinPixels, b.Dy()/2))
	}
}

// resizeAttachmentImage mengecilkan gambar agar muat maxW x maxH dengan
// rasio terjaga dan transparansi utuh. resizeToFit (gambar latar) tidak
// dipakai di sini karena ia memutihkan latar dan memaksa alpha 255,
// yang akan menghilangkan transparansi PNG/GIF lampiran.
func resizeAttachmentImage(img image.Image, maxW, maxH int) image.Image {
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
	xdraw.ApproxBiLinear.Scale(dst, dst.Bounds(), img, b, xdraw.Src, nil)
	return dst
}

// flattenOnWhite meratakan transparansi ke latar putih untuk JPEG,
// agar area transparan tidak menjadi hitam.
func flattenOnWhite(img image.Image) image.Image {
	b := img.Bounds()
	dst := image.NewRGBA(image.Rect(0, 0, b.Dx(), b.Dy()))
	draw.Draw(dst, dst.Bounds(), &image.Uniform{color.White}, image.Point{}, draw.Src)
	draw.Draw(dst, dst.Bounds(), img, b.Min, draw.Over)
	return dst
}
