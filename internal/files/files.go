// Package files melakukan operasi file di dalam folder proyek dengan
// path guard: hasil akhir setiap operasi wajib berada di dalam projectPath
// (path dibersihkan, prefix diperiksa, symlink pada komponen yang sudah ada
// dievaluasi). node_modules dan .git disembunyikan dari explorer/search.
package files

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"unicode/utf8"
)

// MaxReadBytes adalah batas ReadFile (1 MB).
const MaxReadBytes = 1 << 20

// MaxSearchResults adalah batas hasil SearchFiles.
const MaxSearchResults = 200

var hiddenDirs = map[string]bool{"node_modules": true, ".git": true}

// Entry adalah satu baris listing direktori.
type Entry struct {
	Name  string `json:"name"`
	Rel   string `json:"rel"`
	IsDir bool   `json:"isDir"`
	Size  int64  `json:"size"`
}

// FileContent adalah hasil ReadFile.
type FileContent struct {
	Content string `json:"content"`
	Size    int64  `json:"size"`
}

// SearchHit adalah satu hasil pencarian.
type SearchHit struct {
	Rel     string `json:"rel"`
	Line    int    `json:"line,omitempty"`
	Preview string `json:"preview,omitempty"`
}

// Guard memvalidasi rel terhadap projectPath dan mengembalikan path absolut
// tujuan. rel harus relatif; traversal (../) dan symlink yang keluar proyek
// ditolak. Tujuan boleh belum ada (untuk tulis/buat baru).
func Guard(projectPath, rel string) (string, error) {
	if strings.TrimSpace(projectPath) == "" {
		return "", errors.New("path proyek kosong")
	}
	root, err := filepath.Abs(projectPath)
	if err != nil {
		return "", err
	}
	root = filepath.Clean(root)
	if rel == "" {
		rel = "."
	}
	if filepath.IsAbs(rel) {
		return "", fmt.Errorf("path harus relatif terhadap proyek: %q", rel)
	}
	target := filepath.Clean(filepath.Join(root, rel))
	if target != root && !strings.HasPrefix(target, root+string(filepath.Separator)) {
		return "", fmt.Errorf("path keluar dari folder proyek: %q", rel)
	}
	// Evaluasi symlink: root dan ancestor terdekat target yang sudah ada
	// harus tetap berhubungan di dalam root yang sudah dievaluasi.
	evalRoot := root
	if r, err := filepath.EvalSymlinks(root); err == nil {
		evalRoot = r
	}
	ancestor := target
	for {
		if _, err := os.Lstat(ancestor); err == nil {
			break
		}
		parent := filepath.Dir(ancestor)
		if parent == ancestor {
			break
		}
		ancestor = parent
	}
	if evalAncestor, err := filepath.EvalSymlinks(ancestor); err == nil {
		// Sisa path di bawah ancestor yang dievaluasi.
		rest, rerr := filepath.Rel(ancestor, target)
		if rerr != nil {
			return "", rerr
		}
		evalTarget := filepath.Clean(filepath.Join(evalAncestor, rest))
		if evalTarget != evalRoot && !strings.HasPrefix(evalTarget, evalRoot+string(filepath.Separator)) {
			return "", fmt.Errorf("path keluar dari folder proyek lewat symlink: %q", rel)
		}
	}
	return target, nil
}

func relOf(root, target string) string {
	rel, err := filepath.Rel(root, target)
	if err != nil {
		return target
	}
	return filepath.ToSlash(rel)
}

// ListDir mendaftar isi folder rel (folder dulu, lalu nama), menyembunyikan
// node_modules dan .git.
func ListDir(projectPath, rel string) ([]Entry, error) {
	dir, err := Guard(projectPath, rel)
	if err != nil {
		return nil, err
	}
	root, _ := filepath.Abs(projectPath)
	items, err := os.ReadDir(dir)
	if err != nil {
		return nil, fmt.Errorf("membaca folder: %w", err)
	}
	out := []Entry{}
	for _, it := range items {
		if it.IsDir() && hiddenDirs[it.Name()] {
			continue
		}
		var size int64
		if info, err := it.Info(); err == nil {
			size = info.Size()
		}
		out = append(out, Entry{
			Name:  it.Name(),
			Rel:   relOf(root, filepath.Join(dir, it.Name())),
			IsDir: it.IsDir(),
			Size:  size,
		})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].IsDir != out[j].IsDir {
			return out[i].IsDir
		}
		return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name)
	})
	return out, nil
}

func isBinary(data []byte) bool {
	for _, b := range data {
		if b == 0 {
			return true
		}
	}
	return !utf8.Valid(data)
}

// ReadFile membaca file teks maks 1 MB; biner/terlalu besar ditolak.
func ReadFile(projectPath, rel string) (*FileContent, error) {
	target, err := Guard(projectPath, rel)
	if err != nil {
		return nil, err
	}
	info, err := os.Stat(target)
	if err != nil {
		return nil, fmt.Errorf("membaca file: %w", err)
	}
	if info.IsDir() {
		return nil, errors.New("path adalah folder, bukan file")
	}
	if info.Size() > MaxReadBytes {
		return nil, fmt.Errorf("file terlalu besar: %d byte (maks %d)", info.Size(), MaxReadBytes)
	}
	data, err := os.ReadFile(target)
	if err != nil {
		return nil, err
	}
	if isBinary(data) {
		return nil, errors.New("file biner tidak bisa dibuka sebagai teks")
	}
	return &FileContent{Content: string(data), Size: info.Size()}, nil
}

