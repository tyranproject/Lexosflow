// Package attach memproses file lampiran chat dan impor tugas dari
// dialog file native (PickAttachments / PickTasksImport di app.go).
//
// Jalur ini menggantikan input file HTML di WebView2 yang terbukti
// tidak andal (tombol terasa mati / force close). Semua file diproses
// satu per satu di Go dan TIDAK PERNAH membuat aplikasi crash: folder,
// file kosong, file rusak, file menyamar, dan file terlalu besar
// menjadi item error berkode, bukan panic atau decode tanpa batas.
// Baca file selalu terbatas (stat dulu, lalu LimitReader).
package attach

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"lexosflow/internal/extract"
	"lexosflow/internal/store"
)

const (
	// MaxFiles adalah batas jumlah lampiran per pilihan dialog.
	MaxFiles = 10
	// MaxNonImageBytes adalah batas file non-gambar (10 MB, sama
	// dengan batas extract).
	MaxNonImageBytes = extract.MaxFileBytes
	// MaxTasksImportBytes adalah batas file impor tugas JSON (10 MB).
	MaxTasksImportBytes = 10 << 20

	// headerPeekBytes cukup untuk mengenali magic bytes gambar.
	headerPeekBytes = 512
)

// Item adalah satu lampiran hasil proses. Kind salah satu dari
// "image", "text", "unreadable", "error". Untuk Kind "error", Code
// berisi kode stabil (read, corrupt, wrong_type, dimensions, too_big)
// dan Note pesan bahasa Indonesia untuk ditampilkan.
type Item struct {
	Name    string `json:"name"`
	Size    int64  `json:"size"`
	Kind    string `json:"kind"`
	DataURI string `json:"dataUri,omitempty"`
	Text    string `json:"text,omitempty"`
	Note    string `json:"note,omitempty"`
	Code    string `json:"code,omitempty"`
	Width   int    `json:"width,omitempty"`
	Height  int    `json:"height,omitempty"`
	Resized bool   `json:"resized,omitempty"`
}

// Result adalah hasil PickAttachments untuk frontend.
type Result struct {
	Cancelled bool   `json:"cancelled"`
	Skipped   int    `json:"skipped"`
	Items     []Item `json:"items"`
}

// TasksImportResult adalah hasil PickTasksImport untuk frontend.
type TasksImportResult struct {
	Cancelled bool   `json:"cancelled"`
	Text      string `json:"text,omitempty"`
}

// ClampMaxFiles membatasi maxFiles ke 1..MaxFiles; nilai <= 0 berarti
// batas bawaan MaxFiles.
func ClampMaxFiles(maxFiles int) int {
	if maxFiles <= 0 || maxFiles > MaxFiles {
		return MaxFiles
	}
	return maxFiles
}

// ProcessPaths memproses path hasil dialog native. File melebihi
// maxFiles tidak diproses sama sekali dan dihitung di Skipped.
func ProcessPaths(paths []string, maxFiles int) Result {
	limit := ClampMaxFiles(maxFiles)
	result := Result{Items: []Item{}}
	if len(paths) > limit {
		result.Skipped = len(paths) - limit
		paths = paths[:limit]
	}
	for _, path := range paths {
		result.Items = append(result.Items, processPath(path))
	}
	return result
}

var imageExts = map[string]bool{
	".png": true, ".jpg": true, ".jpeg": true, ".gif": true, ".webp": true,
}

func errorItem(name string, size int64, code, note string) Item {
	return Item{Name: name, Size: size, Kind: "error", Code: code, Note: note}
}

// processPath memproses satu file; panic apa pun ditangkap menjadi
// item error agar satu file buruk tidak menjatuhkan aplikasi.
func processPath(path string) (item Item) {
	name := filepath.Base(path)
	defer func() {
		if r := recover(); r != nil {
			item = errorItem(name, item.Size, "corrupt",
				fmt.Sprintf("%s tidak bisa diproses (%v)", name, r))
		}
	}()

	info, err := os.Stat(path)
	if err != nil {
		return errorItem(name, 0, "read", fmt.Sprintf("%s tidak bisa dibaca: %v", name, err))
	}
	size := info.Size()
	item.Size = size
	if info.IsDir() {
		return errorItem(name, size, "read", fmt.Sprintf("%s adalah folder, bukan file", name))
	}
	if size == 0 {
		return errorItem(name, size, "corrupt", fmt.Sprintf("%s kosong", name))
	}
	if size > store.MaxAttachmentImageSourceBytes {
		return errorItem(name, size, "too_big",
			fmt.Sprintf("%s berukuran %.2f MB (maks 32 MB untuk gambar, 10 MB untuk file lain)", name, float64(size)/1_000_000))
	}

	raw, format, itemErr := readForProcessing(path, name, size)
	if itemErr != nil {
		return *itemErr
	}

	if format != "" {
		return imageItem(name, size, raw)
	}
	// Bukan gambar (magic bytes tidak cocok). File berekstensi gambar
	// yang isinya bukan gambar adalah file menyamar: ditolak tegas,
	// bukan diperlakukan sebagai teks/unreadable.
	if imageExts[strings.ToLower(filepath.Ext(name))] {
		return errorItem(name, size, "wrong_type",
			fmt.Sprintf("%s bukan gambar yang valid (isi file tidak cocok dengan ekstensinya)", name))
	}
	if size > MaxNonImageBytes {
		return errorItem(name, size, "too_big",
			fmt.Sprintf("%s berukuran %.2f MB (maks 10 MB untuk file non-gambar)", name, float64(size)/1_000_000))
	}
	res := extract.ExtractData(name, raw)
	if res.OK && res.Text != "" {
		return Item{Name: name, Size: size, Kind: "text", Text: res.Text, Note: res.Message}
	}
	note := res.Message
	if note == "" {
		note = "Isi file tidak bisa dibaca sebagai teks."
	}
	return Item{Name: name, Size: size, Kind: "unreadable", Note: note}
}

