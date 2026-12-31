package projectctx

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// buatProyek membuat proyek contoh di folder sementara.
func buatProyek(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	tulis := func(rel, content string) {
		t.Helper()
		p := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	tulis("main.go", "package main\n\n// kataunik di main\nfunc main() {}\n")
	tulis("src/app.ts", "export const kataunik = 1;\n")
	tulis(".gitignore", "*.log\nignored-dir/\n/root-only.txt\n")
	tulis("debug.log", "kataunik di log\n")
	tulis("ignored-dir/secret-code.go", "kataunik di ignored\n")
	tulis("root-only.txt", "kataunik root\n")
	tulis("src/root-only.txt", "kataunik bukan root\n")
	tulis("node_modules/pkg/index.js", "kataunik di node_modules\n")
	tulis(".git/config", "[remote]\nurl = https://token@contoh/repo\n")
	tulis("dist/bundle.js", "kataunik di dist\n")
	tulis("vendor/lib/lib.go", "kataunik di vendor\n")
	tulis(".env", "API_KEY=rahasia-env-123\nKATAUNIK=di-env\n")
	tulis("config/credentials.json", "{\"kataunik\": \"di-credential\"}\n")
	tulis("binary.bin", "kataunik\x00binary")
	return root
}

func TestListFilesHormatiGitignoreDanLewatiFolderBerat(t *testing.T) {
	root := buatProyek(t)
	listing, err := ListFiles(root)
	if err != nil {
		t.Fatal(err)
	}
	joined := strings.Join(listing.Entries, "\n")
	for _, want := range []string{"main.go", "src/", "src/app.ts", ".gitignore", ".env", "src/root-only.txt"} {
		if !strings.Contains(joined, want) {
			t.Errorf("listing harus memuat %q, dapat:\n%s", want, joined)
		}
	}
	for _, banned := range []string{"node_modules", ".git/", "debug.log", "ignored-dir", "dist/", "vendor/", "binary.bin"} {
		if strings.Contains(joined, banned) {
			t.Errorf("listing tidak boleh memuat %q, dapat:\n%s", banned, joined)
		}
	}
	// root-only.txt di root terabaikan pola /root-only.txt, yang di src tidak.
	for _, e := range listing.Entries {
		if e == "root-only.txt" {
			t.Errorf("root-only.txt di root harus terabaikan pola berjangkar, entries=%v", listing.Entries)
		}
	}
	if listing.Truncated {
		t.Error("listing kecil tidak boleh ditandai terpotong")
	}
}

func TestListFilesBatasEntriDanTandaTerpotong(t *testing.T) {
	root := t.TempDir()
	for i := 0; i < MaxListEntries+50; i++ {
		name := filepath.Join(root, fmt.Sprintf("file-%03d.txt", i))
		if err := os.WriteFile(name, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	listing, err := ListFiles(root)
	if err != nil {
		t.Fatal(err)
	}
	if len(listing.Entries) != MaxListEntries || !listing.Truncated {
		t.Fatalf("entries=%d truncated=%v, mau %d dan true", len(listing.Entries), listing.Truncated, MaxListEntries)
	}
	if !strings.Contains(listing.Text(), "dipotong") {
		t.Error("teks listing harus menandai pemotongan")
	}
}

func TestReadFilePathGuard(t *testing.T) {
	root := buatProyek(t)
	outside := filepath.Join(filepath.Dir(root), "luar.txt")
	if err := os.WriteFile(outside, []byte("di luar proyek"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, rel := range []string{
		"../luar.txt", "src/../../luar.txt", "/etc/passwd",
		`C:\Windows\win.ini`, `\\server\share\file.txt`, "", ".",
	} {
		if _, err := ReadFile(root, rel, true); err == nil {
			t.Errorf("ReadFile(%q) harus ditolak path guard", rel)
		}
	}
	// Symlink di dalam proyek yang menunjuk keluar harus ditolak.
	link := filepath.Join(root, "tautan-luar.txt")
	if err := os.Symlink(outside, link); err == nil {
		if content, err := ReadFile(root, "tautan-luar.txt", true); err == nil {
			t.Errorf("symlink keluar proyek harus ditolak, dapat isi %q", content)
		}
	} else {
		t.Logf("symlink tidak bisa dibuat di lingkungan ini, dilewati: %v", err)
	}
	// Symlink yang tetap di dalam proyek boleh dibaca.
	inner := filepath.Join(root, "tautan-dalam.go")
	if err := os.Symlink(filepath.Join(root, "main.go"), inner); err == nil {
		content, err := ReadFile(root, "tautan-dalam.go", false)
		if err != nil || !strings.Contains(content, "package main") {
			t.Errorf("symlink dalam proyek harus terbaca: %q, %v", content, err)
		}
	}
	// File biasa terbaca; folder dan file hilang error jelas.
	if content, err := ReadFile(root, "src\\app.ts", false); err != nil || !strings.Contains(content, "kataunik") {
		t.Errorf("ReadFile src/app.ts = %q, %v", content, err)
	}
	if _, err := ReadFile(root, "src", false); err == nil {
		t.Error("membaca folder harus error")
	}
	if _, err := ReadFile(root, "tidak-ada.go", false); err == nil {
		t.Error("file hilang harus error")
	}
}

func TestReadFileSensitifButuhIzin(t *testing.T) {
	root := buatProyek(t)
	for _, rel := range []string{".env", "config/credentials.json", ".git/config"} {
		content, err := ReadFile(root, rel, false)
		if !errors.Is(err, ErrSensitive) {
			t.Errorf("ReadFile(%q) tanpa izin harus ErrSensitive, dapat %v", rel, err)
		}
		if content != "" {
			t.Errorf("isi file sensitif %q tidak boleh ikut tanpa izin: %q", rel, content)
		}
	}
	content, err := ReadFile(root, ".env", true)
	if err != nil || !strings.Contains(content, "rahasia-env-123") {
		t.Errorf("ReadFile .env dengan izin = %q, %v", content, err)
	}
}

func TestIsSensitive(t *testing.T) {
	sensitif := []string{
		".env", ".env.local", "config/.env.production", "cert.pem",
		"private.key", "id_rsa", "id_rsa.pub", "id_ed25519",
		"my-secret.txt", "credentials.json", "aws-credential",
		".ssh/config", "home/.aws/credentials", ".git/config",
	}
	for _, rel := range sensitif {
		if !IsSensitive(rel) {
			t.Errorf("IsSensitive(%q) harus true", rel)
		}
	}
	aman := []string{"main.go", "src/app.ts", "README.md", "environment.go", "keyboard.ts", "monkey.go"}
	for _, rel := range aman {
		if IsSensitive(rel) {
			t.Errorf("IsSensitive(%q) harus false", rel)
		}
	}
}

func TestReadFileBinaryDanBatasUkuran(t *testing.T) {
	root := buatProyek(t)
	if _, err := ReadFile(root, "binary.bin", false); !errors.Is(err, ErrBinary) {
		t.Fatalf("file binary harus ErrBinary, dapat %v", err)
	}
	big := strings.Repeat("baris teks panjang\n", 20000) // > 200 KB
	if err := os.WriteFile(filepath.Join(root, "besar.txt"), []byte(big), 0o644); err != nil {
		t.Fatal(err)
	}
	content, err := ReadFile(root, "besar.txt", false)
	if err != nil {
		t.Fatal(err)
	}
	if len(content) > MaxReadBytes+200 || !strings.Contains(content, "dipotong") {
		t.Errorf("file besar harus dipotong bertanda, len=%d", len(content))
	}
}

func TestSearchTextMenemukanDanMelewatiSensitifBinary(t *testing.T) {
	root := buatProyek(t)
	hits, err := SearchText(root, "KATAUNIK")
	if err != nil {
		t.Fatal(err)
	}
	var rendered []string
	for _, h := range hits {
		rendered = append(rendered, h.String())
	}
	joined := strings.Join(rendered, "\n")
	for _, want := range []string{"main.go:3:", "src/app.ts:1:", "src/root-only.txt:1:"} {
		if !strings.Contains(joined, want) {
			t.Errorf("hasil search harus memuat %q, dapat:\n%s", want, joined)
		}
	}
	for _, banned := range []string{".env", "credentials", "binary", "node_modules", "debug.log", "ignored-dir", "dist/", "vendor/", "rahasia"} {
		if strings.Contains(joined, banned) {
			t.Errorf("hasil search tidak boleh memuat %q, dapat:\n%s", banned, joined)
		}
	}
	if _, err := SearchText(root, "  "); err == nil {
		t.Error("query kosong harus error")
	}
}

// --- Tulis / edit (v2.4.0) ---

func TestWriteFileBaruDiFolderIndukBaru(t *testing.T) {
	root := buatProyek(t)
	plan, err := PlanWrite(root, "baru/sub/halo.txt", "halo dunia\n")
	if err != nil {
		t.Fatal(err)
	}
	if !plan.IsNew {
		t.Error("file baru harus IsNew")
	}
	if !strings.Contains(plan.Diff, "file baru") || !strings.Contains(plan.Diff, "+halo dunia") {
		t.Errorf("diff file baru harus menandai dan memuat isi:\n%s", plan.Diff)
	}
	// Rencana saja belum menulis apa pun.
	if _, err := os.Stat(filepath.Join(root, "baru")); !os.IsNotExist(err) {
		t.Fatal("PlanWrite tidak boleh membuat folder/file sebelum Apply")
	}
	if err := plan.Apply(root); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(filepath.Join(root, "baru", "sub", "halo.txt"))
	if err != nil || string(data) != "halo dunia\n" {
		t.Fatalf("isi file baru = %q, %v", data, err)
	}
}

func TestEditFileBerhasilDanDiff(t *testing.T) {
	root := buatProyek(t)
	plan, err := PlanEdit(root, "main.go", "func main() {}", "func main() { println(\"hai\") }")
	if err != nil {
		t.Fatal(err)
	}
	if plan.IsNew {
		t.Error("edit file ada tidak boleh IsNew")
	}
	if !strings.Contains(plan.Diff, "-func main() {}") || !strings.Contains(plan.Diff, "+func main() { println") {
		t.Errorf("diff edit harus memuat baris lama/baru:\n%s", plan.Diff)
	}
	if err := plan.Apply(root); err != nil {
		t.Fatal(err)
	}
	data, _ := os.ReadFile(filepath.Join(root, "main.go"))
	if !strings.Contains(string(data), "println") {
		t.Fatalf("hasil edit tidak tersimpan:\n%s", data)
	}
}

func TestEditOldTextTidakDitemukanAtauAmbiguTidakMengubah(t *testing.T) {
	root := buatProyek(t)
	before, _ := os.ReadFile(filepath.Join(root, "main.go"))
	if _, err := PlanEdit(root, "main.go", "teks yang tidak ada", "x"); err == nil ||
		!strings.Contains(err.Error(), "tidak ditemukan") {
		t.Fatalf("oldText hilang harus error jelas, dapat %v", err)
	}
	// "package" muncul sekali; buat file dengan potongan berulang.
	if err := os.WriteFile(filepath.Join(root, "ulang.txt"), []byte("sama\nsama\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := PlanEdit(root, "ulang.txt", "sama", "beda"); err == nil ||
		!strings.Contains(err.Error(), "ambigu") {
		t.Fatalf("oldText ambigu harus error jelas, dapat %v", err)
	}
	after, _ := os.ReadFile(filepath.Join(root, "main.go"))
	if string(before) != string(after) {
		t.Error("edit gagal tidak boleh mengubah file")
	}
	data, _ := os.ReadFile(filepath.Join(root, "ulang.txt"))
	if string(data) != "sama\nsama\n" {
		t.Error("edit ambigu tidak boleh mengubah file")
	}
	if _, err := PlanEdit(root, "belum-ada.txt", "a", "b"); err == nil {
		t.Error("edit file yang belum ada harus error")
	}
}

func TestWriteTolakPathKeluarSensitifDanGit(t *testing.T) {
	root := buatProyek(t)
	for _, rel := range []string{"../luar.txt", "/tmp/luar.txt", `C:\luar.txt`} {
		if _, err := PlanWrite(root, rel, "x"); err == nil {
			t.Errorf("PlanWrite(%q) harus ditolak path guard", rel)
		}
		if _, err := PlanEdit(root, rel, "a", "b"); err == nil {
			t.Errorf("PlanEdit(%q) harus ditolak path guard", rel)
		}
	}
	for _, rel := range []string{".env", ".env.local", "key.pem", "id_rsa", "my-secret.txt", "credentials.json"} {
		if _, err := PlanWrite(root, rel, "x"); !errors.Is(err, ErrSensitive) {
			t.Errorf("PlanWrite(%q) harus ErrSensitive tanpa jalur izin, dapat %v", rel, err)
		}
		if _, err := PlanEdit(root, rel, "a", "b"); !errors.Is(err, ErrSensitive) {
			t.Errorf("PlanEdit(%q) harus ErrSensitive, dapat %v", rel, err)
		}
	}
	if _, err := PlanWrite(root, ".git/config", "x"); err == nil {
		t.Error("menulis ke .git harus ditolak")
	}
	// Isi .env tidak berubah oleh semua percobaan di atas.
	data, _ := os.ReadFile(filepath.Join(root, ".env"))
	if !strings.Contains(string(data), "rahasia-env-123") {
		t.Error(".env berubah padahal penulisan ditolak")
	}
	// Symlink folder induk yang keluar proyek ditolak.
	outsideDir := t.TempDir()
	link := filepath.Join(root, "tautan-folder")
	if err := os.Symlink(outsideDir, link); err == nil {
		if _, err := PlanWrite(root, "tautan-folder/baru.txt", "x"); err == nil {
			t.Error("menulis lewat symlink folder keluar proyek harus ditolak")
		}
	} else {
		t.Logf("symlink tidak bisa dibuat di lingkungan ini, dilewati: %v", err)
	}
}

func TestWriteApplyMenolakBilaFileBerubahSejakPratinjau(t *testing.T) {
	root := buatProyek(t)
	plan, err := PlanWrite(root, "main.go", "package main // versi agent\n")
	if err != nil {
		t.Fatal(err)
	}
	// Pengguna mengedit file selama menunggu izin.
	if err := os.WriteFile(filepath.Join(root, "main.go"), []byte("package main // versi pengguna\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := plan.Apply(root); err == nil || !strings.Contains(err.Error(), "berubah sejak pratinjau") {
		t.Fatalf("Apply harus menolak diff basi, dapat %v", err)
	}
	data, _ := os.ReadFile(filepath.Join(root, "main.go"))
	if !strings.Contains(string(data), "versi pengguna") {
		t.Error("isi pengguna tidak boleh tertimpa diff basi")
	}
}

func TestWriteBatasUkuranDanBinary(t *testing.T) {
	root := buatProyek(t)
	if _, err := PlanWrite(root, "besar.txt", strings.Repeat("a", MaxWriteBytes+1)); err == nil {
		t.Error("konten melebihi batas tulis harus ditolak")
	}
	if _, err := PlanWrite(root, "bin.txt", "teks\x00binary"); err == nil {
		t.Error("konten binary harus ditolak")
	}
	if _, err := PlanWrite(root, "binary.bin", "teks biasa"); !errors.Is(err, ErrBinary) {
		t.Errorf("menimpa file binary harus ErrBinary, dapat %v", err)
	}
}
