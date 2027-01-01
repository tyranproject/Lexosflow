package files

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestGuardRejectsTraversal(t *testing.T) {
	root := t.TempDir()
	for _, rel := range []string{"../keluar.txt", "a/../../keluar.txt", "/etc/passwd", `\etc\passwd`, `C:\Windows\win.ini`, "C:relatif.txt", `\\server\share\x`} {
		if _, err := Guard(root, rel); err == nil {
			t.Fatalf("rel %q harus ditolak", rel)
		}
	}
	if _, err := Guard(root, "src/main.js"); err != nil {
		t.Fatal("path di dalam proyek harus diterima:", err)
	}
	// Symlink yang menunjuk keluar proyek ditolak.
	outside := t.TempDir()
	if err := os.Symlink(outside, filepath.Join(root, "tautan")); err == nil {
		if _, err := Guard(root, "tautan/rahasia.txt"); err == nil {
			t.Fatal("symlink keluar proyek harus ditolak")
		}
	}
}

func TestFilesCRUDAndSearch(t *testing.T) {
	root := t.TempDir()
	if err := WriteFile(root, "src/main.js", "const halo = 'dunia';\n"); err != nil {
		t.Fatal(err)
	}
	if err := FileOp("mkdir", root, "docs", ""); err != nil {
		t.Fatal(err)
	}
	if err := FileOp("newfile", root, "docs/catatan.md", ""); err != nil {
		t.Fatal(err)
	}
	if err := WriteFile(root, "docs/catatan.md", "halo dari catatan\nbaris kedua\n"); err != nil {
		t.Fatal(err)
	}
	// Folder tersembunyi tidak muncul di listing.
	_ = os.MkdirAll(filepath.Join(root, "node_modules", "paket"), 0o755)
	_ = os.MkdirAll(filepath.Join(root, ".git"), 0o755)
	entries, err := ListDir(root, ".")
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if e.Name == "node_modules" || e.Name == ".git" {
			t.Fatalf("%s harus disembunyikan dari explorer", e.Name)
		}
	}
	if len(entries) == 0 || !entries[0].IsDir {
		t.Fatal("folder harus urut duluan")
	}
	content, err := ReadFile(root, "src/main.js")
	if err != nil || !strings.Contains(content.Content, "halo") {
		t.Fatalf("ReadFile = %+v, %v", content, err)
	}
	// Biner dan file besar ditolak.
	_ = os.WriteFile(filepath.Join(root, "bin.dat"), []byte{0, 1, 2}, 0o644)
	if _, err := ReadFile(root, "bin.dat"); err == nil {
		t.Fatal("file biner harus ditolak")
	}
	_ = os.WriteFile(filepath.Join(root, "besar.txt"), []byte(strings.Repeat("a", MaxReadBytes+1)), 0o644)
	if _, err := ReadFile(root, "besar.txt"); err == nil {
		t.Fatal("file >1MB harus ditolak")
	}
	// Rename, duplicate, delete.
	if err := FileOp("rename", root, "docs/catatan.md", "docs/catatan2.md"); err != nil {
		t.Fatal(err)
	}
	if err := FileOp("duplicate", root, "src/main.js", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, "src", "main copy.js")); err != nil {
		t.Fatal("hasil duplicate tidak ada:", err)
	}
	if err := FileOp("delete", root, "src/main copy.js", ""); err != nil {
		t.Fatal(err)
	}
	if err := FileOp("delete", root, ".", ""); err == nil {
		t.Fatal("menghapus root proyek harus ditolak")
	}
	// Search nama dan isi.
	hits, err := SearchFiles(root, "main", "name")
	if err != nil || len(hits) != 1 || hits[0].Rel != "src/main.js" {
		t.Fatalf("search name = %+v, %v", hits, err)
	}
	hits, err = SearchFiles(root, "halo", "content")
	if err != nil || len(hits) != 2 {
		t.Fatalf("search content = %+v, %v", hits, err)
	}
	if _, err := SearchFiles(root, "x", "aneh"); err == nil {
		t.Fatal("mode tidak dikenal harus ditolak")
	}
}

func TestSearchTidakMengikutiSymlinkKeluar(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "rahasia.txt"), []byte("token-sangat-rahasia\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "biasa.txt"), []byte("isi biasa\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(outside, "rahasia.txt"), filepath.Join(root, "tautan-rahasia.txt")); err != nil {
		t.Skip("symlink tidak bisa dibuat:", err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "folder-tautan")); err != nil {
		t.Fatal(err)
	}
	hits, err := SearchFiles(root, "token-sangat-rahasia", "content")
	if err != nil {
		t.Fatal(err)
	}
	if len(hits) != 0 {
		t.Fatalf("search membaca symlink keluar proyek: %+v", hits)
	}
	hits, err = SearchFiles(root, "rahasia", "name")
	if err != nil {
		t.Fatal(err)
	}
	if len(hits) != 0 {
		t.Fatalf("search nama menemukan symlink: %+v", hits)
	}
}

func TestDuplicateFolderTidakMenyalinSymlinkKeluar(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "rahasia.txt"), []byte("rahasia\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "paket"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "paket", "biasa.txt"), []byte("biasa\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(outside, "rahasia.txt"), filepath.Join(root, "paket", "tautan.txt")); err != nil {
		t.Skip("symlink tidak bisa dibuat:", err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "paket", "folder-tautan")); err != nil {
		t.Fatal(err)
	}
	if err := FileOp("duplicate", root, "paket", "paket-salinan"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, "paket-salinan", "biasa.txt")); err != nil {
		t.Fatal("file biasa harus tersalin:", err)
	}
	if _, err := os.Lstat(filepath.Join(root, "paket-salinan", "tautan.txt")); !os.IsNotExist(err) {
		t.Fatalf("symlink keluar ikut tersalin: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(root, "paket-salinan", "folder-tautan")); !os.IsNotExist(err) {
		t.Fatalf("folder symlink keluar ikut tersalin: %v", err)
	}
	// Duplicate symlink sebagai sumber utama yang menunjuk keluar ditolak
	// oleh Guard.
	if err := os.Symlink(filepath.Join(outside, "rahasia.txt"), filepath.Join(root, "langsung.txt")); err == nil {
		if err := FileOp("duplicate", root, "langsung.txt", "langsung-salinan.txt"); err == nil {
			t.Fatal("duplicate symlink keluar proyek harus ditolak")
		}
	}
}