// readForProcessing membaca file secara terbatas. Header diintip dulu
// untuk mengenali gambar dari magic bytes: file non-gambar di atas
// 10 MB (dan file menyamar berekstensi gambar) tidak dibaca penuh,
// cukup header-nya untuk memutuskan penolakan di processPath.
// Mengembalikan isi file (mungkin hanya header bila penolakan sudah
// pasti) dan format gambar hasil deteksi magic bytes.
func readForProcessing(path, name string, size int64) ([]byte, string, *Item) {
	f, err := os.Open(path)
	if err != nil {
		item := errorItem(name, size, "read", fmt.Sprintf("%s tidak bisa dibuka: %v", name, err))
		return nil, "", &item
	}
	defer f.Close()

	header := make([]byte, headerPeekBytes)
	n, err := io.ReadFull(f, header)
	if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
		item := errorItem(name, size, "read", fmt.Sprintf("%s tidak bisa dibaca: %v", name, err))
		return nil, "", &item
	}
	header = header[:n]
	if n == 0 {
		item := errorItem(name, size, "corrupt", fmt.Sprintf("%s kosong", name))
		return nil, "", &item
	}
	format := store.DetectImageFormat(header)
	if format == "" && (size > MaxNonImageBytes || imageExts[strings.ToLower(filepath.Ext(name))]) {
		// Penolakan sudah pasti (too_big / wrong_type); jangan baca sisanya.
		return header, "", nil
	}
	rest, err := io.ReadAll(io.LimitReader(f, store.MaxAttachmentImageSourceBytes+1-int64(n)))
	if err != nil {
		item := errorItem(name, size, "read", fmt.Sprintf("%s tidak bisa dibaca: %v", name, err))
		return nil, "", &item
	}
	raw := append(header, rest...)
	if int64(len(raw)) > store.MaxAttachmentImageSourceBytes {
		item := errorItem(name, size, "too_big",
			fmt.Sprintf("%s berukuran lebih dari 32 MB (maks 32 MB untuk gambar, 10 MB untuk file lain)", name))
		return nil, "", &item
	}
	return raw, format, nil
}

func imageItem(name string, size int64, raw []byte) Item {
	res, err := store.ProcessAttachmentImage(name, raw)
	if err != nil {
		var imgErr *store.AttachmentImageError
		if errors.As(err, &imgErr) {
			return errorItem(name, size, imgErr.Code, imgErr.Message)
		}
		return errorItem(name, size, "corrupt", err.Error())
	}
	return Item{
		Name: name, Size: size, Kind: "image",
		DataURI: res.DataURI, Note: res.Note,
		Width: res.Width, Height: res.Height, Resized: res.Resized,
	}
}

// ReadTasksImportFile membaca file impor tugas JSON secara terbatas
// (maks 10 MB). Error memakai awalan kode stabil [attach:<kode>]
// agar frontend bisa menampilkan pesan dwibahasa.
func ReadTasksImportFile(path string) (string, error) {
	name := filepath.Base(path)
	info, err := os.Stat(path)
	if err != nil {
		return "", fmt.Errorf("[attach:read] %s tidak bisa dibaca: %w", name, err)
	}
	if info.IsDir() {
		return "", fmt.Errorf("[attach:read] %s adalah folder, bukan file JSON", name)
	}
	if info.Size() > MaxTasksImportBytes {
		return "", fmt.Errorf("[attach:too_big] %s berukuran %.2f MB (maks 10 MB)", name, float64(info.Size())/1_000_000)
	}
	f, err := os.Open(path)
	if err != nil {
		return "", fmt.Errorf("[attach:read] %s tidak bisa dibuka: %w", name, err)
	}
	defer f.Close()
	// Baca terbatas: file bisa tumbuh di antara Stat dan baca.
	data, err := io.ReadAll(io.LimitReader(f, MaxTasksImportBytes+1))
	if err != nil {
		return "", fmt.Errorf("[attach:read] %s tidak bisa dibaca: %w", name, err)
	}
	if len(data) > MaxTasksImportBytes {
		return "", fmt.Errorf("[attach:too_big] %s berukuran lebih dari 10 MB (maks 10 MB)", name)
	}
	return string(data), nil
}
