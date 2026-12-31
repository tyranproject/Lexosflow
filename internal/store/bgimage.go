package store

// Validasi gambar latar sendiri (settings.appearance.bgImage, v2.5.0).
//
// Bug yang diperbaiki (v2.5.1): memilih gambar latar membuat aplikasi
// force close dan latar tidak berubah setelah dibuka lagi. Jalur lama
// hanya memeriksa tipe MIME + ukuran file di frontend dan TIDAK memeriksa
// apa pun di backend, sehingga gambar yang lolos bisa sangat berbahaya
// saat di-render WebView2 sebagai latar layar penuh + backdrop-filter
// blur + pratinjau di Settings:
//
//   - File mungil bisa mendeklarasikan dimensi raksasa (mis. PNG 45 byte
//     ber-IHDR 20000x20000): cek ukuran file lolos, tetapi decode penuh
//     mengalokasikan 20000*20000*4 = 1,6 GB. Panorama/screenshot resolusi
//     sangat tinggi yang terkompresi di bawah batas file punya masalah
//     yang sama dalam skala lebih kecil.
//   - Data URL di atas batas frontend (impor state, binding langsung)
//     diterima backend apa adanya, diterapkan App tanpa batas, lalu
//     dibuang normalisasi frontend saat restart: latar "tidak berganti".
//   - Format asing (SVG, URL http/blob, magic bytes tidak cocok MIME,
//     base64 rusak) ikut tersimpan dan gagal render diam-diam.
//
// Perbaikan: Save menolak bgImage yang tidak memenuhi SEMUA syarat di
// bawah dengan error bahasa Indonesia yang jelas, tanpa menimpa state
// lama. Load sengaja TIDAK menerapkan validasi ini: state lama yang
// sudah terlanjur berisi gambar berbahaya tidak boleh dikarantina
// (workspace hilang); frontend menormalisasi/membuang gambar itu saat
// memuat, lalu autosave bersih berikutnya berhasil.

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"strings"
)

const (
	// MaxBgImageDataURLLength adalah batas panjang string data URL gambar
	// latar (sama dengan MAX_BG_IMAGE_DATA_URL_LENGTH di frontend
	// state.ts): file aslinya kira-kira maks 1,1 MB.
	MaxBgImageDataURLLength = 1_500_000
	// MaxBgImageDimension adalah batas lebar/tinggi gambar latar (px).
	MaxBgImageDimension = 8192
	// MaxBgImagePixels adalah batas total piksel gambar latar
	// (16,7 MP; wallpaper 3840x2160 = 8,3 MP lolos dengan lega).
	// Decode RGBA pada batas ini ±64 MB, aman untuk latar + blur.
	MaxBgImagePixels = 16_777_216
)

// validateBgImageInState memeriksa settings.appearance.bgImage pada state
// yang akan disimpan. Field yang tidak ada/kosong/null dan bentuk
// settings/appearance bukan objek (dinormalisasi frontend) diterima.
func validateBgImageInState(settingsRaw json.RawMessage) error {
	if len(settingsRaw) == 0 {
		return nil
	}
	var settings struct {
		Appearance json.RawMessage `json:"appearance"`
	}
	if err := json.Unmarshal(settingsRaw, &settings); err != nil || len(settings.Appearance) == 0 {
		return nil // bukan objek: urusan normalisasi frontend, bukan crash
	}
	var appearance struct {
		BgImage json.RawMessage `json:"bgImage"`
	}
	if err := json.Unmarshal(settings.Appearance, &appearance); err != nil || len(appearance.BgImage) == 0 {
		return nil
	}
	if string(appearance.BgImage) == "null" {
		return nil
	}
	var bgImage string
	if err := json.Unmarshal(appearance.BgImage, &bgImage); err != nil {
		return fmt.Errorf("gambar latar tidak valid: bgImage harus string data URL gambar")
	}
	if bgImage == "" {
		return nil
	}
	return ValidateBgImageDataURL(bgImage)
}

// ValidateBgImageDataURL memeriksa satu data URL gambar latar: batas
// panjang, format png/jpeg/jpg/gif/webp, base64 ketat, magic bytes cocok
// dengan MIME yang dideklarasikan, dan dimensi deklarasi dalam batas
// aman. Hanya header gambar yang dibaca (bukan decode penuh), jadi aman
// dipanggil pada setiap autosave.
func ValidateBgImageDataURL(dataURL string) error {
	if len(dataURL) > MaxBgImageDataURLLength {
		return fmt.Errorf("gambar latar terlalu besar: data URL %d karakter (maks %d, file asli kira-kira maks 1,1 MB); kecilkan/kompres gambar lalu coba lagi, latar tidak berubah", len(dataURL), MaxBgImageDataURLLength)
	}
	declared, payload, ok := splitBgImageDataURL(dataURL)
	if !ok {
		return fmt.Errorf("gambar latar tidak valid: harus data URL gambar PNG, JPEG, WebP, atau GIF (data:image/...;base64,...); latar tidak berubah")
	}
	raw, err := decodeStrictBase64(payload)
	if err != nil || len(raw) == 0 {
		return fmt.Errorf("gambar latar rusak: isi base64 tidak bisa dibaca; pilih file gambar lain, latar tidak berubah")
	}
	width, height, format, err := bgImageDimensions(raw)
	if err != nil {
		return fmt.Errorf("gambar latar rusak atau bukan gambar %s yang valid; pilih file gambar lain, latar tidak berubah", strings.ToUpper(declared))
	}
	if format != declared {
		return fmt.Errorf("gambar latar tidak valid: isi file adalah %s tetapi dideklarasikan %s; pilih file gambar aslinya, latar tidak berubah", strings.ToUpper(format), strings.ToUpper(declared))
	}
	if width <= 0 || height <= 0 || width > MaxBgImageDimension || height > MaxBgImageDimension ||
		int64(width)*int64(height) > MaxBgImagePixels {
		return fmt.Errorf("gambar latar berdimensi %dx%d (%d piksel) melebihi batas aman %d px per sisi / %d piksel; perkecil resolusi gambar (mis. maks 3840x2160) lalu coba lagi, latar tidak berubah",
			width, height, int64(width)*int64(height), MaxBgImageDimension, MaxBgImagePixels)
	}
	return nil
}

