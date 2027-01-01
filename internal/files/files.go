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
	"regexp"
	"sort"
	"strings"
	"unicode/utf8"
)

// MaxReadBytes adalah batas ReadFile (1 MB).
const MaxReadBytes = 1 << 20

// MaxSearchResults adalah batas hasil SearchFiles.
const MaxSearchResults = 200

// MaxWriteBytes adalah batas WriteFile (10 MB); editor membaca maks 1 MB,
// batas ini mencegah penulisan tak sengaja yang sangat besar lewat MCP/UI.
const MaxWriteBytes = 10 << 20

// Batas duplicate folder agar tidak memenuhi disk tanpa sengaja.
const (
	maxDuplicateBytes = 512 << 20
	maxDuplicateFiles = 10000
)

var hiddenDirs = map[string]bool{"node_modules": true, ".git": true}

var windowsAbsRe = regexp.MustCompile(`^[A-Za-z]:`) // absolut & drive-relative (C:foo)

// ResolvedRel mengembalikan path relatif target sebenarnya setelah
// symlink dievaluasi (untuk pemeriksaan sensitif alias oleh MCP), dan
// apakah target ada. Target yang belum ada: leluhur terdekat yang ada
// dievaluasi lalu sisa path ditempelkan.
func ResolvedRel(projectPath, rel string) (string, bool, error) {
	target, err := Guard(projectPath, rel)
	if err != nil {
		return "", false, err
	}
	root, _ := filepath.Abs(projectPath)
	evalRoot := root
	if r, err := filepath.EvalSymlinks(root); err == nil {
		evalRoot = r
	}
	_, statErr := os.Lstat(target)
	exists := statErr == nil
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
	evalAncestor, err := filepath.EvalSymlinks(ancestor)
	if err != nil {
		return "", exists, err
	}
	rest, err := filepath.Rel(ancestor, target)
	if err != nil {
		return "", exists, err
	}
	evalTarget := filepath.Clean(filepath.Join(evalAncestor, rest))
	relOut, err := filepath.Rel(evalRoot, evalTarget)
	if err != nil {
		return "", exists, err
	}
	return filepath.ToSlash(relOut), exists, nil
}

// WriteFileAtomic menulis file secara atomik (temp + rename) dan
// menolak target symlink: penulisan tidak pernah menembus tautan ke
// file lain (jalur MCP; WriteFile biasa untuk editor UI pengguna).
func WriteFileAtomic(projectPath, rel, content string) error {
	if len(content) > MaxWriteBytes {
		return fmt.Errorf("isi file terlalu besar: %d byte (maks %d)", len(content), MaxWriteBytes)
	}
	target, err := Guard(projectPath, rel)
	if err != nil {
		return err
	}
	if target == filepath.Clean(mustAbs(projectPath)) {
		return errors.New("tidak bisa menulis ke folder proyek itu sendiri")
	}
	if info, err := os.Lstat(target); err == nil {
		if info.Mode()&fs.ModeSymlink != 0 {
			return fmt.Errorf("path adalah symlink dan tidak boleh ditulis menembusnya: %s", rel)
		}
		if info.IsDir() {
			return errors.New("path adalah folder, bukan file")
		}
	}
	dir := filepath.Dir(target)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	// Periksa ulang folder induk setelah dibuat (symlink balapan).
	if _, err := Guard(projectPath, rel); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".lexosflow-mcp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if _, err := tmp.WriteString(content); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Chmod(0o644); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmpName, target)
}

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
	// Di Windows "/etc/passwd" dan "\etc\passwd" rooted tapi
	// filepath.IsAbs=false dan Join memetakannya ke dalam root; tolak
	// eksplisit agar path absolut-looking tidak pernah diterima.
	if filepath.IsAbs(rel) || windowsAbsRe.MatchString(rel) ||
		strings.HasPrefix(rel, "/") || strings.HasPrefix(rel, "\\") {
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
	if len(content) > MaxWriteBytes {
		return fmt.Errorf("isi file terlalu besar: %d byte (maks %d)", len(content), MaxWriteBytes)
	}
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
		return copyPath(root, target, dest)
	default:
		return fmt.Errorf("operasi file tidak dikenal: %q", op)
	}
}

// copyPath menyalin file/folder untuk duplicate. Symlink TIDAK diikuti:
// symlink di dalam folder yang diduplikat dilewati (tidak menyalin isi dari
// luar proyek), dan symlink sebagai sumber utama hanya boleh menunjuk ke
// dalam proyek. Total ukuran/jumlah file dibatasi.
func copyPath(root, src, dest string) error {
	if li, err := os.Lstat(src); err == nil && li.Mode()&fs.ModeSymlink != 0 {
		evalSrc, err := filepath.EvalSymlinks(src)
		if err != nil {
			return err
		}
		evalRoot := root
		if r, err := filepath.EvalSymlinks(root); err == nil {
			evalRoot = r
		}
		if evalSrc != evalRoot && !strings.HasPrefix(evalSrc, evalRoot+string(filepath.Separator)) {
			return errors.New("symlink menunjuk keluar folder proyek; duplicate ditolak")
		}
		src = evalSrc
	}
	info, err := os.Stat(src)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		if info.Size() > maxDuplicateBytes {
			return fmt.Errorf("file terlalu besar untuk diduplikat: %d byte (maks %d)", info.Size(), maxDuplicateBytes)
		}
		if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
			return err
		}
		data, err := os.ReadFile(src)
		if err != nil {
			return err
		}
		return os.WriteFile(dest, data, info.Mode().Perm())
	}
	var totalBytes int64
	fileCount := 0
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
		// Jangan ikuti symlink (file maupun folder): isinya bisa berada
		// di luar proyek.
		if d.Type()&fs.ModeSymlink != 0 {
			return nil
		}
		if !d.Type().IsRegular() {
			return nil
		}
		fi, err := d.Info()
		if err != nil {
			return err
		}
		fileCount++
		totalBytes += fi.Size()
		if fileCount > maxDuplicateFiles || totalBytes > maxDuplicateBytes {
			return fmt.Errorf("folder terlalu besar untuk diduplikat (maks %d file / %d byte)", maxDuplicateFiles, maxDuplicateBytes)
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		if err := os.MkdirAll(filepath.Dir(out), 0o755); err != nil {
			return err
		}
		return os.WriteFile(out, data, 0o644)
	})
}

// SearchFiles mencari nama file (mode "name") atau isi teks (mode "content"),
// maks 200 hasil, mengabaikan node_modules/.git dan file biner/besar.
// Symlink tidak diikuti/dibaca, jadi pencarian tidak pernah membaca isi
// file di luar proyek lewat tautan.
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
		// Lewati symlink dan file non-reguler: jangan baca keluar proyek.
		if d.Type()&fs.ModeSymlink != 0 || !d.Type().IsRegular() {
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