// WriteFile menulis file teks, membuat folder induk bila perlu.
func WriteFile(projectPath, rel, content string) error {
	target, err := Guard(projectPath, rel)
	if err != nil {
		return err
	}
	if target == filepath.Clean(mustAbs(projectPath)) {
		return errors.New("tidak bisa menulis ke folder proyek itu sendiri")
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		return err
	}
	return os.WriteFile(target, []byte(content), 0o644)
}

func mustAbs(p string) string {
	abs, err := filepath.Abs(p)
	if err != nil {
		return filepath.Clean(p)
	}
	return abs
}

// FileOp menjalankan mkdir/newfile/rename/delete/duplicate di dalam proyek.
// rel2 dipakai rename (tujuan) dan duplicate (tujuan; kosong = nama salinan
// otomatis). Menghapus root proyek ditolak.
func FileOp(op, projectPath, rel, rel2 string) error {
	target, err := Guard(projectPath, rel)
	if err != nil {
		return err
	}
	root := mustAbs(projectPath)
	switch op {
	case "mkdir":
		if target == root {
			return errors.New("folder proyek sudah ada")
		}
		return os.MkdirAll(target, 0o755)
	case "newfile":
		if target == root {
			return errors.New("path file tidak valid")
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		f, err := os.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
		if err != nil {
			return err
		}
		return f.Close()
	case "rename":
		if target == root {
			return errors.New("tidak bisa mengganti nama folder proyek dari sini")
		}
		dest, err := Guard(projectPath, rel2)
		if err != nil {
			return err
		}
		if dest == root {
			return errors.New("tujuan rename tidak valid")
		}
		if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
			return err
		}
		return os.Rename(target, dest)
	case "delete":
		if target == root {
			return errors.New("tidak bisa menghapus folder proyek itu sendiri")
		}
		return os.RemoveAll(target)
	case "duplicate":
		if target == root {
			return errors.New("tidak bisa menduplikat folder proyek dari sini")
		}
		destRel := rel2
		if destRel == "" {
			ext := filepath.Ext(rel)
			base := strings.TrimSuffix(rel, ext)
			destRel = base + " copy" + ext
			for i := 2; ; i++ {
				if _, err := os.Stat(filepath.Join(root, destRel)); errors.Is(err, os.ErrNotExist) {
					break
				}
				destRel = fmt.Sprintf("%s copy %d%s", base, i, ext)
			}
		}
		dest, err := Guard(projectPath, destRel)
		if err != nil {
			return err
		}
		return copyPath(target, dest)
	default:
		return fmt.Errorf("operasi file tidak dikenal: %q", op)
	}
}

func copyPath(src, dest string) error {
	info, err := os.Stat(src)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
			return err
		}
		data, err := os.ReadFile(src)
		if err != nil {
			return err
		}
		return os.WriteFile(dest, data, info.Mode().Perm())
	}
	return filepath.WalkDir(src, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(src, path)
		if err != nil {
			return err
		}
		if d.IsDir() && hiddenDirs[d.Name()] && path != src {
			return fs.SkipDir
		}
		out := filepath.Join(dest, rel)
		if d.IsDir() {
			return os.MkdirAll(out, 0o755)
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		return os.WriteFile(out, data, 0o644)
	})
}

// SearchFiles mencari nama file (mode "name") atau isi teks (mode "content"),
// maks 200 hasil, mengabaikan node_modules/.git dan file biner/besar.
func SearchFiles(projectPath, query, mode string) ([]SearchHit, error) {
	if strings.TrimSpace(query) == "" {
		return []SearchHit{}, nil
	}
	if mode != "name" && mode != "content" {
		return nil, fmt.Errorf("mode pencarian tidak dikenal: %q", mode)
	}
	root, err := Guard(projectPath, ".")
	if err != nil {
		return nil, err
	}
	q := strings.ToLower(query)
	hits := []SearchHit{}
	err = filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil // lewati yang tidak terbaca
		}
		if len(hits) >= MaxSearchResults {
			return fs.SkipAll
		}
		if d.IsDir() {
			if hiddenDirs[d.Name()] && path != root {
				return fs.SkipDir
			}
			return nil
		}
		rel := relOf(root, path)
		if mode == "name" {
			if strings.Contains(strings.ToLower(d.Name()), q) {
				hits = append(hits, SearchHit{Rel: rel})
			}
			return nil
		}
		info, err := d.Info()
		if err != nil || info.Size() > MaxReadBytes {
			return nil
		}
		data, err := os.ReadFile(path)
		if err != nil || isBinary(data) {
			return nil
		}
		for i, line := range strings.Split(string(data), "\n") {
			if strings.Contains(strings.ToLower(line), q) {
				preview := strings.TrimSpace(line)
				if len(preview) > 200 {
					preview = preview[:200]
				}
				hits = append(hits, SearchHit{Rel: rel, Line: i + 1, Preview: preview})
				if len(hits) >= MaxSearchResults {
					break
				}
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return hits, nil
}