// splitBgImageDataURL memecah "data:image/<tipe>;base64,<payload>"
// (huruf besar/kecil bebas). Tipe jpg dinormalisasi menjadi jpeg.
func splitBgImageDataURL(dataURL string) (declared, payload string, ok bool) {
	const prefix = "data:image/"
	if len(dataURL) <= len(prefix) || !strings.EqualFold(dataURL[:len(prefix)], prefix) {
		return "", "", false
	}
	rest := dataURL[len(prefix):]
	semi := strings.Index(rest, ";base64,")
	if semi <= 0 {
		return "", "", false
	}
	declared = strings.ToLower(rest[:semi])
	if declared == "jpg" {
		declared = "jpeg"
	}
	switch declared {
	case "png", "jpeg", "gif", "webp":
	default:
		return "", "", false
	}
	payload = rest[semi+len(";base64,"):]
	if payload == "" {
		return "", "", false
	}
	return declared, payload, true
}

// decodeStrictBase64 menolak whitespace, karakter asing, padding di
// tengah, dan panjang yang bukan kelipatan 4 (DecodeString bawaan
// mengabaikan newline, jadi diperiksa manual lebih dulu).
func decodeStrictBase64(payload string) ([]byte, error) {
	if len(payload)%4 != 0 {
		return nil, fmt.Errorf("panjang base64 bukan kelipatan 4")
	}
	padding := 0
	for i := 0; i < len(payload); i++ {
		c := payload[i]
		switch {
		case c == '=':
			padding++
			if padding > 2 {
				return nil, fmt.Errorf("padding base64 berlebihan")
			}
		case padding > 0:
			return nil, fmt.Errorf("data setelah padding base64")
		case c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '+' || c == '/':
		default:
			return nil, fmt.Errorf("karakter base64 tidak valid %q", c)
		}
	}
	return base64.StdEncoding.Strict().DecodeString(payload)
}

// bgImageDimensions membaca dimensi + format dari header gambar saja.
// PNG/JPEG/GIF lewat image.DecodeConfig (memverifikasi magic + header);
// WebP tidak ada di stdlib, jadi header RIFF/VP8/VP8L/VP8X diurai manual.
func bgImageDimensions(raw []byte) (width, height int, format string, err error) {
	if isWebP(raw) {
		w, h, ok := webPDimensions(raw)
		if !ok {
			return 0, 0, "", fmt.Errorf("header WebP tidak valid")
		}
		return w, h, "webp", nil
	}
	cfg, format, err := image.DecodeConfig(bytes.NewReader(raw))
	if err != nil {
		return 0, 0, "", err
	}
	return cfg.Width, cfg.Height, format, nil
}

func isWebP(raw []byte) bool {
	return len(raw) >= 12 && string(raw[0:4]) == "RIFF" && string(raw[8:12]) == "WEBP"
}

// webPDimensions mengurai dimensi dari chunk pertama WebP:
//   - VP8X (extended): w-1/h-1 24-bit LE setelah flags+reserved.
//   - VP8L (lossless): signature 0x2f lalu w-1/h-1 masing-masing 14 bit.
//   - VP8  (lossy): frame tag 3 byte + magic 9d 01 2a, lalu skala+dimensi
//     14-bit LE untuk lebar dan tinggi.
func webPDimensions(raw []byte) (int, int, bool) {
	if len(raw) < 21 {
		return 0, 0, false
	}
	switch string(raw[12:16]) {
	case "VP8X":
		if len(raw) < 30 {
			return 0, 0, false
		}
		w := 1 + int(raw[24]) + int(raw[25])<<8 + int(raw[26])<<16
		h := 1 + int(raw[27]) + int(raw[28])<<8 + int(raw[29])<<16
		return w, h, true
	case "VP8L":
		if len(raw) < 25 || raw[20] != 0x2f {
			return 0, 0, false
		}
		bits := binary.LittleEndian.Uint32(raw[21:25])
		return 1 + int(bits&0x3fff), 1 + int((bits>>14)&0x3fff), true
	case "VP8 ":
		if len(raw) < 30 || raw[23] != 0x9d || raw[24] != 0x01 || raw[25] != 0x2a {
			return 0, 0, false
		}
		w := int(binary.LittleEndian.Uint16(raw[26:28]) & 0x3fff)
		h := int(binary.LittleEndian.Uint16(raw[28:30]) & 0x3fff)
		if w == 0 || h == 0 {
			return 0, 0, false
		}
		return w, h, true
	default:
		return 0, 0, false
	}
}
